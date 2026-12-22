/**
 * Slower queries (spec §13 D3.3): a query shape whose time per execution grew, measured on
 * the pairs like the page timings (E1–E2), and what Postgres's plans say about it (D3.4).
 *
 * Per pair, a shape's time per execution is its `execMs / count` in the step (at least
 * 0.01 ms), and d = ln(PR / base). With at least MIN_PAIRS pairs where both runs ran it, it's
 * slower when the BCa interval of the Hodges-Lehmann shift starts at ln 1.5 or above (at least
 * 50% slower, at 97.5% one-sided) and the median extra time per run is at least MIN_EXTRA_MS.
 *
 * A real app has many shapes and steps, so many tests: the 50% floor, the interval's lower end
 * and the 2 ms together keep a chance finding rare, which the A/A batch checks.
 */

import {
  comparePlans,
  planKey,
  type PlanChange,
  type QueryCount,
  type QueryPlans,
  type RunMetrics,
  type StepQueries,
} from '@pairrun/probes';
import { analyzePairs, seedFromString } from '@pairrun/stats';

import { median } from './median.js';
import type { Finding } from './network-findings.js';

/** Pairs where both runs ran the shape in the step, at least. */
export const SLOW_QUERY_MIN_PAIRS = 5;
/** The interval's lower end must reach this ratio per execution… */
export const SLOW_QUERY_RATIO = 1.5;
/** …and the PR's runs must spend at least this much more time on it, median over pairs. */
export const SLOW_QUERY_MIN_EXTRA_MS = 2;
/** A time per execution below this counts as this (span clocks can say 0). */
const MIN_EACH_MS = 0.01;

/** One query shape of one step, as it was compared. */
export interface ComparedShape {
  readonly step: string;
  readonly subject: string;
  readonly system?: string;
  /** Clearly less slower than what makes a finding: its interval ends below the ratio. */
  readonly clear: boolean;
  /** The median extra time per run is below what makes a finding. */
  readonly small: boolean;
}

/**
 * The slow-query findings of one flow. `base` and `pr` are paired: index i of each is one
 * pair. `skip` holds `step\0planKey` of shapes another database finding already reports (N+1).
 */
export function slowQueryFindings(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
  options: {
    readonly seed: string;
    readonly plans?: QueryPlans;
    readonly skip?: ReadonlySet<string>;
    /** Which machine each pair ran on, when there were several (§13 E11d). */
    readonly machines?: readonly number[];
    /** Told about every shape both sides ran, found slower or not: a bisection needs to know. */
    readonly onShape?: (shape: ComparedShape) => void;
  },
): Finding[] {
  if (base.length !== pr.length || base.length < SLOW_QUERY_MIN_PAIRS) return [];
  const baseRuns = base.map((run) => run.queries);
  const prRuns = pr.map((run) => run.queries);
  // A run whose queries couldn't be filed under steps can't be lined up step by step.
  if ([...baseRuns, ...prRuns].some((run) => run === undefined || run.perFlow === true)) return [];
  const stepOf = (steps: readonly StepQueries[] | undefined, name: string) =>
    steps?.find((s) => s.step === name);
  const steps = [...new Set(prRuns.flatMap((run) => run?.steps.map((s) => s.step) ?? []))];
  const findings: Finding[] = [];
  for (const step of steps) {
    const keys = new Set(
      prRuns.flatMap((run) =>
        (stepOf(run?.steps, step)?.queries ?? []).map((q) => planKey(q.sql, q.system)),
      ),
    );
    for (const key of [...keys].sort()) {
      if (options.skip?.has(`${step}\u0000${key}`) === true) continue;
      const find = (run: (typeof baseRuns)[number]): QueryCount | undefined =>
        stepOf(run?.steps, step)?.queries.find((q) => planKey(q.sql, q.system) === key);
      const pairs: { base: QueryCount; pr: QueryCount; machine: number | undefined }[] = [];
      for (let i = 0; i < baseRuns.length; i++) {
        const b = find(baseRuns[i]);
        const p = find(prRuns[i]);
        if (b === undefined || p === undefined || b.count === 0 || p.count === 0) continue;
        if (b.execMs === undefined || p.execMs === undefined) continue;
        pairs.push({ base: b, pr: p, machine: options.machines?.[i] });
      }
      const shape = pairs[0]?.pr;
      const tell = (clear: boolean, small: boolean): void => {
        const subject = shape?.sql ?? key;
        const system = shape?.system === undefined ? {} : { system: shape.system };
        options.onShape?.({ step, subject, ...system, clear, small });
      };
      if (pairs.length < SLOW_QUERY_MIN_PAIRS) {
        if (pairs.length > 0) tell(false, false);
        continue;
      }
      const each = (q: QueryCount): number => Math.max(q.execMs ?? 0, MIN_EACH_MS) / q.count;
      const extraMs = median(pairs.map((x) => (x.pr.execMs ?? 0) - (x.base.execMs ?? 0)));
      const small = extraMs < SLOW_QUERY_MIN_EXTRA_MS;
      if (small && options.onShape === undefined) continue;
      const machines = pairs.flatMap((x) => (x.machine === undefined ? [] : [x.machine]));
      const analysis = analyzePairs(
        pairs.map((x) => each(x.base)),
        pairs.map((x) => each(x.pr)),
        {
          scale: 'log',
          seed: seedFromString(`${options.seed}\u0000${flow}\u0000${step}\u0000${key}`),
          ...(machines.length < pairs.length ? {} : { machines }),
        },
      );
      tell(analysis.interval.high < Math.log(SLOW_QUERY_RATIO), small);
      if (small || !(analysis.interval.low >= Math.log(SLOW_QUERY_RATIO))) continue;
      const baseEach = median(pairs.map((x) => each(x.base)));
      const prEach = median(pairs.map((x) => each(x.pr)));
      const basePlan = options.plans?.base[key];
      const prPlan = options.plans?.pr[key];
      const plan =
        basePlan === undefined || prPlan === undefined ? undefined : comparePlans(basePlan, prPlan);
      const route = agreedRoute(pairs.map((x) => x.pr));
      findings.push({
        type: 'slow-query',
        flow,
        step,
        verdict: plan !== undefined && plan.newFullScans.length > 0 ? 'regression' : 'warning',
        subject: shape?.sql ?? key,
        ...(shape?.system === undefined ? {} : { system: shape.system }),
        base: `${eachText(baseEach)} each`,
        pr: `${eachText(prEach)} each`,
        ...(route === undefined ? {} : { route }),
        slower: Math.round((prEach / baseEach) * 10) / 10,
        extraQueries: 0,
        extraMs: Math.round(extraMs * 10) / 10,
        ...(plan === undefined || (plan.newFullScans.length === 0 && plan.other.length === 0)
          ? {}
          : { plan: planText(plan) }),
      });
    }
  }
  return findings;
}

/** `0.04 ms`, `0.3 ms`, `12 ms`, `1,250 ms`. */
export function eachText(ms: number): string {
  if (ms < 0.1) return `${ms.toFixed(2)} ms`;
  if (ms < 10) return `${String(Math.round(ms * 10) / 10)} ms`;
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

/** What the plans say, for the comment: new full scans first. */
function planText(change: PlanChange): NonNullable<Finding['plan']> {
  return {
    newFullScans: change.newFullScans,
    text: [
      ...change.newFullScans.map((s) => `full scan on \`${s.relation}\` (was ${s.was})`),
      ...change.other,
    ].join('; '),
  };
}

function agreedRoute(queries: readonly QueryCount[]): string | undefined {
  const route = queries[0]?.route;
  return route !== undefined && queries.every((q) => q.route === route) ? route : undefined;
}
