/**
 * The drift check (spec C9): do a side's values trend with run order? A
 * machine that warms up, a database or cache that grows run after run: any of
 * them makes late runs differ from early ones. Pairing cancels what both sides
 * share, but it's still worth saying when it happens.
 *
 * Each flow, metric and side gets a trend test (Kendall's tau between run
 * order and value), and the p-values are Holm-corrected together, so the chance
 * of even one false note stays at 5%. A trend the same way on both sides is
 * "environment drift"; on one side only, it's that side's own behaviour (C9).
 * Trends in opposite directions mean the gap between base and PR changed over
 * the run, which pairing doesn't cancel. These are notes: drift never changes
 * a verdict.
 */

import { ALPHA, holm, trendTest } from '@pairrun/stats';

import type { SampleRun, Side, TimingMetricName } from './analyze-comparison.js';

/** The metrics checked, and where each one's value is in a run's metrics. */
const DRIFT_METRICS: readonly {
  readonly name: TimingMetricName;
  readonly key: 'lcp' | 'cls' | 'fcp' | 'ttfb';
}[] = [
  { name: 'LCP', key: 'lcp' },
  { name: 'CLS', key: 'cls' },
  { name: 'FCP', key: 'fcp' },
  { name: 'TTFB', key: 'ttfb' },
];

export interface Drift {
  readonly flow: string;
  readonly metric: TimingMetricName;
  /** Kendall's tau on each side that trends: above 0 rising with run order, below 0 falling. */
  readonly tau: Readonly<Partial<Record<Side, number>>>;
  /** The machine it happened on, when the pairs were split over several (§13 E11e). */
  readonly machine?: number;
}

interface Test {
  readonly flow: string;
  readonly metric: TimingMetricName;
  readonly machine: number | undefined;
  readonly side: Side;
  readonly tau: number;
  readonly p: number;
}

/**
 * The flows and metrics whose values trend with run order on at least one
 * side, after the Holm correction. `runs` are the runs the verdicts used.
 */
export function findDrift(runs: readonly SampleRun[]): Drift[] {
  const tests: Test[] = [];
  const flows = [...new Set(runs.map((run) => run.flow))];
  // Run order only means something on one machine (§13 E11e).
  const machines = [...new Set(runs.map((run) => run.machine))];
  for (const flow of flows) {
    for (const machine of machines) {
      for (const metric of DRIFT_METRICS) {
        for (const side of ['base', 'pr'] as const) {
          const values = runs
            .filter((run) => run.flow === flow && run.side === side && run.machine === machine)
            .sort((a, b) => order(a) - order(b))
            .flatMap((run) => {
              const value = run.metrics[metric.key];
              return value === undefined ? [] : [value];
            });
          const result = trendTest(values);
          if (result !== undefined) {
            tests.push({ flow, machine, metric: metric.name, side, tau: result.tau, p: result.p });
          }
        }
      }
    }
  }

  const adjusted = holm(tests.map((test) => test.p));
  const drifts = new Map<
    string,
    {
      flow: string;
      metric: TimingMetricName;
      tau: Partial<Record<Side, number>>;
      machine?: number;
    }
  >();
  tests.forEach((test, index) => {
    if ((adjusted[index] ?? 1) >= ALPHA) return;
    const key = `${test.flow}\u0000${test.metric}\u0000${String(test.machine ?? '')}`;
    const drift = drifts.get(key) ?? {
      flow: test.flow,
      metric: test.metric,
      tau: {},
      ...(test.machine === undefined ? {} : { machine: test.machine }),
    };
    drift.tau[test.side] = test.tau;
    drifts.set(key, drift);
  });
  return [...drifts.values()];
}

/** A run's place in the whole sequence; runs recorded without one fall back to their pair. */
function order(run: SampleRun): number {
  return run.sequence ?? run.pair;
}

/** One plain sentence about a drift, for the comment's notes. */
export function describeDrift(drift: Drift): string {
  const { base, pr } = drift.tau;
  const on = drift.machine === undefined ? '' : ` (machine ${String(drift.machine)})`;
  const what = `${drift.metric} in "${drift.flow}"${on}`;
  if (base !== undefined && pr !== undefined && Math.sign(base) !== Math.sign(pr)) {
    return `${what} moved in opposite directions with run order: it ${direction(base)} on base and ${direction(pr)} on PR (τ ${tau(base)} base, ${tau(pr)} PR). The difference between base and PR changed over the run, and pairing doesn't cancel that, so read this metric's result with care.`;
  }
  if (base !== undefined && pr !== undefined) {
    return `Environment drift: ${what} ${direction(base)} with run order on both sides (τ ${tau(base)} base, ${tau(pr)} PR). Pairing cancels drift both sides share, but the machine wasn't steady.`;
  }
  const side = pr === undefined ? 'base' : 'PR';
  const value = pr ?? base ?? 0;
  const other = pr === undefined ? 'PR' : 'base';
  return `${what} ${direction(value)} with run order on ${side} only (τ ${tau(value)}), not on ${other}: likely ${side}'s own behaviour, such as something that grows with each run.`;
}

function direction(value: number): string {
  return value > 0 ? 'rose' : 'fell';
}

function tau(value: number): string {
  return `${value > 0 ? '+' : '−'}${Math.abs(value).toFixed(2)}`;
}
