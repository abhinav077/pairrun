/**
 * Other sites, recorded once and replayed (spec §13 C7).
 *
 * With `network.third_party: replay`, Chrome reaches every other site through
 * this server instead of failing to find it (C12): its host rules send port
 * 443 to the server's HTTPS port and port 80 to its HTTP port, and it accepts
 * the server's one certificate for any name by its key's hash. The `Host`
 * header still names the real site.
 *
 * While recording (the warm-up runs and the login), a request the server
 * hasn't seen is fetched once from the real site and kept in memory: status,
 * headers and the body as sent. Every other run only replays: the saved answer
 * at once, the same bytes to both sides. A request with no saved answer gets
 * its connection closed, as a site that can't be reached would.
 *
 * Nothing is written to disk. The summary has counts per host, no bodies.
 */

import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';

import { makeReplayCertificate } from './certificate.js';

/** One request as the browser sent it. */
export interface UpstreamRequest {
  readonly scheme: 'http' | 'https';
  /** The `Host` header: the name and, when not the scheme's default, the port. */
  readonly host: string;
  readonly method: string;
  /** Path and query. */
  readonly path: string;
  /** Without hop-by-hop headers. */
  readonly headers: Readonly<Record<string, string | readonly string[]>>;
  readonly body: Buffer;
}

/** The real site's answer. */
export interface UpstreamResponse {
  readonly status: number;
  /** Name and value pairs in order, so repeated headers (`set-cookie`) stay apart. */
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Buffer;
}

export type Upstream = (request: UpstreamRequest) => Promise<UpstreamResponse>;

export interface ReplayOptions {
  /** Fetches from the real site. Default: Node's http and https, 15 s timeout. */
  readonly upstream?: Upstream;
  /** Largest answer kept. Default 10 MB. */
  readonly maxAnswerBytes?: number;
  /** Most bytes kept in all. Default 100 MB. */
  readonly maxTotalBytes?: number;
}

export interface ReplayHostSummary {
  readonly host: string;
  /** Answers fetched from the real site and kept. */
  readonly recorded: number;
  /** Requests answered from what was kept. */
  readonly replayed: number;
  /** Requests closed unanswered: not recorded, failed to fetch, or over the caps. */
  readonly missed: number;
}

export interface ReplaySummary {
  readonly hosts: readonly ReplayHostSummary[];
  /** Plain-English notes: what couldn't be recorded and why, at most one per host and reason. */
  readonly notes: readonly string[];
}

export interface ReplayServer {
  readonly httpsPort: number;
  readonly httpPort: number;
  /** Base64 SHA-256 of the certificate's key, for Chrome's SPKI list. */
  readonly spkiHash: string;
  /** Fetch and keep what hasn't been seen (true), or only replay (false). Starts off. */
  setRecording(on: boolean): void;
  summary(): ReplaySummary;
  close(): Promise<void>;
}

export const MAX_ANSWER_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;
const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/** Headers about one connection, never passed on (RFC 9110 §7.6.1), plus `host`, set apart. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);
/** Response headers not replayed: the length is set again, and `alt-svc` would send Chrome elsewhere. */
const NOT_REPLAYED = new Set([...HOP_BY_HOP, 'content-length', 'alt-svc']);
/** Response headers that may echo the asking page's origin. */
const ORIGIN_ECHOES = new Set(['access-control-allow-origin', 'timing-allow-origin']);

interface Saved {
  readonly query: readonly (readonly [string, string])[];
  readonly response: UpstreamResponse;
  /** The `Origin` the recording request sent, if any. */
  readonly origin?: string;
}

interface HostCounts {
  recorded: number;
  replayed: number;
  missed: number;
}

/** Starts the server on 127.0.0.1, on two free ports. */
export async function startReplayServer(options: ReplayOptions = {}): Promise<ReplayServer> {
  const upstream = options.upstream ?? fetchUpstream;
  const maxAnswer = options.maxAnswerBytes ?? MAX_ANSWER_BYTES;
  const maxTotal = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const certificate = makeReplayCertificate();

  // By method, host and path; each holds the answers in the order they were recorded.
  const saved = new Map<string, Saved[]>();
  const inFlight = new Map<string, Promise<UpstreamResponse | undefined>>();
  const counts = new Map<string, HostCounts>();
  const notes = new Set<string>();
  let totalBytes = 0;
  let recording = false;

  const countsFor = (host: string): HostCounts => {
    let entry = counts.get(host);
    if (entry === undefined) {
      entry = { recorded: 0, replayed: 0, missed: 0 };
      counts.set(host, entry);
    }
    return entry;
  };

  const handle = (scheme: 'http' | 'https') => (req: IncomingMessage, res: ServerResponse) => {
    void answer(scheme, req, res).catch(() => {
      req.socket.destroy();
    });
  };

  const answer = async (
    scheme: 'http' | 'https',
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const host = (req.headers.host ?? '').toLowerCase();
    const method = (req.method ?? 'GET').toUpperCase();
    const { path, query } = splitQuery(req.url ?? '/');
    const origin = single(req.headers.origin);
    const hostCounts = countsFor(host);
    const body = await readBody(req);
    const where = `${method} ${scheme}://${host}${path}`;
    const exact = findSaved(saved.get(where), query, true);
    if (exact !== undefined || !recording) {
      const found = exact ?? findSaved(saved.get(where), query, false);
      if (found === undefined) {
        hostCounts.missed++;
        req.socket.destroy();
        return;
      }
      hostCounts.replayed++;
      send(res, found.response, found.origin, origin);
      return;
    }
    // Recording: fetch it once, even when several runs ask at the same moment.
    const key = `${where}?${query.map(([name, value]) => `${name}=${value}`).join('&')}`;
    let pending = inFlight.get(key);
    if (pending === undefined) {
      pending = upstream({
        scheme,
        host,
        method,
        path: req.url ?? '/',
        headers: forwardable(req.headers),
        body,
      })
        .then((response) => {
          const size = response.body.length;
          if (size > maxAnswer) {
            notes.add(`${host}: an answer over ${megabytes(maxAnswer)} wasn't recorded`);
          } else if (totalBytes + size > maxTotal) {
            notes.add(`${host}: not recorded once ${megabytes(maxTotal)} in all was kept`);
          } else {
            totalBytes += size;
            const list = saved.get(where) ?? [];
            list.push({ query, response, ...(origin === undefined ? {} : { origin }) });
            saved.set(where, list);
            hostCounts.recorded++;
          }
          return response;
        })
        .catch((error: unknown) => {
          notes.add(`${host}: couldn't be recorded (${errorText(error)})`);
          return undefined;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    const response = await pending;
    if (response === undefined) {
      hostCounts.missed++;
      req.socket.destroy();
      return;
    }
    send(res, response, origin, origin);
  };

  const sockets = new Set<Socket>();
  const track = (server: Server): void => {
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
  };
  const https = createHttpsServer(
    { key: certificate.key, cert: certificate.cert },
    handle('https'),
  );
  const http = createHttpServer(handle('http'));
  track(https);
  track(http);
  // A client that hangs up mid-request is no error of the server's.
  https.on('tlsClientError', () => undefined);
  await Promise.all([listen(https), listen(http)]);

  return {
    httpsPort: (https.address() as AddressInfo).port,
    httpPort: (http.address() as AddressInfo).port,
    spkiHash: certificate.spkiHash,
    setRecording: (on) => {
      recording = on;
    },
    summary: () => ({
      hosts: [...counts]
        .filter(([, c]) => c.recorded + c.replayed + c.missed > 0)
        .map(([host, c]) => ({ host, ...c }))
        .sort((a, b) => a.host.localeCompare(b.host)),
      notes: [...notes],
    }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([close(https), close(http)]);
    },
  };
}

/**
 * Chrome's flags for replay: other sites' ports 443 and 80 go to the server, any other port
 * still fails to resolve (C12), and the app's own hosts (`allow`, as in hostResolverRules) are
 * left alone. The server's key is accepted for any name.
 */
export function replayChromeArgs(
  server: Pick<ReplayServer, 'httpsPort' | 'httpPort' | 'spkiHash'>,
  allow: readonly string[],
): string[] {
  const keep = ['localhost', '127.0.0.1', '[::1]', ...allow];
  const rules = [
    `MAP *:443 127.0.0.1:${String(server.httpsPort)}`,
    `MAP *:80 127.0.0.1:${String(server.httpPort)}`,
    'MAP * ~NOTFOUND',
    ...keep.map((host) => `EXCLUDE ${host}`),
  ];
  return [
    `--host-resolver-rules=${rules.join(', ')}`,
    `--ignore-certificate-errors-spki-list=${server.spkiHash}`,
  ];
}

/**
 * The saved answer for a query: the first with the very same parameters (`exact`), or else the
 * one with the most parameters equal (cache-busters differ every time), the first on a tie.
 */
function findSaved(
  list: readonly Saved[] | undefined,
  query: readonly (readonly [string, string])[],
  exact: boolean,
): Saved | undefined {
  if (list === undefined || list.length === 0) return undefined;
  const wanted = query.map(([name, value]) => `${name}=${value}`);
  const same = list.find(
    (entry) =>
      entry.query.length === query.length &&
      entry.query.every(([name, value], i) => `${name}=${value}` === wanted[i]),
  );
  if (same !== undefined || exact) return same;
  const wantedSet = new Set(wanted);
  let best = list[0];
  let bestScore = -1;
  for (const entry of list) {
    const score = entry.query.filter(([name, value]) => wantedSet.has(`${name}=${value}`)).length;
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

/** `/a.js?b=2&a=1` → path `/a.js`, query sorted by name then value. */
function splitQuery(url: string): { path: string; query: [string, string][] } {
  const at = url.indexOf('?');
  if (at === -1) return { path: url, query: [] };
  const params = new URLSearchParams(url.slice(at + 1));
  const query = [...params].sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y));
  return { path: url.slice(0, at), query };
}

function send(
  res: ServerResponse,
  response: UpstreamResponse,
  recordedOrigin: string | undefined,
  origin: string | undefined,
): void {
  const headers: [string, string][] = [];
  for (const [name, value] of response.headers) {
    const lower = name.toLowerCase();
    if (NOT_REPLAYED.has(lower)) continue;
    // Base and PR run on different ports: an answer that named the recording page's origin
    // names this page's.
    const echoed =
      ORIGIN_ECHOES.has(lower) &&
      recordedOrigin !== undefined &&
      origin !== undefined &&
      value === recordedOrigin;
    headers.push([name, echoed ? origin : value]);
  }
  headers.push(['content-length', String(response.body.length)]);
  res.writeHead(response.status, headers.flat());
  res.end(response.body);
}

function forwardable(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const kept: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    kept[name] = value;
  }
  return kept;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REQUEST_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Fetches from the real site with Node's own DNS. The body is kept as sent (no decompressing). */
export const fetchUpstream: Upstream = (request) =>
  new Promise((resolve, reject) => {
    const send = request.scheme === 'https' ? httpsRequest : httpRequest;
    const [hostname, port] = splitHost(request.host);
    const outgoing = send(
      {
        hostname,
        ...(port === undefined ? {} : { port }),
        method: request.method,
        path: request.path,
        headers: { ...request.headers, host: request.host },
        servername: hostname,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          // Past the cap it won't be kept anyway; stop reading rather than fill memory.
          if (size > MAX_ANSWER_BYTES + 1) {
            incoming.destroy(new Error(`answer over ${megabytes(MAX_ANSWER_BYTES)}`));
            return;
          }
          chunks.push(chunk);
        });
        incoming.on('error', reject);
        incoming.on('end', () => {
          const pairs: [string, string][] = [];
          const raw = incoming.rawHeaders;
          for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i] ?? '', raw[i + 1] ?? '']);
          resolve({
            status: incoming.statusCode ?? 502,
            headers: pairs,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    outgoing.on('timeout', () => outgoing.destroy(new Error('no answer in 15 s')));
    outgoing.on('error', reject);
    outgoing.end(request.body);
  });

/** `cdn.example.com:8443` → name and port; IPv6 in brackets kept whole. */
function splitHost(host: string): [string, number | undefined] {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(host);
  if (match === null) return [host, undefined];
  return [match[1] ?? host, match[2] === undefined ? undefined : Number(match[2])];
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function megabytes(bytes: number): string {
  return `${String(Math.round(bytes / (1024 * 1024)))} MB`;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0]?.slice(0, 120) ?? message;
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}
