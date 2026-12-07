/**
 * Turns the runs of a comparison into results per flow and metric:
 * timing metrics through the paired statistics (E1–E5), request counts
 * compared exactly (E6, D2.1).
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

export type Side = 'base' | 'pr';

/** One run, as the runner records it. Warm-ups have `pair` −1 and are ignored. */
export interface SampleRun {
  readonly flow: string;
  readonly side: Side;
  readonly pair: number;
  readonly metrics: RunMetrics;
}

export type TimingMetricName = 'LCP' | 'CLS' | 'FCP' | 'TTFB';

interface TimingMetricSpec {
  readonly name: TimingMetricName;
  readonly key: 'lcp' | 'cls' | 'fcp' | 'ttfb';
  readonly scale: Scale;
  readonly unit: 'ms' | 'score';
  readonly blocking: boolean;
  /** Default floor (spec D1): a percentage for log scale, an absolute value for diff. */
  readonly floor: number;
}

/** The metrics M2 measures. LCP and CLS block; FCP and TTFB are helpers. */
export const TIMING_METRICS: readonly TimingMetricSpec[] = [
  { name: 'LCP', key: 'lcp', scale: 'log', unit: 'ms', blocking: true, floor: 5 },
  { name: 'CLS', key: 'cls', scale: 'diff', unit: 'score', blocking: true, floor: 0.02 },
  { name: 'FCP', key: 'fcp', scale: 'log', unit: 'ms', blocking: false, floor: 10 },
  { name: 'TTFB', key: 'ttfb', scale: 'log', unit: 'ms', blocking: false, floor: 10 },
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
  readonly outcome: Outcome;
  /** Metrics with too few usable pairs to analyse, e.g. "home page · LCP: 1 pair". */
  readonly skipped: readonly string[];
}

export interface AnalyzeComparisonOptions {
  /** Seeds the bootstrap so reruns give the same intervals (e.g. the PR's SHA). */
  readonly seed: string;
  /** Floors per metric, overriding the defaults. */
  readonly floors?: Partial<Record<TimingMetricName, number>>;
}

export function analyzeComparison(
  runs: readonly SampleRun[],
  options: AnalyzeComparisonOptions,
): ComparisonAnalysis {
  const measured = runs.filter((r) => r.pair >= 0);
  const flows = [...new Set(measured.map((r) => r.flow))];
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
          skipped.push(`${flow} · ${spec.name}: ${String(usable.length)} usable pairs`);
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
  return { results, outcome: outcomeOf(timings, skipped), skipped };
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

function outcomeOf(timings: readonly TimingResult[], skipped: readonly string[]): Outcome {
  const blocking = timings.filter((t) => t.blocking);
  if (blocking.some((t) => t.verdict === 'regression')) return 'regression';
  const decided = (v: Verdict): boolean => v === 'pass' || v === 'improvement';
  if (skipped.length > 0 || blocking.some((t) => !decided(t.verdict))) return 'inconclusive';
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
