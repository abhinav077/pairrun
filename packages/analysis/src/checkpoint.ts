/**
 * The decision at a checkpoint (spec E7b): from the analysis of the pairs so far, stop or go on.
 * The maths is `earlyStop` (stats); this file feeds it the blocking timing results and turns
 * its answer into what the runner and the comment need.
 */

import { earlyStop, type BlockingMetricState } from '@pairrun/stats';

import type { ComparisonAnalysis, TimingResult } from './analyze-comparison.js';

/**
 * Why a run stopped where it did (E7b, E7d):
 * - `all-decided`: every blocking metric is a regression or a pass;
 * - `noise-too-high`: at the first checkpoint, no undecided blocking metric could still pass;
 * - `last-checkpoint`: it ran to the last checkpoint;
 * - `time-cap`: the next checkpoint wouldn't fit in the time budget;
 * - `nothing-to-decide`: no flow has a blocking metric to decide (none measured on both sides).
 */
export type StopReason =
  'all-decided' | 'noise-too-high' | 'last-checkpoint' | 'time-cap' | 'nothing-to-decide';

export type CheckpointDecision =
  | { readonly stop: false; readonly undecided: readonly string[] }
  | {
      readonly stop: true;
      readonly reason: Exclude<StopReason, 'time-cap'>;
      /** The blocking metrics still undecided, as "flow · metric". */
      readonly undecided: readonly string[];
    };

/** "checkout · LCP": how a blocking metric is named in notes and progress lines. */
export function metricName(result: Pick<TimingResult, 'flow' | 'metric'>): string {
  return `${result.flow} · ${result.metric}`;
}

/**
 * Stop or go on after `pairs` pairs. `analysis` must be the analysis of those pairs, made with
 * `interim: true` unless `pairs` is the last checkpoint. Only blocking timing metrics count:
 * warnings, counts and findings never keep a run going, and nor does a metric skipped for too
 * few usable pairs (more pairs rarely fix that, and it's reported as skipped anyway).
 */
export function checkpointDecision(
  analysis: ComparisonAnalysis,
  pairs: number,
  checkpoints: readonly number[],
): CheckpointDecision {
  const blocking = analysis.results.filter(
    (r): r is TimingResult => r.kind === 'timing' && r.blocking,
  );
  const states: BlockingMetricState[] = blocking.map((r) => ({
    id: metricName(r),
    verdict: r.verdict,
    shift: r.shift,
    interval: r.interval,
    // Results saved before M15 have no floor: then Δ is the floor too, and never shrinks.
    threshold: { delta: r.delta, floor: r.floor ?? r.delta },
  }));
  const undecided = states
    .filter((s) => s.verdict !== 'regression' && s.verdict !== 'pass')
    .map((s) => s.id);
  const decision = earlyStop(pairs, checkpoints, states);
  if (!decision.stop) return { stop: false, undecided };
  if (decision.reason === 'all-decided' && states.length === 0) {
    return { stop: true, reason: 'nothing-to-decide', undecided };
  }
  return { stop: true, reason: decision.reason, undecided };
}

/**
 * The note for a run that stopped because the noise was too high (E7c), naming the metrics
 * left undecided: "Stopped at 20 pairs: checkout · LCP was too noisy today to reach a verdict,
 * even with 40 pairs."
 */
export function noiseTooHighNote(
  pairs: number,
  undecided: readonly string[],
  lastCheckpoint: number,
): string {
  const names = listWords(undecided);
  const verb = undecided.length === 1 ? 'was' : 'were';
  return `Stopped at ${String(pairs)} pairs: ${names} ${verb} too noisy today to reach a verdict, even with ${String(lastCheckpoint)} pairs.`;
}

function listWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  const shown =
    items.length > 4 ? [...items.slice(0, 3), `${String(items.length - 3)} more`] : items;
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1] ?? ''}`;
}
