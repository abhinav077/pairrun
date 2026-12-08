import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Flow } from './flow-api.js';

// The flow waits far longer than the test may take, so only Ctrl-C can end it.
const slowFlow: Flow = {
  name: 'slow',
  file: 'slow.spec.ts',
  use: {},
  body: async ({ page }) => {
    await page.goto('/');
    await page.waitForTimeout(60_000);
  },
};

vi.mock('./load-flows.js', () => ({ loadFlows: () => Promise.resolve([slowFlow]) }));

const { compareUrls } = await import('./compare.js');

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><title>ok</title><h1>ok</h1>');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => {
  server.close();
});

describe('compareUrls and Ctrl-C', () => {
  it('stops at once when the signal is aborted, without waiting for the run', async () => {
    const stop = new AbortController();
    setTimeout(() => {
      stop.abort();
    }, 1_000);
    const started = Date.now();
    await expect(
      compareUrls({
        baseUrl: url,
        prUrl: url,
        flowFile: 'slow.spec.ts',
        pairs: 2,
        signal: stop.signal,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);

  it('does nothing when the signal is already aborted', async () => {
    const stop = new AbortController();
    stop.abort();
    await expect(
      compareUrls({ baseUrl: url, prUrl: url, flowFile: 'x', pairs: 2, signal: stop.signal }),
    ).rejects.toThrow(/aborted/i);
  });
});
