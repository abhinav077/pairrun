import { createHash, X509Certificate } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createSecureContext } from 'node:tls';
import type { Browser, Page } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { launchBrowser } from './browser.js';
import { integer, makeReplayCertificate } from './certificate.js';
import {
  replayChromeArgs,
  startReplayServer,
  type ReplayServer,
  type UpstreamRequest,
  type UpstreamResponse,
} from './replay.js';

describe('makeReplayCertificate', () => {
  it('makes a certificate Node reads, signed by its own key, valid now', () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const made = makeReplayCertificate(now);
    const x509 = new X509Certificate(made.cert);
    expect(x509.subject).toBe('CN=pairrun replay');
    expect(x509.issuer).toBe('CN=pairrun replay');
    expect(x509.verify(x509.publicKey)).toBe(true);
    expect(Date.parse(x509.validFrom)).toBeLessThan(now);
    expect(Date.parse(x509.validTo)).toBeGreaterThan(now + 24 * 60 * 60 * 1000);
    expect(x509.serialNumber).toMatch(/^[0-9A-F]+$/);
    // The hash Chrome is given is the hash of the certificate's own public key.
    const spki = x509.publicKey.export({ type: 'spki', format: 'der' });
    expect(made.spkiHash).toBe(createHash('sha256').update(spki).digest('base64'));
  });

  it('makes certificates TLS accepts every time (one in 256 once had an extra leading 0)', () => {
    // An A/A run on GitHub failed with "asn1 encoding routines::illegal padding": a
    // random serial number starting with 0x00 then a byte below 0x80. 2,000 tries
    // would meet that about 8 times.
    for (let i = 0; i < 2000; i++) {
      const made = makeReplayCertificate();
      expect(() => createSecureContext({ key: made.key, cert: made.cert })).not.toThrow();
      expect(new X509Certificate(made.cert).serialNumber).not.toMatch(/^00/);
    }
  });

  it('writes integers in their shortest DER form', () => {
    const hex = (bytes: number[]) => integer(Buffer.from(bytes)).toString('hex');
    expect(hex([0x00, 0x12])).toBe('020112');
    expect(hex([0x00, 0x00, 0x92])).toBe('02020092');
    expect(hex([0x92])).toBe('02020092');
    expect(hex([0x7f, 0x00])).toBe('02027f00');
    expect(hex([0x00])).toBe('020100');
    expect(hex([0x00, 0x00])).toBe('020100');
  });

  it('makes a new key every time', () => {
    expect(makeReplayCertificate().spkiHash).not.toBe(makeReplayCertificate().spkiHash);
  });
});

describe('replayChromeArgs', () => {
  it('sends ports 443 and 80 to the server, blocks the rest, keeps the app and allowed hosts', () => {
    expect(
      replayChromeArgs({ httpsPort: 4443, httpPort: 4080, spkiHash: 'abc=' }, ['fonts.example']),
    ).toEqual([
      '--host-resolver-rules=MAP *:443 127.0.0.1:4443, MAP *:80 127.0.0.1:4080, MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1], EXCLUDE fonts.example',
      '--ignore-certificate-errors-spki-list=abc=',
    ]);
  });
});

interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** Asks the replay server as Chrome would: to 127.0.0.1, with the real site in `Host`. */
function ask(
  server: ReplayServer,
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Answer> {
  const parsed = new URL(url);
  const https = parsed.protocol === 'https:';
  const send = https ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = send(
      {
        host: '127.0.0.1',
        port: https ? server.httpsPort : server.httpPort,
        method: options.method ?? 'GET',
        path: `${parsed.pathname}${parsed.search}`,
        headers: { host: parsed.host, ...options.headers },
        rejectUnauthorized: false,
        agent: false,
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () => {
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
}

/** A fake internet: answers with what was asked, and counts the calls. */
function fakeUpstream(
  answer: (request: UpstreamRequest, call: number) => Partial<UpstreamResponse> = () => ({}),
) {
  const calls: UpstreamRequest[] = [];
  return {
    calls,
    upstream: (request: UpstreamRequest): Promise<UpstreamResponse> => {
      calls.push(request);
      const made = answer(request, calls.length);
      return Promise.resolve({
        status: made.status ?? 200,
        headers: made.headers ?? [['Content-Type', 'text/plain']],
        body:
          made.body ??
          Buffer.from(
            `${request.method} ${request.scheme}://${request.host}${request.path} #${String(calls.length)}`,
          ),
      });
    },
  };
}

describe('startReplayServer', () => {
  let server: ReplayServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('records while told to, then replays the same answer without asking again', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    const first = await ask(server, 'https://cdn.example/a.js?v=1', {
      headers: { 'accept-encoding': 'gzip', connection: 'keep-alive' },
    });
    expect(first.body).toBe('GET https://cdn.example/a.js?v=1 #1');
    expect(fake.calls[0]?.headers['accept-encoding']).toBe('gzip');
    expect(fake.calls[0]?.headers['connection']).toBeUndefined();
    server.setRecording(false);
    const again = await ask(server, 'https://cdn.example/a.js?v=1');
    expect(again).toMatchObject({ status: 200, body: first.body });
    expect(again.headers['content-type']).toBe('text/plain');
    expect(again.headers['content-length']).toBe(String(first.body.length));
    expect(fake.calls).toHaveLength(1);
    expect(server.summary()).toEqual({
      hosts: [{ host: 'cdn.example', recorded: 1, replayed: 1, missed: 0 }],
      notes: [],
    });
  });

  it('closes the connection for what was never recorded, and counts it', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    await expect(ask(server, 'https://ads.example/pixel.gif')).rejects.toThrow();
    expect(fake.calls).toHaveLength(0);
    expect(server.summary().hosts).toEqual([
      { host: 'ads.example', recorded: 0, replayed: 0, missed: 1 },
    ]);
  });

  it('matches a cache-buster to the answer with the most parameters equal', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    await ask(server, 'https://cdn.example/w.js?id=7&_=111');
    await ask(server, 'https://cdn.example/w.js?id=8&_=111');
    server.setRecording(false);
    // The parameters' order doesn't matter, and the cache-buster differs.
    expect((await ask(server, 'https://cdn.example/w.js?_=999&id=8')).body).toContain('id=8');
    expect((await ask(server, 'https://cdn.example/w.js?id=7&_=222')).body).toContain('id=7');
    // No parameter equal: the first answer recorded.
    expect((await ask(server, 'https://cdn.example/w.js')).body).toContain('#1');
    // Another path is another request.
    await expect(ask(server, 'https://cdn.example/x.js?id=7')).rejects.toThrow();
  });

  it('keeps the first of several answers to the same request', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    await ask(server, 'https://api.example/v1?q=a');
    // While recording, the very same request is answered from what's kept.
    expect((await ask(server, 'https://api.example/v1?q=a')).body).toContain('#1');
    expect(fake.calls).toHaveLength(1);
    server.setRecording(false);
    expect((await ask(server, 'https://api.example/v1?q=a')).body).toContain('#1');
  });

  it('fetches once when several runs ask at the same moment', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: UpstreamRequest[] = [];
    server = await startReplayServer({
      upstream: async (request) => {
        calls.push(request);
        await gate;
        return { status: 200, headers: [], body: Buffer.from('once') };
      },
    });
    server.setRecording(true);
    const both = Promise.all([
      ask(server, 'https://cdn.example/a.js'),
      ask(server, 'https://cdn.example/a.js'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await both).map((answer) => answer.body)).toEqual(['once', 'once']);
    expect(calls).toHaveLength(1);
  });

  it("rewrites an echoed origin to the asking page's, and drops alt-svc", async () => {
    const fake = fakeUpstream((request) => ({
      headers: [
        ['Access-Control-Allow-Origin', String(request.headers['origin'])],
        ['Timing-Allow-Origin', '*'],
        ['Alt-Svc', 'h3=":443"'],
        ['Set-Cookie', 'a=1'],
        ['Set-Cookie', 'b=2'],
      ],
    }));
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    const base = { origin: 'http://localhost:3001' };
    const recorded = await ask(server, 'https://api.example/v1', { headers: base });
    expect(recorded.headers['access-control-allow-origin']).toBe('http://localhost:3001');
    server.setRecording(false);
    const pr = await ask(server, 'https://api.example/v1', {
      headers: { origin: 'http://localhost:3002' },
    });
    expect(pr.headers['access-control-allow-origin']).toBe('http://localhost:3002');
    expect(pr.headers['timing-allow-origin']).toBe('*');
    expect(pr.headers['alt-svc']).toBeUndefined();
    expect(pr.headers['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  it('passes the method and body on, but matches without the body', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    await ask(server, 'https://stats.example/collect', { method: 'POST', body: 't=1' });
    expect(fake.calls[0]?.body.toString()).toBe('t=1');
    server.setRecording(false);
    const later = await ask(server, 'https://stats.example/collect', {
      method: 'POST',
      body: 't=2',
    });
    expect(later.body).toBe('POST https://stats.example/collect #1');
    // A GET to the same place is another request.
    await expect(ask(server, 'https://stats.example/collect')).rejects.toThrow();
  });

  it('replays over plain HTTP too', async () => {
    const fake = fakeUpstream();
    server = await startReplayServer({ upstream: fake.upstream });
    server.setRecording(true);
    await ask(server, 'http://old.example/a.js');
    server.setRecording(false);
    expect((await ask(server, 'http://old.example/a.js')).body).toBe(
      'GET http://old.example/a.js #1',
    );
    // HTTP and HTTPS answers are kept apart.
    await expect(ask(server, 'https://old.example/a.js')).rejects.toThrow();
  });

  it("doesn't keep answers over the caps, but still answers while recording", async () => {
    const fake = fakeUpstream((request) => ({
      body: Buffer.alloc(request.path === '/big' ? 2000 : 600, 'x'),
    }));
    server = await startReplayServer({
      upstream: fake.upstream,
      maxAnswerBytes: 1000,
      maxTotalBytes: 1000,
    });
    server.setRecording(true);
    expect((await ask(server, 'https://cdn.example/big')).body).toHaveLength(2000);
    expect((await ask(server, 'https://cdn.example/one')).body).toHaveLength(600);
    expect((await ask(server, 'https://cdn.example/two')).body).toHaveLength(600);
    server.setRecording(false);
    await expect(ask(server, 'https://cdn.example/big')).rejects.toThrow();
    expect((await ask(server, 'https://cdn.example/one')).body).toHaveLength(600);
    await expect(ask(server, 'https://cdn.example/two')).rejects.toThrow();
    expect(server.summary()).toEqual({
      hosts: [{ host: 'cdn.example', recorded: 1, replayed: 1, missed: 2 }],
      notes: [
        "cdn.example: an answer over 0 MB wasn't recorded",
        'cdn.example: not recorded once 0 MB in all was kept',
      ],
    });
  });

  it("notes a site that couldn't be fetched, and closes the connection", async () => {
    server = await startReplayServer({
      upstream: () => Promise.reject(new Error('getaddrinfo ENOTFOUND gone.example\nmore')),
    });
    server.setRecording(true);
    await expect(ask(server, 'https://gone.example/a.js')).rejects.toThrow();
    expect(server.summary()).toEqual({
      hosts: [{ host: 'gone.example', recorded: 0, replayed: 0, missed: 1 }],
      notes: ["gone.example: couldn't be recorded (getaddrinfo ENOTFOUND gone.example)"],
    });
  });
});

describe('replay in a real browser', () => {
  const PAGE = `<!doctype html><title>app</title>
<script src="https://cdn.third.example/widget.js?cb=${String(Math.random())}"></script>
<img src="https://pixel.third.example/p.gif" onerror="window.pixel='failed'" onload="window.pixel='ok'">`;
  let app: Server | undefined;
  let origin = '';
  let browser: Browser | undefined;
  let server: ReplayServer | undefined;
  const fake = fakeUpstream((request) =>
    request.host === 'cdn.third.example'
      ? {
          headers: [['Content-Type', 'text/javascript']],
          body: Buffer.from(`window.widget = (window.widget ?? 0) + 1;`),
        }
      : { status: 200, headers: [['Content-Type', 'image/gif']], body: GIF },
  );

  beforeAll(async () => {
    const started = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    });
    app = started;
    await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
    origin = `http://localhost:${String((started.address() as AddressInfo).port)}`;
    server = await startReplayServer({ upstream: fake.upstream });
    ({ browser } = await launchBrowser({ args: replayChromeArgs(server, []) }));
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    app?.closeAllConnections();
    await new Promise((resolve) => app?.close(resolve));
  });

  it("records in one context, replays in the next; other sites' other ports still fail", async () => {
    if (browser === undefined || server === undefined) throw new Error('the browser did not start');
    server.setRecording(true);
    // Chrome drops requests in flight when the machine's network changes, as it does
    // when other tests start Docker networks; the replay server never sees them, so
    // the page is loaded again then. The failed requests are kept to say why.
    const failed: string[] = [];
    const open = async (page: Page) => {
      page.on('requestfailed', (request) => {
        failed.push(`${request.url()} ${request.failure()?.errorText ?? ''}`);
      });
      for (let attempt = 0; attempt < 3; attempt++) {
        failed.length = 0;
        await page.goto(`${origin}/`);
        if (!failed.some((line) => line.includes('ERR_NETWORK_CHANGED'))) return;
      }
    };
    const warmUp = await browser.newContext();
    const first = await warmUp.newPage();
    await open(first);
    expect(await first.evaluate('window.widget')).toBe(1);
    expect(await first.evaluate('window.pixel')).toBe('ok');
    await warmUp.close();
    // Both sites were fetched; Chrome may ask for one twice while recording
    // (GitHub's Chrome did), and the first answer is the one kept.
    // Only the page's own sites: Chrome itself may call one of Google's at any
    // moment (GitHub's Chrome reached www.gstatic.com), and that goes to the
    // replay server too.
    const PAGE_HOSTS = new Set(['cdn.third.example', 'pixel.third.example']);
    const pageCalls = () => fake.calls.filter((call) => PAGE_HOSTS.has(call.host));
    const asked = () => fake.calls.map((call) => `${call.method} ${call.host}${call.path}`);
    expect(new Set(pageCalls().map((call) => call.host)), asked().join(', ')).toEqual(
      new Set(['cdn.third.example', 'pixel.third.example']),
    );
    const recorded = pageCalls().length;

    server.setRecording(false);
    const timed = await browser.newContext();
    const page = await timed.newPage();
    await open(page);
    const why = () =>
      `failed: ${failed.join(', ')}; summary: ${JSON.stringify(server?.summary())}; upstream: ${asked().join(', ')}`;
    expect(await page.evaluate('window.widget'), why()).toBe(1);
    expect(await page.evaluate('window.pixel'), why()).toBe('ok');
    const otherPort = await page.evaluate(
      "fetch('https://cdn.third.example:8443/x').then(() => 'answered', () => 'failed')",
    );
    expect(otherPort).toBe('failed');
    await timed.close();
    // Nothing reached the real sites once recording stopped.
    expect(pageCalls(), asked().join(', ')).toHaveLength(recorded);
    const hosts = server.summary().hosts.filter((h) => PAGE_HOSTS.has(h.host));
    expect(hosts.map((h) => h.host)).toEqual(['cdn.third.example', 'pixel.third.example']);
    for (const h of hosts) {
      expect(h.recorded, asked().join(', ')).toBeGreaterThan(0);
      expect(h.replayed).toBeGreaterThan(0);
      expect(h.missed).toBe(0);
    }
  }, 60_000);
});

/** A 1×1 transparent GIF. */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
