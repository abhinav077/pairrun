/**
 * Memory runs (D4.1) against a real browser: a tiny single-page app with two
 * pages, a home page and an item, with and without a planted leak, and two
 * apps the loop can't stay in one document with.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';
import { runStep, type Flow } from './flow-api.js';
import { runMemoryOnce, type MemoryRunRecord } from './memory-loop.js';
import { catchStrayErrors, runComparison } from './run-loop.js';

/** Growth per loop as the analysis works it out: the slope of the readings after the first. */
function growthPerLoop(heapMb: readonly number[]): number {
  const ys = heapMb.slice(1);
  const meanX = (ys.length - 1) / 2;
  const meanY = ys.reduce((sum, y) => sum + y, 0) / ys.length;
  let top = 0;
  let bottom = 0;
  ys.forEach((y, x) => {
    top += (x - meanX) * (y - meanY);
    bottom += (x - meanX) ** 2;
  });
  return top / bottom;
}

interface AppOptions {
  /** Each visit to the item keeps about 2 MB for ever. */
  readonly leak?: boolean;
  /** The links load whole pages instead of being handled by the page's own router. */
  readonly pageLoads?: boolean;
  /** The item page has no link back home. */
  readonly noWayHome?: boolean;
}

const html = (options: AppOptions): string => `<!doctype html><title>Tiny app</title>
<nav></nav><main></main>
<script>
  const kept = [];
  function render() {
    const nav = document.querySelector('nav');
    const main = document.querySelector('main');
    if (location.pathname === '/item') {
      nav.innerHTML = ${options.noWayHome === true ? "''" : '\'<a href="/">Home</a>\''};
      main.innerHTML = '<h1>Item</h1>';
      const state = Array.from({ length: 40000 }, (_, i) => ({ i, name: 'tile ' + i }));
      ${options.leak === true ? 'kept.push(state);' : ''}
    } else {
      nav.innerHTML = '<a href="/item">Item</a>';
      main.innerHTML = '<h1>Home</h1>';
    }
  }
  ${
    options.pageLoads === true
      ? ''
      : `document.addEventListener('click', (event) => {
    const link = event.target.closest('a');
    if (!link) return;
    event.preventDefault();
    history.pushState(null, '', link.href);
    render();
  });`
  }
  render();
</script>`;

function app(options: AppOptions): Server {
  return createServer((request, response) => {
    if (request.url === '/' || request.url === '/item') {
      response.setHeader('content-type', 'text/html');
      response.end(html(options));
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
}

const flow: Flow = {
  name: 'visit item',
  file: 'item.spec.ts',
  use: {},
  body: async ({ page }) => {
    await runStep('open home', async () => {
      await page.goto('/');
      await page.getByRole('heading', { name: 'Home' }).waitFor();
    });
    await runStep('open item', async () => {
      await page.getByRole('link', { name: 'Item' }).click();
      await page.getByRole('heading', { name: 'Item' }).waitFor();
    });
  },
};

const servers = new Map<string, Server>();
const urls = new Map<string, string>();
let browser: Browser;

beforeAll(async () => {
  const apps: Record<string, AppOptions> = {
    clean: {},
    leak: { leak: true },
    pageLoads: { pageLoads: true },
    noWayHome: { noWayHome: true },
  };
  for (const [name, options] of Object.entries(apps)) {
    const server = app(options);
    servers.set(name, server);
    urls.set(
      name,
      await new Promise<string>((done) => {
        server.listen(0, '127.0.0.1', () => {
          done(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
        });
      }),
    );
  }
  ({ browser } = await launchBrowser({}));
}, 60_000);

afterAll(async () => {
  await browser.close();
  for (const server of servers.values()) server.close();
});

async function memoryRun(name: string): Promise<MemoryRunRecord> {
  const strays = catchStrayErrors();
  try {
    return await runMemoryOnce({
      browser,
      flow,
      side: 'base',
      target: { url: urls.get(name) ?? '' },
      pair: 0,
      sequence: 0,
      controls: '',
      allow: [],
      block: 'off',
      settle: { quietMs: 50, extraMs: 0 },
      timeoutMs: 60_000,
      strays,
    });
  } finally {
    strays.remove();
  }
}

describe('memory runs in a real browser', { timeout: 60_000 }, () => {
  it('stays in one document and sees a leak grow every loop', async () => {
    const run = await memoryRun('leak');
    expect(run.failure).toBeUndefined();
    expect(run.notLooped).toBeUndefined();
    expect(run.heapMb).toHaveLength(6);
    // 40,000 small objects a visit: a few MB.
    expect(growthPerLoop(run.heapMb)).toBeGreaterThan(1);
  });

  it('sees no growth in the clean app', async () => {
    const run = await memoryRun('clean');
    expect(run.notLooped).toBeUndefined();
    expect(run.heapMb).toHaveLength(6);
    expect(Math.abs(growthPerLoop(run.heapMb))).toBeLessThan(0.1);
  });

  it('stops when the app loads whole pages', async () => {
    const run = await memoryRun('pageLoads');
    expect(run.failure).toBeUndefined();
    expect(run.notLooped).toMatch(/^loop 2 loaded a whole new page/);
    expect(run.heapMb).toHaveLength(1);
  });

  it('stops when no link leads back to the start page', async () => {
    const run = await memoryRun('noWayHome');
    expect(run.failure).toBeUndefined();
    expect(run.notLooped).toBe('no link on /item leads back to /, where the flow starts');
    expect(run.heapMb).toEqual([]);
  });

  it('runs after the diagnostic runs, in alternating order, in a full comparison', async () => {
    const result = await runComparison({
      browser,
      flows: [flow],
      sides: { base: { url: urls.get('clean') ?? '' }, pr: { url: urls.get('leak') ?? '' } },
      pairs: 2,
      diagnosticRuns: 0,
      settle: { quietMs: 50, extraMs: 0 },
      memory: { flow, runs: 2, loops: 4 },
    });
    const memory = result.memory;
    expect(memory?.stopped).toBeUndefined();
    expect(memory?.runs.map((run) => [run.side, run.pair, run.heapMb.length])).toEqual([
      ['base', 0, 4],
      ['pr', 0, 4],
      ['pr', 1, 4],
      ['base', 1, 4],
    ]);
    // They follow the other runs: 2 warm-ups and 4 timing runs.
    expect(memory?.runs.map((run) => run.sequence)).toEqual([6, 7, 8, 9]);
  });

  it('leaves the memory check out of quick mode', async () => {
    const result = await runComparison({
      browser,
      flows: [flow],
      sides: { base: { url: urls.get('clean') ?? '' }, pr: { url: urls.get('clean') ?? '' } },
      pairs: 1,
      mode: 'quick',
      settle: { quietMs: 50, extraMs: 0 },
      memory: { flow },
    });
    expect(result.memory).toBeUndefined();
  });
});
