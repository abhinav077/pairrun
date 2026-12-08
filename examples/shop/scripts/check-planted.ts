// Proves every planted regression really shows up, and only where it should.
//
// It starts the built app with nothing planted, then once per regression, and
// measures the same signals in Chrome each time: the LCP image's size, layout
// shift, how long a click takes, requests, SQL queries, errors, listeners left
// behind, third-party hosts. Each regression must change its own signal and no
// other. Build and seed first:
//
//   npm run build && npm run seed && npm run check:planted [names…]
//
// Exit code 0 when every row passes.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from '@playwright/test';
import pg from 'pg';

import { REGRESSIONS, type Regression } from '../src/lib/planted.ts';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const NEXT_BIN = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url));
const PRODUCT_SLUG = 'enamel-coffee-pot';
const PRODUCT_PATH = `/products/${PRODUCT_SLUG}`;
const PRODUCT_NAME = 'Enamel Coffee Pot';
const MEMORY_LOOPS = 5;

/** Everything measured for one copy of the app. */
interface Signals {
  lcpImageUrl: string;
  lcpImageBytes: number;
  lcpMs: number;
  cls: number;
  clickMs: number;
  cartRequests: number;
  queries: number;
  consoleErrors: string[];
  pageErrors: string[];
  resizeListenersAdded: number;
  heapGrowthMb: number;
  thirdPartyHosts: string[];
}

interface Check {
  regression: Regression;
  signal: string;
  show: (signals: Signals) => string;
  /** Did this signal change between the clean app and the planted one? */
  changed: (clean: Signals, planted: Signals) => boolean;
  detail?: (clean: Signals, planted: Signals) => string;
}

const kb = (bytes: number) => `${Math.round(bytes / 1000).toLocaleString('en-US')} KB`;
const ms = (value: number) => `${Math.round(value)} ms`;
const mb = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(1)} MB`;
/** The first line of a message, cut to a readable length. */
const firstLine = (text = '') => {
  const line = text.split('\n')[0] ?? '';
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
};

const CHECKS: Check[] = [
  {
    regression: 'slow-image',
    signal: 'LCP image size (/)',
    show: (s) => kb(s.lcpImageBytes),
    changed: (c, p) => p.lcpImageBytes >= 500_000 && p.lcpImageBytes >= 10 * c.lcpImageBytes,
    detail: (c, p) => `LCP ${ms(c.lcpMs)} → ${ms(p.lcpMs)}`,
  },
  {
    regression: 'layout-shift',
    signal: 'layout shift, CLS (/)',
    show: (s) => s.cls.toFixed(3),
    changed: (c, p) => p.cls - c.cls >= 0.05,
  },
  {
    regression: 'slow-click',
    signal: 'Add to cart click',
    show: (s) => ms(s.clickMs),
    changed: (c, p) => p.clickMs - c.clickMs >= 150,
  },
  {
    regression: 'duplicate-request',
    signal: 'GET /api/cart (/)',
    show: (s) => `${s.cartRequests}×`,
    changed: (c, p) => p.cartRequests > c.cartRequests,
  },
  {
    regression: 'n-plus-one',
    signal: 'SQL queries (/)',
    show: (s) => String(s.queries),
    changed: (c, p) => p.queries - c.queries >= 20,
  },
  {
    regression: 'console-error',
    signal: 'console errors (product)',
    show: (s) => String(s.consoleErrors.length),
    changed: (c, p) => p.consoleErrors.length > c.consoleErrors.length,
    detail: (_c, p) => firstLine(p.consoleErrors[0]),
  },
  {
    regression: 'uncaught-error',
    signal: 'uncaught errors (product)',
    show: (s) => String(s.pageErrors.length),
    changed: (c, p) => p.pageErrors.length > c.pageErrors.length,
    detail: (_c, p) => firstLine(p.pageErrors[0]),
  },
  {
    regression: 'memory-leak',
    signal: `listeners left, ${MEMORY_LOOPS} visits`,
    show: (s) => `+${s.resizeListenersAdded}`,
    changed: (c, p) =>
      p.resizeListenersAdded - c.resizeListenersAdded >= MEMORY_LOOPS &&
      p.heapGrowthMb - c.heapGrowthMb >= 0.5 * MEMORY_LOOPS,
    detail: (c, p) => `JS heap ${mb(c.heapGrowthMb)} → ${mb(p.heapGrowthMb)}`,
  },
  {
    regression: 'third-party-script',
    signal: 'third-party hosts (/)',
    show: (s) => String(s.thirdPartyHosts.length),
    changed: (c, p) => p.thirdPartyHosts.length > c.thirdPartyHosts.length,
    detail: (_c, p) => p.thirdPartyHosts.join(', '),
  },
];

interface Server {
  url: string;
  logs: string[];
  stop: () => Promise<void>;
}

/** A failure explained in its message, so it's printed without a stack trace. */
class CheckFailed extends Error {}

/**
 * Starts `next start` with PLANT set, waits until /healthz answers, and checks
 * that exactly what PLANT names is switched on.
 */
async function startServer(plant: string): Promise<Server> {
  const port = await freePort();
  const url = `http://localhost:${port}`;
  const child = spawn(process.execPath, [NEXT_BIN, 'start', '--port', String(port)], {
    cwd: APP_DIR,
    env: { ...process.env, PLANT: plant, LOG_QUERIES: '1', NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  createInterface({ input: child.stdout }).on('line', (line) => logs.push(line));
  createInterface({ input: child.stderr }).on('line', (line) => logs.push(line));
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    // Next.js waits for open connections before it exits; don't wait for ever.
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(timer);
  };

  const deadline = performance.now() + 60_000;
  let health: string | undefined; // what /healthz last answered, if anything
  while (performance.now() < deadline && child.exitCode === null && child.signalCode === null) {
    const answer = await fetch(`${url}/healthz`)
      .then(async (response) => ({
        ok: response.ok,
        text: `${response.status} (${(await response.text()).trim()})`,
      }))
      .catch(() => undefined); // not listening yet
    if (answer?.ok) {
      const server = { url, logs, stop };
      await checkSwitchedOn(server, plant);
      return server;
    }
    if (answer !== undefined) health = answer.text;
    await sleep(200);
  }
  const exit = child.exitCode ?? child.signalCode;
  const why =
    exit !== null
      ? `it exited (${exit})`
      : health === undefined
        ? '/healthz never answered in 60 s'
        : `/healthz still answered ${health} after 60 s`;
  await stop();
  throw new CheckFailed(
    `The app didn't start with PLANT=${plant || "''"}: ${why}.\n${appLog(logs).join('\n')}`,
  );
}

/**
 * The app prints what's switched on as it starts. A name left in
 * PLANTED_IN_CODE is switched on too, even with PLANT empty, and would make
 * every comparison wrong.
 */
async function checkSwitchedOn(server: Server, plant: string): Promise<void> {
  const expected =
    plant === '' ? '[shop] No planted regressions.' : `[shop] Planted regressions: ${plant}`;
  let line: string | undefined;
  // The line comes through a pipe, so it can arrive just after /healthz answers.
  for (let tries = 0; tries < 20 && line === undefined; tries++) {
    line = server.logs.find((candidate) =>
      /^\[shop\] (No planted|Planted) regressions/.test(candidate),
    );
    if (line === undefined) await sleep(100);
  }
  if (line === expected) return;
  await server.stop();
  throw new CheckFailed(
    `With PLANT=${plant || "''"} the app says: ${line ?? '(nothing)'}\n` +
      'Is a name left in PLANTED_IN_CODE (src/lib/planted.ts)? Empty it, then npm run build.',
  );
}

/**
 * What the app logged that explains a failure: its last error (the '⨯' line
 * and its cause), or else its last lines. No SQL queries or stack frames.
 */
function appLog(logs: string[]): string[] {
  const lines = logs.filter((line) => !line.startsWith('[db] ') && !/^\s+at /.test(line));
  const lastError = lines.findLastIndex((line) => line.startsWith('⨯'));
  if (lastError === -1) return lines.slice(-15);
  return lines.slice(lastError).filter((line, index) => index === 0 || line.includes('[cause]:'));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** A fresh browser context. Requests to other sites get an empty answer, as pairrun's will. */
async function newContext(browser: Browser, server: Server): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: server.url });
  const appHost = new URL(server.url).host;
  await context.route(
    (url) => url.host !== appHost,
    (route) => route.fulfill({ status: 204 }),
  );
  return context;
}

/** Starts the app with PLANT set, measures everything, and stops it. */
async function measureWith(browser: Browser, plant: string): Promise<Signals> {
  const server = await startServer(plant);
  try {
    return {
      ...(await visitHome(browser, server)),
      ...(await visitProduct(browser, server)),
      ...(await visitProductsRepeatedly(browser, server)),
    };
  } catch (error) {
    // The browser only sees that a page failed; the app's log says why.
    throw new CheckFailed(
      `Measuring with PLANT=${plant || "''"} failed: ${error instanceof Error ? error.message : String(error)}\n` +
        `The app's log says:\n${appLog(server.logs).join('\n')}`,
    );
  } finally {
    // A visit that failed leaves its browser context open, and the app won't
    // stop while the browser still holds a connection to it.
    await Promise.all(browser.contexts().map((context) => context.close()));
    await server.stop();
  }
}

/** Opens a page of the app. A page that fails stops the check at once, not after a timeout. */
async function open(page: Page, path: string): Promise<void> {
  const response = await page.goto(path);
  if (response === null || !response.ok()) {
    throw new Error(
      `${path} answered ${response?.status() ?? 'nothing'}. (Is the database seeded? npm run seed)`,
    );
  }
}

/** The home page: LCP, layout shift, requests, third parties, SQL queries. */
async function visitHome(browser: Browser, server: Server) {
  const context = await newContext(browser, server);
  const page = await context.newPage();
  const appHost = new URL(server.url).host;
  let cartRequests = 0;
  const thirdPartyHosts = new Set<string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.host !== appHost) thirdPartyHosts.add(url.host);
    else if (request.method() === 'GET' && url.pathname === '/api/cart') cartRequests++;
  });

  const logStart = server.logs.length;
  await open(page, '/');
  await page.getByRole('heading', { name: 'Winter sale' }).waitFor();
  await page.waitForLoadState('networkidle');
  await sleep(300); // late layout shifts and log lines
  const queries = server.logs.slice(logStart).filter((line) => line.startsWith('[db] ')).length;

  const lcp = await page.evaluate(
    () =>
      new Promise<{ url: string; time: number }>((resolve) => {
        new PerformanceObserver((list) => {
          const last = list.getEntries().at(-1) as LargestContentfulPaint;
          resolve({ url: last.url, time: last.startTime });
        }).observe({ type: 'largest-contentful-paint', buffered: true });
      }),
  );
  const lcpImageBytes = await page.evaluate((url) => {
    const entry = performance.getEntriesByName(url)[0] as PerformanceResourceTiming | undefined;
    return entry?.encodedBodySize ?? 0;
  }, lcp.url);
  const cls = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let total = 0;
        new PerformanceObserver((list) => {
          for (const shift of list.getEntries() as unknown as LayoutShift[]) {
            if (!shift.hadRecentInput) total += shift.value;
          }
        }).observe({ type: 'layout-shift', buffered: true });
        setTimeout(() => resolve(total), 200);
      }),
  );

  await context.close();
  return {
    lcpImageUrl: lcp.url,
    lcpImageBytes,
    lcpMs: lcp.time,
    cls,
    cartRequests,
    queries,
    thirdPartyHosts: [...thirdPartyHosts],
  };
}

interface LayoutShift {
  value: number;
  hadRecentInput: boolean;
}

/** A product page: errors, and how long the Add to cart click takes. */
async function visitProduct(browser: Browser, server: Server) {
  const context = await newContext(browser, server);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await open(page, PRODUCT_PATH);
  await page.evaluate(() => {
    const durations: number[] = [];
    (window as unknown as { clickDurations: number[] }).clickDurations = durations;
    // durationThreshold (Event Timing) isn't in TypeScript's DOM types yet.
    const options: PerformanceObserverInit & { durationThreshold: number } = {
      type: 'event',
      durationThreshold: 16,
    };
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) durations.push(entry.duration);
    }).observe(options);
  });
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await page.getByRole('button', { name: 'Added to cart' }).waitFor();
  await page.waitForLoadState('networkidle');
  await sleep(300); // event timing entries arrive after the next paint
  const clickMs = await page.evaluate(() =>
    Math.max(0, ...(window as unknown as { clickDurations: number[] }).clickDurations),
  );

  await context.close();
  return { clickMs, consoleErrors, pageErrors };
}

/** Product page and back, several times, inside one page (client-side navigation). */
async function visitProductsRepeatedly(browser: Browser, server: Server) {
  const context = await newContext(browser, server);
  const page = await context.newPage();
  await open(page, '/');
  const cdp = await context.newCDPSession(page);
  const before = await memory(cdp);
  for (let visit = 0; visit < MEMORY_LOOPS; visit++) {
    await page.getByRole('link', { name: PRODUCT_NAME, exact: true }).click();
    await page.getByRole('heading', { level: 1, name: PRODUCT_NAME }).waitFor();
    // The gallery sets --zoom once its effect has run.
    await page.waitForFunction(() =>
      document.querySelector<HTMLElement>('.gallery')?.style.getPropertyValue('--zoom'),
    );
    await page.getByRole('link', { name: 'pairrun shop' }).click();
    await page.getByRole('heading', { name: 'Good things for every day' }).waitFor();
  }
  const after = await memory(cdp);
  await context.close();
  return {
    resizeListenersAdded: after.resizeListeners - before.resizeListeners,
    heapGrowthMb: (after.heapBytes - before.heapBytes) / 1_000_000,
  };
}

/** JS heap after garbage collection, and the window's resize listeners. */
async function memory(cdp: CDPSession): Promise<{ heapBytes: number; resizeListeners: number }> {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  const { result } = await cdp.send('Runtime.evaluate', { expression: 'window' });
  if (result.objectId === undefined) throw new Error('Could not get the window object over CDP');
  const { listeners } = await cdp.send('DOMDebugger.getEventListeners', {
    objectId: result.objectId,
  });
  await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
  return {
    heapBytes: usedSize,
    resizeListeners: listeners.filter((listener) => listener.type === 'resize').length,
  };
}

/** Playwright's Chromium if it's installed, otherwise the machine's Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  return existsSync(chromium.executablePath())
    ? chromium.launch()
    : chromium.launch({ channel: 'chrome' });
}

function selectedRegressions(): Regression[] {
  const names = process.argv.slice(2);
  if (names.length === 0) return [...REGRESSIONS];
  const unknown = names.filter((name) => !(REGRESSIONS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    console.error(`Unknown regression: ${unknown.join(', ')}. Known: ${REGRESSIONS.join(', ')}`);
    process.exit(2);
  }
  return REGRESSIONS.filter((name) => names.includes(name));
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

/**
 * Checks, before any app starts, that the database answers and is seeded.
 * Otherwise the app would wait a minute for a database that isn't there, and
 * the check would stop with little to go on. Returns what's wrong, or null.
 */
async function checkDatabase(url: string): Promise<string | null> {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5_000, max: 1 });
  try {
    const { rowCount } = await pool.query('select 1 from products where slug = $1', [PRODUCT_SLUG]);
    return rowCount === 0
      ? `The database has no seed data (no product ${PRODUCT_SLUG}): run npm run seed first.`
      : null;
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    if (code === '42P01') {
      return (
        "The database has no products table. Is DATABASE_URL the shop's database? " +
        'If it is a new, empty one, run npm run seed (it deletes everything in the database).'
      );
    }
    // A refused connection to "localhost" can come with an empty message and only a code.
    return `Can't use the database in DATABASE_URL: ${message || code || String(error)}`;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<number> {
  const regressions = selectedRegressions();
  if (!existsSync(new URL('../.next/BUILD_ID', import.meta.url))) {
    console.error('Build the app first: npm run build');
    return 2;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('Set DATABASE_URL (or copy .env.example to .env), and run npm run seed first.');
    return 2;
  }
  const databaseProblem = await checkDatabase(databaseUrl);
  if (databaseProblem !== null) {
    console.error(databaseProblem);
    return 2;
  }

  const browser = await launchBrowser();
  try {
    console.log('Measuring the app with nothing planted…');
    const clean = await measureWith(browser, '');

    const rows: { check: Check; planted: Signals; others: string[] }[] = [];
    for (const regression of regressions) {
      console.log(`Measuring with PLANT=${regression}…`);
      const planted = await measureWith(browser, regression);
      const check = CHECKS.find((candidate) => candidate.regression === regression);
      if (check === undefined) throw new Error(`No check for ${regression}`);
      const others = CHECKS.filter((other) => other !== check && other.changed(clean, planted)).map(
        (other) => other.signal,
      );
      rows.push({ check, planted, others });
    }

    console.log('');
    console.log(
      `${pad('regression', 20)}${pad('signal', 27)}${pad('clean', 10)}${pad('planted', 11)}result`,
    );
    let failures = 0;
    for (const { check, planted, others } of rows) {
      const shows = check.changed(clean, planted);
      const ok = shows && others.length === 0;
      if (!ok) failures++;
      const notes = [
        check.detail?.(clean, planted),
        shows ? undefined : 'its signal did not change',
        others.length > 0 ? `also changed: ${others.join(', ')}` : undefined,
      ].filter((note) => note !== undefined && note !== '');
      console.log(
        pad(check.regression, 20) +
          pad(check.signal, 27) +
          pad(check.show(clean), 10) +
          pad(check.show(planted), 11) +
          (ok ? '✓' : '✗') +
          (notes.length > 0 ? `  ${notes.join('; ')}` : ''),
      );
    }
    console.log('');
    const cleanErrors = [...clean.consoleErrors, ...clean.pageErrors];
    if (cleanErrors.length > 0) {
      failures++;
      console.log(`✗ The app with nothing planted has errors: ${cleanErrors.join(' | ')}`);
    }
    if (failures > 0) {
      console.log(`${failures} problem(s): see the rows marked ✗.`);
      return 1;
    }
    console.log(
      rows.length === 1
        ? 'The planted regression shows up in its own signal only.'
        : `All ${rows.length} planted regressions show up, each in its own signal only.`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof CheckFailed)) throw error;
    console.error(`✗ ${error.message}`);
    return 1;
  } finally {
    await browser.close();
  }
}

process.exitCode = await main();
