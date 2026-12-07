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
