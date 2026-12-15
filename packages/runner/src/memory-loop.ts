/**
 * Memory runs (spec D4.1): one flow, done over and over in one document, with
 * the JS heap read after each loop.
 *
 * A full page load throws the page's whole JS heap away (found in M3), so a
 * leak in a single-page app only shows while the document stays. A memory run:
 *
 * 1. runs the flow once as usual; its first `page.goto` loads the start page;
 * 2. goes back to the start page by clicking a link on the page that leads
 *    there (the app's own logo or "home" link), waits for the network to go
 *    quiet, forces garbage collection and reads the used heap;
 * 3. does that MEMORY_LOOPS times in all. From the second loop on, a
 *    `page.goto` to the page the tab is already on does nothing, so the
 *    flow's own opening `goto` doesn't reload the page.
 *
 * A marker on `window` proves the document stayed. When it didn't (the flow
 * opens another address with `goto`, reloads, or the app's links load whole
 * pages), or no link leads back, the run says why in `notLooped` and the
 * memory check stops: every other run would hit the same thing.
 */

import { measureHeap, NetworkRecorder, type SettleOptions } from '@pairrun/probes';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { useTestIdAttribute } from './browser.js';
import type { Flow } from './flow-api.js';
import { applyTimeouts, runContextOptions } from './flow-options.js';
import {
  errorMessage,
  keepOutOtherSites,
  timeLimit,
  type RunFailure,
  type Side,
  type SideTarget,
  type StrayErrors,
} from './run-loop.js';
import type { BlockMode } from './study.js';

/** Loops per memory run (D4.1): the first is dropped, a line is fitted to the other 5. */
export const MEMORY_LOOPS = 6;
/** Memory runs per side (D4.1), alternating like the timing pairs. */
export const MEMORY_RUNS = 5;

/** One memory run of one side. */
export interface MemoryRunRecord {
  readonly flow: string;
  readonly side: Side;
  /** The run's index from 0: base and PR runs with the same index form a pair. */
  readonly pair: number;
  /** Position in the whole sequence of runs, from 0. */
  readonly sequence: number;
  /**
   * The used JS heap after each loop, after garbage collection, in MB. Fewer than
   * MEMORY_LOOPS when the run stopped early.
   */
  readonly heapMb: readonly number[];
  /** Wall time of the run, in ms. */
  readonly duration: number;
  /** The flow failed. */
  readonly failure?: RunFailure;
  /** Why the loops couldn't stay in one document. The memory check stops after this run. */
  readonly notLooped?: string;
}

/** The memory check of a comparison: which flow, its runs, and why it stopped, if it did. */
export interface MemoryReport {
  readonly flow: string;
  readonly runs: readonly MemoryRunRecord[];
  /** Why the check stopped or didn't run, e.g. "no link on /products/a leads back to /". */
  readonly stopped?: string;
}

export interface MemoryRunArgs {
  readonly browser: Browser;
  readonly flow: Flow;
  readonly side: Side;
  readonly target: SideTarget;
  readonly pair: number;
  readonly sequence: number;
  /** The browser controls script (C8). */
  readonly controls: string;
  readonly allow: readonly string[];
  readonly block: BlockMode;
  readonly settle: SettleOptions;
  /** For the whole run, all loops together. */
  readonly timeoutMs: number;
  readonly loops?: number;
  readonly strays: StrayErrors;
  readonly signal?: AbortSignal;
}

/** Thrown inside a run when the loops can't stay in one document. */
class NotLooped extends Error {}

/** The property that marks the document: it survives only while the page isn't reloaded. */
const MARKER = '__pairrunMemoryDocument';

/** A page address without its `#…` part, which never loads a page. */
function withoutHash(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

/** `/products/a?x=1`: an address as the messages show it. */
function shortAddress(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * A script that gives the index, among the page's `a[href]` links, of the first
 * visible one leading to `start` in this tab, or −1. A string, because this
 * package is compiled without the DOM types.
 */
function findLinkScript(start: string): string {
  return `(() => {
    const start = ${JSON.stringify(start)};
    const links = [...document.querySelectorAll('a[href]')];
    return links.findIndex((a) => {
      const href = new URL(a.href);
      href.hash = '';
      const target = a.getAttribute('target');
      return href.href === start && (target === null || target === '' || target === '_self') && a.getClientRects().length > 0;
    });
  })()`;
}

/**
 * Goes back to `start` through a link on the page, unless the tab is there already.
 * Throws NotLooped when no link leads there.
 */
async function goBack(page: Page, start: string): Promise<void> {
  if (withoutHash(page.url()) === start) return;
  const index = await page.evaluate<number>(findLinkScript(start));
  if (index < 0) {
    throw new NotLooped(
      `no link on ${shortAddress(page.url())} leads back to ${shortAddress(start)}, where the flow starts`,
    );
  }
  await page.locator('a[href]').nth(index).click();
  await page.waitForURL((url) => withoutHash(url.href) === start);
}

/** One memory run: MEMORY_LOOPS loops of the flow in one document, with a heap reading after each. */
export async function runMemoryOnce(args: MemoryRunArgs): Promise<MemoryRunRecord> {
  const { browser, flow, side, target, signal } = args;
  const loops = args.loops ?? MEMORY_LOOPS;
  await target.beforeRun?.();
  const started = performance.now();
  const contextOptions = runContextOptions(flow.use, target.url, target.storageState);
  const restoreTestId = useTestIdAttribute(flow.use.testIdAttribute);
  const heapMb: number[] = [];
  let failure: RunFailure | undefined;
  let notLooped: string | undefined;
  let opened: BrowserContext | undefined;
  let interrupt: (error: unknown) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = reject;
  });
  interrupted.catch(() => undefined); // Only ever raced.
  const release = args.strays.capture((error) => {
    interrupt(error);
  });
  const onAbort = (): void => {
    interrupt(new Error('pairrun: stopped'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted === true) onAbort();
  const limit = timeLimit(
    args.timeoutMs,
    `pairrun: the memory run timed out after ${String(args.timeoutMs / 1000)} s`,
  );
  try {
    const context = await browser.newContext(contextOptions);
    opened = context;
    applyTimeouts(context, flow.use, 30_000);
    await context.addInitScript({ content: args.controls });
    await keepOutOtherSites(context, args.block, new URL(target.url).origin, args.allow);
    // Only for the settle wait: the heap is read once the page has stopped loading things.
    const network = new NetworkRecorder(new URL(target.url).origin);
    await network.attach(context);
    const page = await context.newPage();
    const session = await context.newCDPSession(page);

    // The start page: where the flow's first `goto` landed. Later loops skip a `goto` to the
    // page the tab is on, so the document stays.
    let start: string | undefined;
    let looping = false;
    const goto = page.goto.bind(page);
    page.goto = async (url, options) => {
      if (looping && withoutHash(new URL(url, target.url).href) === withoutHash(page.url())) {
        return null;
      }
      const response = await goto(url, options);
      start ??= withoutHash(page.url());
      return response;
    };
    const sameDocument = (): Promise<boolean> =>
      page.evaluate<boolean>(`window.${MARKER} === true`);

    const body = async (): Promise<void> => {
      for (let loop = 0; loop < loops; loop++) {
        looping = loop > 0;
        await flow.body({ page, context, browser, baseURL: target.url, contextOptions });
        if (start === undefined) {
          throw new NotLooped(
            'the flow never opens a page with page.goto, so it has no start page',
          );
        }
        await goBack(page, start);
        await network.settle(args.settle);
        if (loop === 0) {
          await page.evaluate(`window.${MARKER} = true`);
        } else if (!(await sameDocument())) {
          throw new NotLooped(
            `loop ${String(loop + 1)} loaded a whole new page (a page.goto to another address, a reload, or a link the app doesn't handle itself), which frees the memory being measured`,
          );
        }
        heapMb.push(await measureHeap(session));
      }
    };
    await Promise.race([body(), limit.promise, interrupted]);
  } catch (error) {
    if (error instanceof NotLooped) notLooped = error.message;
    else failure = { message: errorMessage(error) };
  } finally {
    limit.clear();
    release();
    signal?.removeEventListener('abort', onAbort);
    try {
      await opened?.close();
    } finally {
      restoreTestId();
      if (signal?.aborted !== true) await target.afterRun?.();
    }
  }
  return {
    flow: flow.name,
    side,
    pair: args.pair,
    sequence: args.sequence,
    heapMb,
    duration: performance.now() - started,
    ...(failure === undefined ? {} : { failure }),
    ...(notLooped === undefined ? {} : { notLooped }),
  };
}
