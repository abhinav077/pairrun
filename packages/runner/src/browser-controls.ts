/**
 * Two things every run's browser context gets, the same on both sides, so the
 * base and the PR see the same world:
 *
 * - A fixed date and repeatable random numbers (spec C8). An init script runs in
 *   every frame before the page's own scripts: `Date` starts at a fixed time and
 *   then advances in real time, and `Math.random`, `crypto.getRandomValues` and
 *   `crypto.randomUUID` give repeatable numbers. The base and PR runs of one pair
 *   see the same numbers; other pairs, and each new page load within a run, see
 *   different ones, so IDs an app makes in the browser don't repeat. Playwright's `clock`
 *   isn't used: it also fakes timers, `performance.now()` and animation frames,
 *   which would change the very timings pairrun measures. Here only the calendar
 *   date moves; timers, `performance.now()` and `requestAnimationFrame` stay native.
 * - Other sites blocked (spec C12). A request to any host other than the app's
 *   own (and the hosts in `network.allow`) gets an empty 204 answer, so a slow ad
 *   or chat widget can't make one side look slower. The PR comment lists the
 *   blocked hosts.
 *
 * Known limits, the same on both sides:
 * - Only the browser's clock is controlled, not the server's.
 * - Web workers and service workers keep the real date and random numbers.
 * - Page loads are counted in the tab's sessionStorage (key `pairrun:documents`),
 *   so the app can see that key. A new tab starts counting again from 0, and so
 *   does a page where sessionStorage can't be used.
 * - WebSockets aren't blocked. Requests that go through the page's own service
 *   worker aren't seen either.
 * - Playwright turns off the browser's HTTP cache while routing is on.
 * - Calls the app's server makes to other sites aren't blocked.
 */

export interface BrowserControlOptions {
  /** What Date.now() returns when each document starts (ms since 1970); it advances in real time. */
  readonly startTime: number;
  /**
   * Seed for Math.random, crypto.getRandomValues and crypto.randomUUID: a whole number from 0 to
   * 4294967295 (2³² − 1).
   */
  readonly seed: number;
}

/** The largest time a Date can hold, either side of 1970: 8.64e15 ms, about 275,000 years. */
const MAX_DATE_MS = 8.64e15;

/** The largest seed: the generator's state is a 32-bit number. */
const MAX_SEED = 2 ** 32 - 1;

/** What a run is, for runSeed: the base and PR runs of one pair share all three. */
export interface RunIdentity {
  readonly flow: string;
  readonly kind: string;
  /** The pair index (or diagnostic run index, or −1 for warm-ups). */
  readonly pair: number;
}

/**
 * The seed for one run (spec C8): the comparison's seed mixed with the flow, the kind of run and
 * the pair index. The base and PR runs of a pair get the same seed, so they see the same numbers;
 * other pairs and flows get other seeds, so IDs made in the browser don't repeat from run to run.
 */
export function runSeed(seed: number, run: RunIdentity): number {
  // FNV-1a, 32 bits: a tiny, repeatable hash. Not secure, and doesn't need to be.
  let hash = 0x811c9dc5;
  for (const char of `${String(seed)}|${run.kind}|${String(run.pair)}|${run.flow}`) {
    hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The init script for `context.addInitScript({ content })` (spec C8). It runs in every frame
 * before the page's own scripts. Each document's date starts at `startTime` and advances in real
 * time. Each document's random numbers come from `seed`, mixed with the document's origin and how
 * many documents the tab loaded before it, so a reload or the next page gives new numbers, while
 * a fresh browser context with the same seed gives the same numbers again.
 */
export function browserControlScript(options: BrowserControlOptions): string {
  checkControlOptions(options);
  return `(${CONTROLS})(${String(options.startTime)}, ${String(options.seed)});\n`;
}

/** Throws a plain error for a start time or seed the script can't use. */
function checkControlOptions({ startTime, seed }: BrowserControlOptions): void {
  if (!Number.isInteger(startTime) || Math.abs(startTime) > MAX_DATE_MS) {
    throw new Error(
      `The browser's start time must be a whole number of ms since 1970 that a Date can hold, got ${String(startTime)}.`,
    );
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > MAX_SEED) {
    throw new Error(
      `The random seed must be a whole number from 0 to ${String(MAX_SEED)}, got ${String(seed)}.`,
    );
  }
}

/**
 * The script itself: plain browser JavaScript, kept in a string so it runs exactly as written.
 * It's a function of the start time and the seed, which browserControlScript calls right away.
 */
const CONTROLS = `(startTime, seed) => {
  // Run once per document, even if the script is added twice.
  const INSTALLED = Symbol.for('pairrun.browserControls');
  if (globalThis[INSTALLED] === true) return;
  Object.defineProperty(globalThis, INSTALLED, { value: true });

  // Puts a replacement in place. It stays writable and configurable like the
  // original, so the page can still put its own in place.
  const replace = (owner, name, value) => {
    Object.defineProperty(owner, name, { value, writable: true, configurable: true });
  };

  // ---- The date: starts at startTime, then advances in real time ----

  const RealDate = Date;
  // Kept, so the shifted clock never calls a Date.now the page put in place.
  const realNow = Date.now;
  const realStart = realNow();
  function now() {
    return startTime + (realNow() - realStart);
  }

  // The Proxy changes only the ways of asking for "now". Everything else
  // (Date.prototype, Date.parse, Date.UTC, instanceof) is still the real Date.
  const ControlledDate = new Proxy(RealDate, {
    // new Date() with no arguments means "now"; with arguments it's left alone.
    // Passing newTarget on keeps subclasses working (class Day extends Date {}).
    construct(target, args, newTarget) {
      const dateArgs = args.length === 0 ? [now()] : args;
      return Reflect.construct(target, dateArgs, newTarget);
    },
    // Date() without new gives "now" as text.
    apply() {
      return new RealDate(now()).toString();
    },
    // Date.now gives the shifted time, unless the page has put its own Date.now in place.
    get(target, property, receiver) {
      if (property === 'now' && target.now === realNow) return now;
      return Reflect.get(target, property, receiver);
    },
  });
  replace(globalThis, 'Date', ControlledDate);

  // ---- Random numbers: the same in every run, starting from seed ----

  // mulberry32: a tiny generator with 32 bits of state. Fast and repeatable, not
  // secure. Each call gives a whole number from 0 to 2^32 - 1.
  const generator = (start) => {
    let state = start | 0;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), state | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) >>> 0;
    };
  };
  // Which page load this is in the tab, counted in sessionStorage: each load gets
  // its own numbers, so IDs made on one page don't come back on the next. A fresh
  // browser context starts from 0, so the base and PR runs count alike. Where
  // sessionStorage can't be used (a sandboxed frame, a data: page), it's 0.
  let documentNumber = 0;
  try {
    const storage = globalThis.sessionStorage;
    if (storage !== undefined && storage !== null) {
      const KEY = 'pairrun:documents';
      documentNumber = Number(storage.getItem(KEY)) || 0;
      storage.setItem(KEY, String(documentNumber + 1));
    }
  } catch {
    documentNumber = 0;
  }
  // Frames from another origin have their own sessionStorage, so their count
  // starts at 0 too; mixing in the origin keeps their numbers apart.
  let origin = '';
  try {
    origin = String(globalThis.location?.origin ?? '');
  } catch {
    origin = '';
  }
  let originHash = 0x811c9dc5; // FNV-1a, as in runSeed
  for (let index = 0; index < origin.length; index++) {
    originHash = Math.imul(originHash ^ origin.charCodeAt(index), 0x01000193);
  }

  // Math.random and crypto each get their own stream, both seeded from this
  // document's seed, so a page that calls one doesn't change what the other gives.
  const documentSeed = generator(generator(seed ^ originHash)() ^ documentNumber)();
  const seeds = generator(documentSeed);
  const nextForMath = generator(seeds());
  const nextForCrypto = generator(seeds());

  replace(Math, 'random', function random() {
    return nextForMath() / 2 ** 32; // from 0 up to, but not including, 1
  });

  // ---- crypto.getRandomValues and crypto.randomUUID ----

  // Every browser page has crypto; this check is for odd places that don't.
  const pageCrypto = globalThis.crypto;
  if (pageCrypto === undefined) return;

  // Fills a Uint8Array from the crypto stream: the top 8 bits of one number per byte.
  const fillBytes = (bytes) => {
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = nextForCrypto() >>> 24;
    }
  };

  // The getter behind Symbol.toStringTag on typed arrays. It gives the array's kind
  // ('Uint8Array'...), or undefined for anything else. Unlike instanceof, it also works
  // for arrays made in another frame.
  const kindOf = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    Symbol.toStringTag,
  ).get;
  const INTEGER_KINDS = [
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array',
  ];
  const FAILED = "Failed to execute 'getRandomValues' on 'Crypto': ";

  // Checks the array the way Chrome does, with the same errors, then fills it in place.
  function getRandomValues(array) {
    if (!ArrayBuffer.isView(array)) {
      throw new TypeError(FAILED + "parameter 1 is not of type 'ArrayBufferView'.");
    }
    if (!INTEGER_KINDS.includes(kindOf.call(array))) {
      throw new DOMException(
        FAILED + 'The provided ArrayBufferView is not an integer array type.',
        'TypeMismatchError',
      );
    }
    if (array.byteLength > 65536) {
      throw new DOMException(
        FAILED + "The ArrayBufferView's byte length (" + array.byteLength +
          ') exceeds the number of bytes of entropy available via this API (65536).',
        'QuotaExceededError',
      );
    }
    // The array's own bytes: it may be a view on just part of its buffer.
    fillBytes(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  }
  replace(pageCrypto, 'getRandomValues', getRandomValues);

  // Browsers offer randomUUID on secure pages only (https, localhost), so it's
  // replaced only where it exists.
  if (typeof pageCrypto.randomUUID !== 'function') return;
  replace(pageCrypto, 'randomUUID', function randomUUID() {
    const bytes = new Uint8Array(16);
    fillBytes(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4: made from random numbers
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant bits 10: the standard layout (RFC 9562)
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const groups = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)];
    return groups.join('-');
  });
}`;

export interface ThirdPartyBlocker {
  /** Hosts whose requests got the empty 204 so far, sorted, without duplicates. */
  blockedHosts(): string[];
  /** How many requests were answered with the empty 204 so far. */
  blockedRequests(): number;
}

/** The part of a Playwright BrowserContext blockThirdParties uses (tests pass a fake). */
export interface RoutableContext {
  route(
    url: (url: URL) => boolean,
    handler: (route: {
      fulfill(response: { status: number; body?: string }): Promise<void>;
      request(): { url(): string };
    }) => Promise<void>,
  ): Promise<unknown>;
}

/**
 * Answers every http(s) request to a host other than the app's (and not in `allow`) with an empty
 * 204 (spec C12). `appOrigin` is like 'http://localhost:3001': host AND port must match to count
 * as the app's own. Allow patterns: 'example.com' (that host only) or '*.example.com' (any
 * subdomain, not example.com itself), case-insensitive. Known limits, in the header comment:
 * WebSockets aren't covered; Playwright turns off the browser's HTTP cache when routing is on
 * (both sides alike).
 */
export async function blockThirdParties(
  context: RoutableContext,
  options: { readonly appOrigin: string; readonly allow: readonly string[] },
): Promise<ThirdPartyBlocker> {
  const app = appAddress(options.appOrigin);
  const hosts = new Set<string>();
  let requests = 0;

  const isThirdParty = (url: URL): boolean => {
    // data:, blob: and the like never leave the browser.
    if (!isWebAddress(url)) return false;
    const isApp = url.hostname === app.hostname && portOf(url) === portOf(app);
    return !isApp && !hostAllowed(url.hostname, options.allow);
  };

  await context.route(isThirdParty, async (route) => {
    // Counted before answering, so it's listed even if the page closes meanwhile.
    hosts.add(new URL(route.request().url()).hostname);
    requests++;
    await route.fulfill({ status: 204, body: '' });
  });

  return {
    blockedHosts: () => [...hosts].sort(),
    blockedRequests: () => requests,
  };
}

/** The part of a Playwright BrowserContext watchUnresolvedHosts uses (tests pass a fake). */
export interface FailingRequestsContext {
  on(
    event: 'requestfailed',
    listener: (request: { url(): string; failure(): { errorText: string } | null }) => void,
  ): unknown;
}

/**
 * For `block: dns` (noise study, study.ts): Chrome itself can't resolve other sites' names, so
 * nothing is routed; this only lists the hosts whose requests failed for that reason, the same
 * way blockThirdParties lists the ones it answered.
 */
export function watchUnresolvedHosts(context: FailingRequestsContext): ThirdPartyBlocker {
  const hosts = new Set<string>();
  let requests = 0;
  context.on('requestfailed', (request) => {
    if (request.failure()?.errorText.includes('ERR_NAME_NOT_RESOLVED') !== true) return;
    const url = URL.parse(request.url());
    if (url === null) return;
    hosts.add(url.hostname);
    requests++;
  });
  return { blockedHosts: () => [...hosts].sort(), blockedRequests: () => requests };
}

/** Blocks nothing (`block: off`, noise study only). */
export const NOTHING_BLOCKED: ThirdPartyBlocker = {
  blockedHosts: () => [],
  blockedRequests: () => 0,
};

/** True when `hostname` (no port) matches one of the allow patterns. */
export function hostAllowed(hostname: string, allow: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allow.some((pattern) => {
    const wanted = pattern.toLowerCase();
    // '*.example.com' matches every host ending in '.example.com', so not example.com itself.
    if (wanted.startsWith('*.')) return host.endsWith(wanted.slice(1));
    return host === wanted;
  });
}

/** The app's address as a URL. A mistyped address would block the app itself, so it's checked. */
function appAddress(appOrigin: string): URL {
  const url = URL.parse(appOrigin);
  if (url === null || !isWebAddress(url)) {
    throw new Error(
      `The app's address must be a full http:// or https:// address, like http://localhost:3001; got "${appOrigin}".`,
    );
  }
  return url;
}

/** True for http: and https: addresses, the only ones that go out to the network. */
function isWebAddress(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:';
}

/** The port an http(s) address connects to: its own, or the default (80 for http, 443 for https). */
function portOf(url: URL): string {
  if (url.port !== '') return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}
