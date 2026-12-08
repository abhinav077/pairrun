/**
 * Turns the runs of a comparison into results per flow and metric:
 * timing metrics through the paired statistics (E1–E5), and the network and
 * error findings from each step's exact counts (E6, D2; network-findings.ts).
 * Flows that didn't run on both sides are reported as such (spec B), pairs run
 * while the machine was off speed are left out (C13), and values that trend
 * with run order get a note (C9).
 *
 * In quick mode (spec J6) only the counts are compared: no timing verdicts.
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
import { median } from './median.js';
import { networkFindings, unsettledSteps, type Finding } from './network-findings.js';

export { median };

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

/** How many requests a flow made in all. What changed is in the findings. */
export interface CountResult {
  readonly kind: 'count';
  readonly flow: string;
  readonly metric: 'Requests';
  readonly runs: number;
  /** Set when every run on each side had the same count. */
  readonly base?: number;
  readonly pr?: number;
  /** The smallest and largest count of each side's runs. */
  readonly baseRange: readonly [number, number];
  readonly prRange: readonly [number, number];
  /**
   * `warning` only when the count changed in every run and no finding says why (results
   * saved before M6 have no steps to look in). Otherwise the findings carry the verdicts.
   */
  readonly verdict: 'warning' | 'pass';
}

export type MetricResult = TimingResult | CountResult;

/** Overall outcome, which also sets the CLI exit code (spec J7). */
export type Outcome = 'regression' | 'inconclusive' | 'pass';

export interface ComparisonAnalysis {
  /** `quick`: counts only, no timing results (spec J6). */
  readonly mode: 'full' | 'quick';
  readonly results: readonly MetricResult[];
  /** What the PR changed on the network, and its new errors (D2), most serious first. */
  readonly findings: readonly Finding[];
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
  /** `quick` (spec J6): compare the counts only; one pair is enough. Default `full`. */
  readonly mode?: 'full' | 'quick';
}

/**
 * The analysis when the PR's app failed to build, start, seed, log in, or
 * kept running, while base did fine: ⛔, with nothing measured (C1).
 */
export function appFailureAnalysis(failure: AppFailure): ComparisonAnalysis {
  return {
    mode: 'full',
    results: [],
    findings: [],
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
  const findings: Finding[] = [];
  const unsettled: string[] = [];
  const quick = options.mode === 'quick';

  for (const flow of flows) {
    const pairs = pairUp(measured.filter((r) => r.flow === flow));
    if (pairs.length < (quick ? 1 : 2)) {
      skipped.push(
        quick
          ? `${flow} · every count: no run finished on both sides`
          : `${flow} · every metric: ${plural(pairs.length, 'usable pair')}`,
      );
      continue;
    }
    const baseRuns = pairs.map(([b]) => b.metrics);
    const prRuns = pairs.map(([, p]) => p.metrics);
    const flowFindings = networkFindings(flow, baseRuns, prRuns);
    findings.push(...flowFindings);
    counts.push(countResult(flow, baseRuns, prRuns, flowFindings));
    for (const { step, runs: count } of unsettledSteps([...baseRuns, ...prRuns])) {
      unsettled.push(
        `"${flow}"${step === '' ? '' : ` · ${step}`} kept sending requests: it didn't go quiet within 5 s in ${plural(count, 'run')}, so its counts may differ from run to run.`,
      );
    }
    for (const spec of quick ? [] : TIMING_METRICS) {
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
    ...unsettled,
    ...(quick ? [] : findDrift(measured).map(describeDrift)),
  ];
  const order = { regression: 0, warning: 1, info: 2 } as const;
  const sorted = findings
    .map((finding, index) => ({ finding, index }))
    .sort((a, b) => order[a.finding.verdict] - order[b.finding.verdict] || a.index - b.index)
    .map(({ finding }) => finding);
  return {
    mode: quick ? 'quick' : 'full',
    results,
    findings: sorted,
    flowIssues: issues,
    outcome: outcomeOf(timings, sorted, skipped, issues, quick, counts.length),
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

function countResult(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
  findings: readonly Finding[],
): CountResult {
  const baseCounts = base.map((m) => m.requests);
  const prCounts = pr.map((m) => m.requests);
  const comparison = compareCounts(baseCounts, prCounts);
  const explained = findings.some((f) => REQUEST_FINDINGS.has(f.type));
  const changed = comparison.kind === 'exact' && comparison.change !== 0;
  return {
    kind: 'count',
    flow,
    metric: 'Requests',
    runs: base.length,
    ...(comparison.kind === 'exact' ? { base: comparison.base, pr: comparison.pr } : {}),
    baseRange: [Math.min(...baseCounts), Math.max(...baseCounts)],
    prRange: [Math.min(...prCounts), Math.max(...prCounts)],
    verdict: changed && !explained ? 'warning' : 'pass',
  };
}

/** The findings that explain a change in a flow's number of requests. */
const REQUEST_FINDINGS: ReadonlySet<Finding['type']> = new Set([
  'n-plus-one',
  'duplicate-request',
  'new-request',
  'more-requests',
  'removed-request',
  'fewer-requests',
  'new-domain',
]);

/**
 * Regression if a blocking metric is worse or a finding blocks (an N+1, a new
 * uncaught exception); inconclusive if a blocking metric is undecided, a
 * metric couldn't be measured, a flow is flaky, or nothing was measured at
 * all; otherwise pass (warnings don't change it, spec J7). Quick mode has no
 * timing metrics: it passes when at least one flow's counts were compared.
 */
function outcomeOf(
  timings: readonly TimingResult[],
  findings: readonly Finding[],
  skipped: readonly string[],
  issues: readonly FlowIssue[],
  quick: boolean,
  flowsCompared: number,
): Outcome {
  const blocking = timings.filter((t) => t.blocking);
  if (blocking.some((t) => t.verdict === 'regression')) return 'regression';
  if (findings.some((f) => f.verdict === 'regression')) return 'regression';
  const decided = (v: Verdict): boolean => v === 'pass' || v === 'improvement';
  if (
    (quick ? flowsCompared === 0 : blocking.length === 0) ||
    skipped.length > 0 ||
    issues.some((i) => i.verdict === 'inconclusive') ||
    blocking.some((t) => !decided(t.verdict))
  ) {
    return 'inconclusive';
  }
  return 'pass';
}
