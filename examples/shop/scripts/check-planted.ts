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

import { chromium, type Browser, type BrowserContext, type CDPSession } from '@playwright/test';

import { REGRESSIONS, type Regression } from '../src/lib/planted.ts';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const NEXT_BIN = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url));
const PRODUCT_PATH = '/products/enamel-coffee-pot';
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

/** Starts `next start` with PLANT set, and waits until /healthz answers. */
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
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
  };

  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null) break;
    const ok = await fetch(`${url}/healthz`).then(
      (response) => response.ok,
      () => false,
    );
    if (ok) return { url, logs, stop };
    await sleep(200);
  }
  await stop();
  throw new Error(`The app didn't start with PLANT=${plant}:\n${logs.slice(-15).join('\n')}`);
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

/** A fresh browser context. Like pairrun, requests to other sites get an empty answer. */
async function newContext(browser: Browser, server: Server): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: server.url });
  const appHost = new URL(server.url).host;
  await context.route(
    (url) => url.host !== appHost,
    (route) => route.fulfill({ status: 204 }),
  );
  return context;
}

async function measure(browser: Browser, server: Server): Promise<Signals> {
  return {
    ...(await visitHome(browser, server)),
    ...(await visitProduct(browser, server)),
    ...(await visitProductsRepeatedly(browser, server)),
  };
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
  await page.goto('/');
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

  await page.goto(PRODUCT_PATH);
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
  await page.goto('/');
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

async function main(): Promise<number> {
  const regressions = selectedRegressions();
  if (!existsSync(new URL('../.next/BUILD_ID', import.meta.url))) {
    console.error('Build the app first: npm run build');
    return 2;
  }
  if (process.env.DATABASE_URL === undefined) {
    console.error('Set DATABASE_URL (or copy .env.example to .env), and run npm run seed first.');
    return 2;
  }

  const browser = await launchBrowser();
  try {
    console.log('Measuring the app with nothing planted…');
    const cleanServer = await startServer('');
    const clean = await measure(browser, cleanServer).finally(() => cleanServer.stop());

    const rows: { check: Check; planted: Signals; others: string[] }[] = [];
    for (const regression of regressions) {
      console.log(`Measuring with PLANT=${regression}…`);
      const server = await startServer(regression);
      const planted = await measure(browser, server).finally(() => server.stop());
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
  } finally {
    await browser.close();
  }
}

process.exitCode = await main();
