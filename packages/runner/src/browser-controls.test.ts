import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as vm from 'node:vm';

import type { Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  blockThirdParties,
  browserControlScript,
  hostAllowed,
  runSeed,
  watchUnresolvedHosts,
  type RoutableContext,
} from './browser-controls.js';
import { launchBrowser } from './browser.js';
import { hostResolverRules } from './study.js';

/** 1 January 2026, 12:00 UTC: the date every test page starts at. */
const START_TIME = Date.UTC(2026, 0, 1, 12);
const SEED = 20_261_208;

const TEN_RANDOMS = 'Array.from({ length: 10 }, () => Math.random())';

/**
 * A vm context stands in for a browser page: it has its own Date and Math, like a page. It has
 * no crypto or DOMException, so it gets a stand-in crypto (whose methods the script must replace)
 * and Node's DOMException.
 */
function newContext(pageCrypto: object = standInCrypto()): vm.Context {
  return vm.createContext({ crypto: pageCrypto, DOMException });
}

/** A crypto like a secure page's, before the script runs: both methods present. */
function standInCrypto(): object {
  return {
    getRandomValues: () => {
      throw new Error('the stand-in getRandomValues ran');
    },
    randomUUID: () => 'the stand-in randomUUID ran',
  };
}

/** Runs the control script in the context. */
function install(context: vm.Context, startTime = START_TIME, seed = SEED): void {
  vm.runInContext(browserControlScript({ startTime, seed }), context);
}

/** A fresh stand-in page with the controls installed. */
function controlledContext(seed = SEED): vm.Context {
  const context = newContext();
  install(context, START_TIME, seed);
  return context;
}

/** Runs JavaScript in the context and gives back its value. */
function run(context: vm.Context, code: string): unknown {
  return vm.runInContext(code, context);
}

/** Like run, for code whose value is a number. */
function runNumber(context: vm.Context, code: string): number {
  const value = run(context, code);
  if (typeof value !== 'number') throw new Error(`${code} gave ${String(value)}, not a number`);
  return value;
}

/** Like run, for code whose value is an array or typed array: copied into a plain local array. */
function runList(context: vm.Context, code: string): unknown[] {
  return Array.from(run(context, code) as ArrayLike<unknown>);
}

/** What `code` throws in the context, as [constructor name, error name], or 'nothing'. */
function thrownBy(context: vm.Context, code: string): unknown {
  return runList(
    context,
    `(() => {
      try { ${code}; return ['nothing']; }
      catch (error) { return [error.constructor.name, error.name]; }
    })()`,
  );
}

/** A stand-in for a tab's sessionStorage: shared by the documents of one tab. */
function fakeSessionStorage(): object {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
}

/** A stand-in page in a tab (its sessionStorage) at an origin, with the controls installed. */
function documentIn(sessionStorage: object, origin: string, seed = SEED): vm.Context {
  const context = vm.createContext({
    crypto: standInCrypto(),
    DOMException,
    sessionStorage,
    location: { origin },
  });
  install(context, START_TIME, seed);
  return context;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('browserControlScript: the date', () => {
  it('starts Date.now() and new Date() at the start time, then advances in real time', async () => {
    const context = controlledContext();
    const first = runNumber(context, 'Date.now()');
    expect(first - START_TIME).toBeGreaterThanOrEqual(0);
    expect(first - START_TIME).toBeLessThan(50);
    const created = runNumber(context, 'new Date().getTime()');
    expect(created - START_TIME).toBeGreaterThanOrEqual(0);
    expect(created - START_TIME).toBeLessThan(50);

    await sleep(30);
    // Usually 30 ms or a bit more; 20 leaves room for clock rounding.
    expect(runNumber(context, 'Date.now()') - first).toBeGreaterThanOrEqual(20);
  });

  it('gives "now" as text when Date is called without new', () => {
    const context = controlledContext();
    const text = run(context, 'Date()');
    expect(typeof text).toBe('string');
    // The text has whole seconds only, so it can read up to 1 s before the start time.
    const shown = Date.parse(String(text));
    expect(shown).toBeGreaterThan(START_TIME - 1_000);
    expect(shown).toBeLessThanOrEqual(START_TIME + 50);
  });

  it('leaves dates made from arguments, Date.parse, Date.UTC and instanceof alone', () => {
    const context = newContext();
    run(context, 'globalThis.RealDate = Date');
    install(context);
    expect(run(context, 'Date === RealDate')).toBe(false);
    expect(runNumber(context, 'new Date(0).getTime()')).toBe(0);
    expect(runNumber(context, 'new Date(2020, 1, 3).getDate()')).toBe(3);
    expect(run(context, 'Date.parse === RealDate.parse && Date.UTC === RealDate.UTC')).toBe(true);
    expect(run(context, 'Date.prototype === RealDate.prototype')).toBe(true);
    expect(runNumber(context, 'Date.UTC(2020, 0, 1)')).toBe(1_577_836_800_000);
    expect(runNumber(context, "Date.parse('2020-01-01T00:00:00Z')")).toBe(1_577_836_800_000);
    expect(run(context, 'new Date() instanceof Date && new Date() instanceof RealDate')).toBe(true);
    expect(run(context, 'Date.now === Date.now')).toBe(true);
    // Code that checks whether Date is the browser's own still sees native code.
    expect(run(context, 'Function.prototype.toString.call(Date)')).toContain('[native code]');
  });

  it('keeps subclasses of Date working', () => {
    const context = controlledContext();
    const [isDay, isDate, time, year, fromZero] = runList(
      context,
      `(() => {
        class Day extends Date {
          year() { return this.getUTCFullYear(); }
        }
        const day = new Day();
        return [day instanceof Day, day instanceof Date, day.getTime(), day.year(), new Day(0).getTime()];
      })()`,
    );
    expect(isDay).toBe(true);
    expect(isDate).toBe(true);
    expect(Number(time) - START_TIME).toBeGreaterThanOrEqual(0);
    expect(Number(time) - START_TIME).toBeLessThan(50);
    expect(year).toBe(2026);
    expect(fromZero).toBe(0);
  });

  it("uses the page's own Date.now if the page puts one in place", () => {
    const context = controlledContext();
    // The page's version calls the one it replaced: that must not loop forever.
    const now = runNumber(
      context,
      `(() => {
        const shifted = Date.now;
        Date.now = () => shifted() + 1000;
        return Date.now();
      })()`,
    );
    expect(now - START_TIME).toBeGreaterThanOrEqual(1_000);
    expect(now - START_TIME).toBeLessThan(1_050);
  });
});

describe('browserControlScript: random numbers', () => {
  it('repeats Math.random for the same seed and changes it for another seed', () => {
    const first = runList(controlledContext(), TEN_RANDOMS);
    expect(runList(controlledContext(), TEN_RANDOMS)).toEqual(first);
    expect(runList(controlledContext(SEED + 1), TEN_RANDOMS)).not.toEqual(first);
    expect(new Set(first).size).toBe(10);
  });

  it('gives Math.random numbers from 0 up to, but not including, 1', () => {
    const [lowest, highest, mean] = runList(
      controlledContext(),
      `(() => {
        let lowest = 1, highest = 0, sum = 0;
        for (let index = 0; index < 10000; index++) {
          const value = Math.random();
          lowest = Math.min(lowest, value);
          highest = Math.max(highest, value);
          sum += value;
        }
        return [lowest, highest, sum / 10000];
      })()`,
    );
    expect(lowest).toBeGreaterThanOrEqual(0);
    expect(highest).toBeLessThan(1);
    // Spread over the whole range: the mean of 10,000 even draws is very close to 0.5.
    expect(mean).toBeGreaterThan(0.48);
    expect(mean).toBeLessThan(0.52);
  });

  it('keeps Math.random and crypto on separate streams', () => {
    const alone = runList(controlledContext(), TEN_RANDOMS);
    const context = controlledContext();
    run(context, 'crypto.getRandomValues(new Uint8Array(64)); crypto.randomUUID()');
    expect(runList(context, TEN_RANDOMS)).toEqual(alone);
  });

  it('fills Uint8Array and Uint32Array the same way for the same seed, in place', () => {
    const bytes = 'Array.from(crypto.getRandomValues(new Uint8Array(16)))';
    const first = runList(controlledContext(), bytes);
    expect(runList(controlledContext(), bytes)).toEqual(first);
    expect(runList(controlledContext(SEED + 1), bytes)).not.toEqual(first);
    expect(first.some((byte) => byte !== 0)).toBe(true);

    const words = 'Array.from(crypto.getRandomValues(new Uint32Array(4)))';
    expect(runList(controlledContext(), words)).toEqual(runList(controlledContext(), words));
    // The array's bytes are what's filled, so 4 words hold the same bytes as 16 bytes would.
    const wordBytes = runList(
      controlledContext(),
      'Array.from(new Uint8Array(crypto.getRandomValues(new Uint32Array(4)).buffer))',
    );
    expect(wordBytes).toEqual(first);

    const context = controlledContext();
    expect(
      run(
        context,
        '(() => { const array = new Uint8Array(4); return crypto.getRandomValues(array) === array; })()',
      ),
    ).toBe(true);
  });

  it('fills only the part of the buffer a view covers', () => {
    const [returnedSame, ...whole] = runList(
      controlledContext(),
      `(() => {
        const whole = new Uint8Array(16);
        const part = whole.subarray(4, 12);
        return [crypto.getRandomValues(part) === part, ...whole];
      })()`,
    );
    const eightBytes = runList(
      controlledContext(),
      'Array.from(crypto.getRandomValues(new Uint8Array(8)))',
    );
    expect(returnedSame).toBe(true);
    expect(whole).toEqual([0, 0, 0, 0, ...eightBytes, 0, 0, 0, 0]);
  });

  it('throws the errors Chrome throws for arrays it refuses', () => {
    const context = controlledContext();
    // Chrome 158: a TypeError for something that isn't an array view at all; a DOMException
    // named TypeMismatchError for a view that doesn't hold whole numbers.
    expect(thrownBy(context, 'crypto.getRandomValues([1, 2, 3])')).toEqual([
      'TypeError',
      'TypeError',
    ]);
    expect(thrownBy(context, 'crypto.getRandomValues(new Float32Array(4))')).toEqual([
      'DOMException',
      'TypeMismatchError',
    ]);
    expect(thrownBy(context, 'crypto.getRandomValues(new DataView(new ArrayBuffer(4)))')).toEqual([
      'DOMException',
      'TypeMismatchError',
    ]);
    // At most 65,536 bytes at a time, as in browsers.
    expect(thrownBy(context, 'crypto.getRandomValues(new Uint8Array(65537))')).toEqual([
      'DOMException',
      'QuotaExceededError',
    ]);
    expect(thrownBy(context, 'crypto.getRandomValues(new Uint8Array(65536))')).toEqual(['nothing']);
    expect(thrownBy(context, 'crypto.getRandomValues(new BigInt64Array(2))')).toEqual(['nothing']);
  });

  it('makes version 4 UUIDs that repeat for the same seed', () => {
    const uuids = '[crypto.randomUUID(), crypto.randomUUID()]';
    const [first, second] = runList(controlledContext(), uuids);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
    expect(runList(controlledContext(), uuids)).toEqual([first, second]);
  });

  it("doesn't add randomUUID where the page has none", () => {
    const context = newContext({ getRandomValues: () => undefined });
    install(context);
    expect(run(context, 'typeof crypto.randomUUID')).toBe('undefined');
    expect(runList(context, 'crypto.getRandomValues(new Uint8Array(4))')).toHaveLength(4);
  });
});

describe('browserControlScript: page loads', () => {
  const APP = 'http://localhost:3001';
  const randomsAndUuid = `[...${TEN_RANDOMS}, crypto.randomUUID()]`;

  it('gives each page load in a tab its own numbers', () => {
    const tab = fakeSessionStorage();
    const first = runList(documentIn(tab, APP), randomsAndUuid);
    const second = runList(documentIn(tab, APP), randomsAndUuid);
    const third = runList(documentIn(tab, APP), randomsAndUuid);
    expect(second).not.toEqual(first);
    expect(third).not.toEqual(first);
    expect(third).not.toEqual(second);
    // No UUID comes back on a later page.
    expect(new Set([first[10], second[10], third[10]]).size).toBe(3);
  });

  it('repeats the same numbers, load by load, in a fresh tab with the same seed', () => {
    const loads = (tab: object) => [
      runList(documentIn(tab, APP), randomsAndUuid),
      runList(documentIn(tab, APP), randomsAndUuid),
    ];
    expect(loads(fakeSessionStorage())).toEqual(loads(fakeSessionStorage()));
  });

  it('keeps frames from different origins apart, even with their own count at 0', () => {
    expect(runList(documentIn(fakeSessionStorage(), APP), TEN_RANDOMS)).not.toEqual(
      runList(documentIn(fakeSessionStorage(), 'https://other.example'), TEN_RANDOMS),
    );
  });

  it('still works where sessionStorage throws', () => {
    const throwing = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
    };
    const numbers = runList(documentIn(throwing, APP), TEN_RANDOMS);
    expect(numbers).toEqual(runList(documentIn(throwing, APP), TEN_RANDOMS));
    expect(new Set(numbers).size).toBe(10);
  });
});

describe('runSeed', () => {
  const identity = { flow: 'checkout', kind: 'timing', pair: 3 };

  it('gives the same seed for the same flow, kind and pair, so base and PR match', () => {
    expect(runSeed(SEED, identity)).toBe(runSeed(SEED, { ...identity }));
  });

  it('gives another seed for another pair, flow, kind or comparison seed', () => {
    const seeds = [
      runSeed(SEED, identity),
      runSeed(SEED, { ...identity, pair: 4 }),
      runSeed(SEED, { ...identity, flow: 'home' }),
      runSeed(SEED, { ...identity, kind: 'diagnostic' }),
      runSeed(SEED + 1, identity),
    ];
    expect(new Set(seeds).size).toBe(seeds.length);
  });

  it('gives a seed browserControlScript accepts', () => {
    for (let pair = -1; pair < 50; pair++) {
      const seed = runSeed(SEED, { ...identity, pair });
      expect(() => browserControlScript({ startTime: START_TIME, seed })).not.toThrow();
    }
  });
});

describe('browserControlScript: running twice', () => {
  it('changes nothing the second time', () => {
    const context = controlledContext();
    const controls = '[Date, Math.random, crypto.getRandomValues, crypto.randomUUID]';
    run(context, `globalThis.first = ${controls}`);
    const before = runList(context, '[Math.random(), Math.random()]');

    // Another date and seed, so any change would show.
    install(context, START_TIME + 1_000_000, SEED + 1);

    expect(run(context, `${controls}.every((value, index) => value === first[index])`)).toBe(true);
    expect(runNumber(context, 'Date.now()') - START_TIME).toBeLessThan(50);
    // The numbers carry on from where they were, rather than starting again.
    const after = runList(context, '[Math.random(), Math.random()]');
    const fourInARow = runList(
      controlledContext(),
      'Array.from({ length: 4 }, () => Math.random())',
    );
    expect([...before, ...after]).toEqual(fourInARow);
  });
});

describe('browserControlScript: options', () => {
  it('refuses a start time or seed the script cannot use', () => {
    // expect(…).toThrow() needs a function to call, so this gives one that makes the script.
    const scriptFor = (startTime: number, seed: number) => () =>
      browserControlScript({ startTime, seed });
    expect(scriptFor(START_TIME, 0)).not.toThrow();
    expect(scriptFor(START_TIME, 2 ** 32 - 1)).not.toThrow();
    expect(scriptFor(Number.NaN, SEED)).toThrow(/start time must be a whole number/);
    expect(scriptFor(START_TIME + 0.5, SEED)).toThrow(/start time must be a whole number/);
    // Past the largest time a Date can hold (8.64e15 ms).
    expect(scriptFor(9e15, SEED)).toThrow(/start time must be a whole number/);
    expect(scriptFor(START_TIME, -1)).toThrow(/seed must be a whole number from 0 to 4294967295/);
    expect(scriptFor(START_TIME, 2 ** 32)).toThrow(/seed must be a whole number/);
    expect(scriptFor(START_TIME, 1.5)).toThrow(/seed must be a whole number/);
  });
});

describe('hostAllowed', () => {
  it('matches an exact host', () => {
    expect(hostAllowed('fonts.googleapis.com', ['fonts.googleapis.com'])).toBe(true);
    expect(hostAllowed('fonts.gstatic.com', ['fonts.googleapis.com'])).toBe(false);
    expect(hostAllowed('example.com', [])).toBe(false);
  });

  it('matches any subdomain with a wildcard, but not the bare domain', () => {
    expect(hostAllowed('cdn.example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('a.b.example.com', ['*.example.com'])).toBe(true);
    expect(hostAllowed('example.com', ['*.example.com'])).toBe(false);
    expect(hostAllowed('badexample.com', ['*.example.com'])).toBe(false);
  });

  it('ignores upper and lower case', () => {
    expect(hostAllowed('Fonts.GoogleAPIs.com', ['fonts.googleapis.COM'])).toBe(true);
    expect(hostAllowed('CDN.example.com', ['*.EXAMPLE.com'])).toBe(true);
  });
});

type RouteHandler = Parameters<RoutableContext['route']>[1];

/** A stand-in browser context that keeps what blockThirdParties passes to route(). */
function fakeContext(): {
  context: RoutableContext;
  routes: { matches: (url: URL) => boolean; handler: RouteHandler }[];
} {
  const routes: { matches: (url: URL) => boolean; handler: RouteHandler }[] = [];
  const context: RoutableContext = {
    route(matches, handler) {
      routes.push({ matches, handler });
      return Promise.resolve();
    },
  };
  return { context, routes };
}

describe('blockThirdParties', () => {
  it('blocks other hosts and lets the app and allowed hosts through', async () => {
    const { context, routes } = fakeContext();
    await blockThirdParties(context, {
      appOrigin: 'http://localhost:3001',
      allow: ['fonts.googleapis.com', '*.allowed.example'],
    });
    expect(routes).toHaveLength(1);
    const blocks = (url: string): boolean | undefined => routes[0]?.matches(new URL(url));

    expect(blocks('https://cdn.other.example/x.js')).toBe(true);
    expect(blocks('http://localhost:3001/api/items?page=2')).toBe(false);
    // Same host, another port: that's another app.
    expect(blocks('http://localhost:3002/x')).toBe(true);
    expect(blocks('http://localhost/x')).toBe(true);
    expect(blocks('https://fonts.googleapis.com/css2?family=Inter')).toBe(false);
    expect(blocks('https://img.allowed.example/a.png')).toBe(false);
    expect(blocks('https://allowed.example/a.png')).toBe(true);
    // Never sent over the network, so nothing to block.
    expect(blocks('data:text/plain,hello')).toBe(false);
    expect(blocks('blob:http://localhost:3001/7c1e5a52')).toBe(false);
  });

  it('counts a default port as the same port', async () => {
    const { context, routes } = fakeContext();
    await blockThirdParties(context, { appOrigin: 'https://shop.example', allow: [] });
    const blocks = (url: string): boolean | undefined => routes[0]?.matches(new URL(url));
    expect(blocks('https://shop.example:443/cart')).toBe(false);
    expect(blocks('https://SHOP.example/cart')).toBe(false);
    // http goes to port 80, not 443.
    expect(blocks('http://shop.example/cart')).toBe(true);
  });

  it('answers with an empty 204 and records each host once, sorted', async () => {
    const { context, routes } = fakeContext();
    const blocker = await blockThirdParties(context, {
      appOrigin: 'http://localhost:3001',
      allow: [],
    });
    expect(blocker.blockedHosts()).toEqual([]);
    expect(blocker.blockedRequests()).toBe(0);

    const answers: unknown[] = [];
    const request = async (url: string): Promise<void> => {
      await routes[0]?.handler({
        fulfill: (response) => {
          answers.push(response);
          return Promise.resolve();
        },
        request: () => ({ url: () => url }),
      });
    };
    await request('https://www.zeta.example/a.js');
    await request('https://cdn.alpha.example/b.js');
    await request('https://www.zeta.example/c.js?v=2');

    const empty204 = { status: 204, body: '' };
    expect(answers).toEqual([empty204, empty204, empty204]);
    expect(blocker.blockedHosts()).toEqual(['cdn.alpha.example', 'www.zeta.example']);
    expect(blocker.blockedRequests()).toBe(3);
  });

  it("refuses an app address that isn't a full http(s) address", async () => {
    const { context } = fakeContext();
    for (const appOrigin of ['localhost:3001', 'not an address', 'ftp://localhost:3001']) {
      await expect(blockThirdParties(context, { appOrigin, allow: [] })).rejects.toThrow(
        /must be a full http:\/\/ or https:\/\/ address/,
      );
    }
  });
});

/**
 * The page for the real-browser test. Its widget script comes from another site, which the
 * blocker answers with an empty 204: a script that loads and does nothing.
 */
const PAGE = `<!doctype html>
<title>pairrun browser controls</title>
<script>window.addEventListener('load', () => { window.loaded = true; });</script>
<script src="http://third.example/widget.js"
  onload="window.widget = 'loaded'" onerror="window.widget = 'failed'"></script>
`;

describe('in a real browser', () => {
  let server: Server | undefined;
  let browser: Browser | undefined;
  let origin = '';

  beforeAll(async () => {
    const started = createServer((request, response) => {
      if (request.url === '/') {
        response.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
      } else {
        response.writeHead(404).end();
      }
    });
    server = started;
    await new Promise<void>((resolve) => {
      started.listen(0, '127.0.0.1', resolve);
    });
    const { port } = started.address() as AddressInfo;
    origin = `http://127.0.0.1:${String(port)}`;
    ({ browser } = await launchBrowser());
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    const started = server;
    if (started === undefined) return;
    started.closeAllConnections();
    await new Promise((resolve) => {
      started.close(resolve);
    });
  });

  it('blocks the other site, still loads the page, and gives the same date and numbers', async () => {
    if (browser === undefined) throw new Error('the browser did not start');
    const context = await browser.newContext();
    try {
      await context.addInitScript({
        content: browserControlScript({ startTime: START_TIME, seed: SEED }),
      });
      const blocker = await blockThirdParties(context, { appOrigin: origin, allow: [] });
      const page = await context.newPage();
      await page.goto(`${origin}/`);

      // The page's load event fired, and the empty 204 counted as a script that loaded.
      expect(await page.evaluate('window.loaded')).toBe(true);
      expect(await page.evaluate('window.widget')).toBe('loaded');
      expect(blocker.blockedHosts()).toEqual(['third.example']);
      expect(blocker.blockedRequests()).toBe(1);

      // The page started at START_TIME; loading it takes well under 10 s, even on a slow machine.
      const now = Number(await page.evaluate('Date.now()'));
      expect(now - START_TIME).toBeGreaterThanOrEqual(0);
      expect(now - START_TIME).toBeLessThan(10_000);

      // The same numbers as in Node's vm, for the same seed, origin and first page load.
      const randoms = '[Math.random(), Math.random(), Math.random()]';
      const firstLoad = () => documentIn(fakeSessionStorage(), origin);
      expect(await page.evaluate(randoms)).toEqual(runList(firstLoad(), randoms));
      expect(await page.evaluate('crypto.randomUUID()')).toBe(
        run(firstLoad(), 'crypto.randomUUID()'),
      );
    } finally {
      await context.close();
    }
  }, 30_000);

  it("with block: dns, the other site's name doesn't resolve, the page still loads, and the host is listed", async () => {
    const { browser: dnsBrowser } = await launchBrowser({ args: [hostResolverRules([])] });
    try {
      const context = await dnsBrowser.newContext();
      const watcher = watchUnresolvedHosts(context);
      const page = await context.newPage();
      await page.goto(`${origin}/`);
      expect(await page.evaluate('window.loaded')).toBe(true);
      expect(await page.evaluate('window.widget')).not.toBe('loaded');
      expect(watcher.blockedHosts()).toEqual(['third.example']);
      expect(watcher.blockedRequests()).toBe(1);
    } finally {
      await dnsBrowser.close();
    }
  }, 60_000);

  it('gives a reload new numbers, and a fresh context the same numbers again', async () => {
    if (browser === undefined) throw new Error('the browser did not start');
    const randoms = '[Math.random(), Math.random(), crypto.randomUUID()]';
    const twoLoads = async (seed: number): Promise<unknown[]> => {
      if (browser === undefined) throw new Error('the browser did not start');
      const context = await browser.newContext();
      try {
        await context.addInitScript({
          content: browserControlScript({ startTime: START_TIME, seed }),
        });
        await blockThirdParties(context, { appOrigin: origin, allow: [] });
        const page = await context.newPage();
        await page.goto(`${origin}/`);
        const first = await page.evaluate(randoms);
        await page.reload();
        return [first, await page.evaluate(randoms)];
      } finally {
        await context.close();
      }
    };
    // The base and PR runs of one pair: the same seed.
    const [baseFirst, baseReload] = await twoLoads(SEED);
    const [prFirst, prReload] = await twoLoads(SEED);
    expect(baseReload).not.toEqual(baseFirst);
    expect([prFirst, prReload]).toEqual([baseFirst, baseReload]);
    // Another pair: another seed, other numbers.
    const [otherFirst] = await twoLoads(runSeed(SEED, { flow: 'home', kind: 'timing', pair: 1 }));
    expect(otherFirst).not.toEqual(baseFirst);
  }, 30_000);
});
