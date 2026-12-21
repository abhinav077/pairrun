/**
 * Memory growth (spec D4.1, warn-only): does the PR keep more JavaScript memory
 * with every loop of a flow than base does?
 *
 * Each memory run read the heap after every loop. Its "growth per loop" is the
 * slope of a straight line fitted to those readings, the first loop left out
 * (it loads the page and fills caches once). The slopes are paired by run
 * index and compared with the paired statistics (E1, E2) on the difference
 * scale, in MB per loop:
 *
 * - ⚠️ when the PR grows more (one-sided Wilcoxon p < 0.05) and the estimate is
 *   above Δ = max(0.5 MB per loop, the noise term);
 * - ✅ when the PR's own growth is within ±0.1 MB per loop, or the interval's
 *   upper bound is below Δ;
 * - ❔ otherwise.
 *
 * It never blocks and never changes the outcome. It's a test of its own, not
 * part of the Benjamini–Hochberg family (E5): one flow, one number, its own runs.
 */

import type { LeakEvidence } from '@pairrun/probes';

import type { Cause } from './causes.js';
import type { LeakComparison } from './profiles.js';
import { analyzePairs, ALPHA, seedFromString, threshold, type Interval } from '@pairrun/stats';

import { median } from './median.js';

/** The floor of Δ (D4.1): the smallest extra growth worth a warning, in MB per loop. */
export const MEMORY_FLOOR_MB = 0.5;
/** A PR growing less than this per loop, either way, always passes (D4.1). */
export const MEMORY_QUIET_MB = 0.1;
/** Readings left out at the start of each run: the first loop loads the page (D4.1). */
export const MEMORY_SKIP_LOOPS = 1;

/** One memory run, as the runner records it (MemoryRunRecord). */
export interface MemorySampleRun {
  readonly side: 'base' | 'pr';
  readonly pair: number;
  /** MB after each loop. */
  readonly heapMb: readonly number[];
  readonly failure?: { readonly message: string };
  readonly notLooped?: string;
  /** Why the browser's readings stopped while the server's went on (§13 D4.3). */
  readonly browserNotLooped?: string;
  /** The app's Node processes' heap after each loop, MB (§13 D4.3). */
  readonly serverHeapMb?: readonly number[];
  /** What an evidence run found (§13 F4, D4.2). */
  readonly leak?: { readonly browser?: LeakEvidence; readonly server?: LeakEvidence };
}

/** The memory check's runs (the runner's MemoryReport). */
export interface MemorySamples {
  readonly flow: string;
  readonly runs: readonly MemorySampleRun[];
  readonly stopped?: string;
  /** The evidence runs (§13 F4), never compared as readings. */
  readonly evidence?: readonly MemorySampleRun[];
}

export interface MemoryResult {
  readonly flow: string;
  /** Pairs with a slope on both sides. */
  readonly pairs: number;
  /** Median growth per loop of each side's runs, MB. */
  readonly base: number;
  readonly pr: number;
  /** Hodges-Lehmann estimate of PR − base growth, MB per loop, and its interval. */
  readonly shift: number;
  readonly interval: Interval;
  /** Δ in MB per loop. */
  readonly delta: number;
  /** One-sided p that the PR grows more. */
  readonly pWorse: number;
  readonly verdict: 'warning' | 'pass' | 'inconclusive';
  /** For a warning: a changed line that ran in the flow (F6, "likely"). */
  readonly cause?: Cause;
  /** Where the memory that stays was allocated, and what holds it (§13 F4, D4.2). */
  readonly leak?: LeakComparison;
}

/** Whose memory: the page's JS heap (D4.1) or the app's Node processes' (§13 D4.3). */
export type MemoryPlace = 'browser' | 'server';

export interface MemoryAnalysis {
  readonly result?: MemoryResult;
  /** Plain sentences: why there's no result, or what was left out. */
  readonly notes: readonly string[];
}

/**
 * The least-squares slope of `values` against their positions 0, 1, 2…, or undefined for
 * fewer than 2 values.
 */
export function slope(values: readonly number[]): number | undefined {
  const n = values.length;
  if (n < 2) return undefined;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((sum, v) => sum + v, 0) / n;
  let top = 0;
  let bottom = 0;
  values.forEach((y, x) => {
    top += (x - meanX) * (y - meanY);
    bottom += (x - meanX) ** 2;
  });
  return top / bottom;
}

/** A run's growth per loop: the slope of its readings after the first, or undefined. */
export function growthPerLoop(heapMb: readonly number[]): number | undefined {
  // At least 3 readings after the first: a line through 2 points has no spread to show.
  if (heapMb.length < MEMORY_SKIP_LOOPS + 3) return undefined;
  return slope(heapMb.slice(MEMORY_SKIP_LOOPS));
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * Compares base's and the PR's growth per loop (D4.1; the server's, §13 D4.3). `seed` seeds
 * the bootstrap. The server has no result and no note when no run read its heap.
 */
export function analyzeMemory(
  samples: MemorySamples,
  seed: string,
  place: MemoryPlace = 'browser',
): MemoryAnalysis {
  const { flow } = samples;
  const notes: string[] = [];
  const read = (run: MemorySampleRun): readonly number[] | undefined =>
    place === 'browser' ? run.heapMb : run.serverHeapMb;
  if (place === 'server' && !samples.runs.some((run) => read(run) !== undefined)) {
    return { notes };
  }
  const what = place === 'browser' ? 'Memory growth' : 'Server memory growth';
  const slopes = new Map<number, { base?: number; pr?: number }>();
  let failed = 0;
  for (const run of samples.runs) {
    if (run.failure !== undefined) failed++;
    const readings = read(run);
    const growth =
      run.notLooped === undefined && run.failure === undefined && readings !== undefined
        ? growthPerLoop(readings)
        : undefined;
    if (growth === undefined) continue;
    const entry = slopes.get(run.pair) ?? {};
    entry[run.side] = growth;
    slopes.set(run.pair, entry);
  }
  const pairs = [...slopes.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([, e]) =>
      e.base === undefined || e.pr === undefined ? [] : [[e.base, e.pr] as const],
    );
  if (samples.stopped !== undefined) {
    // Said once, for the browser: the server's check stopped with it.
    if (place === 'browser') {
      notes.push(`Memory growth in "${flow}" wasn't checked: ${samples.stopped}.`);
    }
    return { notes };
  }
  // Whole page loads: the browser's heap starts afresh each time, the server's doesn't.
  const reloaded = samples.runs.find((run) => run.browserNotLooped !== undefined)?.browserNotLooped;
  if (place === 'browser' && reloaded !== undefined) {
    notes.push(
      `Memory growth in "${flow}" wasn't checked in the browser: ${reloaded}. The server's memory was.`,
    );
    return { notes };
  }
  if (failed > 0 && place === 'browser') {
    notes.push(
      `"${flow}" failed in ${plural(failed, 'memory run')}; ${failed === 1 ? 'its pair was' : 'their pairs were'} left out of the memory check.`,
    );
  }
  if (pairs.length < 2) {
    notes.push(
      `${what} in "${flow}" wasn't compared: ${plural(pairs.length, 'memory run pair')} ${place === 'browser' ? 'finished on' : 'read the server on'} both sides, and it needs 2.`,
    );
    return { notes };
  }
  const base = pairs.map(([b]) => b);
  const pr = pairs.map(([, p]) => p);
  const analysis = analyzePairs(base, pr, { scale: 'diff', seed: seedFromString(seed) });
  const { delta } = threshold({
    floor: MEMORY_FLOOR_MB,
    runStandardError: analysis.standardError,
  });
  const prGrowth = median(pr);
  const pWorse = analysis.wilcoxon.pGreater;
  let verdict: MemoryResult['verdict'];
  if (Math.abs(prGrowth) <= MEMORY_QUIET_MB) verdict = 'pass';
  else if (pWorse < ALPHA && analysis.shift > delta) verdict = 'warning';
  else if (analysis.interval.high < delta) verdict = 'pass';
  else verdict = 'inconclusive';
  return {
    result: {
      flow,
      pairs: pairs.length,
      base: median(base),
      pr: prGrowth,
      shift: analysis.shift,
      interval: analysis.interval,
      delta,
      pWorse,
      verdict,
    },
    notes,
  };
}
