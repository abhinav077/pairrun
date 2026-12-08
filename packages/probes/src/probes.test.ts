import { describe, expect, it } from 'vitest';

import {
  normalizeUrl,
  pageScript,
  REPORT_BINDING,
  requestKey,
  RunCollector,
  type CollectableContext,
  type CollectableRequest,
} from './index.js';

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
    expect(key('/_next/static/idy1PIyO_OvebnhH4TjyX/_buildManifest.js')).toBe(
      '/_next/static/:hash/_buildManifest.js',
    );
    // Other bundlers: a hash after a name.
    expect(key('/assets/index-BX2s3k9q.js')).toBe('/assets/:hash.js');
    expect(key('/static/css/main.2c79e2a6.css')).toBe('/static/css/main.:hash.css');
    expect(key('/fonts/inter.a5b6c7d8e9.woff2')).toBe('/fonts/inter.:hash.woff2');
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

describe('RunCollector', () => {
  it('takes the last LCP of the first page load and sums CLS over loads', () => {
    const c = new RunCollector('http://localhost:3001');
    const r = (name: string, value: number, timeOrigin: number): void => {
      c.record({ name, value, timeOrigin, url: 'http://localhost:3001/' });
    };
    r('LCP', 100, 1000);
    r('LCP', 250, 1000); // a later, larger candidate replaces the first
    r('CLS', 0.05, 1000);
    r('FCP', 90, 1000);
    r('LCP', 999, 2000); // second page load: not the flow's first LCP
    r('CLS', 0.01, 2000);
    const m = c.metrics();
    expect(m.lcp).toBe(250);
    expect(m.fcp).toBe(90);
    expect(m.cls).toBeCloseTo(0.06, 10);
    expect(m.ttfb).toBeUndefined();
  });

  it('reports CLS 0 and no LCP when nothing was reported', () => {
    const m = new RunCollector('http://x').metrics();
    expect(m).toEqual({ cls: 0, requests: 0, requestKeys: [] });
  });

  it('wires a context: binding, init script and request events', async () => {
    let binding: ((source: unknown, arg: unknown) => unknown) | undefined;
    let onRequest: ((request: CollectableRequest) => void) | undefined;
    let script = '';
    const context: CollectableContext = {
      exposeBinding: (name, callback) => {
        expect(name).toBe(REPORT_BINDING);
        binding = callback;
        return Promise.resolve();
      },
      addInitScript: ({ content }) => {
        script = content;
        return Promise.resolve();
      },
      on: (_event, listener) => {
        onRequest = listener;
      },
    };
    const c = new RunCollector('http://localhost:3001');
    await c.attach(context);

    binding?.({}, { name: 'LCP', value: 300, timeOrigin: 1, url: 'http://localhost:3001/' });
    binding?.({}, { name: 'LCP', value: 'bad' }); // ignored
    onRequest?.({ method: () => 'GET', url: () => 'http://localhost:3001/hero.png' });

    expect(script).toContain('webVitals.onLCP');
    expect(c.metrics()).toMatchObject({ lcp: 300, requests: 1, requestKeys: ['GET /hero.png'] });
  });
});

describe('pageScript', () => {
  it('bundles the web-vitals browser build with the reporting glue', async () => {
    const script = await pageScript();
    expect(script).toContain('var webVitals');
    expect(script).toContain(REPORT_BINDING);
  });
});
