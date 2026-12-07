/**
 * One metric, one flow step: turn paired base/PR measurements into the numbers
 * the verdict needs (spec E1, E2, E3).
 */

import { bcaInterval, type Interval } from './bootstrap.js';
import { hodgesLehmann } from './hodges-lehmann.js';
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
}

export interface AnalyzeOptions {
  readonly scale: Scale;
  /** Seed for the bootstrap. Use `seedFromString(prSha)`. */
  readonly seed: number;
  readonly resamples?: number;
  readonly confidence?: number;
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
  return {
    scale: options.scale,
    pairs: differences.length,
    differences,
    wilcoxon: wilcoxonSignedRank(differences),
    shift: hodgesLehmann(differences),
    interval: bcaInterval(differences, hodgesLehmann, {
      seed: options.seed,
      ...(options.resamples === undefined ? {} : { resamples: options.resamples }),
      ...(options.confidence === undefined ? {} : { confidence: options.confidence }),
    }),
    standardError: standardError(differences),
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
