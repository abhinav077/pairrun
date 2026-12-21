/**
 * The load run (spec §13 D5): the API calls the flows' pages made, sent by
 * several connections at once, in short bursts that take turns between base
 * and the PR (ABBA), the idle side paused as in the timing runs.
 *
 * The flows run as one user; a server that serialises requests, holds one
 * database connection, or does too much work per request can look fine that
 * way and fall over with eight. A burst is closed-loop: each connection sends
 * its next request as soon as its last answer has been read, so a slower
 * server gets fewer requests, the way real users wait.
 *
 * What is loaded comes from the diagnostic runs: requests to the app's own
 * origin made with `fetch` or XMLHttpRequest. Only endpoints both sides made
 * are loaded, GET and HEAD unless writes are allowed. The URLs stay in memory;
 * the result keeps only the endpoints' keys (D2.1, IDs and secrets replaced).
 */

import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';

import type { StorageState } from './flow-api.js';
import type { Side } from './run-loop.js';

/** One API call a page made, as the diagnostic runs saw it. */
export interface ApiCall {
  /** `GET /api/products/:id?page` (D2.1). */
  readonly key: string;
  readonly method: string;
  /** Path and query, on the app's own origin. */
  readonly path: string;
  readonly body?: string;
  /** The request's `content-type`, for a body. */
  readonly contentType?: string;
  /** The flow whose page made it. */
  readonly flow?: string;
  /**
   * The page's own request headers, without cookies (the saved login's go instead) and
   * hop-by-hop ones. Kept in memory only.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** The origin of the side whose page made it: `Origin` and `Referer` are pointed elsewhere from it. */
  readonly origin?: string;
}

/** Request headers never sent again: cookies come from the saved login, the rest are per connection. */
const NOT_SENT = new Set([
  'cookie',
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** The headers of a page's request worth sending again (§13 D5). */
export function loadHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (NOT_SENT.has(lower) || lower.startsWith(':')) continue;
    kept[lower] = value;
  }
  return kept;
}

/** An endpoint to load: the first real request seen for its key. */
export interface LoadEndpoint extends ApiCall {
  /** How often the diagnostic runs made it, both sides together: the order endpoints are chosen. */
  readonly seen: number;
  /** The flows whose pages made it. */
  readonly flows?: readonly string[];
}

/** Most endpoints in one load run. */
export const MAX_LOAD_ENDPOINTS = 30;
/** One request's longest wait before it counts as failed. */
export const LOAD_REQUEST_TIMEOUT_MS = 10_000;
const READ_METHODS = new Set(['GET', 'HEAD']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Collects the API calls of each side's diagnostic runs: per key, how often it was made and
 * the first request seen.
 */
export class ApiCalls {
  readonly #flows = new Map<string, Set<string>>();
  readonly #seen: Record<Side, Map<string, { first: ApiCall; count: number }>> = {
    base: new Map(),
    pr: new Map(),
  };

  add(side: Side, call: ApiCall): void {
    if (call.flow !== undefined) {
      const flows = this.#flows.get(call.key) ?? new Set();
      flows.add(call.flow);
      this.#flows.set(call.key, flows);
    }
    const entry = this.#seen[side].get(call.key);
    if (entry === undefined) this.#seen[side].set(call.key, { first: call, count: 1 });
    else entry.count++;
  }

  /**
   * The endpoints to load (§13 D5): keys both sides made, GET and HEAD only unless `writes`,
   * the PR's first request for each, at most MAX_LOAD_ENDPOINTS, made most often first (then
   * by key). Also the keys left out because only one side made them.
   */
  endpoints(writes: boolean): { endpoints: LoadEndpoint[]; oneSided: string[] } {
    const allowed = (method: string): boolean =>
      READ_METHODS.has(method) || (writes && WRITE_METHODS.has(method));
    const endpoints: LoadEndpoint[] = [];
    const oneSided: string[] = [];
    const keys = new Set([...this.#seen.base.keys(), ...this.#seen.pr.keys()]);
    for (const key of keys) {
      const base = this.#seen.base.get(key);
      const pr = this.#seen.pr.get(key);
      const any = pr ?? base;
      if (any === undefined || !allowed(any.first.method)) continue;
      if (base === undefined || pr === undefined) {
        oneSided.push(key);
        continue;
      }
      endpoints.push({
        ...pr.first,
        seen: base.count + pr.count,
        flows: [...(this.#flows.get(key) ?? [])].sort(),
      });
    }
    endpoints.sort((a, b) => b.seen - a.seen || a.key.localeCompare(b.key));
    return { endpoints: endpoints.slice(0, MAX_LOAD_ENDPOINTS), oneSided: oneSided.sort() };
  }
}

/** One burst's numbers. */
export interface BurstResult {
  readonly side: Side;
  /** −1 for the warm-up burst, else the pair from 0. */
  readonly pair: number;
  /** Requests answered or failed. */
  readonly requests: number;
  /** Latency over every request that got an answer (ms, send to last byte). */
  readonly p50: number;
  readonly p95: number;
  /** Requests per second over the burst. */
  readonly rps: number;
  /** Status ≥ 500, timeouts and connection errors. */
  readonly failed: number;
  /** 4xx answers: counted, never failed (the load run has no browser to follow a login). */
  readonly clientErrors: number;
  /** Median latency per endpoint key, ms. */
  readonly endpoints: Readonly<Record<string, number>>;
  /** Why the burst couldn't run, if it couldn't (the side's app didn't get ready). */
  readonly failure?: string;
}

export interface BurstOptions {
  /** The side's app, e.g. `http://localhost:3001`. */
  readonly url: string;
  readonly endpoints: readonly LoadEndpoint[];
  readonly connections: number;
  readonly seconds: number;
  /** The `Cookie` header for the app's host, from the side's saved login. */
  readonly cookie?: string;
  readonly timeoutMs?: number;
}

interface Sample {
  readonly key: string;
  readonly ms?: number;
  readonly status?: number;
  readonly failed: boolean;
}

/** Runs one closed-loop burst and sums it up. */
export async function runBurst(
  options: BurstOptions,
  side: Side,
  pair: number,
): Promise<BurstResult> {
  const origin = new URL(options.url);
  const https = origin.protocol === 'https:';
  const agent = https
    ? new HttpsAgent({
        keepAlive: true,
        maxSockets: options.connections,
        rejectUnauthorized: false,
      })
    : new HttpAgent({ keepAlive: true, maxSockets: options.connections });
  const timeoutMs = options.timeoutMs ?? LOAD_REQUEST_TIMEOUT_MS;
  const samples: Sample[] = [];
  const started = performance.now();
  const end = started + options.seconds * 1000;
  const count = options.endpoints.length;
  try {
    await Promise.all(
      Array.from({ length: options.connections }, async (_, connection) => {
        // Each connection starts at its own place in the list, so all endpoints load at once.
        let next =
          count === 0
            ? 0
            : (connection * Math.max(1, Math.floor(count / options.connections))) % count;
        while (count > 0 && performance.now() < end) {
          const endpoint = options.endpoints[next % count];
          next++;
          if (endpoint === undefined) break;
          samples.push(await send(origin, endpoint, agent, https, options.cookie, timeoutMs));
        }
      }),
    );
  } finally {
    agent.destroy();
  }
  const elapsed = Math.max(performance.now() - started, 1) / 1000;
  return summarizeBurst(samples, side, pair, elapsed);
}

/** A burst's numbers from its samples. Exported for tests. */
export function summarizeBurst(
  samples: readonly Sample[],
  side: Side,
  pair: number,
  seconds: number,
): BurstResult {
  const answered = samples.filter((s) => !s.failed && s.ms !== undefined);
  const times = answered.map((s) => s.ms ?? 0).sort((a, b) => a - b);
  const byKey = new Map<string, number[]>();
  for (const s of answered) {
    const list = byKey.get(s.key) ?? [];
    list.push(s.ms ?? 0);
    byKey.set(s.key, list);
  }
  const endpoints: Record<string, number> = {};
  for (const [key, list] of [...byKey].sort(([a], [b]) => a.localeCompare(b))) {
    endpoints[key] = round(
      percentile(
        list.sort((a, b) => a - b),
        0.5,
      ),
    );
  }
  return {
    side,
    pair,
    requests: samples.length,
    p50: round(percentile(times, 0.5)),
    p95: round(percentile(times, 0.95)),
    rps: round(samples.length / seconds),
    failed: samples.filter((s) => s.failed).length,
    clientErrors: samples.filter((s) => !s.failed && (s.status ?? 0) >= 400).length,
    endpoints,
  };
}

/** The nearest-rank percentile of sorted values; 0 for none. */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function send(
  origin: URL,
  endpoint: LoadEndpoint,
  agent: HttpAgent,
  https: boolean,
  cookie: string | undefined,
  timeoutMs: number,
): Promise<Sample> {
  const request = https ? httpsRequest : httpRequest;
  const body =
    endpoint.body === undefined || READ_METHODS.has(endpoint.method) ? undefined : endpoint.body;
  return new Promise((resolve) => {
    const start = performance.now();
    let done = false;
    const finish = (sample: Sample): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(sample);
    };
    const outgoing = request(
      {
        protocol: origin.protocol,
        hostname: origin.hostname,
        port: origin.port,
        method: endpoint.method,
        path: endpoint.path,
        agent,
        headers: {
          accept: 'application/json, */*',
          ...sameHeaders(endpoint, origin.origin),
          ...(cookie === undefined ? {} : { cookie }),
          ...(body === undefined
            ? {}
            : {
                'content-type': endpoint.contentType ?? 'application/json',
                'content-length': Buffer.byteLength(body),
              }),
        },
      },
      (incoming) => {
        incoming.on('data', () => undefined);
        incoming.on('error', () => {
          finish({ key: endpoint.key, failed: true });
        });
        incoming.on('end', () => {
          const status = incoming.statusCode ?? 0;
          finish({
            key: endpoint.key,
            ms: performance.now() - start,
            status,
            failed: status >= 500,
          });
        });
      },
    );
    const timer = setTimeout(() => {
      outgoing.destroy();
      finish({ key: endpoint.key, failed: true });
    }, timeoutMs);
    outgoing.on('error', () => {
      finish({ key: endpoint.key, failed: true });
    });
    outgoing.end(body);
  });
}

/**
 * The page's headers for a request to `target` (an origin): `Origin` and `Referer` that named
 * the recording side's origin name the target's, since base and PR run on different ports.
 */
function sameHeaders(endpoint: LoadEndpoint, target: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
    const moved =
      endpoint.origin !== undefined &&
      (name === 'origin' || name === 'referer') &&
      value.startsWith(endpoint.origin)
        ? `${target}${value.slice(endpoint.origin.length)}`
        : value;
    headers[name] = moved;
  }
  return headers;
}

/** The `Cookie` header the side's saved login gives a request to `url`, or undefined for none. */
export function cookieHeader(state: StorageState | undefined, url: string): string | undefined {
  if (state === undefined) return undefined;
  const { hostname, protocol } = new URL(url);
  const path = '/';
  const now = Date.now() / 1000;
  const sent = state.cookies.filter((cookie) => {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase();
    const hostMatches = hostname === domain || hostname.endsWith(`.${domain}`);
    const expired = cookie.expires > 0 && cookie.expires < now;
    const secureOk = !cookie.secure || protocol === 'https:' || hostname === 'localhost';
    return hostMatches && !expired && secureOk && path.startsWith(cookie.path || '/');
  });
  if (sent.length === 0) return undefined;
  return sent.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/** The load run's settings and its side hooks (the same as a run's: C5, C10). */
export interface LoadRunOptions {
  readonly endpoints: readonly LoadEndpoint[];
  readonly connections: number;
  readonly seconds: number;
  readonly pairs: number;
  readonly sides: Record<
    Side,
    {
      readonly url: string;
      readonly cookie?: string;
      readonly beforeRun?: () => Promise<unknown>;
      readonly afterRun?: () => Promise<void>;
    }
  >;
  readonly timeoutMs?: number;
  /** Called after every burst, warm-ups included. */
  readonly onBurst?: (burst: BurstResult) => void;
  readonly signal?: AbortSignal;
}

/**
 * The bursts: one warm-up per side (thrown away by the analysis), then `pairs` pairs in ABBA
 * order. Before each burst the side is unfrozen and reset; after it, frozen again.
 */
export async function runLoad(options: LoadRunOptions): Promise<BurstResult[]> {
  const bursts: BurstResult[] = [];
  const order: [Side, number][] = [
    ['base', -1],
    ['pr', -1],
  ];
  for (let pair = 0; pair < options.pairs; pair++) {
    const sides: Side[] = pair % 2 === 0 ? ['base', 'pr'] : ['pr', 'base'];
    for (const side of sides) order.push([side, pair]);
  }
  for (const [side, pair] of order) {
    if (options.signal?.aborted === true) throw new Error('pairrun: stopped');
    const target = options.sides[side];
    let burst: BurstResult;
    try {
      await target.beforeRun?.();
      burst = await runBurst(
        {
          url: target.url,
          endpoints: options.endpoints,
          connections: options.connections,
          seconds: options.seconds,
          ...(target.cookie === undefined ? {} : { cookie: target.cookie }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        },
        side,
        pair,
      );
    } catch (error) {
      burst = {
        ...summarizeBurst([], side, pair, 1),
        failure: error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error),
      };
    } finally {
      await target.afterRun?.();
    }
    bursts.push(burst);
    options.onBurst?.(burst);
  }
  return bursts;
}
