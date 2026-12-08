/**
 * The drift check's trend test (spec C9). After each checkpoint, pairrun asks of
 * each side: do its values move with run number? A machine that warms up, or a
 * cache that fills, makes later runs faster or slower whatever the code does.
 * This file only runs the test; deciding what a trend means (both sides trending
 * is "environment drift") is the caller's job.
 *
 * The test is Kendall's tau between run order (0, 1, 2…) and the values. Take
 * every pair of runs, an earlier one and a later one: the pair rises if the later
 * value is higher and falls if it is lower. The score is rises − falls. With no
 * trend the score is about 0 and its spread is known, which gives the p-value.
 * Matches `scipy.stats.kendalltau(numpy.arange(n), values, method='asymptotic')`.
 */

import { normalCdf } from './normal.js';

export interface TrendResult {
  /** Number of values. */
  readonly n: number;
  /** Kendall's tau-b between run order and value: +1 always rising, −1 always falling, 0 no trend. */
  readonly tau: number;
  /** The normal-approximation statistic: how many standard deviations the score is from 0. */
  readonly z: number;
  /**
   * Two-sided p-value: how likely a trend this strong, either way, is by chance alone.
   * Accurate to about 1e-13, so a very strong trend can show as 0.
   */
  readonly p: number;
}

/**
 * Fewest values the test accepts. Two values are a single pair, which says nothing
 * about a trend (and SciPy's formula divides by zero there).
 */
const MIN_VALUES = 3;

/**
 * Kendall's tau-b between run order (0, 1, 2…) and `values`, with the p-value SciPy gives for
 * `scipy.stats.kendalltau(numpy.arange(n), values, method='asymptotic')`. Ties among the values
 * are handled (tau-b and the tie-corrected variance).
 *
 * undefined when no trend can be tested: fewer than 3 values, all of them equal, or a NaN
 * among them.
 */
export function trendTest(values: readonly number[]): TrendResult | undefined {
  const n = values.length;
  if (n < MIN_VALUES || values.some((value) => Number.isNaN(value))) return undefined;
  const tieGroups = tieGroupSizes(values);
  // Every value the same: nothing rises or falls. (SciPy returns NaN here.)
  if (tieGroups.length === 1) return undefined;

  let tiedPairs = 0;
  let tieCorrection = 0;
  for (const size of tieGroups) {
    tiedPairs += (size * (size - 1)) / 2;
    tieCorrection += size * (size - 1) * (2 * size + 5);
  }

  const score = risesMinusFalls(values);
  const pairs = (n * (n - 1)) / 2;
  // tau-b scales the score to −1…+1, allowing for ties. Taking one square root of the
  // product (SciPy takes two) makes a perfect trend come out as exactly ±1.
  const tau = score / Math.sqrt(pairs * (pairs - tiedPairs));

  // With no trend, the score is roughly normal around 0 with this variance. Ties shrink it.
  const variance = (n * (n - 1) * (2 * n + 5) - tieCorrection) / 18;
  const z = score / Math.sqrt(variance);
  // Two-sided: a trend either way counts. Far out in the tail normalCdf is only accurate to
  // about 1e-14 and can dip just below 0, which a p-value never may.
  const p = Math.max(0, 2 * normalCdf(-Math.abs(z)));
  return { n, tau, z, p };
}

/**
 * Kendall's score: over every pair of runs, +1 if the later value is higher, −1 if it is
 * lower, 0 if they are equal. Positive when the values rise with run order.
 */
function risesMinusFalls(values: readonly number[]): number {
  let score = 0;
  values.forEach((earlier, i) => {
    for (const later of values.slice(i + 1)) {
      if (later > earlier) score++;
      else if (later < earlier) score--;
    }
  });
  return score;
}

/** How many times each distinct value appears, e.g. [0, 0.1, 0, 0] → [3, 1]. */
function tieGroupSizes(values: readonly number[]): number[] {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.values()];
}
