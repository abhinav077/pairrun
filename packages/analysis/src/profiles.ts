/**
 * Profiles compared (spec §13 M24): which of the app's functions got slower (F3), and, under a
 * memory warning, which allocation sites keep more memory alive (F4) and which kinds of object
 * pile up (D4.2).
 *
 * The profiles come from runs whose numbers never feed a verdict (the diagnostic runs, the
 * memory evidence run), and there are few of them: two per side for CPU, one per side for
 * memory. So none of this is a test of its own; it says *where* a regression that the paired
 * statistics already found comes from.
 *
 * Functions are matched across the two sides by file and name; an anonymous function by its
 * first line, the PR's line moved back to base's numbering through the diff (`toBase`), so a
 * change above it doesn't make it look new.
 */

import type {
  AllocationSite,
  CpuFunction,
  CpuProfileSummary,
  FunctionRef,
  KeptGroup,
  LeakEvidence,
  RetainerStep,
} from '@pairrun/probes';

import { growthPerLoop, MEMORY_FLOOR_MB, type MemorySamples } from './memory.js';
import { median } from './median.js';

/** A slower function's extra self time must be at least this (F3), ms. */
export const SLOWER_MIN_MS = 5;
/** …and at least this share of base's. */
export const SLOWER_MIN_SHARE = 0.2;
/** Slower functions shown. */
export const MAX_SLOWER = 5;
/** An allocation site keeps at least this much more memory alive (F4), bytes. */
export const GROWN_SITE_MIN_BYTES = 256 * 1024;
/** A kept group has at least this many more objects (one per loop 3–6) (D4.2)… */
export const GROWN_GROUP_MIN_COUNT = 4;
/** …and at least this many more bytes. */
export const GROWN_GROUP_MIN_BYTES = 64 * 1024;
/** Grown sites and groups shown. */
export const MAX_GROWN = 3;

/** Moves a PR line of a file back to base's numbering, and gives base's path. */
export type ToBase = (
  file: string,
  line: number,
) => { readonly file: string; readonly line: number };

/** A function's key on its own side. */
function ownKey(ref: Pick<FunctionRef, 'file' | 'fn' | 'line'>): string {
  return ref.fn === '' ? `${ref.file}\0\0${String(ref.line)}` : `${ref.file}\0${ref.fn}`;
}

/** A PR function's key in base's terms. */
function prKey(ref: Pick<FunctionRef, 'file' | 'fn' | 'line'>, toBase: ToBase | undefined): string {
  if (toBase === undefined) return ownKey(ref);
  const moved = toBase(ref.file, ref.line);
  return ownKey({ file: moved.file, fn: ref.fn, line: moved.line });
}

/** A function whose self time grew (F3), as the PR's profile places it. */
export interface SlowerFunction extends FunctionRef {
  /** Median self time per run, ms. */
  readonly base: number;
  readonly pr: number;
  /** The app's functions above it on its heaviest stack in the PR, nearest first. */
  readonly callers: readonly FunctionRef[];
}

/** The slower functions of one place (browser or server) of one flow. */
export interface CpuComparison {
  readonly where: 'browser' | 'server';
  /** Runs compared per side. */
  readonly runs: { readonly base: number; readonly pr: number };
  /** At most MAX_SLOWER, most extra first. */
  readonly slower: readonly SlowerFunction[];
}

/**
 * The functions that got slower (F3): every PR run's self time above every base run's, the
 * median extra at least SLOWER_MIN_MS and SLOWER_MIN_SHARE of base's median.
 */
export function compareCpu(
  where: CpuComparison['where'],
  base: readonly CpuProfileSummary[],
  pr: readonly CpuProfileSummary[],
  toBase?: ToBase,
): CpuComparison | undefined {
  if (base.length === 0 || pr.length === 0) return undefined;
  const baseTimes = new Map<string, number[]>();
  base.forEach((run, index) => {
    for (const fn of run.functions) {
      const times = baseTimes.get(ownKey(fn)) ?? new Array<number>(base.length).fill(0);
      times[index] = (times[index] ?? 0) + fn.selfMs;
      baseTimes.set(ownKey(fn), times);
    }
  });
  const prTimes = new Map<string, { ref: CpuFunction; times: number[]; best: number }>();
  pr.forEach((run, index) => {
    for (const fn of run.functions) {
      const key = prKey(fn, toBase);
      const entry = prTimes.get(key) ?? {
        ref: fn,
        times: new Array<number>(pr.length).fill(0),
        best: -1,
      };
      entry.times[index] = (entry.times[index] ?? 0) + fn.selfMs;
      // The run where it took longest gives its place and callers.
      if (fn.selfMs > entry.best) {
        entry.ref = fn;
        entry.best = fn.selfMs;
      }
      prTimes.set(key, entry);
    }
  });
  const slower: SlowerFunction[] = [];
  for (const [key, entry] of prTimes) {
    const was = baseTimes.get(key) ?? new Array<number>(base.length).fill(0);
    const baseMedian = median(was);
    const prMedian = median(entry.times);
    const extra = prMedian - baseMedian;
    if (Math.min(...entry.times) <= Math.max(...was)) continue;
    if (extra < SLOWER_MIN_MS || extra < SLOWER_MIN_SHARE * baseMedian) continue;
    const { file, line, fn, lines, callers } = entry.ref;
    slower.push({
      file,
      line,
      fn,
      ...(lines === undefined ? {} : { lines }),
      callers,
      base: round(baseMedian),
      pr: round(prMedian),
    });
  }
  slower.sort((a, b) => b.pr - b.base - (a.pr - a.base) || ownKey(a).localeCompare(ownKey(b)));
  return { where, runs: { base: base.length, pr: pr.length }, slower: slower.slice(0, MAX_SLOWER) };
}

/** An allocation site keeping more memory alive in the PR (F4). */
export interface GrownSite extends FunctionRef {
  /** Bytes still alive at the end of the evidence run. */
  readonly base: number;
  readonly pr: number;
  /** The app's functions on the PR's allocating stack, innermost first. */
  readonly stack: readonly FunctionRef[];
}

/** A kind of object piling up more in the PR (D4.2). */
export interface GrownGroup {
  readonly name: string;
  readonly base: { readonly count: number; readonly bytes: number };
  readonly pr: { readonly count: number; readonly bytes: number };
  /** What holds the PR's first one. */
  readonly path?: readonly RetainerStep[];
}

/** What the evidence runs show under a memory result (§13 F4, D4.2). */
export interface LeakComparison {
  /** At most MAX_GROWN, most extra first. */
  readonly sites: readonly GrownSite[];
  /** At most MAX_GROWN, most extra bytes first; the browser only. */
  readonly kept: readonly GrownGroup[];
  /** Why something is missing, from either side's run. */
  readonly notes: readonly string[];
}

/** Compares the two sides' evidence runs (F4, D4.2). */
export function compareLeaks(
  base: LeakEvidence | undefined,
  pr: LeakEvidence | undefined,
  toBase?: ToBase,
): LeakComparison | undefined {
  if (pr === undefined) return undefined;
  const notes = [...new Set([...(base?.notes ?? []), ...pr.notes])];
  const sites: GrownSite[] = [];
  const baseSites = new Map<string, number>();
  for (const site of base?.allocations?.sites ?? []) {
    baseSites.set(ownKey(site), (baseSites.get(ownKey(site)) ?? 0) + site.bytes);
  }
  const prSites = new Map<string, AllocationSite>();
  for (const site of pr.allocations?.sites ?? []) {
    const key = prKey(site, toBase);
    const known = prSites.get(key);
    prSites.set(key, known === undefined ? site : { ...known, bytes: known.bytes + site.bytes });
  }
  for (const [key, site] of prSites) {
    const was = baseSites.get(key) ?? 0;
    if (site.bytes - was < GROWN_SITE_MIN_BYTES) continue;
    const { bytes, stack, ...ref } = site;
    sites.push({ ...ref, base: was, pr: bytes, stack });
  }
  sites.sort((a, b) => b.pr - b.base - (a.pr - a.base) || ownKey(a).localeCompare(ownKey(b)));
  const kept: GrownGroup[] = [];
  const baseGroups = new Map<string, KeptGroup>((base?.kept?.groups ?? []).map((g) => [g.name, g]));
  for (const group of pr.kept?.groups ?? []) {
    const was = baseGroups.get(group.name);
    const count = group.count - (was?.count ?? 0);
    const bytes = group.bytes - (was?.bytes ?? 0);
    if (count < GROWN_GROUP_MIN_COUNT || bytes < GROWN_GROUP_MIN_BYTES) continue;
    kept.push({
      name: group.name,
      base: { count: was?.count ?? 0, bytes: was?.bytes ?? 0 },
      pr: { count: group.count, bytes: group.bytes },
      ...(group.path === undefined ? {} : { path: group.path }),
    });
  }
  kept.sort(
    (a, b) =>
      b.pr.bytes - b.base.bytes - (a.pr.bytes - a.base.bytes) || a.name.localeCompare(b.name),
  );
  if (sites.length === 0 && kept.length === 0 && notes.length === 0) return undefined;
  return { sites: sites.slice(0, MAX_GROWN), kept: kept.slice(0, MAX_GROWN), notes };
}

/**
 * Where growth is suspected (§13 F4): the median over pairs of PR growth − base growth per loop
 * is at least the floor, for the browser's heap and for the server's.
 */
export function leakSuspected(samples: MemorySamples): { browser: boolean; server: boolean } {
  const suspected = (
    read: (run: MemorySamples['runs'][number]) => readonly number[] | undefined,
  ): boolean => {
    const byPair = new Map<number, { base?: number; pr?: number }>();
    for (const run of samples.runs) {
      if (run.failure !== undefined || run.notLooped !== undefined) continue;
      const readings = read(run);
      const growth = readings === undefined ? undefined : growthPerLoop(readings);
      if (growth === undefined) continue;
      const entry = byPair.get(run.pair) ?? {};
      entry[run.side] = growth;
      byPair.set(run.pair, entry);
    }
    const differences = [...byPair.values()].flatMap((e) =>
      e.base === undefined || e.pr === undefined ? [] : [e.pr - e.base],
    );
    return differences.length >= 2 && median(differences) >= MEMORY_FLOOR_MB;
  };
  return {
    browser: suspected((run) => run.heapMb),
    server: suspected((run) => run.serverHeapMb),
  };
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
