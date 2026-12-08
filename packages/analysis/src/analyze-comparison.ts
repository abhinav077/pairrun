/**
 * Turns the runs of a comparison into results per flow and metric:
 * timing metrics through the paired statistics (E1–E5), request counts
 * compared exactly (E6, D2.1). Flows that didn't run on both sides are
 * reported as such (spec B), pairs run while the machine was off speed are
 * left out (C13), and values that trend with run order get a note (C9).
 */

import type { RunMetrics } from '@pairrun/probes';
import {
  analyzePairs,
  compareCounts,
  decideVerdicts,
  percentToLogShift,
  seedFromString,
  threshold,
  type Interval,
  type MetricInput,
  type Scale,
  type Verdict,
} from '@pairrun/stats';

import { DEFAULT_FLOORS } from './defaults.js';

import { describeDrift, findDrift } from './drift.js';
import { flowIssues, type FlowIssue, type FlowOutcome } from './flow-issues.js';

export type Side = 'base' | 'pr';

/** One timing run, as the runner records it. Warm-ups have `pair` −1 and are ignored. */
export interface SampleRun {
  readonly flow: string;
  readonly side: Side;
  readonly pair: number;
  /** The run's position in the whole sequence of runs, for the drift check (C9). */
  readonly sequence?: number;
  readonly metrics: RunMetrics;
}

export type TimingMetricName = 'LCP' | 'CLS' | 'FCP' | 'TTFB' | 'Main-thread CPU' | 'Server CPU';

interface TimingMetricSpec {
  readonly name: TimingMetricName;
  readonly key: 'lcp' | 'cls' | 'fcp' | 'ttfb' | 'mainThreadCpu' | 'serverCpu';
  readonly scale: Scale;
  readonly unit: 'ms' | 'score';
  readonly blocking: boolean;
  /** Default floor (spec D1): a percentage for log scale, an absolute value for diff. */
  readonly floor: number;
}

/**
 * The timing metrics. LCP and CLS block; FCP and TTFB are helpers; the two CPU times are the
 * "work" metrics (D1.6, D1.7), which never block in V0 and are missing off Linux.
 */
export const TIMING_METRICS: readonly TimingMetricSpec[] = [
  { name: 'LCP', key: 'lcp', scale: 'log', unit: 'ms', blocking: true, floor: DEFAULT_FLOORS.LCP },
  {
    name: 'CLS',
    key: 'cls',
    scale: 'diff',
    unit: 'score',
    blocking: true,
    floor: DEFAULT_FLOORS.CLS,
  },
  { name: 'FCP', key: 'fcp', scale: 'log', unit: 'ms', blocking: false, floor: DEFAULT_FLOORS.FCP },
  {
    name: 'TTFB',
    key: 'ttfb',
    scale: 'log',
    unit: 'ms',
    blocking: false,
    floor: DEFAULT_FLOORS.TTFB,
  },
  {
    name: 'Main-thread CPU',
    key: 'mainThreadCpu',
    scale: 'log',
    unit: 'ms',
    blocking: false,
    floor: DEFAULT_FLOORS['Main-thread CPU'],
  },
  {
    name: 'Server CPU',
    key: 'serverCpu',
    scale: 'log',
    unit: 'ms',
    blocking: false,
    floor: DEFAULT_FLOORS['Server CPU'],
  },
];

export interface TimingResult {
  readonly kind: 'timing';
  readonly flow: string;
  readonly metric: TimingMetricName;
  readonly unit: 'ms' | 'score';
  readonly scale: Scale;
  readonly blocking: boolean;
  readonly pairs: number;
  /** Medians of each side's values. */
  readonly base: number;
  readonly pr: number;
  /** Hodges-Lehmann shift and its interval, on the difference scale (log or diff). */
  readonly shift: number;
  readonly interval: Interval;
  /** Δ on the difference scale: "smallest change this run could catch". */
  readonly delta: number;
  readonly verdict: Verdict;
  readonly pWorse: number;
  readonly pBetter: number;
}

export interface CountResult {
  readonly kind: 'count';
  readonly flow: string;
  readonly metric: 'Requests';
  readonly runs: number;
  /** Set when every run on each side had the same count. */
  readonly base?: number;
  readonly pr?: number;
  /** Requests (normalised) made in every PR run and no base run, and the reverse. */
  readonly added: readonly string[];
  readonly removed: readonly string[];
  /** `warning` when the count changed or requests appeared or disappeared. */
  readonly verdict: 'warning' | 'pass' | 'inconclusive';
}

export type MetricResult = TimingResult | CountResult;

/** Overall outcome, which also sets the CLI exit code (spec J7). */
export type Outcome = 'regression' | 'inconclusive' | 'pass';

export interface ComparisonAnalysis {
  readonly results: readonly MetricResult[];
  /** Flows that didn't simply run on both sides (spec B): failed in the PR, new UI, broken, flaky. */
  readonly flowIssues: readonly FlowIssue[];
  readonly outcome: Outcome;
  /**
   * Metrics with too few usable pairs to analyse, e.g. "home page · LCP: 1 usable pair",
   * or a whole flow, e.g. "checkout · every metric: 0 usable pairs" when the CPU speed
   * check left out all its pairs. Any entry makes the run inconclusive.
   */
  readonly skipped: readonly string[];
  /** Plain sentences for the comment: drift (C9), pairs left out (C13), base runs that failed. */
  readonly notes: readonly string[];
  /** Set when the PR's app failed before anything was measured (C1). */
  readonly appFailure?: AppFailure;
}

/** Where the PR's app failed: building, starting, seeding, logging in, or during the runs. */
export interface AppFailure {
  readonly stage: 'build' | 'start' | 'seed' | 'login' | 'run';
  readonly message: string;
}

export interface AnalyzeComparisonOptions {
  /** Seeds the bootstrap so reruns give the same intervals (e.g. the PR's SHA). */
  readonly seed: string;
  /** Floors per metric, overriding the defaults. */
  readonly floors?: Partial<Record<TimingMetricName, number>>;
  /** What happened to each flow (spec B), from the runner. Flows not listed count as measured. */
  readonly flows?: readonly FlowOutcome[];
  /** Pairs to leave out: the CPU speed check before them was off (C13). */
  readonly dropPairs?: readonly { readonly flow: string; readonly pair: number }[];
}

/**
 * The analysis when the PR's app failed to build, start, seed, log in, or
 * kept running, while base did fine: ⛔, with nothing measured (C1).
 */
export function appFailureAnalysis(failure: AppFailure): ComparisonAnalysis {
  return {
    results: [],
    flowIssues: [],
    outcome: 'regression',
    skipped: [],
    notes: [],
    appFailure: failure,
  };
}

export function analyzeComparison(
  runs: readonly SampleRun[],
  options: AnalyzeComparisonOptions,
): ComparisonAnalysis {
  const issues = flowIssues(options.flows ?? []);
  // Only flows that ran on both sides are compared; a flaky flow's numbers aren't trusted.
  const notCompared = new Set(
    (options.flows ?? []).filter((f) => f.status !== 'measured').map((f) => f.name),
  );
  const dropped = new Set((options.dropPairs ?? []).map((d) => pairKey(d.flow, d.pair)));
  const measured = runs.filter(
    (r) => r.pair >= 0 && !notCompared.has(r.flow) && !dropped.has(pairKey(r.flow, r.pair)),
  );
  // Every flow that should have been compared, even if all its pairs were left out: a
  // flow can't quietly vanish from the comparison (it'd let the run pass unseen).
  const flows = [
    ...new Set([
      ...runs.filter((r) => r.pair >= 0 && !notCompared.has(r.flow)).map((r) => r.flow),
      ...(options.flows ?? []).filter((f) => f.status === 'measured').map((f) => f.name),
    ]),
  ];
  const seed = seedFromString(options.seed);
  const skipped: string[] = [];

  interface Pending {
    readonly input: MetricInput;
    readonly partial: Omit<TimingResult, 'verdict' | 'pWorse' | 'pBetter'>;
  }
  const pending: Pending[] = [];
  const counts: CountResult[] = [];

  for (const flow of flows) {
    const pairs = pairUp(measured.filter((r) => r.flow === flow));
    if (pairs.length < 2) {
      skipped.push(`${flow} · every metric: ${plural(pairs.length, 'usable pair')}`);
      continue;
    }
    for (const spec of TIMING_METRICS) {
      const usable = pairs.flatMap(([b, p]) => {
        const bv = b.metrics[spec.key];
        const pv = p.metrics[spec.key];
        if (bv === undefined || pv === undefined) return [];
        if (spec.scale === 'log' && !(bv > 0 && pv > 0)) return [];
        return [[bv, pv] as const];
      });
      if (usable.length < 2) {
        if (spec.blocking || usable.length > 0) {
          skipped.push(`${flow} · ${spec.name}: ${plural(usable.length, 'usable pair')}`);
        }
        continue;
      }
      const base = usable.map(([b]) => b);
      const pr = usable.map(([, p]) => p);
      const analysis = analyzePairs(base, pr, { scale: spec.scale, seed });
      const floorValue = options.floors?.[spec.name] ?? spec.floor;
      const floor = spec.scale === 'log' ? percentToLogShift(floorValue) : floorValue;
      const { delta } = threshold({ floor, runStandardError: analysis.standardError });
      const id = `${flow}\u0000${spec.name}`;
      pending.push({
        input: {
          id,
          blocking: spec.blocking,
          pWorse: analysis.wilcoxon.pGreater,
          pBetter: analysis.wilcoxon.pLess,
          shift: analysis.shift,
          interval: analysis.interval,
          delta,
        },
        partial: {
          kind: 'timing',
          flow,
          metric: spec.name,
          unit: spec.unit,
          scale: spec.scale,
          blocking: spec.blocking,
          pairs: usable.length,
          base: median(base),
          pr: median(pr),
          shift: analysis.shift,
          interval: analysis.interval,
          delta,
        },
      });
    }
    counts.push(countResult(flow, pairs));
  }

  const decisions = decideVerdicts(pending.map((p) => p.input));
  const timings: TimingResult[] = pending.map((p, i) => {
    const d = decisions[i];
    return {
      ...p.partial,
      verdict: d?.verdict ?? 'inconclusive',
      pWorse: d?.pWorseAdjusted ?? 1,
      pBetter: d?.pBetterAdjusted ?? 1,
    };
  });

  const results: MetricResult[] = [];
  for (const flow of flows) {
    results.push(...timings.filter((t) => t.flow === flow));
    results.push(...counts.filter((c) => c.flow === flow));
  }
  const notes = [
    ...droppedNote(options.dropPairs ?? []),
    ...baseFailureNotes(options.flows ?? []),
    ...findDrift(measured).map(describeDrift),
  ];
  return {
    results,
    flowIssues: issues,
    outcome: outcomeOf(timings, skipped, issues),
    skipped,
    notes,
  };
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

function pairKey(flow: string, pair: number): string {
  return `${flow}\u0000${String(pair)}`;
}

/** "2 pairs left out: the CPU speed check before them was more than 20% off (C13)." */
function droppedNote(
  dropPairs: readonly { readonly flow: string; readonly pair: number }[],
): string[] {
  if (dropPairs.length === 0) return [];
  const pairs = dropPairs.length === 1 ? '1 pair' : `${String(dropPairs.length)} pairs`;
  return [
    `${pairs} left out: the CPU speed check just before ${dropPairs.length === 1 ? 'it' : 'them'} was more than 20% off this run's usual speed, so the machine was busy with something else.`,
  ];
}

/**
 * Base runs of a compared flow that failed now and then (too rarely to call
 * it flaky). Their pairs have no base value, so they're left out.
 */
function baseFailureNotes(flows: readonly FlowOutcome[]): string[] {
  return flows.flatMap((flow) =>
    flow.status === 'measured' && flow.failures.base > 0
      ? [
          `"${flow.name}" failed in ${String(flow.failures.base)} of ${String(flow.runs.base)} base runs; those pairs were left out.${flow.firstTimingFailure.base === undefined ? '' : ` First error: ${flow.firstTimingFailure.base.message}`}`,
        ]
      : [],
  );
}

/** Match each pair's base run with its PR run. Pairs missing a side are dropped. */
function pairUp(runs: readonly SampleRun[]): [SampleRun, SampleRun][] {
  const byPair = new Map<number, Partial<Record<Side, SampleRun>>>();
  for (const run of runs) {
    const entry = byPair.get(run.pair) ?? {};
    entry[run.side] = run;
    byPair.set(run.pair, entry);
  }
  return [...byPair.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([, e]) => (e.base && e.pr ? [[e.base, e.pr] as [SampleRun, SampleRun]] : []));
}

function countResult(flow: string, pairs: readonly [SampleRun, SampleRun][]): CountResult {
  const base = pairs.map(([b]) => b.metrics);
  const pr = pairs.map(([, p]) => p.metrics);
  const comparison = compareCounts(
    base.map((m) => m.requests),
    pr.map((m) => m.requests),
  );
  const inEvery = (side: readonly RunMetrics[]): Set<string> => {
    const sets = side.map((m) => new Set(m.requestKeys));
    const first = sets[0] ?? new Set<string>();
    return new Set([...first].filter((k) => sets.every((s) => s.has(k))));
  };
  const inAny = (side: readonly RunMetrics[]): Set<string> =>
    new Set(side.flatMap((m) => m.requestKeys));
  const added = [...inEvery(pr)].filter((k) => !inAny(base).has(k)).sort();
  const removed = [...inEvery(base)].filter((k) => !inAny(pr).has(k)).sort();

  const changed =
    added.length > 0 ||
    removed.length > 0 ||
    (comparison.kind === 'exact' && comparison.change !== 0);
  return {
    kind: 'count',
    flow,
    metric: 'Requests',
    runs: pairs.length,
    ...(comparison.kind === 'exact' ? { base: comparison.base, pr: comparison.pr } : {}),
    added,
    removed,
    verdict: changed ? 'warning' : comparison.kind === 'exact' ? 'pass' : 'inconclusive',
  };
}

/**
 * Regression if a blocking metric is worse; inconclusive if one is undecided,
 * a metric couldn't be measured, a flow is flaky, or nothing was measured at
 * all; otherwise pass (warnings don't change it, spec J7).
 */
function outcomeOf(
  timings: readonly TimingResult[],
  skipped: readonly string[],
  issues: readonly FlowIssue[],
): Outcome {
  const blocking = timings.filter((t) => t.blocking);
  if (blocking.some((t) => t.verdict === 'regression')) return 'regression';
  const decided = (v: Verdict): boolean => v === 'pass' || v === 'improvement';
  if (
    blocking.length === 0 ||
    skipped.length > 0 ||
    issues.some((i) => i.verdict === 'inconclusive') ||
    blocking.some((t) => !decided(t.verdict))
  ) {
    return 'inconclusive';
  }
  return 'pass';
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return Number.NaN;
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? Number.NaN)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
