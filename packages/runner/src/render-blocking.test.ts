/**
 * D2.6 in a real browser: the network recorder's page script reports which files held up
 * the first paint, and only those count as render-blocking bytes.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { NetworkRecorder } from '@pairrun/probes';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';

const STYLE = `body { color: #123; }\n/* ${'x'.repeat(60_000)} */`;
const SCRIPT = `window.loaded = true;\n// ${'y'.repeat(20_000)}`;

const PAGE = `<!doctype html>
<html><head>
<title>Blocking</title>
<link rel="stylesheet" href="/blocking.css">
<link rel="stylesheet" href="/print.css" media="print">
<script src="/head.js"></script>
<script src="/later.js" async></script>
</head><body><p>Hello</p></body></html>`;

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/') {
      response.setHeader('content-type', 'text/html');
      response.end(PAGE);
    } else if (path.endsWith('.css')) {
      response.setHeader('content-type', 'text/css');
      response.end(STYLE);
    } else if (path.endsWith('.js')) {
      response.setHeader('content-type', 'text/javascript');
      response.end(SCRIPT);
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
  url = await new Promise<string>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
});

afterAll(() => {
  server.close();
});

describe('render-blocking files (D2.6), in a real browser', () => {
  it('counts the head stylesheet and classic script, not the print style or async script', async () => {
    const { browser } = await launchBrowser({ handleSignals: false });
    try {
      const context = await browser.newContext();
      const network = new NetworkRecorder(url);
      await network.attach(context);
      const page = await context.newPage();
      network.startStep('open');
      await page.goto(`${url}/`);
      await page.waitForLoadState('networkidle');
      // The observer reports on its own schedule: give it a moment, as a flow's settle does.
      await network.settle({ quietMs: 300, extraMs: 200 });
      network.endStep();
      const { steps } = await network.result();
      await context.close();
      const blocking = Object.fromEntries(
        (steps.find((s) => s.step === 'open')?.requests ?? []).map((r) => [r.key, r.blockingBytes]),
      );
      expect(blocking).toEqual({
        'GET /': undefined,
        'GET /blocking.css': STYLE.length,
        'GET /print.css': undefined,
        'GET /head.js': SCRIPT.length,
        'GET /later.js': undefined,
      });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
