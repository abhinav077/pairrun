/**
 * A flow written like an ordinary Playwright test file (specs B1c–B1e, D2b), run
 * by the real run loop in a real browser: test.use options reach the page, a
 * beforeEach hook and a custom fixture run, the request fixture talks to the
 * app, and two steps started together share one joint step.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { APIRequestContext, Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';
import { createTestFunction, finishFlows, type Flow, type FlowTarget } from './flow-api.js';
import { runComparison, type ComparisonResult } from './run-loop.js';

const html = `<!doctype html><title>Tiny shop</title>
<h1 data-qa="title">Tiny shop</h1><p id="facts"></p>
<button id="a">A</button><button id="b">B</button>
<script>
  document.getElementById('facts').textContent = innerWidth + ' ' + navigator.language;
  document.getElementById('a').onclick = () => fetch('/api/a');
  document.getElementById('b').onclick = () => fetch('/api/b');
</script>`;

function app(): Server {
  return createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('content-type', 'text/html');
      response.end(html);
    } else if (request.url?.startsWith('/api/')) {
      response.setHeader('content-type', 'application/json');
      response.setHeader('cache-control', 'no-store');
      response.end('{"ok":true}');
    } else {
      response.statusCode = 404;
      response.end();
    }
  });
}

let server: Server;
let result: ComparisonResult;
const seen: string[] = [];

function declare(): Flow[] {
  const target: FlowTarget = { file: '/app/shop.spec.ts', flows: [], problems: [], notes: [] };
  let loading: FlowTarget | undefined = target;
  const base = createTestFunction(() => loading);
  const test = base.extend({
    shop: async ({ page }: { page: Page }, use: (value: unknown) => Promise<void>) => {
      await use({ title: () => page.getByTestId('title').textContent() });
      seen.push('shop torn down');
    },
  });
  test.use({ viewport: { width: 390, height: 800 }, locale: 'de-DE', testIdAttribute: 'data-qa' });
  test.beforeEach(async ({ page }: { page: Page }) => {
    await page.goto('/');
  });
  test('buy', async ({
    page,
    shop,
    request,
  }: {
    page: Page;
    shop: { title: () => Promise<string | null> };
    request: APIRequestContext;
  }) => {
    seen.push((await shop.title()) ?? '', (await page.locator('#facts').textContent()) ?? '');
    seen.push(String((await request.get('/api/from-test')).status()));
    // dispatchEvent, not click: two clicks at once share one mouse, and one can miss.
    await Promise.all([
      test.step('a', async () => {
        await page.locator('#a').dispatchEvent('click');
      }),
      test.step('b', async () => {
        await page.locator('#b').dispatchEvent('click');
      }),
    ]);
  });
  loading = undefined;
  const flows = finishFlows(target);
  if ((target.problems ?? []).length > 0) throw new Error(JSON.stringify(target.problems));
  return flows;
}

beforeAll(async () => {
  server = app();
  const url = await new Promise<string>((done) => {
    server.listen(0, '127.0.0.1', () => {
      done(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
  const { browser } = await launchBrowser({});
  try {
    result = await runComparison({
      browser,
      flows: declare(),
      sides: { base: { url }, pr: { url } },
      pairs: 1,
      mode: 'quick',
    });
  } finally {
    await browser.close();
  }
}, 60_000);

afterAll(() => {
  server.close();
});

describe('a real test file as a flow, in a real browser', () => {
  it('runs with its options, hook, fixtures and request', () => {
    const failures = result.runs.flatMap((r) => (r.failure === undefined ? [] : [r.failure]));
    expect(failures).toEqual([]);
    // Every run: the custom fixture read the title through getByTestId on data-qa; the page
    // saw the viewport and locale; request reached the app; the fixture was torn down.
    expect(seen.slice(0, 4)).toEqual(['Tiny shop', '390 de-DE', '200', 'shop torn down']);
  });

  it('files the two steps started together under one joint step, without the API call', () => {
    const run = result.runs.find((r) => r.kind === 'timing' && r.side === 'base');
    const steps = run?.metrics?.steps ?? [];
    const joint = steps.find((s) => s.step === 'a + b');
    expect(joint?.requests.map((r) => r.key).sort()).toEqual(['GET /api/a', 'GET /api/b']);
    const everything = steps.flatMap((s) => s.requests.map((r) => r.key));
    expect(everything).not.toContain('GET /api/from-test');
    expect(run?.steps.map((s) => s.name).sort()).toEqual(['a', 'b']);
  });
});
