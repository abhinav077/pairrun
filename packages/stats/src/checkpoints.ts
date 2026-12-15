/**
 * Checkpoints and early stop (spec E7). Instead of always running the maximum
 * number of pairs, look at the results at a few fixed points and stop as soon
 * as the answer is clear, or clearly not coming.
 */

import type { Interval } from './bootstrap.js';
import { projectThreshold, type Threshold } from './threshold.js';
import type { Verdict } from './verdict.js';

/** Pairs at which results are checked: more on public repos (4 vCPU machines). */
export const CHECKPOINTS = {
  public: [20, 30, 40],
  private: [16, 24],
} as const satisfies Record<string, readonly number[]>;

export type RepoVisibility = keyof typeof CHECKPOINTS;

export function checkpointsFor(visibility: RepoVisibility): readonly number[] {
  return CHECKPOINTS[visibility];
}

/** True at (or past) the last checkpoint, where the normal α applies instead of 0.001. */
export function isFinalCheckpoint(pairs: number, checkpoints: readonly number[]): boolean {
  return pairs >= (checkpoints[checkpoints.length - 1] ?? 0);
}

/**
 * Whether more pairs could still change a blocking metric's answer: a regression and a pass
 * are decided, and so is an improvement (the metric got clearly faster, which never blocks;
 * the verdict rule gives it before it could be a pass, so without it a PR that speeds a page
 * up would always run to the last checkpoint). Warnings, inconclusive and skipped aren't.
 */
export function isDecided(verdict: Verdict): boolean {
  return verdict === 'regression' || verdict === 'pass' || verdict === 'improvement';
}

export interface BlockingMetricState {
  readonly id: string;
  /** The verdict at this checkpoint (decided with `interim: true` before the last one). */
  readonly verdict: Verdict;
  readonly shift: number;
  readonly interval: Interval;
  /** Δ and its floor, on the difference scale. */
  readonly threshold: Pick<Threshold, 'delta' | 'floor'>;
}

export type StopDecision =
  | { readonly stop: false }
  | { readonly stop: true; readonly reason: 'last-checkpoint' | 'all-decided' }
  | {
      readonly stop: true;
      readonly reason: 'noise-too-high';
      /** Metrics to report as "inconclusive: noise too high today". */
      readonly undecided: readonly string[];
    };

/**
 * Decide whether to stop after `pairs` pairs:
 * - at the last checkpoint, always;
 * - when every blocking metric is decided (regression, pass or improvement: isDecided);
 * - at the first checkpoint, when no undecided blocking metric could still pass by
 *   the last checkpoint: even with a true shift of zero, the upper half of its
 *   interval (shrinking with √n) would still reach Δ.
 */
export function earlyStop(
  pairs: number,
  checkpoints: readonly number[],
  blocking: readonly BlockingMetricState[],
): StopDecision {
  if (isFinalCheckpoint(pairs, checkpoints)) return { stop: true, reason: 'last-checkpoint' };

  const undecided = blocking.filter((m) => !isDecided(m.verdict));
  if (undecided.length === 0) return { stop: true, reason: 'all-decided' };

  const first = checkpoints[0] ?? 0;
  const last = checkpoints[checkpoints.length - 1] ?? pairs;
  if (pairs === first && undecided.every((m) => cannotPass(m, pairs, last))) {
    return { stop: true, reason: 'noise-too-high', undecided: undecided.map((m) => m.id) };
  }
  return { stop: false };
}

function cannotPass(metric: BlockingMetricState, pairs: number, lastPairs: number): boolean {
  const shrink = Math.sqrt(pairs / lastPairs);
  const projectedUpperHalf = (metric.interval.high - metric.shift) * shrink;
  return projectedUpperHalf >= projectThreshold(metric.threshold, pairs, lastPairs);
}
