/**
 * BCa ("bias-corrected and accelerated") bootstrap confidence interval (spec E2).
 *
 * Resample the pairs with replacement many times, recompute the statistic each
 * time, and read the interval off that spread, nudged for bias (z₀) and skew (a).
 * Follows `scipy.stats.bootstrap(method="BCa")`.
 */

import { normalCdf, normalQuantile } from './normal.js';
import { createRandom } from './random.js';

export interface Interval {
  readonly low: number;
  readonly high: number;
}

export interface BootstrapOptions {
  /** Number of resamples. Spec E2: 2,000. */
  readonly resamples?: number;
  /** Two-sided confidence level. Default 0.95. */
  readonly confidence?: number;
  /** Seed for the random generator, so reruns give the same interval. */
  readonly seed: number;
}

export const DEFAULT_RESAMPLES = 2000;
export const DEFAULT_CONFIDENCE = 0.95;

export function bcaInterval(
  data: readonly number[],
  statistic: (sample: Float64Array) => number,
  options: BootstrapOptions,
): Interval {
  const resamples = options.resamples ?? DEFAULT_RESAMPLES;
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE;
  const n = data.length;
  if (n < 2) return { low: Number.NaN, high: Number.NaN };

  const original = Float64Array.from(data);
  const estimate = statistic(Float64Array.from(original));

  // 1. The bootstrap distribution.
  const random = createRandom(options.seed);
  const sample = new Float64Array(n);
  const boot = new Float64Array(resamples);
  for (let b = 0; b < resamples; b++) {
    for (let i = 0; i < n; i++) sample[i] = original[Math.floor(random() * n)] ?? 0;
    boot[b] = statistic(sample);
  }

  // 2. Bias correction z₀: where the original estimate falls in the bootstrap distribution
  //    (counting ties as half, like SciPy).
  let below = 0;
  let atOrBelow = 0;
  for (const value of boot) {
    if (value < estimate) below++;
    if (value <= estimate) atOrBelow++;
  }
  const z0 = normalQuantile((below + atOrBelow) / (2 * resamples));

  // 3. Acceleration a, from the jackknife (leave one pair out at a time).
  const jackknife = new Float64Array(n);
  const without = new Float64Array(n - 1);
  for (let skip = 0; skip < n; skip++) {
    let k = 0;
    for (let i = 0; i < n; i++) if (i !== skip) without[k++] = original[i] ?? 0;
    jackknife[skip] = statistic(without);
  }
  let jackMean = 0;
  for (const value of jackknife) jackMean += value / n;
  let numerator = 0;
  let denominator = 0;
  for (const value of jackknife) {
    const diff = jackMean - value;
    numerator += diff ** 3;
    denominator += diff ** 2;
  }
  const acceleration = denominator > 0 ? numerator / (6 * denominator ** 1.5) : 0;

  // 4. Adjusted percentiles. If the bootstrap distribution is degenerate (z₀ infinite),
  //    fall back to the plain percentile interval.
  const tail = (1 - confidence) / 2;
  const adjust = (alpha: number): number => {
    if (!Number.isFinite(z0)) return alpha;
    const z = z0 + normalQuantile(alpha);
    return normalCdf(z0 + z / (1 - acceleration * z));
  };

  boot.sort();
  return { low: percentile(boot, adjust(tail)), high: percentile(boot, adjust(1 - tail)) };
}

/** Linear-interpolation percentile of sorted values (NumPy's default). `q` is in [0, 1]. */
export function percentile(sorted: Float64Array, q: number): number {
  if (sorted.length === 0 || Number.isNaN(q)) return Number.NaN;
  const position = Math.min(Math.max(q, 0), 1) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const a = sorted[lower] ?? Number.NaN;
  const b = sorted[upper] ?? Number.NaN;
  return a + (b - a) * (position - lower);
}
