/**
 * Verdicts (spec E4) with multiple-comparison corrections (spec E5).
 *
 * | Verdict      | Rule                                                                  |
 * | ------------ | --------------------------------------------------------------------- |
 * | regression   | blocking metric: significant after Holm, whole interval above +Δ     |
 * | warning      | other metric: significant after BH, estimate above +Δ                |
 * | improvement  | significantly faster (same correction), estimate below −Δ            |
 * | pass         | the interval's upper bound is below +Δ, or `passDelta` (one-sided);   |
 * |              | or below `smallDelta`, when nothing suggests the PR is slower         |
 * | inconclusive | anything else                                                         |
 *
 * Exact-count findings are not tested here (see exact-counts.ts).
 */

import type { Interval } from './bootstrap.js';
import { benjaminiHochberg, holm } from './corrections.js';

export type Verdict = 'regression' | 'warning' | 'improvement' | 'pass' | 'inconclusive';

export const ALPHA = 0.05;
/** Haybittle-Peto: before the last checkpoint, a blocking regression needs p < 0.001 (spec E7). */
export const INTERIM_ALPHA = 0.001;

export interface MetricInput {
  /** Any unique name, e.g. "checkout/step-2/LCP". */
  readonly id: string;
  /** Blocking metrics (LCP, INP, CLS) form the Holm family; everything else uses BH. */
  readonly blocking: boolean;
  /** One-sided p-value for "the PR is slower". */
  readonly pWorse: number;
  /** One-sided p-value for "the PR is faster". */
  readonly pBetter: number;
  /** The shift estimate (Hodges-Lehmann), on the difference scale. */
  readonly shift: number;
  readonly interval: Interval;
  /** Δ for this metric. */
  readonly delta: number;
  /** What a pass must stay below, when that isn't Δ: pairs from several machines (§13 E11l). */
  readonly passDelta?: number;
  /**
   * A change too small to notice, when that's more than the margin above (§13 E4b). A pass may
   * use it only without any sign of a slowdown: the uncorrected test says nothing (p ≥ 0.05),
   * or the estimate isn't slower.
   */
  readonly smallDelta?: number;
}

export interface MetricDecision {
  readonly id: string;
  readonly blocking: boolean;
  readonly verdict: Verdict;
  /** pWorse after the family's correction. */
  readonly pWorseAdjusted: number;
  /** pBetter after the family's correction. */
  readonly pBetterAdjusted: number;
  /** A pass or inconclusive was judged by `smallDelta`, because Δ alone wouldn't pass. */
  readonly smallUsed?: true;
}

export interface DecideOptions {
  readonly alpha?: number;
  /**
   * True before the last checkpoint: blocking regressions then need
   * p < INTERIM_ALPHA (Haybittle-Peto), so peeking early doesn't add false alarms.
   */
  readonly interim?: boolean;
}

export function decideVerdicts(
  metrics: readonly MetricInput[],
  options: DecideOptions = {},
): MetricDecision[] {
  const alpha = options.alpha ?? ALPHA;
  const regressionAlpha = options.interim === true ? Math.min(alpha, INTERIM_ALPHA) : alpha;

  const blocking = metrics.filter((m) => m.blocking);
  const other = metrics.filter((m) => !m.blocking);
  const adjusted = new Map<string, { worse: number; better: number }>();
  const adjustFamily = (
    family: readonly MetricInput[],
    correct: (p: readonly number[]) => number[],
  ): void => {
    const worse = correct(family.map((m) => m.pWorse));
    const better = correct(family.map((m) => m.pBetter));
    family.forEach((m, i) => {
      adjusted.set(m.id, { worse: worse[i] ?? 1, better: better[i] ?? 1 });
    });
  };
  adjustFamily(blocking, holm);
  adjustFamily(other, benjaminiHochberg);

  return metrics.map((m) => {
    const p = adjusted.get(m.id) ?? { worse: 1, better: 1 };
    const margin = m.passDelta ?? m.delta;
    const slowerSign = m.pWorse < ALPHA && m.shift > 0;
    const small =
      m.smallDelta !== undefined &&
      m.smallDelta > margin &&
      m.interval.high >= margin &&
      !slowerSign
        ? m.smallDelta
        : undefined;
    let verdict: Verdict;
    if (m.blocking && p.worse < regressionAlpha && m.interval.low > m.delta) {
      verdict = 'regression';
    } else if (!m.blocking && p.worse < alpha && m.shift > m.delta) {
      verdict = 'warning';
    } else if (p.better < alpha && m.shift < -m.delta) {
      verdict = 'improvement';
    } else if (m.interval.high < (small ?? margin)) {
      verdict = 'pass';
    } else {
      verdict = 'inconclusive';
    }
    return {
      id: m.id,
      blocking: m.blocking,
      verdict,
      pWorseAdjusted: p.worse,
      pBetterAdjusted: p.better,
      ...(small !== undefined && (verdict === 'pass' || verdict === 'inconclusive')
        ? { smallUsed: true as const }
        : {}),
    };
  });
}
