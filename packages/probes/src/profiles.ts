/**
 * V8 profiles, summarised (spec §13 M24): which of the app's functions used the CPU (F3), and
 * which allocated the memory that stayed alive (F4).
 *
 * Both profiles come from V8 itself, in the browser (Chrome's DevTools Protocol) and on the
 * server (the preload's in-process inspector session), in the same shape:
 * - a CPU profile (`Profiler.stop`) is a tree of call frames with how many samples each had
 *   at the top of the stack;
 * - a sampling heap profile (`HeapProfiler.getSamplingProfile`) is a tree of call frames with
 *   the bytes of the sampled objects each allocated that are still alive.
 *
 * Call frames name a function by where it starts in the built script. A FunctionLocator turns
 * that into the app's own file, the function's first line and the lines it holds (from the
 * precise coverage's function ranges of the same script), or into the npm package whose code
 * it is. Nothing raw is kept: the summaries hold function names, files and numbers.
 */

import {
  functionLines,
  hasMap,
  packageOf,
  sourcePath,
  type LoadedScript,
  type SourceMaps,
} from './source-maps.js';

/** A function of the app's own code. */
export interface FunctionRef {
  /** Source path, as source maps give it (or the script's own path from the checkout). */
  readonly file: string;
  /** 1-based: the line it starts on. */
  readonly line: number;
  /** Its name; `''` for an anonymous function. */
  readonly fn: string;
  /** First and last line it holds, both included, when pairrun can be sure (one file). */
  readonly lines?: readonly [number, number];
}

/** What a call frame is: the app's own function, a dependency's code, or nothing pairrun knows. */
export type LocatedFrame =
  ({ readonly kind: 'own' } & FunctionRef) | { readonly kind: 'package'; readonly pkg: string };

/** A call frame as V8 reports it: 0-based line and column in the built script. */
export interface V8CallFrame {
  readonly functionName?: string;
  readonly url?: string;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly scriptId?: string;
}

/** Function ranges (character offsets) of one script, from V8's coverage. */
export type FunctionRanges = readonly (readonly [number, number])[];

/**
 * Locates call frames in the app's own code. One per side and run: it caches what it found.
 * `isOwnScript` says which scripts may hold the app's code (the app's origin in the browser,
 * the checkout on the server); `ownPath` gives a script's own path when it has no source map.
 */
export class FunctionLocator {
  readonly #maps: SourceMaps;
  readonly #isOwnScript: (url: string) => boolean;
  readonly #ownPath: (url: string) => string | undefined;
  readonly #ranges = new Map<string, FunctionRanges>();
  readonly #cache = new Map<string, Promise<LocatedFrame | undefined>>();

  constructor(
    maps: SourceMaps,
    options: {
      readonly isOwnScript: (url: string) => boolean;
      readonly ownPath?: (url: string) => string | undefined;
    },
  ) {
    this.#maps = maps;
    this.#isOwnScript = options.isOwnScript;
    this.#ownPath = options.ownPath ?? (() => undefined);
  }

  /** The script's function ranges (from coverage), so functions get the lines they hold. */
  addRanges(url: string, ranges: FunctionRanges): void {
    const known = this.#ranges.get(url) ?? [];
    this.#ranges.set(url, [...known, ...ranges]);
  }

  /** Where a call frame's function is. Never rejects. */
  locate(frame: V8CallFrame): Promise<LocatedFrame | undefined> {
    const url = frame.url ?? '';
    const line0 = frame.lineNumber ?? -1;
    const column0 = frame.columnNumber ?? -1;
    if (url === '' || line0 < 0 || column0 < 0 || !this.#isOwnScript(url)) {
      return Promise.resolve(undefined);
    }
    const key = `${url}\0${String(line0)}\0${String(column0)}\0${frame.functionName ?? ''}`;
    let found = this.#cache.get(key);
    if (found === undefined) {
      found = this.#locate(url, line0, column0, frame.functionName ?? '').catch(() => undefined);
      this.#cache.set(key, found);
    }
    return found;
  }

  async #locate(
    url: string,
    line0: number,
    column0: number,
    fn: string,
  ): Promise<LocatedFrame | undefined> {
    const script = await this.#maps.load(url);
    if (script === undefined) return undefined;
    const offset = (script.lineStarts[line0] ?? Infinity) + column0;
    if (!Number.isFinite(offset)) return undefined;
    const own = this.#ownPath(url);
    let file: string | undefined;
    let line: number | undefined;
    let name = fn;
    if (hasMap(script)) {
      const frame = await this.#maps.frame(url, line0, column0, fn);
      if (frame === undefined) {
        const pkg = await this.#maps.packageAt(url, line0, column0);
        return pkg === undefined ? undefined : { kind: 'package', pkg };
      }
      file = frame.file;
      line = frame.line;
      // Built code renames functions (`r`) or drops their names: read it from the source.
      name = await this.#maps.functionName(url, file, line, fn);
    } else {
      if (own === undefined) {
        const pkg = packageOf(sourcePath(url));
        return pkg === undefined ? undefined : { kind: 'package', pkg };
      }
      file = own;
      line = line0 + 1;
    }
    const lines = this.#lines(script, url, offset, own, file);
    return { kind: 'own', file, line, fn: name, ...(lines === undefined ? {} : { lines }) };
  }

  /** The lines the function at `offset` holds: the innermost coverage range around it. */
  #lines(
    script: LoadedScript,
    url: string,
    offset: number,
    own: string | undefined,
    file: string,
  ): readonly [number, number] | undefined {
    let best: readonly [number, number] | undefined;
    for (const range of this.#ranges.get(url) ?? []) {
      if (range[0] > offset || range[1] <= offset) continue;
      if (best === undefined || range[1] - range[0] < best[1] - best[0]) best = range;
    }
    if (best === undefined) return undefined;
    const found = functionLines(script, best[0], best[1], own);
    return found?.source === file ? found.lines : undefined;
  }
}

// ------------------------------------------------------------------------------ CPU (F3)

/** A CPU profile as V8 returns it from `Profiler.stop`. */
export interface V8CpuProfile {
  readonly nodes: readonly {
    readonly id: number;
    readonly callFrame: V8CallFrame;
    readonly hitCount?: number;
    readonly children?: readonly number[];
  }[];
  /** Microseconds. */
  readonly startTime: number;
  readonly endTime: number;
  readonly samples?: readonly number[];
  readonly timeDeltas?: readonly number[];
}

/** One of the app's functions in a CPU profile. */
export interface CpuFunction extends FunctionRef {
  /** Time with it at the top of the stack, ms. */
  readonly selfMs: number;
  /** Time with it anywhere on the stack (counted once per sample, recursion or not), ms. */
  readonly totalMs: number;
  /** The app's functions above it on its heaviest stack, nearest first (at most 5). */
  readonly callers: readonly FunctionRef[];
}

export interface CpuProfileSummary {
  /** How long the profiles ran together, ms. */
  readonly durationMs: number;
  /** Samples in all, idle included. */
  readonly samples: number;
  /** Time the CPU was busy (all samples but idle), ms. */
  readonly busyMs: number;
  /** At most MAX_CPU_FUNCTIONS of the app's functions, most self time first. */
  readonly functions: readonly CpuFunction[];
  /** Self time in each npm package's code, ms (F10). */
  readonly packages: Readonly<Record<string, number>>;
}

/** Functions kept per summary. */
export const MAX_CPU_FUNCTIONS = 200;
/** Callers kept per function. */
const MAX_CALLERS = 5;
/** V8's own nodes, which are no code of anyone's. */
const IDLE = '(idle)';

/** A function's key: file, name and first line. */
export function functionKey(ref: Pick<FunctionRef, 'file' | 'fn' | 'line'>): string {
  return `${ref.file}\0${ref.fn}\0${String(ref.line)}`;
}

function refOf(found: Extract<LocatedFrame, { kind: 'own' }>): FunctionRef {
  return {
    file: found.file,
    line: found.line,
    fn: found.fn,
    ...(found.lines === undefined ? {} : { lines: found.lines }),
  };
}

/**
 * Sums up CPU profiles of one run (several pages, or several steps of one page) into the app's
 * functions: self time, total time, the lines each holds, its callers. Never rejects.
 */
export async function summarizeCpuProfiles(
  profiles: readonly V8CpuProfile[],
  locator: FunctionLocator,
): Promise<CpuProfileSummary> {
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  const refs = new Map<string, FunctionRef>();
  const callers = new Map<string, { readonly ms: number; readonly list: FunctionRef[] }>();
  const packages = new Map<string, number>();
  let durationMs = 0;
  let samples = 0;
  let busyMs = 0;
  for (const profile of profiles) {
    const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
    const parent = new Map<number, number>();
    for (const node of profile.nodes) {
      for (const child of node.children ?? []) parent.set(child, node.id);
    }
    const ms = Math.max(0, (profile.endTime - profile.startTime) / 1000);
    durationMs += ms;
    const hits = hitsOf(profile);
    let count = 0;
    for (const n of hits.values()) count += n;
    samples += count;
    if (count === 0) continue;
    const msPerSample = ms / count;
    // Each node's function, found once.
    const located = new Map<number, LocatedFrame | undefined>();
    for (const node of profile.nodes) located.set(node.id, await locator.locate(node.callFrame));
    for (const [id, n] of hits) {
      const node = nodes.get(id);
      if (node === undefined || n === 0) continue;
      if (node.callFrame.functionName === IDLE) continue;
      const time = n * msPerSample;
      busyMs += time;
      const top = located.get(id);
      if (top?.kind === 'package') packages.set(top.pkg, (packages.get(top.pkg) ?? 0) + time);
      // Walk up: the first of the app's functions gets the self time (a dependency's code
      // called by the app is the dependency's), every one of them total time, once each.
      const seen = new Set<string>();
      const stack: FunctionRef[] = [];
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
        const found = located.get(at);
        if (found?.kind !== 'own') continue;
        const key = functionKey(found);
        if (!refs.has(key)) refs.set(key, refOf(found));
        if (seen.has(key)) continue;
        seen.add(key);
        stack.push(refs.get(key) ?? refOf(found));
        total.set(key, (total.get(key) ?? 0) + time);
      }
      const innermost = stack[0];
      if (top?.kind === 'own' && innermost !== undefined) {
        const key = functionKey(innermost);
        self.set(key, (self.get(key) ?? 0) + time);
        const known = callers.get(key);
        if (known === undefined || known.ms < time) {
          callers.set(key, { ms: time, list: stack.slice(1, 1 + MAX_CALLERS) });
        }
      }
    }
  }
  const keys = [...refs.keys()];
  const byScore = (key: string): number => (self.get(key) ?? 0) * 2 + (total.get(key) ?? 0) / 4;
  keys.sort((a, b) => byScore(b) - byScore(a) || a.localeCompare(b));
  const functions: CpuFunction[] = keys.slice(0, MAX_CPU_FUNCTIONS).flatMap((key) => {
    const ref = refs.get(key);
    if (ref === undefined) return [];
    return [
      {
        ...ref,
        selfMs: round(self.get(key) ?? 0),
        totalMs: round(total.get(key) ?? 0),
        // A caller keeps its lines: the cause rule looks for a changed line in it.
        callers: callers.get(key)?.list ?? [],
      },
    ];
  });
  functions.sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs);
  return {
    durationMs: round(durationMs),
    samples,
    busyMs: round(busyMs),
    functions,
    packages: Object.fromEntries(
      [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, round(v)]),
    ),
  };
}

/** Samples per node: from the samples list when there is one, else V8's hit counts. */
function hitsOf(profile: V8CpuProfile): Map<number, number> {
  const hits = new Map<number, number>();
  if (profile.samples !== undefined && profile.samples.length > 0) {
    for (const id of profile.samples) hits.set(id, (hits.get(id) ?? 0) + 1);
    return hits;
  }
  for (const node of profile.nodes) {
    if ((node.hitCount ?? 0) > 0) hits.set(node.id, node.hitCount ?? 0);
  }
  return hits;
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

// ----------------------------------------------------------------------- memory (F4)

/** A sampling heap profile as V8 returns it from `HeapProfiler.getSamplingProfile`. */
export interface V8SamplingHeapProfile {
  readonly head: V8SamplingNode;
}

export interface V8SamplingNode {
  readonly callFrame: V8CallFrame;
  /** Bytes of the sampled objects this function allocated that are still alive. */
  readonly selfSize: number;
  readonly children?: readonly V8SamplingNode[];
}

/** Where kept memory was allocated: the innermost of the app's own functions on the stack. */
export interface AllocationSite extends FunctionRef {
  /** Bytes still alive (V8's estimate from its samples). */
  readonly bytes: number;
  /** The app's functions on the allocating stack, innermost first (this one first, at most 5). */
  readonly stack: readonly FunctionRef[];
}

export interface HeapSamplingSummary {
  /** Bytes alive in all, as sampled. */
  readonly bytes: number;
  /** At most MAX_ALLOCATION_SITES sites, most bytes first. */
  readonly sites: readonly AllocationSite[];
  /** Bytes allocated by an npm package's code with none of the app's on the stack (F10). */
  readonly packages: Readonly<Record<string, number>>;
  /** Bytes with neither the app's code nor a package's on the stack (the browser, V8, the framework's runtime). */
  readonly otherBytes: number;
}

export const MAX_ALLOCATION_SITES = 50;
const MAX_SITE_STACK = 5;

/** Sums up a sampling heap profile by allocation site. Never rejects. */
export async function summarizeHeapSampling(
  profile: V8SamplingHeapProfile,
  locator: FunctionLocator,
): Promise<HeapSamplingSummary> {
  const sites = new Map<string, { ref: FunctionRef; bytes: number; stack: FunctionRef[] }>();
  const packages = new Map<string, number>();
  let otherBytes = 0;
  let bytes = 0;
  // Depth-first, with the located frames of the path from the root.
  const walk = async (node: V8SamplingNode, path: readonly LocatedFrame[]): Promise<void> => {
    const here = await locator.locate(node.callFrame);
    const stack = here === undefined ? path : [...path, here];
    if (node.selfSize > 0) {
      bytes += node.selfSize;
      const own: FunctionRef[] = [];
      let pkg: string | undefined;
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i];
        if (frame === undefined) continue;
        if (frame.kind === 'own') {
          if (!own.some((r) => functionKey(r) === functionKey(frame))) own.push(refOf(frame));
          if (own.length >= MAX_SITE_STACK) break;
        } else if (own.length === 0) pkg ??= frame.pkg;
      }
      const innermost = own[0];
      if (innermost !== undefined) {
        const key = functionKey(innermost);
        const site = sites.get(key) ?? { ref: innermost, bytes: 0, stack: own };
        site.bytes += node.selfSize;
        sites.set(key, site);
      } else if (pkg !== undefined) {
        packages.set(pkg, (packages.get(pkg) ?? 0) + node.selfSize);
      } else otherBytes += node.selfSize;
    }
    for (const child of node.children ?? []) await walk(child, stack);
  };
  await walk(profile.head, []);
  const list = [...sites.values()]
    .sort((a, b) => b.bytes - a.bytes || functionKey(a.ref).localeCompare(functionKey(b.ref)))
    .slice(0, MAX_ALLOCATION_SITES)
    .map((site) => ({ ...site.ref, bytes: site.bytes, stack: site.stack }));
  return {
    bytes,
    sites: list,
    packages: Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b))),
    otherBytes,
  };
}

/** Several processes' heap summaries as one (sites with the same function added up). */
export function mergeHeapSamplings(
  list: readonly HeapSamplingSummary[],
): HeapSamplingSummary | undefined {
  if (list.length <= 1) return list[0];
  const sites = new Map<string, AllocationSite>();
  const packages = new Map<string, number>();
  let bytes = 0;
  let otherBytes = 0;
  for (const summary of list) {
    bytes += summary.bytes;
    otherBytes += summary.otherBytes;
    for (const [pkg, n] of Object.entries(summary.packages)) {
      packages.set(pkg, (packages.get(pkg) ?? 0) + n);
    }
    for (const site of summary.sites) {
      const key = functionKey(site);
      const known = sites.get(key);
      sites.set(key, known === undefined ? site : { ...known, bytes: known.bytes + site.bytes });
    }
  }
  return {
    bytes,
    sites: [...sites.values()]
      .sort((a, b) => b.bytes - a.bytes || functionKey(a).localeCompare(functionKey(b)))
      .slice(0, MAX_ALLOCATION_SITES),
    packages: Object.fromEntries([...packages].sort(([a], [b]) => a.localeCompare(b))),
    otherBytes,
  };
}
