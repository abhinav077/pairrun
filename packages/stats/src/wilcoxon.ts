/**
 * Wilcoxon signed-rank test on paired differences (spec E1).
 *
 * Matches `scipy.stats.wilcoxon(d, zero_method="wilcox", correction=False)`:
 * zero differences are dropped; with at most 50 non-zero values and no ties the
 * p-value is exact, otherwise it uses the normal approximation with a tie
 * correction.
 */

import { normalCdf } from './normal.js';

export interface WilcoxonResult {
  /** Number of non-zero differences actually tested. */
  readonly n: number;
  /** Sum of the ranks of the positive differences (SciPy's one-sided statistic). */
  readonly statistic: number;
  /** One-sided p-value for "the differences tend to be positive" (the PR is slower). */
  readonly pGreater: number;
  /** One-sided p-value for "the differences tend to be negative" (the PR is faster). */
  readonly pLess: number;
  readonly pTwoSided: number;
  readonly method: 'exact' | 'approx';
}

/** Largest sample for which the exact distribution is used (SciPy's choice). */
export const EXACT_LIMIT = 50;

export function wilcoxonSignedRank(differences: readonly number[]): WilcoxonResult {
  const nonZero = differences.filter((d) => d !== 0);
  const n = nonZero.length;
  const { ranks, tieGroups } = rankAbsolute(nonZero);

  let statistic = 0;
  nonZero.forEach((d, i) => {
    if (d > 0) statistic += ranks[i] ?? 0;
  });

  const hasTies = tieGroups.some((size) => size > 1);
  const hadZeros = n !== differences.length;
  const method = n <= EXACT_LIMIT && !hasTies && !hadZeros ? 'exact' : 'approx';

  let pGreater: number;
  let pLess: number;
  if (n === 0) {
    // Every pair was identical: no evidence either way. (SciPy returns NaN here.)
    pGreater = 1;
    pLess = 1;
  } else if (method === 'exact') {
    const distribution = exactDistribution(n);
    // statistic is a whole number here, since there are no tied (averaged) ranks
    pGreater = sumFrom(distribution, statistic);
    pLess = sumTo(distribution, statistic);
  } else {
    const mean = (n * (n + 1)) / 4;
    let variance = (n * (n + 1) * (2 * n + 1)) / 24;
    for (const t of tieGroups) variance -= (t * t * t - t) / 48;
    const z = variance > 0 ? (statistic - mean) / Math.sqrt(variance) : 0;
    pGreater = normalCdf(-z);
    pLess = normalCdf(z);
  }
  const pTwoSided = Math.min(1, 2 * Math.min(pGreater, pLess));
  return { n, statistic, pGreater, pLess, pTwoSided, method };
}

/**
 * The same test, always exact, tied values included: the chance, over every way the signs could
 * have fallen, of a statistic at least this far out. For few pairs of rounded numbers (browsers
 * report times in 4 ms steps), where the normal approximation above can't reach a small p-value.
 */
export function exactSignedRank(differences: readonly number[]): {
  readonly pGreater: number;
  readonly pLess: number;
} {
  const nonZero = differences.filter((d) => d !== 0);
  // Doubled, so that averaged ranks are whole numbers too.
  const ranks = rankAbsolute(nonZero).ranks.map((rank) => Math.round(rank * 2));
  let probabilities = Float64Array.of(1);
  for (const rank of ranks) {
    const next = new Float64Array(probabilities.length + rank);
    probabilities.forEach((p, sum) => {
      next[sum] = (next[sum] ?? 0) + p / 2;
      next[sum + rank] = (next[sum + rank] ?? 0) + p / 2;
    });
    probabilities = next;
  }
  const statistic = nonZero.reduce((sum, d, i) => sum + (d > 0 ? (ranks[i] ?? 0) : 0), 0);
  return { pGreater: sumFrom(probabilities, statistic), pLess: sumTo(probabilities, statistic) };
}

/** Ranks of |values| (1 = smallest), ties get the average rank. Also returns the tie group sizes. */
function rankAbsolute(values: readonly number[]): { ranks: number[]; tieGroups: number[] } {
  const order = values.map((v, i) => ({ abs: Math.abs(v), i })).sort((a, b) => a.abs - b.abs);
  const ranks = new Array<number>(values.length).fill(0);
  const tieGroups: number[] = [];
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (end + 1 < order.length && order[end + 1]?.abs === order[start]?.abs) end++;
    const averageRank = (start + end) / 2 + 1;
    for (let k = start; k <= end; k++) {
      const entry = order[k];
      if (entry) ranks[entry.i] = averageRank;
    }
    tieGroups.push(end - start + 1);
    start = end + 1;
  }
  return { ranks, tieGroups };
}

const exactCache = new Map<number, Float64Array>();

/**
 * P(statistic = s) for s = 0 … n(n+1)/2 when nothing changed: each rank 1…n is
 * positive with probability ½, independently. Built by adding one rank at a time.
 */
function exactDistribution(n: number): Float64Array {
  const cached = exactCache.get(n);
  if (cached) return cached;
  const max = (n * (n + 1)) / 2;
  let probabilities = new Float64Array(max + 1);
  probabilities[0] = 1;
  for (let rank = 1; rank <= n; rank++) {
    const next = new Float64Array(max + 1);
    for (let s = 0; s <= max; s++) {
      const p = probabilities[s] ?? 0;
      if (p === 0) continue;
      next[s] = (next[s] ?? 0) + p / 2;
      next[s + rank] = (next[s + rank] ?? 0) + p / 2;
    }
    probabilities = next;
  }
  exactCache.set(n, probabilities);
  return probabilities;
}

function sumFrom(distribution: Float64Array, from: number): number {
  let total = 0;
  for (let s = Math.ceil(from); s < distribution.length; s++) total += distribution[s] ?? 0;
  return Math.min(1, total);
}

function sumTo(distribution: Float64Array, to: number): number {
  let total = 0;
  for (let s = 0; s <= Math.floor(to); s++) total += distribution[s] ?? 0;
  return Math.min(1, total);
}
