/**
 * The network and error recorder against a real browser: two tiny apps, one
 * clean and one with a duplicate request, errors of every kind, a new
 * third-party script and a request that starts only after the step's last
 * line has returned.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ErrorCount, RequestCount, StepNetwork } from '@pairrun/probes';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';
import { runStep, type Flow } from './flow-api.js';
import { runComparison, type ComparisonResult, type Side } from './run-loop.js';

const page = (planted: boolean): string => `<!doctype html><title>Tiny shop</title>
<h1>Tiny shop</h1><button id="more">More</button><p id="done"></p>
<script>
  fetch('/api/cart');
  ${
    planted
      ? `fetch('/api/cart');
  console.error('Could not save order 81234');
  setTimeout(() => { throw new TypeError('analytics is undefined'); }, 0);
  Promise.reject(new Error('payment declined'));
  fetch('/api/missing');`
      : ''
  }
  // The request starts 150 ms after the click: only the settle wait keeps it in its step.
  document.getElementById('more').onclick = () => {
    document.getElementById('done').textContent = 'clicked';
    setTimeout(() => fetch('/api/late'), 150);
  };
</script>
${planted ? '<script src="http://cdn.widget.example/widget.js"></script>' : ''}`;

function app(planted: boolean): Server {
  return createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end(page(planted));
    } else if (request.url === '/api/cart') {
      response.setHeader('content-type', 'application/json');
      response.setHeader('cache-control', 'no-store');
      response.end('{"items":0}');
    } else if (request.url === '/api/late') {
      response.setHeader('content-type', 'text/plain');
      response.end('x'.repeat(2000));
    } else if (request.url === '/favicon.ico') {
      response.statusCode = 204;
      response.end();
    } else {
      response.statusCode = 404;
      response.end('not found');
    }
  });
}

const flow: Flow = {
  name: 'shop',
  file: 'shop.spec.ts',
  use: {},
  body: async ({ page: tab }) => {
    await runStep('open shop', async () => {
      await tab.goto('/');
      await tab.getByRole('heading', { name: 'Tiny shop' }).waitFor();
    });
    await runStep('load more', async () => {
      await tab.getByRole('button', { name: 'More' }).click();
      await tab.getByText('clicked').waitFor();
    });
  },
};

let servers: Server[] = [];
let result: ComparisonResult;

beforeAll(async () => {
  servers = [app(false), app(true)];
  const urls = await Promise.all(
    servers.map(
      (server) =>
        new Promise<string>((done) => {
          server.listen(0, '127.0.0.1', () => {
            done(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
          });
        }),
    ),
  );
  const { browser } = await launchBrowser({});
  try {
    result = await runComparison({
      browser,
      flows: [flow],
      sides: { base: { url: urls[0] ?? '' }, pr: { url: urls[1] ?? '' } },
      pairs: 1,
      mode: 'quick',
    });
  } finally {
    await browser.close();
  }
}, 60_000);

afterAll(() => {
  for (const server of servers) server.close();
});

/** One step of a side's timing run, without the favicon (only full Chrome asks for it). */
function stepOf(side: Side, name: string): StepNetwork {
  const run = result.runs.find((r) => r.kind === 'timing' && r.side === side);
  const found = run?.metrics?.steps?.find((s) => s.step === name);
  if (found === undefined)
    throw new Error(`no step "${name}" on ${side}: ${run?.failure?.message ?? ''}`);
  return { ...found, requests: found.requests.filter((r) => r.key !== 'GET /favicon.ico') };
}

const request = (step: StepNetwork, key: string): RequestCount | undefined =>
  step.requests.find((r) => r.key === key);

describe('the recorder in a real browser', () => {
  it('counts each request in the step it was made in, with its size and headers', () => {
    const open = stepOf('base', 'open shop');
    expect(open.requests.map((r) => r.key)).toEqual(['GET /', 'GET /api/cart']);
    expect(request(open, 'GET /api/cart')).toEqual({
      key: 'GET /api/cart',
      count: 1,
      same: 1,
      bytes: 11,
      api: true,
      cacheable: true,
      cacheControl: true,
    });
    expect(open.errors).toEqual([]);
    expect(open.unsettled).toBeUndefined();
  });

  it('keeps a request that starts after the step returned in that step (settle wait)', () => {
    for (const side of ['base', 'pr'] as const) {
      expect(stepOf(side, 'load more').requests).toEqual([
        {
          key: 'GET /api/late',
          count: 1,
          same: 1,
          bytes: 2000,
          api: true,
          cacheable: true,
          uncompressed: true,
        },
      ]);
    }
  });

  it('sees the duplicate request and the new third-party domain', () => {
    const open = stepOf('pr', 'open shop');
    expect(request(open, 'GET /api/cart')).toMatchObject({ count: 2, same: 2 });
    expect(request(open, 'GET cdn.widget.example/widget.js')).toMatchObject({
      count: 1,
      host: 'cdn.widget.example',
    });
  });

  it('records each kind of error once, and tells a rejection from an exception', () => {
    const errors: readonly ErrorCount[] = stepOf('pr', 'open shop').errors;
    expect(errors).toEqual([
      { kind: 'console', message: 'Could not save order N', count: 1 },
      { kind: 'exception', message: 'TypeError: analytics is undefined', count: 1 },
      { kind: 'http', message: '404 GET /api/missing', count: 1 },
      { kind: 'rejection', message: 'payment declined', count: 1 },
    ]);
    expect(stepOf('pr', 'load more').errors).toEqual([]);
  });
});
