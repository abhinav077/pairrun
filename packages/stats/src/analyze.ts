/**
 * One metric, one flow step: turn paired base/PR measurements into the numbers
 * the verdict needs (spec E1, E2, E3).
 */

import { bcaInterval, type Interval } from './bootstrap.js';
import { hodgesLehmann } from './hodges-lehmann.js';
import { machineSpread, type MachineSpread } from './machines.js';
import { wilcoxonSignedRank, type WilcoxonResult } from './wilcoxon.js';

/**
 * How a pair becomes one difference:
 * - `log`: ln(PR / base), for timings. A shift of 0.05 means about 5% slower.
 * - `diff`: PR − base, for values that can be 0, such as CLS.
 */
export type Scale = 'log' | 'diff';

export interface PairAnalysis {
  readonly scale: Scale;
  /** Number of pairs. */
  readonly pairs: number;
  /** The per-pair differences dᵢ. */
  readonly differences: readonly number[];
  readonly wilcoxon: WilcoxonResult;
  /** Hodges-Lehmann shift, on the difference scale. */
  readonly shift: number;
  /** BCa bootstrap interval for the shift. */
  readonly interval: Interval;
  /** Standard error of the mean difference: sd(dᵢ) / √n. Feeds the noise term of Δ. */
  readonly standardError: number;
  /** How much the machines' disagreement widened the interval (§13 E11d); 1 on one machine. */
  readonly widen: number;
}

export interface AnalyzeOptions {
  readonly scale: Scale;
  /** Seed for the bootstrap. Use `seedFromString(prSha)`. */
  readonly seed: number;
  readonly resamples?: number;
  readonly confidence?: number;
  /** Which machine each pair was measured on, when there were several (§13 E11d). */
  readonly machines?: readonly number[];
}

export function pairDifferences(
  base: readonly number[],
  pr: readonly number[],
  scale: Scale,
): number[] {
  if (base.length !== pr.length) {
    throw new Error(
      `base and PR must be paired: got ${String(base.length)} and ${String(pr.length)} values`,
    );
  }
  return base.map((b, i) => {
    const p = pr[i] ?? Number.NaN;
    if (scale === 'diff') return p - b;
    if (!(b > 0 && p > 0)) {
      throw new Error(
        `log scale needs positive values; pair ${String(i)} is ${String(b)} → ${String(p)}`,
      );
    }
    return Math.log(p / b);
  });
}

export function analyzePairs(
  base: readonly number[],
  pr: readonly number[],
  options: AnalyzeOptions,
): PairAnalysis {
  const differences = pairDifferences(base, pr, options.scale);
  const shift = hodgesLehmann(differences);
  const interval = bcaInterval(differences, hodgesLehmann, {
    seed: options.seed,
    ...(options.resamples === undefined ? {} : { resamples: options.resamples }),
    ...(options.confidence === undefined ? {} : { confidence: options.confidence }),
  });
  const spread =
    options.machines === undefined ? undefined : machineSpread(differences, options.machines);
  return {
    scale: options.scale,
    pairs: differences.length,
    differences,
    wilcoxon: wilcoxonSignedRank(differences),
    shift,
    interval: spread === undefined ? interval : widened(shift, interval, spread),
    standardError: spread?.standardError ?? standardError(differences),
    widen: spread?.widen ?? 1,
  };
}

/** The interval stretched around the estimate by as much as the machines disagree (§13 E11d). */
function widened(shift: number, interval: Interval, spread: MachineSpread): Interval {
  if (spread.widen === 1) return interval;
  // Every machine gave one value over and over, and not the same one: nothing to stretch.
  if (!Number.isFinite(spread.widen)) {
    const half = 1.96 * spread.standardError;
    return { low: shift - half, high: shift + half };
  }
  return {
    low: shift - (shift - interval.low) * spread.widen,
    high: shift + (interval.high - shift) * spread.widen,
  };
}

/** Sample standard deviation divided by √n. */
export function standardError(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return Number.NaN;
  const mean = values.reduce((sum, v) => sum + v, 0) / n;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
  return Math.sqrt(variance / n);
}

/** A log-scale shift as a percentage change: 0.0488 → 5.0 (%). */
export function logShiftToPercent(shift: number): number {
  return (Math.exp(shift) - 1) * 100;
}

/** A percentage floor (5 = 5% slower) on the log scale: ln(1.05). */
export function percentToLogShift(percent: number): number {
  return Math.log(1 + percent / 100);
}
