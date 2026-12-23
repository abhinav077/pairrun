import { describe, expect, it } from 'vitest';

import {
  harDocument,
  isSecretName,
  BLOCKING_BINDING,
  NetworkRecorder,
  normalizeMessage,
  normalizeUrl,
  pageScript,
  REJECTION_BINDING,
  REPORT_BINDING,
  requestKey,
  RunCollector,
  scrubHeaders,
  scrubUrl,
  type CollectableContext,
  type RecordableRequest,
  type RecordableResponse,
} from './index.js';
import { isSecretSegment, scrubPath } from './url-secrets.js';

describe('normalizeUrl', () => {
  it('replaces numeric, UUID and long-hex path segments with :id', () => {
    expect(normalizeUrl('https://shop.test/api/orders/123')).toBe('shop.test/api/orders/:id');
    expect(normalizeUrl('https://shop.test/u/0f8fad5b-d9cb-469f-a165-70867728950e/x')).toBe(
      'shop.test/u/:id/x',
    );
    expect(normalizeUrl('https://shop.test/p/507f1f77bcf86cd799439011')).toBe('shop.test/p/:id');
  });

  it('keeps words and short hex-looking words', () => {
    expect(normalizeUrl('https://shop.test/api/cafe/beef')).toBe('shop.test/api/cafe/beef');
  });

  it('keeps sorted query names and drops their values', () => {
    expect(normalizeUrl('https://shop.test/s?q=shoes&page=2&q=red')).toBe('shop.test/s?page&q');
  });

  it("drops the app's own origin so two hosts give the same key", () => {
    const a = requestKey('get', 'http://localhost:3001/api/x/5', 'http://localhost:3001');
    const b = requestKey('GET', 'http://localhost:3002/api/x/9', 'http://localhost:3002');
    expect(a).toBe('GET /api/x/:id');
    expect(b).toBe(a);
    expect(requestKey('GET', 'https://cdn.test/a.js', 'http://localhost:3001')).toBe(
      'GET cdn.test/a.js',
    );
  });

  it('replaces build hashes in file names, so two builds of the same code match', () => {
    const key = (path: string): string => normalizeUrl(`http://app.test${path}`, 'http://app.test');
    // Two builds of the same code (Next.js with Turbopack), in two folders.
    expect(key('/_next/static/chunks/1vcak2kmjbct0.js')).toBe('/_next/static/chunks/:hash.js');
    expect(key('/_next/static/chunks/285k5pe9welk1.js')).toBe('/_next/static/chunks/:hash.js');
    expect(key('/_next/static/chunks/00-djd4mh0jgh.js')).toBe('/_next/static/chunks/:hash.js');
    // In the chunk folder even a name without a digit is a hash.
    expect(key('/_next/static/chunks/abcdefghijklm.js')).toBe('/_next/static/chunks/:hash.js');
    // Turbopack names can hold `.` and `~` (found in the M13 replay of umami, Next.js 16).
    expect(key('/_next/static/chunks/0diix~9.qmbns.js')).toBe('/_next/static/chunks/:hash.js');
    expect(key('/_next/static/chunks/0c.nh.vd9vd.b.js')).toBe('/_next/static/chunks/:hash.js');
    expect(key('/_next/static/chunks/0vwfhvspeag7..css')).toBe('/_next/static/chunks/:hash.css');
    expect(key('/_next/static/chunks/turbopack-13onn346x1t_..js')).toBe(
      '/_next/static/chunks/:hash.js',
    );
    expect(key('/_next/static/chunks/0c.nh.vd9vd.b.js.map')).toBe(
      '/_next/static/chunks/:hash.js.map',
    );
    expect(key('/_next/static/idy1PIyO_OvebnhH4TjyX/_buildManifest.js')).toBe(
      '/_next/static/:hash/_buildManifest.js',
    );
    // Other bundlers: a hash after a name.
    expect(key('/assets/index-BX2s3k9q.js')).toBe('/assets/:hash.js');
    expect(key('/static/css/main.2c79e2a6.css')).toBe('/static/css/main.:hash.css');
    expect(key('/fonts/inter.a5b6c7d8e9.woff2')).toBe('/fonts/inter.:hash.woff2');
    // Rollup and Vite: 8 characters, often without a digit (found in the M13 replay of actual).
    expect(key('/static/js/AutomaticSyncSettings.BIJDcSPN.chunk.js')).toBe(
      '/static/js/AutomaticSyncSettings.:hash.chunk.js',
    );
    expect(key('/assets/index-BIJDcSPN.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-qWERtyUi.css')).toBe('/assets/:hash.css');
    // Uploads with a long random name that happens to have no digit (M37, a Bagisto shop).
    expect(key('/cache/medium/product/3/YuBHFXVcZQjkOIWgZEFUKfiJSAZqsqIYETpXrKsd.webp')).toBe(
      '/cache/medium/product/:id/:hash.webp',
    );
    // Long names people can read stay.
    for (const name of [
      'getHTMLElementByXPathExpression',
      'AutomaticSyncSettingsProviderWithRetry',
      'doNotShowItToMeAgainOrIfPossible',
      'internationalizationconfiguration',
    ]) {
      expect(key(`/assets/${name}.js`)).toBe(`/assets/${name}.js`);
    }
    // Vite hashes holding `-` or `_` (found in the M13 replay of excalidraw).
    expect(key('/assets/index-DlIy-nGY.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-_VvfBPZD.css')).toBe('/assets/:hash.css');
    expect(key('/assets/index-Cs__IbjT.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-B-BNHlGa.js')).toBe('/assets/:hash.js');
    expect(key('/assets/mermaid-to-excalidraw-D-aVQaad.js')).toBe('/assets/:hash.js');
    expect(key('/assets/bundler-helpers-CEDABylm.js')).toBe('/assets/:hash.js');
    // Hashes that only look like camelCase words, and an all-capitals one.
    expect(key('/assets/index-BcWvOjIx.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-BpsfRxuj.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-jdYiPokc.js')).toBe('/assets/:hash.js');
    expect(key('/assets/index-DVBXYQYQ.js')).toBe('/assets/:hash.js');
  });

  it('keeps TitleCase and camelCase words of 8 letters', () => {
    const key = (path: string): string => normalizeUrl(`http://app.test${path}`, 'http://app.test');
    expect(key('/assets/PageView.js')).toBe('/assets/PageView.js');
    expect(key('/assets/useState.js')).toBe('/assets/useState.js');
    expect(key('/assets/Settings.css')).toBe('/assets/Settings.css');
    expect(key('/assets/settings-PageView.js')).toBe('/assets/settings-PageView.js');
    expect(key('/assets/vendor-ReactDom.js')).toBe('/assets/vendor-ReactDom.js');
    expect(key('/fonts/Assistant-SemiBold.woff2')).toBe('/fonts/Assistant-SemiBold.woff2');
  });

  it('keeps readable names, even with numbers in them', () => {
    const key = (path: string): string => normalizeUrl(`http://app.test${path}`, 'http://app.test');
    expect(key('/images/products/wool-camp-blanket-original.png')).toBe(
      '/images/products/wool-camp-blanket-original.png',
    );
    expect(key('/products/iphone-15-pro')).toBe('/products/iphone-15-pro');
    expect(key('/images/hero.png')).toBe('/images/hero.png');
    expect(key('/docs/chapter_12_appendix.html')).toBe('/docs/chapter_12_appendix.html');
    expect(key('/api/v2/orders')).toBe('/api/v2/orders');
    // Outside a chunk folder, a word-like name stays.
    expect(key('/static/js/components.js')).toBe('/static/js/components.js');
  });

  it('leaves unparsable URLs alone', () => {
    expect(normalizeUrl('not a url')).toBe('not a url');
  });
});

/**
 * A stand-in for Playwright's browser context: it keeps the listeners and
 * bindings, and the tests fire the events themselves.
 */
function fakeContext(): {
  context: CollectableContext;
  bindings: Map<string, (source: unknown, arg: unknown) => unknown>;
  scripts: string[];
  emit: (event: string, payload: unknown) => void;
} {
  const listeners = new Map<string, ((payload: never) => void)[]>();
  const bindings = new Map<string, (source: unknown, arg: unknown) => unknown>();
  const scripts: string[] = [];
  const context = {
    exposeBinding: (name: string, callback: (source: unknown, arg: unknown) => unknown) => {
      bindings.set(name, callback);
      return Promise.resolve();
    },
    addInitScript: ({ content }: { content: string }) => {
      scripts.push(content);
      return Promise.resolve();
    },
    on: (event: string, listener: (payload: never) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
  } as CollectableContext;
  const emit = (event: string, payload: unknown): void => {
    for (const listener of listeners.get(event) ?? []) listener(payload as never);
  };
  return { context, bindings, scripts, emit };
}

interface FakeRequestOptions {
  method?: string;
  body?: string;
  status?: number;
  headers?: Record<string, string>;
  bytes?: number;
  failure?: string;
  requestHeaders?: Record<string, string>;
  /** `document`, `fetch`, `script`… */
  type?: string;
}

/** Fires a whole request: started, answered, and finished or failed. */
function request(
  emit: (event: string, payload: unknown) => void,
  url: string,
  options: FakeRequestOptions = {},
): RecordableRequest {
  const req: RecordableRequest = {
    method: () => options.method ?? 'GET',
    url: () => url,
    postData: () => options.body ?? null,
    ...(options.type === undefined ? {} : { resourceType: () => options.type ?? '' }),
    headers: () => options.requestHeaders ?? {},
    failure: () => (options.failure === undefined ? null : { errorText: options.failure }),
    sizes: () => Promise.resolve({ responseBodySize: options.bytes ?? 0 }),
  };
  emit('request', req);
  if (options.failure !== undefined) {
    emit('requestfailed', req);
    return req;
  }
  const response: RecordableResponse = {
    status: () => options.status ?? 200,
    statusText: () => 'OK',
    headers: () => options.headers ?? {},
    request: () => req,
  };
  emit('response', response);
  emit('requestfinished', req);
  return req;
}

const APP = 'http://localhost:3001';
const NO_WAIT = { quietMs: 0, extraMs: 0 };

async function recorder(options: { har?: boolean } = {}): Promise<{
  network: NetworkRecorder;
  emit: (event: string, payload: unknown) => void;
  bindings: Map<string, (source: unknown, arg: unknown) => unknown>;
}> {
  const { context, emit, bindings } = fakeContext();
  const network = new NetworkRecorder(APP, options);
  await network.attach(context);
  return { network, emit, bindings };
}

describe('RunCollector', () => {
  it('takes the last LCP of the first page load and sums CLS over loads', async () => {
    const c = new RunCollector(APP);
    const r = (name: string, value: number, timeOrigin: number): void => {
      c.record({ name, value, timeOrigin, url: `${APP}/` });
    };
    r('LCP', 100, 1000);
    r('LCP', 250, 1000); // a later, larger candidate replaces the first
    r('CLS', 0.05, 1000);
    r('FCP', 90, 1000);
    r('LCP', 999, 2000); // second page load: not the flow's first LCP
    r('CLS', 0.01, 2000);
    const m = await c.metrics();
    expect(m.lcp).toBe(250);
    expect(m.fcp).toBe(90);
    expect(m.cls).toBeCloseTo(0.06, 10);
    expect(m.ttfb).toBeUndefined();
  });

  it('reports CLS 0 and no LCP when nothing was reported', async () => {
    const m = await new RunCollector('http://x').metrics();
    expect(m).toEqual({ cls: 0, requests: 0, steps: [{ step: '', requests: [], errors: [] }] });
  });

  it('notes the step in which the first page load started (F5)', async () => {
    const c = new RunCollector(APP);
    const r = (name: string, value: number, timeOrigin: number): void => {
      c.record({ name, value, timeOrigin, url: `${APP}/` });
    };
    expect((await c.metrics()).loadStep).toBeUndefined();
    c.network.startStep('open shop');
    r('TTFB', 20, 1000);
    c.network.endStep();
    r('LCP', 250, 1000); // the load's later reports don't move it
    c.network.startStep('open product');
    r('TTFB', 30, 2000); // a second load: not the one LCP is from
    c.network.endStep();
    expect(await c.metrics()).toMatchObject({ lcp: 250, ttfb: 20, loadStep: 'open shop' });
  });

  it('takes no LCP from a later step of the same page (M13, memos #6528)', async () => {
    const run = async (steps: readonly string[]): Promise<number | undefined> => {
      const c = new RunCollector(APP);
      for (const [index, step] of steps.entries()) {
        if (step !== '') c.network.startStep(step);
        c.record({ name: 'LCP', value: 500 * (index + 1), timeOrigin: 1000, url: `${APP}/` });
        if (step !== '') c.network.endStep();
      }
      return (await c.metrics()).lcp;
    };
    // A script scrolls in the second step, and something larger comes into view.
    expect(await run(['open', 'scroll'])).toBe(500);
    // Between the steps the page may still be painting what it loaded.
    expect(await run(['open', '', 'scroll'])).toBe(1000);
    // Loaded outside any step: nothing says when loading ended.
    expect(await run(['', 'scroll'])).toBe(1000);
    expect(await run([''])).toBe(500);
  });

  it('notes the first load by its start time, not by which report came first', async () => {
    const { context, bindings } = fakeContext();
    const c = new RunCollector(APP);
    await c.attach(context);
    const report = bindings.get(REPORT_BINDING);
    // A later page's report overtakes the first page's; the first page started outside any step.
    c.network.startStep('second page');
    report?.({}, { name: 'TTFB', value: 30, timeOrigin: 2000, url: `${APP}/b` });
    c.network.endStep();
    report?.({}, { name: 'TTFB', value: 20, timeOrigin: 1000, url: `${APP}/` });
    expect(await c.metrics()).toMatchObject({ ttfb: 20, loadStep: '' });
  });

  it('wires a context: binding, init script and request events', async () => {
    const { context, bindings, scripts, emit } = fakeContext();
    const c = new RunCollector(APP);
    await c.attach(context);

    const report = bindings.get(REPORT_BINDING);
    report?.({}, { name: 'LCP', value: 300, timeOrigin: 1, url: `${APP}/` });
    report?.({}, { name: 'LCP', value: 'bad' }); // ignored
    request(emit, `${APP}/hero.png`, { bytes: 1500 });

    expect(scripts.join('\n')).toContain('webVitals.onLCP');
    expect(await c.metrics()).toMatchObject({
      lcp: 300,
      requests: 1,
      steps: [{ step: '', requests: [{ key: 'GET /hero.png', count: 1, same: 1, bytes: 1500 }] }],
    });
  });
});

describe('NetworkRecorder', () => {
  it('files each request under the step it started in, in step order', async () => {
    const { network, emit } = await recorder();
    request(emit, `${APP}/favicon.ico`);
    network.startStep('open shop');
    request(emit, `${APP}/`);
    request(emit, `${APP}/api/cart`);
    network.endStep();
    network.startStep('open product');
    request(emit, `${APP}/products/12`);
    network.endStep();

    const { requests, steps } = await network.result();
    expect(requests).toBe(4);
    expect(steps.map((s) => [s.step, s.requests.map((r) => r.key)])).toEqual([
      ['', ['GET /favicon.ico']],
      ['open shop', ['GET /', 'GET /api/cart']],
      ['open product', ['GET /products/:id']],
    ]);
  });

  it('adds up the styles and scripts that blocked the first paint, per key (D2.6)', async () => {
    const { network, emit, bindings } = await recorder();
    const report = (url: string) => bindings.get(BLOCKING_BINDING)?.(undefined, url);
    network.startStep('home');
    const css = { 'content-type': 'text/css; charset=utf-8' };
    request(emit, `${APP}/_next/static/chunks/a1b2c3d4e5f6.css`, { headers: css, bytes: 60_000 });
    request(emit, `${APP}/_next/static/chunks/f6e5d4c3b2a1.css`, { headers: css, bytes: 40_000 });
    request(emit, `${APP}/app.js`, { bytes: 9_000 }); // no type: by its address
    request(emit, `${APP}/late.css`, { headers: css, bytes: 5_000 }); // never reported
    request(emit, `${APP}/font.woff2`, {
      headers: { 'content-type': 'font/woff2' },
      bytes: 30_000,
    });
    report(`${APP}/_next/static/chunks/a1b2c3d4e5f6.css`);
    report(`${APP}/_next/static/chunks/f6e5d4c3b2a1.css`);
    report(`${APP}/app.js`);
    report(`${APP}/font.woff2`); // blocking, but not a style or script
    report(`${APP}/never-requested.css`);
    network.endStep();
    // A second page load fetches the same style again, without waiting for it.
    network.startStep('next');
    request(emit, `${APP}/_next/static/chunks/a1b2c3d4e5f6.css`, { headers: css, bytes: 60_000 });
    network.endStep();

    const { steps } = await network.result();
    const blocking = (step: string) =>
      Object.fromEntries(
        (steps.find((s) => s.step === step)?.requests ?? []).map((r) => [r.key, r.blockingBytes]),
      );
    expect(blocking('home')).toEqual({
      'GET /_next/static/chunks/:hash.css': 100_000,
      'GET /app.js': 9_000,
      'GET /late.css': undefined,
      'GET /font.woff2': undefined,
    });
    expect(blocking('next')).toEqual({ 'GET /_next/static/chunks/:hash.css': undefined });
  });

  it('leaves out the empty first step of steps started together (D2b)', async () => {
    const { network, emit } = await recorder();
    network.startStep('promo');
    network.startStep('promo + settings');
    request(emit, `${APP}/api/promo`);
    network.endStep();
    network.startStep('quiet');
    network.endStep();
    const { steps } = await network.result();
    expect(steps.map((s) => [s.step, s.requests.length])).toEqual([
      ['promo + settings', 1],
      ['quiet', 0], // an empty step of its own stays: the other side may make requests there
    ]);
  });

  it('says which step is in progress', async () => {
    const { network } = await recorder();
    expect(network.currentStep).toBe('');
    network.startStep('open shop');
    expect(network.currentStep).toBe('open shop');
    network.endStep();
    expect(network.currentStep).toBe('');
  });

  it("lists when the app's own page and API requests ran, for the database probe (F1)", async () => {
    const { network, emit } = await recorder();
    const before = Date.now();
    request(emit, `${APP}/products/12`, { type: 'document' });
    request(emit, `${APP}/app.js`, { type: 'script' });
    request(emit, `${APP}/api/cart`, { type: 'fetch' });
    request(emit, `${APP}/api/orders/7`, { type: 'xhr', method: 'POST' });
    request(emit, 'https://api.other.test/track', { type: 'fetch' });
    request(emit, `${APP}/untyped`);
    // Still running: no end yet.
    emit('request', {
      method: () => 'GET',
      url: () => `${APP}/api/slow`,
      resourceType: () => 'fetch',
    });
    const after = Date.now();

    const windows = network.requestWindows();
    expect(windows.map((w) => w.key)).toEqual([
      'GET /products/:id',
      'GET /api/cart',
      'POST /api/orders/:id',
      'GET /api/slow',
    ]);
    for (const w of windows.slice(0, 3)) {
      expect(w.started).toBeGreaterThanOrEqual(before);
      expect(w.ended).toBeGreaterThanOrEqual(w.started);
      expect(w.ended).toBeLessThanOrEqual(after);
    }
    expect(windows[3]).toEqual({ key: 'GET /api/slow', started: windows[3]?.started });
    // Nothing else about the run changed.
    expect((await network.result()).requests).toBe(7);
  });

  it('leaves out the outside-steps entry when nothing happened there', async () => {
    const { network, emit } = await recorder();
    network.startStep('load');
    request(emit, `${APP}/`);
    network.endStep();
    expect((await network.result()).steps.map((s) => s.step)).toEqual(['load']);
  });

  it('tells the very same request repeated from requests that only share a key (D2.2)', async () => {
    const { network, emit } = await recorder();
    request(emit, `${APP}/api/cart`);
    request(emit, `${APP}/api/cart`);
    request(emit, `${APP}/api/products/1`);
    request(emit, `${APP}/api/products/2`);
    request(emit, `${APP}/api/products/3`);
    request(emit, `${APP}/api/search?q=a`, { method: 'POST', body: '{"page":1}' });
    request(emit, `${APP}/api/search?q=a`, { method: 'POST', body: '{"page":2}' });

    const [step] = (await network.result()).steps;
    expect(step?.requests.map((r) => [r.key, r.count, r.same])).toEqual([
      ['GET /api/cart', 2, 2],
      ['GET /api/products/:id', 3, 1],
      ['POST /api/search?q', 2, 1],
    ]);
  });

  it('sums sizes and notes compression, caching and other hosts (D2.4, D2.5)', async () => {
    const { network, emit } = await recorder();
    const text = { 'content-type': 'text/html; charset=utf-8' };
    request(emit, `${APP}/big`, { headers: text, bytes: 5000 });
    request(emit, `${APP}/small`, { headers: text, bytes: 500 });
    request(emit, `${APP}/zipped`, { headers: { ...text, 'content-encoding': 'br' }, bytes: 5000 });
    request(emit, `${APP}/photo.png`, { headers: { 'content-type': 'image/png' }, bytes: 90_000 });
    request(emit, `${APP}/cached.css`, {
      headers: { 'cache-control': 'max-age=60', etag: '"a"' },
    });
    request(emit, 'https://cdn.example.com/widget.js');
    request(emit, 'data:text/plain,hello'); // never leaves the browser

    const { requests, steps } = await network.result();
    expect(requests).toBe(6);
    const byKey = new Map(steps[0]?.requests.map((r) => [r.key, r]));
    expect(byKey.get('GET /big')).toEqual({
      key: 'GET /big',
      count: 1,
      same: 1,
      bytes: 5000,
      cacheable: true,
      uncompressed: true,
    });
    expect(byKey.get('GET /small')?.uncompressed).toBeUndefined();
    expect(byKey.get('GET /zipped')?.uncompressed).toBeUndefined();
    expect(byKey.get('GET /photo.png')?.uncompressed).toBeUndefined();
    expect(byKey.get('GET /cached.css')).toMatchObject({
      cacheable: true,
      cacheControl: true,
      etag: true,
    });
    expect(byKey.get('GET cdn.example.com/widget.js')?.host).toBe('cdn.example.com');
  });

  it('records errors of every kind, normalised and counted (D2.7)', async () => {
    const { network, emit, bindings } = await recorder();
    network.startStep('open product');
    emit('console', { type: () => 'log', text: () => 'hello' });
    emit('console', {
      type: () => 'error',
      text: () =>
        `Could not save order 81234\n    at save (${APP}/_next/static/chunks/a1b2c3d4e5.js:1:2)`,
    });
    emit('console', { type: () => 'error', text: () => 'Could not save order 99999' });
    emit('console', {
      type: () => 'error',
      text: () => 'Failed to load resource: the server responded with a status of 404 (Not Found)',
    });
    emit('weberror', {
      error: () => ({
        name: 'TypeError',
        message: "Cannot read properties of undefined (reading 'track')",
      }),
    });
    emit('weberror', { error: () => ({ name: 'Error', message: 'payment declined' }) });
    void bindings.get(REJECTION_BINDING)?.({}, 'payment declined');
    // The browser reads a string reason with a colon as an error named "Payment".
    emit('weberror', { error: () => ({ name: 'Payment', message: 'card refused' }) });
    void bindings.get(REJECTION_BINDING)?.({}, 'Payment: card refused');
    // Not a match for the TypeError above, though its text contains the word.
    void bindings.get(REJECTION_BINDING)?.({}, 'undefined');
    request(emit, `${APP}/api/orders/7`, { status: 404 });
    request(emit, `${APP}/api/slow`, { failure: 'net::ERR_CONNECTION_REFUSED' });
    // Not errors: a request cut off by leaving the page, and another site that pairrun blocks.
    request(emit, `${APP}/api/prefetch`, { failure: 'net::ERR_ABORTED' });
    request(emit, 'https://cdn.example.com/x.js', { failure: 'net::ERR_NAME_NOT_RESOLVED' });
    network.endStep();

    const [step] = (await network.result()).steps;
    expect(step?.errors).toEqual([
      { kind: 'console', message: 'Could not save order N', count: 2 },
      {
        kind: 'exception',
        message: "TypeError: Cannot read properties of undefined (reading 'track')",
        count: 1,
      },
      {
        kind: 'failed-request',
        message: 'GET /api/slow (net::ERR_CONNECTION_REFUSED)',
        count: 1,
      },
      { kind: 'http', message: '404 GET /api/orders/:id', count: 1 },
      { kind: 'rejection', message: 'Payment: card refused', count: 1 },
      { kind: 'rejection', message: 'payment declined', count: 1 },
    ]);
  });

  it('settles once every request has been answered and the quiet time has passed', async () => {
    const { network, emit } = await recorder();
    const req: RecordableRequest = { method: () => 'GET', url: () => `${APP}/api/slow` };
    emit('request', req);
    let settled = false;
    const wait = network.settle({ quietMs: 30, extraMs: 10 }).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((done) => setTimeout(done, 80));
    expect(settled).toBe(false); // still waiting for its response
    const answered = performance.now();
    // The response is enough: a body the page never reads may "finish" much later.
    emit('response', { status: () => 200, headers: () => ({}), request: () => req });
    expect(await wait).toBe(true);
    expect(performance.now() - answered).toBeGreaterThanOrEqual(38);
  });

  it('uses Content-Length for a body the browser never reported the size of', async () => {
    const { network, emit } = await recorder();
    const req: RecordableRequest = { method: () => 'GET', url: () => `${APP}/api/beacon` };
    emit('request', req);
    emit('response', {
      status: () => 200,
      headers: () => ({ 'content-length': '2048', 'content-type': 'text/plain' }),
      request: () => req,
    });
    expect((await network.result()).steps[0]?.requests).toEqual([
      {
        key: 'GET /api/beacon',
        count: 1,
        same: 1,
        bytes: 2048,
        cacheable: true,
        uncompressed: true,
      },
    ]);
  });

  it('gives up on a page that never goes quiet, and marks the step', async () => {
    const { network, emit } = await recorder();
    network.startStep('live prices');
    emit('request', { method: () => 'GET', url: () => `${APP}/api/stream` });
    expect(await network.settle({ quietMs: 10, extraMs: 0, timeoutMs: 40 })).toBe(false);
    network.endStep();
    // The stuck request doesn't hold up the next wait.
    expect(await network.settle(NO_WAIT)).toBe(true);
    expect((await network.result()).steps.find((s) => s.step === 'live prices')?.unsettled).toBe(
      true,
    );
  });

  it('keeps scrubbed entries for a network file only when asked (I6)', async () => {
    const plain = await recorder();
    request(plain.emit, `${APP}/`);
    expect(plain.network.harEntries()).toEqual([]);

    const { network, emit } = await recorder({ har: true });
    request(emit, `http://user:pw@localhost:3001/api/me?page=2&access_token=abc`, {
      requestHeaders: {
        cookie: 'sid=1',
        authorization: 'Bearer x',
        accept: '*/*',
        'x-api-key': 'k',
      },
      headers: { 'set-cookie': 'sid=2', 'content-type': 'application/json', 'x-session-id': 's' },
      bytes: 321,
    });
    await network.result();
    const [entry] = network.harEntries();
    expect(entry).toMatchObject({
      method: 'GET',
      url: 'http://localhost:3001/api/me?page=2',
      requestHeaders: [{ name: 'accept', value: '*/*' }],
      responseHeaders: [{ name: 'content-type', value: 'application/json' }],
      status: 200,
      mimeType: 'application/json',
      bodySize: 321,
    });
    const text = JSON.stringify(harDocument(network.harEntries()));
    for (const secret of ['sid=', 'Bearer', 'abc', 'pw@', '"k"'])
      expect(text).not.toContain(secret);
    expect(text).toContain('"version":"1.2"');
  });
});

describe('scrubbing (I6)', () => {
  it('removes cookies, auth headers and anything named like a secret', () => {
    expect(
      scrubHeaders({
        Cookie: 'a=1',
        'Set-Cookie': 'a=2',
        Authorization: 'Bearer x',
        'X-Auth-Token': 't',
        'x-csrf-token': 'c',
        'api-key': 'k',
        'X-Session': 's',
        'client-secret': 's',
        'Cache-Control': 'no-store',
        accept: 'text/html',
      }),
    ).toEqual([
      { name: 'accept', value: 'text/html' },
      { name: 'Cache-Control', value: 'no-store' },
    ]);
    expect(isSecretName('sessionId')).toBe(true);
    expect(isSecretName('keep-alive')).toBe(false);
  });

  it('removes secret query parameters and credentials from URLs', () => {
    expect(
      scrubUrl('https://u:p@shop.test/cb?code=1&id_token=x&apiKey=y&password=z&sig=s&page=2'),
    ).toBe('https://shop.test/cb?page=2');
    // After `#`, and in a URL inside another parameter's value.
    expect(scrubUrl('https://shop.test/cb?next=/b?jwt=abc#access_token=abc&state=1')).toBe(
      'https://shop.test/cb?next=%2Fb#access_token&state=1',
    );
    // URLs inside header values lose the values too, wherever they sit.
    expect(
      scrubHeaders({
        referer: 'http://localhost:3001/reset?token=abc&step=2',
        location: '/cb?access_token=abc&next=home',
        link: '</orders?otp=123456&page=2>; rel=next',
        refresh: '0;url=api/a?X-Amz-Credential=abc',
        accept: 'a?b',
      }),
    ).toEqual([
      { name: 'accept', value: 'a?b' },
      { name: 'link', value: '</orders?page=2>; rel=next' },
      { name: 'location', value: '/cb?next=home' },
      { name: 'referer', value: 'http://localhost:3001/reset?step=2' },
      { name: 'refresh', value: '0;url=api/a?X-Amz-Credential' },
    ]);
    expect(scrubUrl('not a url')).toBe('not a url');
  });
});

describe('secrets in URL paths (I6b)', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl';

  it('removes random-looking pieces, JWTs and what follows a secret name', () => {
    expect(scrubPath('/reset/Xk2p9QmZr7Lw4Tn8Vb')).toBe('/reset/:secret');
    expect(scrubPath('/r/Xk2p9QmZr7Lw4Tn8Vb3c/done')).toBe('/r/:secret/done');
    expect(scrubPath(`/auth/${jwt}`)).toBe('/auth/:secret');
    expect(scrubPath('/verify/123456')).toBe('/verify/:secret');
    expect(scrubPath('/api/token/abc123')).toBe('/api/token/:secret');
    expect(scrubPath('/invite/Kq-team')).toBe('/invite/:secret');
    expect(scrubPath('/API/Keys/Mixed1')).toBe('/API/Keys/:secret');
  });

  it('keeps words, slugs, short ids and served files', () => {
    for (const path of [
      '/api/keys/list',
      '/reset/password',
      '/products/wool-camp-blanket-2024',
      '/products/42',
      '/_next/static/chunks/285k5pe9welk1aa9qwe.js',
      '/assets/main.2c79e2a6b1c4d5e6.css',
      '/api/auth/session',
      '/docs/getting_started_guide_v2',
      '/AutomaticSyncSettings',
    ]) {
      expect(scrubPath(path)).toBe(path);
    }
    expect(isSecretSegment(['', 'token', 'NEW'], 2)).toBe(false);
    // Long mixed-case words with no digit can't be told from a token without a dictionary: kept.
    expect(scrubPath('/AutomaticSyncSettingsPage')).toBe('/AutomaticSyncSettingsPage');
  });

  it('scrubs saved URLs: path, nested and encoded URLs, header values', () => {
    expect(scrubUrl('https://shop.test/reset/Xk2p9QmZr7Lw4Tn8Vb?step=2')).toBe(
      'https://shop.test/reset/:secret?step=2',
    );
    const nested = encodeURIComponent('https://id.test/cb/Xk2p9QmZr7Lw4Tn8Vb?code=s3cret&x=1');
    const once = scrubUrl(`https://shop.test/login?next=${nested}`);
    expect(once).not.toContain('Xk2p9QmZr7Lw4Tn8Vb');
    expect(once).not.toContain('s3cret');
    expect(decodeURIComponent(once)).toContain('https://id.test/cb/:secret?x=1');
    // Encoded twice, and after `#`.
    const twice = scrubUrl(
      `https://shop.test/a?r=${encodeURIComponent(nested)}#${encodeURIComponent('/magic/Xk2p9QmZr7Lw4Tn8Vb')}`,
    );
    expect(twice).not.toContain('Xk2p9QmZr7Lw4Tn8Vb');
    expect(twice).not.toContain('s3cret');
    expect(
      scrubHeaders({
        referer: 'http://localhost:3001/reset/Xk2p9QmZr7Lw4Tn8Vb',
        location: `/auth/${jwt}?next=home`,
        link: '</verify/998877>; rel=next',
        refresh: '0;url=/reset/Xk2p9QmZr7Lw4Tn8Vb',
      }),
    ).toEqual([
      { name: 'link', value: '</verify/:secret>; rel=next' },
      { name: 'location', value: '/auth/:secret?next=home' },
      { name: 'referer', value: 'http://localhost:3001/reset/:secret' },
      { name: 'refresh', value: '0;url=/reset/:secret' },
    ]);
  });

  it('keeps tokens out of request keys and messages', () => {
    expect(normalizeUrl(`${APP}/verify/Kq-team`, APP)).toBe('/verify/:secret');
    expect(normalizeUrl(`${APP}/auth/${jwt}`, APP)).toBe('/auth/:secret');
    // A random piece the hash rule already takes stays `:hash`: either way it's gone.
    expect(normalizeUrl(`${APP}/r/Xk2p9QmZr7Lw4Tn8Vb3c`, APP)).toBe('/r/:hash');
    // Ids and hashes keep their own names.
    expect(normalizeUrl(`${APP}/reset/81234`, APP)).toBe('/reset/:id');
    expect(normalizeMessage(`Fetch ${APP}/magic/Kq-team failed`, APP)).toBe(
      'Fetch /magic/:secret failed',
    );
  });
});

describe('normalizeMessage', () => {
  it('keeps the first line and normalises URLs, IDs and long numbers', () => {
    expect(
      normalizeMessage(
        `Order 81234 failed at ${APP}/api/orders/81234?t=5.\n    at fn (${APP}/a.js:1:2)`,
        APP,
      ),
    ).toBe('Order N failed at /api/orders/:id?t.');
    expect(
      normalizeMessage(`ChunkLoadError: ${APP}/_next/static/chunks/285k5pe9welk1.js:12:345`, APP),
    ).toBe('ChunkLoadError: /_next/static/chunks/:hash.js');
    expect(normalizeMessage('user 0f8fad5b-d9cb-469f-a165-70867728950e gone')).toBe(
      'user :id gone',
    );
    expect(normalizeMessage('status 404')).toBe('status 404');
    // A path without a host, and a lone carriage return (a line ending on GitHub).
    expect(normalizeMessage('Request to /api/reset/81234?token=s3cret failed.')).toBe(
      'Request to /api/reset/:id?token failed.',
    );
    // Query values the URL and path rules don't reach, and a secret with no `?` before it.
    expect(normalizeMessage('GET api/reset?token=s3cret&step=2 failed')).toBe(
      'GET api/reset?token&step failed',
    );
    expect(normalizeMessage('wss://shop.test/live?jwt=abc closed [/api/x?sid=9]')).toBe(
      'wss://shop.test/live?jwt closed [/api/x?sid]',
    );
    expect(normalizeMessage('token=s3cret rejected, retries=3')).toBe('token rejected, retries=3');
    expect(normalizeMessage('first\r## second')).toBe('first');
    expect(normalizeMessage('x'.repeat(400))).toHaveLength(300);
  });
});

describe('pageScript', () => {
  it('bundles the web-vitals browser build with the reporting glue', async () => {
    const script = await pageScript();
    expect(script).toContain('var webVitals');
    expect(script).toContain(REPORT_BINDING);
  });
});
