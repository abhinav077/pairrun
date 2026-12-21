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

import {
  BYTES_PER_MB,
  diffSnapshots,
  FunctionLocator,
  HEAP_SNAPSHOT_MAX_HEAP_MB,
  HEAP_SNAPSHOT_MAX_TEXT_BYTES,
  maxObjectId,
  measureHeap,
  NetworkRecorder,
  summarizeHeapSampling,
  type HeapSamplingSummary,
  type LeakEvidence,
  type RetainerStep,
  type SettleOptions,
  type SnapshotDiff,
  type SourceMaps,
  type V8SamplingHeapProfile,
} from '@pairrun/probes';
import type { Browser, BrowserContext, CDPSession, Page } from '@playwright/test';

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
  /**
   * Why the browser's readings stopped while the loops went on for the server's (§13 D4.3):
   * a page reload frees the page's heap but not the server's. `heapMb` is then empty.
   */
  readonly browserNotLooped?: string;
  /**
   * The app's Node processes' heap after each loop (§13 D4.3), MB: the sum over the processes
   * that answered after every loop. Missing when none did.
   */
  readonly serverHeapMb?: readonly number[];
  /** An evidence run (§13 F4): its readings are never compared. */
  readonly evidence?: true;
  /** What an evidence run found: where kept memory was allocated, and what holds it. */
  readonly leak?: { readonly browser?: LeakEvidence; readonly server?: LeakEvidence };
}

/** Which evidence an evidence run records (§13 F4, D4.2). */
export interface MemoryEvidenceWanted {
  readonly browser: boolean;
  readonly server: boolean;
}

/** The memory check of a comparison: which flow, its runs, and why it stopped, if it did. */
export interface MemoryReport {
  readonly flow: string;
  readonly runs: readonly MemoryRunRecord[];
  /** Why the check stopped or didn't run, e.g. "no link on /products/a leads back to /". */
  readonly stopped?: string;
  /** The evidence runs (§13 F4), base then PR, when growth was suspected. */
  readonly evidence?: readonly MemoryRunRecord[];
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
  /** Make it an evidence run (§13 F4): profile what stays, in these places. */
  readonly evidence?: MemoryEvidenceWanted;
  /** The side's scripts and source maps, to place the browser's allocating functions. */
  readonly maps?: SourceMaps;
}

/** The sampling heap profiler's interval (§13 F4), bytes. */
export const HEAP_SAMPLING_INTERVAL = 32_768;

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
  const serverLoops: (Readonly<Record<number, number>> | undefined)[] = [];
  const wanted = args.evidence;
  const browserEvidence =
    wanted?.browser === true
      ? new BrowserLeakEvidence(new URL(target.url).origin, args.maps)
      : undefined;
  let serverLeak: LeakEvidence | undefined;
  let failure: RunFailure | undefined;
  let notLooped: string | undefined;
  let browserNotLooped: string | undefined;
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

    // Once a loop loads a whole page, only the server's heap is still worth reading.
    const serverAnswered = (): boolean =>
      target.serverMemory !== undefined &&
      serverLoops.length > 0 &&
      serverLoops.every((answer) => answer !== undefined && Object.keys(answer).length > 0);
    const body = async (): Promise<void> => {
      for (let loop = 0; loop < loops; loop++) {
        // For the server alone, every loop opens its pages for real.
        looping = loop > 0 && browserNotLooped === undefined;
        await flow.body({ page, context, browser, baseURL: target.url, contextOptions });
        if (start === undefined) {
          throw new NotLooped(
            'the flow never opens a page with page.goto, so it has no start page',
          );
        }
        await goBack(page, start);
        await network.settle(args.settle);
        if (browserNotLooped === undefined) {
          if (loop === 0) {
            await page.evaluate(`window.${MARKER} = true`);
          } else if (!(await sameDocument())) {
            const why = `loop ${String(loop + 1)} loaded a whole new page (a page.goto to another address, a reload, or a link the app doesn't handle itself), which frees the memory being measured`;
            if (!serverAnswered()) throw new NotLooped(why);
            browserNotLooped = why;
          }
        }
        if (browserNotLooped === undefined) heapMb.push(await measureHeap(session));
        serverLoops.push(await target.serverMemory?.heap().catch(() => undefined));
        if (wanted === undefined) continue;
        // The evidence (§13 F4, D4.2): what's allocated from here on and stays, and two
        // snapshots, after loop 2 and after the last.
        const browserToo = browserNotLooped === undefined;
        if (loop === 0) {
          if (browserToo) await browserEvidence?.start(session);
          if (wanted.server) await target.serverMemory?.startSampling().catch(() => undefined);
        }
        if (loop === 1 && browserToo) await browserEvidence?.firstSnapshot(session, heapMb[1] ?? 0);
        if (loop === loops - 1) {
          if (browserToo) await browserEvidence?.finish(session);
          if (wanted.server) serverLeak = await serverEvidence(target);
        }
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
  const serverHeapMb = serverReadings(serverLoops);
  const browserLeak = browserNotLooped === undefined ? browserEvidence?.result() : undefined;
  const leak =
    browserLeak === undefined && serverLeak === undefined
      ? undefined
      : {
          ...(browserLeak === undefined ? {} : { browser: browserLeak }),
          ...(serverLeak === undefined ? {} : { server: serverLeak }),
        };
  return {
    flow: flow.name,
    side,
    pair: args.pair,
    sequence: args.sequence,
    heapMb: browserNotLooped === undefined ? heapMb : [],
    duration: performance.now() - started,
    ...(failure === undefined ? {} : { failure }),
    ...(notLooped === undefined ? {} : { notLooped }),
    ...(browserNotLooped === undefined ? {} : { browserNotLooped }),
    ...(serverHeapMb === undefined ? {} : { serverHeapMb }),
    ...(wanted === undefined ? {} : { evidence: true as const }),
    ...(leak === undefined ? {} : { leak }),
  };
}

/**
 * A run's server readings (§13 D4.3), MB per loop: the sum over the processes (by pid) that
 * answered after every loop; undefined when a loop has no reading or no process answered
 * every time.
 */
export function serverReadings(
  loops: readonly (Readonly<Record<number, number>> | undefined)[],
): number[] | undefined {
  if (loops.length === 0 || loops.some((loop) => loop === undefined)) return undefined;
  const present = loops.map((loop) => new Set(Object.keys(loop ?? {})));
  const pids = [...(present[0] ?? [])].filter((pid) => present.every((set) => set.has(pid)));
  if (pids.length === 0) return undefined;
  return loops.map(
    (loop) => pids.reduce((sum, pid) => sum + (loop?.[Number(pid)] ?? 0), 0) / BYTES_PER_MB,
  );
}

/** The server's allocation sites of an evidence run (F4). Never rejects. */
async function serverEvidence(target: SideTarget): Promise<LeakEvidence> {
  const take = target.serverMemory?.takeSampling;
  if (take === undefined) {
    return {
      notes: [
        "the server's allocation sites need the app's scripts, which only a plain-commands app has on this machine",
      ],
    };
  }
  const allocations = await take().catch(() => undefined);
  return allocations === undefined
    ? { notes: ['no Node process sent its allocations'] }
    : { allocations, notes: [] };
}

/** The browser's evidence in an evidence run (§13 F4, D4.2), over the page's DevTools session. */
class BrowserLeakEvidence {
  readonly #origin: string;
  readonly #maps: SourceMaps | undefined;
  readonly #notes: string[] = [];
  readonly #scripts = new Map<string, string>();
  #sampling = false;
  #firstMaxId: number | undefined;
  #allocations: HeapSamplingSummary | undefined;
  #kept: SnapshotDiff | undefined;

  constructor(origin: string, maps: SourceMaps | undefined) {
    this.#origin = origin;
    this.#maps = maps;
  }

  /** After loop 1: sample what's allocated from here on; learn the scripts' addresses. */
  async start(session: CDPSession): Promise<void> {
    try {
      session.on('Debugger.scriptParsed', (event) => {
        this.#scripts.set(event.scriptId, event.url);
      });
      await session.send('Debugger.enable');
      await session.send('HeapProfiler.startSampling', {
        samplingInterval: HEAP_SAMPLING_INTERVAL,
      });
      this.#sampling = true;
    } catch {
      this.#notes.push("the browser's heap profiler didn't start");
    }
  }

  /** After loop 2: the first snapshot, of which only the highest object id is kept. */
  async firstSnapshot(session: CDPSession, heapMb: number): Promise<void> {
    if (heapMb > HEAP_SNAPSHOT_MAX_HEAP_MB) {
      this.#notes.push(
        `no heap snapshots: the page's heap was ${heapMb.toFixed(0)} MB, over the ${String(HEAP_SNAPSHOT_MAX_HEAP_MB)} MB cap`,
      );
      return;
    }
    const text = await takeSnapshot(session);
    if (text === undefined) {
      this.#notes.push(snapshotTooBig());
      return;
    }
    try {
      this.#firstMaxId = maxObjectId(text);
    } catch {
      this.#notes.push("the first heap snapshot couldn't be read");
    }
  }

  /** After the last loop: the allocations still alive, and the second snapshot. */
  async finish(session: CDPSession): Promise<void> {
    if (this.#sampling) {
      try {
        await session.send('HeapProfiler.collectGarbage');
        const { profile } = (await session.send('HeapProfiler.getSamplingProfile')) as {
          profile: V8SamplingHeapProfile;
        };
        await session.send('HeapProfiler.stopSampling');
        this.#allocations = await this.#summarize(session, profile);
      } catch {
        this.#notes.push("the browser's allocations couldn't be read");
      }
    }
    if (this.#firstMaxId === undefined) return;
    const text = await takeSnapshot(session);
    if (text === undefined) {
      this.#notes.push(snapshotTooBig());
      return;
    }
    try {
      this.#kept = await this.#placeClosures(diffSnapshots(this.#firstMaxId, text));
    } catch {
      this.#notes.push("the second heap snapshot couldn't be read");
    }
  }

  result(): LeakEvidence {
    return {
      ...(this.#allocations === undefined ? {} : { allocations: this.#allocations }),
      ...(this.#kept === undefined ? {} : { kept: this.#kept }),
      notes: this.#notes,
    };
  }

  async #summarize(
    session: CDPSession,
    profile: V8SamplingHeapProfile,
  ): Promise<HeapSamplingSummary | undefined> {
    if (this.#maps === undefined) return undefined;
    const locator = new FunctionLocator(this.#maps, {
      isOwnScript: (url) => URL.parse(url)?.origin === this.#origin,
    });
    // Where the functions are, so allocating ones get their lines.
    try {
      await session.send('Profiler.enable');
      const coverage = (await session.send('Profiler.getBestEffortCoverage')) as {
        result: {
          url: string;
          functions: { ranges: { startOffset: number; endOffset: number }[] }[];
        }[];
      };
      for (const script of coverage.result) {
        if (URL.parse(script.url)?.origin !== this.#origin) continue;
        locator.addRanges(
          script.url,
          script.functions.flatMap((fn) => {
            const range = fn.ranges[0];
            return range === undefined ? [] : [[range.startOffset, range.endOffset] as const];
          }),
        );
      }
    } catch {
      // Functions without lines: sites still have their first line.
    }
    return summarizeHeapSampling(profile, locator);
  }

  /** Each closure on a path gets the app's own file and line. */
  async #placeClosures(diff: SnapshotDiff): Promise<SnapshotDiff> {
    const maps = this.#maps;
    const place = async (step: RetainerStep): Promise<RetainerStep> => {
      if (step.at === undefined) return step;
      const { at, ...rest } = step;
      const url = this.#scripts.get(at.scriptId);
      if (maps === undefined || url === undefined || URL.parse(url)?.origin !== this.#origin) {
        return rest;
      }
      const frame = await maps.frame(url, at.line, at.column).catch(() => undefined);
      if (frame === undefined) return rest;
      // The snapshot has the built code's name (`r`); the source has the developer's.
      const name = await maps
        .functionName(url, frame.file, frame.line, step.name)
        .catch(() => step.name);
      return {
        ...rest,
        name: name === '' ? step.name : name,
        source: { file: frame.file, line: frame.line },
      };
    };
    const groups = [];
    for (const group of diff.groups) {
      if (group.path === undefined) {
        groups.push(group);
        continue;
      }
      const path: RetainerStep[] = [];
      for (const step of group.path) path.push(await place(step));
      groups.push({ ...group, path });
    }
    return { ...diff, groups };
  }
}

function snapshotTooBig(): string {
  return `a heap snapshot was over the ${String(HEAP_SNAPSHOT_MAX_TEXT_BYTES / 1024 / 1024)} MB cap, so it was dropped`;
}

/** A heap snapshot's text; undefined when it passes the cap (D4.2). */
async function takeSnapshot(session: CDPSession): Promise<string | undefined> {
  const text = { size: 0, chunks: [] as string[], tooBig: false };
  const onChunk = (event: { chunk: string }): void => {
    if (text.tooBig) return;
    text.size += event.chunk.length;
    if (text.size > HEAP_SNAPSHOT_MAX_TEXT_BYTES) {
      text.tooBig = true;
      text.chunks = [];
    } else text.chunks.push(event.chunk);
  };
  session.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try {
    await session.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } catch {
    return undefined;
  } finally {
    session.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
  }
  return text.tooBig ? undefined : text.chunks.join('');
}
