import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ApiCalls,
  cookieHeader,
  loadHeaders,
  MAX_LOAD_ENDPOINTS,
  percentile,
  runBurst,
  runLoad,
  summarizeBurst,
  type ApiCall,
  type LoadEndpoint,
} from './load.js';

const call = (key: string, path = key.split(' ')[1] ?? '/'): ApiCall => ({
  key,
  method: key.split(' ')[0] ?? 'GET',
  path,
});

describe('ApiCalls.endpoints', () => {
  it('loads keys both sides made, GET and HEAD only, most often first, with the PR’s first URL', () => {
    const calls = new ApiCalls();
    calls.add('base', call('GET /api/products?page', '/api/products?page=1'));
    calls.add('pr', call('GET /api/products?page', '/api/products?page=2'));
    calls.add('pr', call('GET /api/products?page', '/api/products?page=3'));
    calls.add('base', call('GET /api/cart'));
    calls.add('pr', call('GET /api/cart'));
    calls.add('base', call('HEAD /api/ping'));
    calls.add('pr', call('HEAD /api/ping'));
    calls.add('base', call('POST /api/cart'));
    calls.add('pr', call('POST /api/cart'));
    calls.add('pr', call('GET /api/new'));
    calls.add('base', call('GET /api/gone'));
    calls.add('pr', call('PUT /api/only-pr'));
    const { endpoints, oneSided } = calls.endpoints(false);
    expect(endpoints).toEqual([
      {
        key: 'GET /api/products?page',
        method: 'GET',
        path: '/api/products?page=2',
        seen: 3,
        flows: [],
      },
      { key: 'GET /api/cart', method: 'GET', path: '/api/cart', seen: 2, flows: [] },
      { key: 'HEAD /api/ping', method: 'HEAD', path: '/api/ping', seen: 2, flows: [] },
    ]);
    // A write only one side made isn't listed when writes aren't loaded.
    expect(oneSided).toEqual(['GET /api/gone', 'GET /api/new']);
    const withWrites = calls.endpoints(true);
    expect(withWrites.endpoints.map((e) => e.key)).toContain('POST /api/cart');
    expect(withWrites.oneSided).toEqual(['GET /api/gone', 'GET /api/new', 'PUT /api/only-pr']);
  });

  it('lists the flows whose pages made each endpoint', () => {
    const calls = new ApiCalls();
    calls.add('base', { ...call('GET /api/a'), flow: 'home' });
    calls.add('pr', { ...call('GET /api/a'), flow: 'cart' });
    calls.add('pr', { ...call('GET /api/a'), flow: 'home' });
    expect(calls.endpoints(false).endpoints[0]?.flows).toEqual(['cart', 'home']);
  });

  it(`keeps at most ${String(MAX_LOAD_ENDPOINTS)}`, () => {
    const calls = new ApiCalls();
    for (let i = 0; i < 40; i++) {
      for (const side of ['base', 'pr'] as const) calls.add(side, call(`GET /api/e${String(i)}`));
    }
    expect(calls.endpoints(false).endpoints).toHaveLength(MAX_LOAD_ENDPOINTS);
  });
});

describe('percentile and summarizeBurst', () => {
  it('takes the nearest rank', () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(values, 0.5)).toBe(10);
    expect(percentile(values, 0.95)).toBe(19);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([], 0.5)).toBe(0);
  });

  it('times answered requests only, and tells failures from 4xx', () => {
    const burst = summarizeBurst(
      [
        { key: 'GET /a', ms: 10, status: 200, failed: false },
        { key: 'GET /a', ms: 30, status: 200, failed: false },
        { key: 'GET /b', ms: 20, status: 404, failed: false },
        { key: 'GET /b', ms: 5, status: 503, failed: true },
        { key: 'GET /b', failed: true },
      ],
      'pr',
      3,
      2,
    );
    expect(burst).toEqual({
      side: 'pr',
      pair: 3,
      requests: 5,
      p50: 20,
      p95: 30,
      rps: 2.5,
      failed: 2,
      clientErrors: 1,
      endpoints: { 'GET /a': 10, 'GET /b': 20 },
    });
  });
});

describe('cookieHeader', () => {
  const cookie = (name: string, domain: string, extra = {}) => ({
    name,
    value: `${name}-value`,
    domain,
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: false,
    sameSite: 'Lax' as const,
    ...extra,
  });

  it("sends the side's own host's cookies, not expired ones, not other sites'", () => {
    const state = {
      cookies: [
        cookie('session', 'localhost'),
        cookie('other', 'example.com'),
        cookie('old', 'localhost', { expires: 1 }),
        cookie('secure', 'localhost', { secure: true }),
      ],
      origins: [],
    };
    expect(cookieHeader(state, 'http://localhost:3001')).toBe(
      'session=session-value; secure=secure-value',
    );
    expect(cookieHeader(state, 'http://127.0.0.1:3001')).toBeUndefined();
    expect(cookieHeader(undefined, 'http://localhost:3001')).toBeUndefined();
    expect(
      cookieHeader({ cookies: [cookie('a', '.shop.test')], origins: [] }, 'http://app.shop.test/'),
    ).toBe('a=a-value');
  });
});

describe('runBurst', () => {
  let server: Server | undefined;
  afterEach(async () => {
    const open = server;
    server = undefined;
    if (!open) return;
    open.closeAllConnections();
    await new Promise((resolve) => open.close(resolve));
  });

  /** A local app; `handle` answers each request. Its URL. */
  async function app(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const started = createServer(handle);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${String((started.address() as AddressInfo).port)}`;
  }

  const endpoint = (path: string, extra: Partial<LoadEndpoint> = {}): LoadEndpoint => ({
    key: `GET ${path}`,
    method: 'GET',
    path,
    seen: 1,
    ...extra,
  });

  it('sends every endpoint in turn on every connection, with the cookie, for the burst’s time', async () => {
    const seen: string[] = [];
    const cookies = new Set<string | undefined>();
    let open = 0;
    let most = 0;
    const url = await app((req, res) => {
      seen.push(req.url ?? '');
      cookies.add(req.headers.cookie);
      open++;
      most = Math.max(most, open);
      setTimeout(() => {
        open--;
        res.end('{}');
      }, 5);
    });
    const burst = await runBurst(
      {
        url,
        endpoints: [endpoint('/a'), endpoint('/b'), endpoint('/c')],
        connections: 4,
        seconds: 0.3,
        cookie: 'session=1',
      },
      'base',
      0,
    );
    expect(burst.requests).toBeGreaterThan(20);
    expect(burst.failed).toBe(0);
    expect(burst.p50).toBeGreaterThanOrEqual(5);
    expect(Object.keys(burst.endpoints)).toEqual(['GET /a', 'GET /b', 'GET /c']);
    expect(new Set(seen)).toEqual(new Set(['/a', '/b', '/c']));
    expect([...cookies]).toEqual(['session=1']);
    // Closed loop: never more requests open than connections.
    expect(most).toBeLessThanOrEqual(4);
    expect(most).toBeGreaterThan(1);
  });

  it('shows a server that serves one request at a time as slower with more connections', async () => {
    let queue = Promise.resolve();
    const url = await app((_req, res) => {
      queue = queue.then(
        () =>
          new Promise<void>((done) =>
            setTimeout(() => {
              res.end('{}');
              done();
            }, 4),
          ),
      );
    });
    const one = await runBurst(
      { url, endpoints: [endpoint('/a')], connections: 1, seconds: 0.3 },
      'base',
      0,
    );
    const eight = await runBurst(
      { url, endpoints: [endpoint('/a')], connections: 8, seconds: 0.3 },
      'pr',
      0,
    );
    expect(eight.p50).toBeGreaterThan(one.p50 * 4);
  });

  it('counts 5xx, timeouts and refused connections as failed, 4xx apart', async () => {
    const url = await app((req, res) => {
      if (req.url === '/slow') return; // never answers
      res.statusCode = req.url === '/broken' ? 500 : 401;
      res.end();
    });
    const burst = await runBurst(
      {
        url,
        endpoints: [endpoint('/broken'), endpoint('/login-needed'), endpoint('/slow')],
        connections: 3,
        seconds: 0.2,
        timeoutMs: 100,
      },
      'pr',
      1,
    );
    expect(burst.failed).toBeGreaterThan(0);
    expect(burst.clientErrors).toBeGreaterThan(0);
    expect(burst.endpoints['GET /slow']).toBeUndefined();
    const refused = await runBurst(
      { url: 'http://127.0.0.1:9', endpoints: [endpoint('/a')], connections: 1, seconds: 0.1 },
      'pr',
      1,
    );
    expect(refused.failed).toBe(refused.requests);
    expect(refused.requests).toBeGreaterThan(0);
  });

  it("sends the page's headers, pointing Origin and Referer at the side loaded", async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const url = await app((req, res) => {
      seen.push(req.headers);
      res.end();
    });
    await runBurst(
      {
        url,
        endpoints: [
          endpoint('/page?_rsc=1', {
            origin: 'http://localhost:4002',
            headers: {
              rsc: '1',
              authorization: 'Bearer t',
              origin: 'http://localhost:4002',
              referer: 'http://localhost:4002/cart',
            },
          }),
        ],
        connections: 1,
        seconds: 0.05,
        cookie: 'session=1',
      },
      'base',
      0,
    );
    expect(seen[0]).toMatchObject({
      rsc: '1',
      authorization: 'Bearer t',
      origin: url,
      referer: `${url}/cart`,
      cookie: 'session=1',
    });
  });

  it('keeps no cookie or per-connection header from the page', () => {
    expect(
      loadHeaders({
        Cookie: 'x=1',
        host: 'a',
        'Content-Length': '3',
        connection: 'keep-alive',
        ':authority': 'a',
        RSC: '1',
        'x-csrf-token': 't',
      }),
    ).toEqual({ rsc: '1', 'x-csrf-token': 't' });
  });

  it('sends a write’s body, and never a body with a GET', async () => {
    const bodies: string[] = [];
    const url = await app((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        bodies.push(`${req.method ?? ''} ${req.headers['content-type'] ?? '-'} ${body}`);
        res.end();
      });
    });
    await runBurst(
      {
        url,
        endpoints: [
          endpoint('/cart', {
            key: 'POST /cart',
            method: 'POST',
            body: '{"id":1}',
            contentType: 'application/json',
          }),
          endpoint('/list', { body: 'ignored' }),
        ],
        connections: 1,
        seconds: 0.05,
      },
      'base',
      0,
    );
    expect(new Set(bodies)).toEqual(new Set(['POST application/json {"id":1}', 'GET - ']));
  });
});

describe('runLoad', () => {
  it('runs a warm-up per side, then ABBA pairs, unfreezing and freezing each side around its burst', async () => {
    const hooks: string[] = [];
    const sideOf = (name: string) => ({
      url: 'http://127.0.0.1:9',
      beforeRun: () => {
        hooks.push(`before ${name}`);
        return Promise.resolve();
      },
      afterRun: () => {
        hooks.push(`after ${name}`);
        return Promise.resolve();
      },
    });
    const bursts = await runLoad({
      endpoints: [{ key: 'GET /a', method: 'GET', path: '/a', seen: 1 }],
      connections: 1,
      seconds: 0.02,
      pairs: 3,
      sides: { base: sideOf('base'), pr: sideOf('pr') },
    });
    expect(bursts.map((b) => `${b.side} ${String(b.pair)}`)).toEqual([
      'base -1',
      'pr -1',
      'base 0',
      'pr 0',
      'pr 1',
      'base 1',
      'base 2',
      'pr 2',
    ]);
    expect(hooks.slice(0, 4)).toEqual(['before base', 'after base', 'before pr', 'after pr']);
    expect(hooks).toHaveLength(16);
  });

  it('records a burst whose side failed to get ready, and still freezes it again', async () => {
    const hooks: string[] = [];
    const bursts = await runLoad({
      endpoints: [{ key: 'GET /a', method: 'GET', path: '/a', seen: 1 }],
      connections: 1,
      seconds: 0.02,
      pairs: 1,
      sides: {
        base: {
          url: 'http://127.0.0.1:9',
          beforeRun: () => Promise.reject(new Error('reset failed\nmore')),
          afterRun: () => {
            hooks.push('after base');
            return Promise.resolve();
          },
        },
        pr: { url: 'http://127.0.0.1:9' },
      },
    });
    expect(bursts[0]).toMatchObject({ side: 'base', requests: 0, failure: 'reset failed' });
    expect(hooks).toEqual(['after base', 'after base']);
  });
});
