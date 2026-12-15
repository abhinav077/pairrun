/**
 * Records what one run did on the network and which errors its pages raised
 * (spec D2), filed under the flow step each belongs to:
 * - every http(s) request: its normalised key, how often it was made, how
 *   often the very same request was repeated, its size, and what its response
 *   said about compression and caching;
 * - console errors, uncaught exceptions, unhandled promise rejections,
 *   4xx and 5xx responses, and requests that failed;
 * - which styles and scripts held up the page's first paint (D2.6), from the
 *   page's own resource timing (`renderBlockingStatus`, Chrome 107+).
 *
 * It also counts the requests in flight itself, for the settle wait that ends
 * every step: `page.waitForLoadState('networkidle')` can return while a
 * client-side navigation's request is still running. A request is in flight
 * until its response arrives (its status and headers), not until its body has
 * been read: Chrome reports a `fetch` as finished only once the page reads the
 * body or throws the response away, which for a body nobody reads happens
 * whenever memory is next tidied up. A body still arriving keeps the wait
 * going anyway, because its end counts as activity.
 *
 * The context is described structurally, so this package doesn't depend on
 * Playwright and can be tested with a fake.
 */

import { createHash } from 'node:crypto';

import { scrubHeaders, scrubUrl, type HarEntry } from './har.js';
import { normalizeMessage } from './normalize-message.js';
import { requestKey } from './normalize-url.js';
import type { RequestWindow } from './queries.js';

export interface RecordableRequest {
  method(): string;
  url(): string;
  postData?(): string | null;
  /** `fetch`, `xhr`, `script`, `image`… */
  resourceType?(): string;
  headers?(): Record<string, string>;
  failure?(): { errorText: string } | null;
  sizes?(): Promise<{ responseBodySize: number }>;
}

export interface RecordableResponse {
  status(): number;
  statusText?(): string;
  headers(): Record<string, string>;
  request(): RecordableRequest;
}

export interface RecordableConsoleMessage {
  type(): string;
  text(): string;
}

export interface RecordableWebError {
  error(): { readonly name?: string; readonly message: string };
}

/** The parts of a Playwright `BrowserContext` the recorder uses. */
export interface RecordableContext {
  exposeBinding(
    name: string,
    callback: (source: unknown, arg: unknown) => unknown,
  ): Promise<unknown>;
  addInitScript(script: { content: string }): Promise<unknown>;
  on(
    event: 'request' | 'requestfinished' | 'requestfailed',
    listener: (request: RecordableRequest) => void,
  ): unknown;
  on(event: 'response', listener: (response: RecordableResponse) => void): unknown;
  on(event: 'console', listener: (message: RecordableConsoleMessage) => void): unknown;
  on(event: 'weberror', listener: (error: RecordableWebError) => void): unknown;
}

/** One kind of request in one step. */
export interface RequestCount {
  /** `METHOD normalised-url` (D2.1). */
  readonly key: string;
  /** How many times it was made in the step. */
  readonly count: number;
  /** The most times the very same request (same URL, query and body) was made (D2.2). */
  readonly same: number;
  /** Bytes of the response bodies as sent (compressed, if they were). */
  readonly bytes: number;
  /** Made by the page's code (`fetch` or XMLHttpRequest), not a file the page loads (D2.3). */
  readonly api?: true;
  /** The host, when it isn't the app's own (D2.5). */
  readonly host?: string;
  /** A text response over 1 KB came without compression (D2.4). */
  readonly uncompressed?: true;
  /** Every one was a GET that got a 2xx answer: only then do the two flags below say anything. */
  readonly cacheable?: true;
  /** Every successful GET response had a `Cache-Control` header (D2.4). */
  readonly cacheControl?: true;
  /** Every successful GET response had an `ETag` header (D2.4). */
  readonly etag?: true;
  /**
   * Bytes as sent of the key's styles and scripts that blocked the page's first paint
   * (D2.6). Missing when none did.
   */
  readonly blockingBytes?: number;
}

export type ErrorKind = 'exception' | 'rejection' | 'console' | 'http' | 'failed-request';

export interface ErrorCount {
  readonly kind: ErrorKind;
  /** Normalised (normalize-message.ts), so two builds give the same text. */
  readonly message: string;
  readonly count: number;
}

export interface StepNetwork {
  /** The step's title; `''` for what happened outside any step. */
  readonly step: string;
  readonly requests: readonly RequestCount[];
  readonly errors: readonly ErrorCount[];
  /** Set when the step's settle wait gave up: its counts may differ from run to run. */
  readonly unsettled?: true;
}

export interface SettleOptions {
  /** No request in flight for this long. Default 500 ms. */
  readonly quietMs?: number;
  /** Then this much more. Default 200 ms. */
  readonly extraMs?: number;
  /** Give up after this long (a page that polls never goes quiet). Default 5 s. */
  readonly timeoutMs?: number;
}

export const SETTLE_DEFAULTS = { quietMs: 500, extraMs: 200, timeoutMs: 5_000 } as const;

/** Name of the function the page calls to report an unhandled promise rejection. */
export const REJECTION_BINDING = '__pairrunRejection';

const REJECTION_SCRIPT = `
(() => {
  addEventListener('unhandledrejection', (event) => {
    const send = window[${JSON.stringify(REJECTION_BINDING)}];
    if (typeof send !== 'function') return;
    let message = '';
    try {
      const reason = event.reason;
      message = String(reason && reason.message !== undefined ? reason.message : reason);
    } catch {}
    send(message).catch(() => {});
  });
})();
`;

/** Name of the function the page calls with the address of a render-blocking file (D2.6). */
export const BLOCKING_BINDING = '__pairrunBlocking';

// Resource timing says which files the browser waited for before the first paint. Main
// frame only: a frame's own styles don't hold up the page's first paint.
const BLOCKING_SCRIPT = `
(() => {
  if (window.top !== window || typeof PerformanceObserver !== 'function') return;
  try {
    new PerformanceObserver((list) => {
      const send = window[${JSON.stringify(BLOCKING_BINDING)}];
      if (typeof send !== 'function') return;
      for (const entry of list.getEntries()) {
        if (entry.renderBlockingStatus === 'blocking') send(entry.name).catch(() => {});
      }
    }).observe({ type: 'resource', buffered: true });
  } catch {}
})();
`;

/** A style or a script, by its type, else by its address (D2.6). */
const BLOCKING_TYPE = /^(text\/css|(text|application)\/(x-)?(java|ecma)script)\b/i;
const BLOCKING_PATH = /\.(css|js|mjs)$/i;

/** Text responses are the ones worth compressing (D2.4). */
const TEXT_TYPE =
  /^(text\/|application\/(json|javascript|x-javascript|xml|manifest\+json|[\w.-]+\+(json|xml))|image\/svg\+xml)/i;
const UNCOMPRESSED_OVER_BYTES = 1024;
/** A page can't flood the recorder with reports. */
const MAX_BLOCKING_REPORTS = 10_000;
/** How long `result()` waits for the browser to report the last sizes. */
const SIZES_TIMEOUT_MS = 2_000;
/** The requests that reach the app's own code, and so can run database queries (spec F1). */
const APP_CODE_TYPES = ['document', 'fetch', 'xhr'];

interface RequestRecord {
  readonly step: string;
  readonly key: string;
  /** Tells the very same request from one that only shares its key. */
  readonly variant: string;
  readonly method: string;
  readonly api: boolean;
  /** `document`, `fetch`, `script`…; `''` when the browser didn't say. */
  readonly resourceType: string;
  readonly host?: string;
  /** The address as requested, to match the page's render-blocking reports. */
  readonly href: string;
  /** The page said this one blocked its first paint (D2.6). */
  blocking?: true;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  bytes?: number;
  failure?: string;
  /** For the HAR only. */
  readonly url?: string;
  readonly requestHeaders?: Record<string, string>;
  readonly started: number;
  ended?: number;
}

interface ErrorRecord {
  readonly step: string;
  kind: ErrorKind;
  /** As raised; normalised when the result is built. */
  readonly raw: string;
  readonly shown: string;
}

export class NetworkRecorder {
  readonly #appOrigin: string;
  readonly #har: boolean;
  readonly #records = new Map<RecordableRequest, RequestRecord>();
  readonly #errors: ErrorRecord[] = [];
  readonly #rejections: string[] = [];
  /** Addresses the pages reported as render-blocking, not yet matched to a request. */
  readonly #blocking: string[] = [];
  readonly #inFlight = new Set<RecordableRequest>();
  readonly #sizes: Promise<unknown>[] = [];
  readonly #steps: string[] = [''];
  readonly #unsettled = new Set<string>();
  #step = '';
  #lastActivity = 0;

  /** `appOrigin` is the side's own origin, e.g. `http://localhost:3001`. */
  constructor(appOrigin: string, options: { readonly har?: boolean } = {}) {
    this.#appOrigin = appOrigin;
    this.#har = options.har === true;
  }

  /** Call on a fresh context, before any page opens. */
  async attach(context: RecordableContext): Promise<void> {
    await context.exposeBinding(REJECTION_BINDING, (_source, arg) => {
      if (typeof arg === 'string') this.#rejections.push(arg);
    });
    await context.addInitScript({ content: REJECTION_SCRIPT });
    await context.exposeBinding(BLOCKING_BINDING, (_source, arg) => {
      if (typeof arg === 'string' && this.#blocking.length < MAX_BLOCKING_REPORTS) {
        this.#blocking.push(arg);
      }
    });
    await context.addInitScript({ content: BLOCKING_SCRIPT });
    context.on('request', (request) => {
      this.#onRequest(request);
    });
    context.on('response', (response) => {
      const record = this.#records.get(response.request());
      if (record === undefined) return;
      // Answered: no longer in flight for the settle wait (see the header comment).
      this.#inFlight.delete(response.request());
      this.#lastActivity = performance.now();
      record.status = response.status();
      record.statusText = response.statusText?.() ?? '';
      record.responseHeaders = response.headers();
      if (record.status >= 400) {
        this.#addError(record.step, 'http', `${String(record.status)} ${record.key}`);
      }
    });
    context.on('requestfinished', (request) => {
      this.#onEnd(request);
    });
    context.on('requestfailed', (request) => {
      const record = this.#onEnd(request);
      if (record === undefined) return;
      const reason = request.failure?.()?.errorText ?? 'failed';
      record.failure = reason;
      // A request cut off by leaving the page isn't an error, and a failing request to
      // another site is usually pairrun's own blocking (C12).
      if (reason.includes('ERR_ABORTED') || record.host !== undefined) return;
      this.#addError(record.step, 'failed-request', `${record.key} (${reason})`);
    });
    context.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      // Chrome's own line for a failed or 4xx/5xx request, which is already counted as one.
      if (text.startsWith('Failed to load resource:')) return;
      this.#addError(this.#step, 'console', text);
    });
    context.on('weberror', (webError) => {
      const error = webError.error();
      const named =
        error.name === undefined || error.name === '' || error.name === 'Error'
          ? error.message
          : `${error.name}: ${error.message}`;
      this.#addError(this.#step, 'exception', error.message, named);
    });
  }

  /** Everything from now on belongs to this step. */
  startStep(name: string): void {
    this.#step = name;
    if (!this.#steps.includes(name)) this.#steps.push(name);
  }

  /** The step is over: what follows is outside any step until the next one starts. */
  endStep(): void {
    this.#step = '';
  }

  /** The step in progress; `''` outside steps. */
  get currentStep(): string {
    return this.#step;
  }

  /** When a request last started, was answered or ended, as `performance.now()`; 0 if none has. */
  get lastActivity(): number {
    return this.#lastActivity;
  }

  /**
   * The settle wait (spec D2): resolves once no request has been waiting for its
   * response, and none has started, been answered or ended, for `quietMs`; then `extraMs` more. False if it gave up after `timeoutMs`; the
   * requests still running then no longer hold up later waits.
   */
  async settle(options: SettleOptions = {}): Promise<boolean> {
    const { quietMs, extraMs, timeoutMs } = { ...SETTLE_DEFAULTS, ...options };
    const started = performance.now();
    let settled = true;
    for (;;) {
      const now = performance.now();
      const quietFor = now - Math.max(started, this.#lastActivity);
      if (this.#inFlight.size === 0 && quietFor >= quietMs) break;
      if (now - started >= timeoutMs) {
        settled = false;
        this.#inFlight.clear();
        this.#unsettled.add(this.#step);
        break;
      }
      await sleep(this.#inFlight.size === 0 ? Math.min(quietMs - quietFor, 25) : 25);
    }
    if (extraMs > 0) await sleep(extraMs);
    return settled;
  }

  /** The run's requests and errors per step, in the order the steps first ran. */
  async result(): Promise<{ readonly requests: number; readonly steps: StepNetwork[] }> {
    // The last sizes may still be on their way from the browser.
    await Promise.race([Promise.allSettled(this.#sizes), sleep(SIZES_TIMEOUT_MS)]);
    this.#markRejections();
    this.#markBlocking();
    const steps: StepNetwork[] = [];
    for (const step of this.#steps) {
      const requests = this.#requestCounts(step);
      const errors = this.#errorCounts(step);
      // Nothing happened outside the steps: leave that entry out.
      if (step === '' && this.#steps.length > 1 && requests.length === 0 && errors.length === 0) {
        continue;
      }
      // The first of steps started together ("a", then "a + b", spec D2b), with nothing of its own.
      const joined = this.#steps.some((other) => other.startsWith(`${step} + `));
      if (step !== '' && joined && requests.length === 0 && errors.length === 0) continue;
      steps.push({
        step,
        requests,
        errors,
        ...(this.#unsettled.has(step) ? { unsettled: true as const } : {}),
      });
    }
    return { requests: this.#records.size, steps };
  }

  /**
   * When each request to the app's own pages and API started and ended, in start order: the
   * database probe uses it to say which request a query ran during (spec F1). Files the page
   * loads (scripts, images…) are left out: serving them runs no queries.
   */
  requestWindows(): RequestWindow[] {
    return [...this.#records.values()]
      .filter((record) => record.host === undefined && APP_CODE_TYPES.includes(record.resourceType))
      .sort((a, b) => a.started - b.started)
      .map((record) => ({
        key: record.key,
        started: record.started,
        ...(record.ended === undefined ? {} : { ended: record.ended }),
      }));
  }

  /** The run's requests for a saved network file, scrubbed (I6). Empty unless `har` was set. */
  harEntries(): HarEntry[] {
    if (!this.#har) return [];
    return [...this.#records.values()].map((record) => ({
      started: record.started,
      time: record.ended === undefined ? -1 : Math.round(record.ended - record.started),
      step: record.step,
      method: record.method,
      url: scrubUrl(record.url ?? ''),
      requestHeaders: scrubHeaders(record.requestHeaders ?? {}),
      status: record.status ?? 0,
      statusText: record.statusText ?? '',
      responseHeaders: scrubHeaders(record.responseHeaders ?? {}),
      mimeType: record.responseHeaders?.['content-type'] ?? '',
      bodySize: record.responseHeaders === undefined ? -1 : bytesOf(record),
      ...(record.failure === undefined ? {} : { failure: record.failure }),
    }));
  }

  #onRequest(request: RecordableRequest): void {
    const url = URL.parse(request.url());
    // data:, blob: and the like never leave the browser.
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return;
    const method = request.method().toUpperCase();
    const body = request.postData?.() ?? '';
    const resourceType = request.resourceType?.() ?? '';
    this.#records.set(request, {
      step: this.#step,
      key: requestKey(method, url.href, this.#appOrigin),
      variant: createHash('sha1').update(`${url.pathname}${url.search}\n${body}`).digest('hex'),
      method,
      api: ['fetch', 'xhr'].includes(resourceType),
      resourceType,
      ...(url.origin === this.#appOrigin ? {} : { host: url.host }),
      href: url.href,
      ...(this.#har ? { url: url.href, requestHeaders: request.headers?.() ?? {} } : {}),
      started: Date.now(),
    });
    this.#inFlight.add(request);
    this.#lastActivity = performance.now();
  }

  #onEnd(request: RecordableRequest): RequestRecord | undefined {
    const record = this.#records.get(request);
    if (record === undefined) return undefined;
    record.ended = Date.now();
    this.#inFlight.delete(request);
    this.#lastActivity = performance.now();
    if (request.failure?.() == null && request.sizes !== undefined) {
      this.#sizes.push(
        request.sizes().then(
          (sizes) => {
            record.bytes = Math.max(0, sizes.responseBodySize);
          },
          () => undefined,
        ),
      );
    }
    return record;
  }

  #addError(step: string, kind: ErrorKind, raw: string, shown = raw): void {
    this.#errors.push({ step, kind, raw, shown });
  }

  /**
   * The browser reports an unhandled promise rejection the same way as an
   * uncaught exception; the page's own `unhandledrejection` event says which
   * ones were rejections. Only an exact match counts: a rejection with the
   * reason `undefined` must not relabel "Cannot read properties of undefined".
   * The message is tried with and without its name, because the browser reads
   * the reason `'Payment: declined'` as an error named "Payment".
   */
  #markRejections(): void {
    for (const message of this.#rejections.splice(0)) {
      const match = this.#errors.find(
        (error) => error.kind === 'exception' && (error.raw === message || error.shown === message),
      );
      if (match !== undefined) match.kind = 'rejection';
    }
  }

  /**
   * Each page load reports its own render-blocking files: each report marks the first
   * request for that address not yet marked, so a file loaded by two pages counts twice
   * only when both pages waited for it.
   */
  #markBlocking(): void {
    for (const href of this.#blocking.splice(0)) {
      for (const record of this.#records.values()) {
        if (record.href === href && record.blocking === undefined) {
          record.blocking = true;
          break;
        }
      }
    }
  }

  #requestCounts(step: string): RequestCount[] {
    const byKey = new Map<string, RequestRecord[]>();
    for (const record of this.#records.values()) {
      if (record.step !== step) continue;
      const list = byKey.get(record.key);
      if (list === undefined) byKey.set(record.key, [record]);
      else list.push(record);
    }
    return [...byKey.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, records]) => {
        const variants = new Map<string, number>();
        for (const r of records) variants.set(r.variant, (variants.get(r.variant) ?? 0) + 1);
        const host = records[0]?.host;
        const answered = records.filter(
          (r) => r.method === 'GET' && r.status !== undefined && r.status >= 200 && r.status < 300,
        );
        const everyHas = (header: string): boolean =>
          answered.length > 0 && answered.every((r) => r.responseHeaders?.[header] !== undefined);
        return {
          key,
          count: records.length,
          same: Math.max(...variants.values()),
          bytes: records.reduce((sum, r) => sum + bytesOf(r), 0),
          ...(records.every((r) => r.api) ? { api: true as const } : {}),
          ...(host === undefined ? {} : { host }),
          ...(answered.length > 0 ? { cacheable: true as const } : {}),
          ...(records.some(isUncompressedText) ? { uncompressed: true as const } : {}),
          ...(everyHas('cache-control') ? { cacheControl: true as const } : {}),
          ...(everyHas('etag') ? { etag: true as const } : {}),
          ...blockingOf(records),
        };
      });
  }

  #errorCounts(step: string): ErrorCount[] {
    const counts = new Map<string, ErrorCount>();
    for (const error of this.#errors) {
      if (error.step !== step) continue;
      const message = normalizeMessage(error.shown, this.#appOrigin);
      const id = `${error.kind}\u0000${message}`;
      const entry = counts.get(id);
      counts.set(id, { kind: error.kind, message, count: (entry?.count ?? 0) + 1 });
    }
    return [...counts.values()].sort((a, b) =>
      a.kind === b.kind ? (a.message < b.message ? -1 : 1) : a.kind < b.kind ? -1 : 1,
    );
  }
}

/** The key's render-blocking bytes, styles and scripts only (D2.6). */
function blockingOf(records: readonly RequestRecord[]): { blockingBytes?: number } {
  const bytes = records
    .filter((r) => r.blocking === true && isStyleOrScript(r))
    .reduce((sum, r) => sum + bytesOf(r), 0);
  return bytes > 0 ? { blockingBytes: bytes } : {};
}

function isStyleOrScript(record: RequestRecord): boolean {
  const type = record.responseHeaders?.['content-type'] ?? '';
  if (type !== '') return BLOCKING_TYPE.test(type);
  return BLOCKING_PATH.test(URL.parse(record.href)?.pathname ?? '');
}

function isUncompressedText(record: RequestRecord): boolean {
  const headers = record.responseHeaders;
  if (headers === undefined || record.status === undefined) return false;
  if (record.status < 200 || record.status >= 300) return false;
  return (
    TEXT_TYPE.test(headers['content-type'] ?? '') &&
    headers['content-encoding'] === undefined &&
    bytesOf(record) > UNCOMPRESSED_OVER_BYTES
  );
}

/**
 * The body's size as sent. The browser reports it when the request finishes; for a body the
 * page never read it may not have by the end of the run, and `Content-Length` says the same.
 */
function bytesOf(record: RequestRecord): number {
  if (record.bytes !== undefined) return record.bytes;
  const length = Number(record.responseHeaders?.['content-length'] ?? '');
  return Number.isFinite(length) && length > 0 ? length : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, Math.max(0, ms));
  });
}
