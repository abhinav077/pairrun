/**
 * Turns the runs of a comparison into results per flow and metric:
 * timing metrics through the paired statistics (E1–E5), the network and
 * error findings from each step's exact counts (E6, D2; network-findings.ts),
 * and the database findings from each step's queries (D3; query-findings.ts).
 * Where a slower page load and extra queries fall in the same step, and the
 * queries explain at least half of the slowdown, the two are linked (F5).
 * The database is compared on the pairs where both runs have query data; runs
 * whose database log couldn't be read are left out, with a note.
 * Flows that didn't run on both sides are reported as such (spec B), pairs run
 * while the machine was off speed are left out (C13), and values that trend
 * with run order get a note (C9).
 *
 * Memory growth (D4.1; memory.ts) is compared from its own runs, and only warns.
 *
 * In quick mode (spec J6) only the counts are compared: no timing verdicts.
 */

import type { Cause, FlowDiagnostics } from './causes.js';
import { planKey, type QueryPlans, type RunMetrics } from '@pairrun/probes';
import {
  analyzePairs,
  compareCounts,
  compareMachines,
  decideVerdicts,
  pairDifferences,
  percentToLogShift,
  seedFromString,
  threshold,
  type Interval,
  type MetricInput,
  type Scale,
  type Verdict,
} from '@pairrun/stats';

import { DEFAULT_FLOORS, SMALL_LCP_MS } from './defaults.js';

import { describeDrift, findDrift } from './drift.js';
import { flowIssues, type FlowIssue, type FlowOutcome } from './flow-issues.js';
import { oddMachineNotes, type MachineTest } from './machines.js';
import { median } from './median.js';
import {
  analyzeMemory,
  type MemoryPlace,
  type MemoryResult,
  type MemorySamples,
} from './memory.js';
import { analyzeLoad, type LoadResult, type LoadSamples } from './load.js';
import type { SlowerHandler } from './handlers.js';
import { compareLeaks, type CpuComparison } from './profiles.js';
import { networkFindings, unsettledSteps, type Finding } from './network-findings.js';
import { callFindings, queryFindings, totalCalls, totalQueries } from './query-findings.js';
import { slowQueryFindings } from './slow-queries.js';

export { median };

export type Side = 'base' | 'pr';

/** One timing run, as the runner records it. Warm-ups have `pair` −1 and are ignored. */
export interface SampleRun {
  readonly flow: string;
  readonly side: Side;
  readonly pair: number;
  /** The run's position in the whole sequence of runs, for the drift check (C9). */
  readonly sequence?: number;
  /** The machine it ran on, from 1, when the pairs were split over several (§13 E11). */
  readonly machine?: number;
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
  /**
   * What the interval had to stay below for a pass, when that's more than Δ: with several
   * machines, this run's own noise when it's larger than the calibration's (§13 E11l).
   */
  readonly passDelta?: number;
  /** LCP on a fast page: 8 ms on the difference scale, when that's more than the margin (§13 E4b). */
  readonly smallDelta?: number;
  /** This ✅ or ❔ was judged by `smallDelta`. */
  readonly smallUsed?: true;
  /** Δ's floor on the difference scale: Δ is the larger of it and the noise term (E3). */
  readonly floor?: number;
  /** Set when Δ's noise term came from the repo's calibration (pairrun.yml `noise`), not this run. */
  readonly deltaFrom?: 'calibration';
  readonly verdict: Verdict;
  readonly pWorse: number;
  readonly pBetter: number;
  /** For a regression or warning: the changed line it most likely came from (F2, F6). */
  readonly cause?: Cause;
  /** Main-thread or Server CPU, worse: the functions that got slower (§13 F3). */
  readonly profile?: CpuComparison;
  /** The request handlers that got slower, on a worse server or page time (§13 D6g). */
  readonly handlers?: readonly SlowerHandler[];
}

/**
 * How many requests a flow made in all, or how many database queries it ran
 * (over the pairs where both runs recorded them; `runs` is then the number of
 * those pairs). What changed is in the findings.
 */
export interface CountResult {
  readonly kind: 'count';
  readonly flow: string;
  readonly metric: 'Requests' | 'Queries' | 'Server calls';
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
   * Always `pass` for `Queries` and `Server calls`.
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
  /**
   * What the PR changed on the network, its new errors (D2) and what it changed in the
   * database (D3), most serious first.
   */
  readonly findings: readonly Finding[];
  /** Slower page loads that extra database queries explain (F5). Empty in quick mode. */
  readonly links: readonly CrossProbeLink[];
  /** Flows that didn't simply run on both sides (spec B): failed in the PR, new UI, broken, flaky. */
  readonly flowIssues: readonly FlowIssue[];
  /** Memory growth (D4.1), warn-only: it never changes the outcome. */
  readonly memory?: MemoryResult;
  /** The app's Node processes' memory growth (§13 D4.3), warn-only like D4.1. */
  readonly serverMemory?: MemoryResult;
  /** The load run (§13 D5), warn-only: it never changes the outcome. */
  readonly load?: LoadResult;
  readonly outcome: Outcome;
  /**
   * Metrics with too few usable pairs to analyse, e.g. "home page · LCP: 1 usable pair",
   * or a whole flow, e.g. "checkout · every metric: 0 usable pairs" when the CPU speed
   * check left out all its pairs. Any entry makes the run inconclusive.
   */
  readonly skipped: readonly string[];
  /**
   * Plain sentences for the comment: drift (C9), pairs left out (C13), base runs that failed,
   * runs whose database log couldn't be read (D3).
   */
  readonly notes: readonly string[];
  /** Set when the PR's app failed before anything was measured (C1). */
  readonly appFailure?: AppFailure;
  /** What got slower, per flow: the LCP element and each step's screenshots (F9). */
  readonly diagnostics?: readonly FlowDiagnostics[];
  /** Changed front-end files that no flow loaded: a note, not a verdict (spec 7). */
  readonly notCovered?: readonly string[];
  /**
   * Set when nothing was built or run (B6e): the PR changes only files `ignore` lists, or only
   * files no flow loads ("not covered"). The outcome is then `pass`.
   */
  readonly notRun?: NotRun;
}

/** Why a comparison measured nothing on purpose (B6e), and the files the PR changed. */
export interface NotRun {
  readonly reason: 'not-covered' | 'ignored';
  readonly files: readonly string[];
}

/**
 * The cross-probe sentence (spec F5): a page-speed metric got slower, and the
 * database queries of the step where that page loaded took longer by at least
 * half of the slowdown.
 * "LCP +310 ms; this step's database queries took 270 ms longer (41 more queries)."
 */
export interface CrossProbeLink {
  readonly flow: string;
  /** The step the page load started in; `''` outside steps. */
  readonly step: string;
  readonly metric: TimingMetricName;
  /** How much slower the metric got, in ms. */
  readonly shiftMs: number;
  /** Over the step's database findings: how many more queries the PR ran. */
  readonly extraQueries: number;
  /**
   * How much longer the step's database queries took, in ms: the findings' times added up,
   * but never more than the growth of the step's own database time (the findings' times are
   * measured per query shape and can overlap).
   */
  readonly extraMs: number;
}

/** The extra queries must take at least this share of the slowdown to be linked to it (F5). */
export const LINK_SHARE = 0.5;

/** Where the PR's app failed: building, starting, seeding, logging in, or during the runs. */
export interface AppFailure {
  readonly stage: 'build' | 'start' | 'seed' | 'login' | 'run';
  readonly message: string;
  /** Environment variables its log says are missing (spec §13 A7b). Names only. */
  readonly missing?: readonly string[];
}

export interface AnalyzeComparisonOptions {
  /** Seeds the bootstrap so reruns give the same intervals (e.g. the PR's SHA). */
  readonly seed: string;
  /** Floors per metric, overriding the defaults. */
  readonly floors?: Partial<Record<TimingMetricName, number>>;
  /**
   * The repo's calibration (G6, E3): flow → metric → sd of the paired
   * differences dᵢ, on the difference scale (log for times). Where one is given,
   * Δ's noise term uses it (sd / √pairs) instead of this run's own spread.
   */
  readonly noise?: Readonly<Record<string, Partial<Record<TimingMetricName, number>>>>;
  /** What happened to each flow (spec B), from the runner. Flows not listed count as measured. */
  readonly flows?: readonly FlowOutcome[];
  /** Pairs to leave out: the CPU speed check before them was off (C13). */
  readonly dropPairs?: readonly { readonly flow: string; readonly pair: number }[];
  /** `quick` (spec J6): compare the counts only; one pair is enough. Default `full`. */
  readonly mode?: 'full' | 'quick';
  /** The memory runs (D4.1), when there were any. */
  readonly memory?: MemorySamples;
  /** The load run's bursts (§13 D5), when there was one. */
  readonly load?: LoadSamples;
  /**
   * True when these are the results of a checkpoint before the last one (E7b, E7c): a blocking
   * regression then needs p < 0.001 (Haybittle-Peto). Default false.
   */
  readonly interim?: boolean;
  /** Postgres's plans for the shapes that may have got slower (spec §13 D3.4), from the runner. */
  readonly queryPlans?: QueryPlans;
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
    links: [],
    flowIssues: [],
    outcome: 'regression',
    skipped: [],
    notes: [],
    appFailure: failure,
  };
}

/** The analysis of a comparison that had nothing to run (B6e). */
export function notRunAnalysis(notRun: NotRun): ComparisonAnalysis {
  return {
    mode: 'full',
    results: [],
    findings: [],
    links: [],
    flowIssues: [],
    outcome: 'pass',
    skipped: [],
    notes: [],
    notRun,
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
  const machineTests: MachineTest[] = [];
  const counts: CountResult[] = [];
  const queryCounts: CountResult[] = [];
  const findings: Finding[] = [];
  const unsettled: string[] = [];
  const databaseNotes: string[] = [];
  const loadSteps = new Map<string, string>();
  /** Per flow: how much longer the load step's database queries took (the cap for F5). */
  const loadStepExtraMs = new Map<string, number>();
  const quick = options.mode === 'quick';

  // Whether any run of this comparison has its database queries: then the probe was on.
  const anyQueries = measured.some((run) => run.metrics.queries !== undefined);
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
    // The database is compared on the pairs where both runs have their queries. A run has
    // none when its database log couldn't be read; dropping its pair keeps the other runs'
    // check alive (one bad read must not hide an N+1), and the note says it happened.
    const hasQueries = (run: SampleRun): boolean => run.metrics.queries !== undefined;
    const dbPairs = pairs.filter(([b, p]) => hasQueries(b) && hasQueries(p));
    const dbBase = dbPairs.map(([b]) => b.metrics);
    const dbPr = dbPairs.map(([, p]) => p.metrics);
    const unread = pairs.flat().filter((run) => !hasQueries(run)).length;
    // No run with queries in any flow: results saved before M7, or an app without a database,
    // so nothing to say. But a flow that lost them all while others have them gets the note.
    if (unread > 0 && (unread < 2 * pairs.length || anyQueries)) {
      const left =
        dbPairs.length === 0
          ? "No pair had both sides' queries, so its database queries weren't compared."
          : `${unread === 1 ? 'That run was' : 'Those runs were'} left out, so its database queries were compared over ${String(dbPairs.length)} of ${plural(pairs.length, 'pair')}.`;
      databaseNotes.push(
        `"${flow}": the database log couldn't be read in ${String(unread)} of ${plural(2 * pairs.length, 'run')}. ${left}`,
      );
    }
    const database = queryFindings(flow, dbBase, dbPr);
    // "In every PR run and no base run" is the only guard against chance here, and with one
    // run per side it guards nothing: a background job that happens to run during the PR's
    // run would look like an N+1. So a database finding needs 2 pairs before it may block.
    const single = dbPairs.length < 2;
    if (single && database.findings.some((f) => f.verdict === 'regression')) {
      databaseNotes.push(
        `"${flow}": its database queries could be compared on only 1 run per side, which can't be checked against a second run, so its database findings are warnings and don't block.`,
      );
    }
    findings.push(
      ...database.findings.map((f): Finding =>
        single && f.verdict === 'regression' ? { ...f, verdict: 'warning' } : f,
      ),
    );
    // Slower queries (D3.3): timing, so full mode only, over the same pairs.
    if (!quick) {
      const skip = new Set(
        database.findings
          .filter((f) => f.type === 'query-n-plus-one')
          .map((f) => `${f.step}\u0000${planKey(f.subject, f.system)}`),
      );
      findings.push(
        ...slowQueryFindings(flow, dbBase, dbPr, {
          seed: options.seed,
          skip,
          ...(dbPairs.some(([b]) => b.machine === undefined)
            ? {}
            : { machines: dbPairs.map(([b]) => b.machine ?? 0) }),
          ...(options.queryPlans === undefined ? {} : { plans: options.queryPlans }),
        }),
      );
    }
    queryCounts.push(...queryCountResult(flow, dbBase, dbPr));
    if (database.oneSided.length > 0) {
      databaseNotes.push(
        `"${flow}": ${database.oneSided.map(systemName).join(', ')} queries came from only one side's spans (its OpenTelemetry setup differs between the two commits), so they weren't compared.`,
      );
    }
    // The server's outgoing calls (D6e), over the pairs where both runs had a receiver.
    const hasSpans = (run: SampleRun): boolean => run.metrics.spans !== undefined;
    const callPairs = pairs.filter(([b, p]) => hasSpans(b) && hasSpans(p));
    if (callPairs.length > 0) {
      const callBase = callPairs.map(([b]) => b.metrics);
      const callPr = callPairs.map(([, p]) => p.metrics);
      const calls = callFindings(flow, callBase, callPr);
      if (calls.oneSided) {
        databaseNotes.push(
          `"${flow}": the server's outgoing calls came from only one side's spans, so they weren't compared.`,
        );
      }
      const singleCall = callPairs.length < 2;
      if (singleCall && calls.findings.some((f) => f.verdict === 'regression')) {
        databaseNotes.push(
          `"${flow}": its server's outgoing calls could be compared on only 1 run per side, so those findings are warnings and don't block.`,
        );
      }
      findings.push(
        ...calls.findings.map((f): Finding =>
          singleCall && f.verdict === 'regression' ? { ...f, verdict: 'warning' } : f,
        ),
      );
      if (!calls.oneSided) queryCounts.push(...callCountResult(flow, callBase, callPr));
    }
    if (database.perFlow) {
      databaseNotes.push(
        `"${flow}": a step marker was missing from the database log in at least one run, so its queries were compared for the whole flow, not per step. N+1 queries can't be judged that way; extra queries show as a warning.`,
      );
    }
    const loadStep = commonLoadStep([...baseRuns, ...prRuns]);
    if (loadStep !== undefined) {
      loadSteps.set(flow, loadStep);
      const extraMs = database.stepExtraMs.get(loadStep);
      if (extraMs !== undefined) loadStepExtraMs.set(flow, extraMs);
    }
    for (const { step, runs: count } of unsettledSteps([...baseRuns, ...prRuns])) {
      unsettled.push(
        `"${flow}"${step === '' ? '' : ` · ${step}`} kept sending requests: it didn't go quiet within 5 s in ${plural(count, 'run')}, so its counts may differ from run to run.`,
      );
    }
    for (const spec of quick ? [] : TIMING_METRICS) {
      const usable = usableValues(pairs, spec);
      if (usable.length < 2) {
        if (spec.blocking || usable.length > 0) {
          skipped.push(`${flow} · ${spec.name}: ${plural(usable.length, 'usable pair')}`);
        }
        continue;
      }
      const base = usable.map(([b]) => b);
      const pr = usable.map(([, p]) => p);
      const machines = usable.flatMap(([, , machine]) => (machine === undefined ? [] : [machine]));
      const analysis = analyzePairs(base, pr, {
        scale: spec.scale,
        seed,
        ...(machines.length < usable.length ? {} : { machines }),
      });
      const floorValue = options.floors?.[spec.name] ?? spec.floor;
      const floor = spec.scale === 'log' ? percentToLogShift(floorValue) : floorValue;
      const calibratedSd = Object.hasOwn(options.noise ?? {}, flow)
        ? options.noise?.[flow]?.[spec.name]
        : undefined;
      const { delta, noiseSource } = threshold({
        floor,
        runStandardError: analysis.standardError,
        ...(calibratedSd === undefined
          ? {}
          : {
              calibratedStandardError:
                (calibratedSd / Math.sqrt(usable.length)) *
                (Number.isFinite(analysis.widen) ? analysis.widen : 1),
            }),
      });
      const pooled = machines.length === usable.length;
      const ownDelta = threshold({ floor, runStandardError: analysis.standardError }).delta;
      const passDelta = pooled && ownDelta > delta ? { passDelta: ownDelta } : {};
      const margin = Math.max(delta, passDelta.passDelta ?? 0);
      // A floor the user chose is their answer to "what is too small": it stands.
      const smallShift =
        spec.name === 'LCP' && options.floors?.LCP === undefined
          ? Math.log(1 + SMALL_LCP_MS / median(base))
          : 0;
      const smallDelta = smallShift > margin ? { smallDelta: smallShift } : {};
      if (spec.blocking && pooled) {
        machineTests.push(
          ...compareMachines(pairDifferences(base, pr, spec.scale), machines).map((test) => ({
            ...test,
            flow,
            metric: spec.name,
            scale: spec.scale,
            floor,
            widened: analysis.widen > 1,
          })),
        );
      }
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
          ...passDelta,
          ...smallDelta,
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
          ...passDelta,
          ...smallDelta,
          floor,
          ...(noiseSource === 'calibration' ? { deltaFrom: 'calibration' as const } : {}),
        },
      });
    }
  }

  const decisions = decideVerdicts(
    pending.map((p) => p.input),
    options.interim === true ? { interim: true } : {},
  );
  const timings: TimingResult[] = pending.map((p, i) => {
    const d = decisions[i];
    return {
      ...p.partial,
      verdict: d?.verdict ?? 'inconclusive',
      pWorse: d?.pWorseAdjusted ?? 1,
      pBetter: d?.pBetterAdjusted ?? 1,
      ...(d?.smallUsed === undefined ? {} : { smallUsed: d.smallUsed }),
    };
  });

  const results: MetricResult[] = [];
  for (const flow of flows) {
    results.push(...timings.filter((t) => t.flow === flow));
    results.push(...counts.filter((c) => c.flow === flow));
    results.push(...queryCounts.filter((c) => c.flow === flow));
  }
  const memorySamples = quick ? undefined : options.memory;
  const memory =
    memorySamples === undefined ? undefined : analyzeMemory(memorySamples, options.seed);
  const serverMemory =
    memorySamples === undefined
      ? undefined
      : analyzeMemory(memorySamples, `${options.seed}:server`, 'server');
  // §13 F4, D4.2: what the evidence runs found, base against PR.
  const withLeak = (
    result: MemoryResult | undefined,
    place: MemoryPlace,
  ): MemoryResult | undefined => {
    if (result === undefined) return undefined;
    const evidence = memorySamples?.evidence ?? [];
    const leak = compareLeaks(
      evidence.find((run) => run.side === 'base')?.leak?.[place],
      evidence.find((run) => run.side === 'pr')?.leak?.[place],
    );
    return leak === undefined ? result : { ...result, leak };
  };
  const load =
    quick || options.load === undefined
      ? undefined
      : analyzeLoad(options.load, `${options.seed}:load`);
  const memoryResult = withLeak(memory?.result, 'browser');
  const serverMemoryResult = withLeak(serverMemory?.result, 'server');
  const notes = [
    ...droppedNote(options.dropPairs ?? []),
    ...baseFailureNotes(options.flows ?? []),
    ...unsettled,
    ...databaseNotes,
    ...oddMachineNotes(machineTests),
    ...(quick ? [] : findDrift(measured).map(describeDrift)),
    ...(memory?.notes ?? []),
    ...(serverMemory?.notes ?? []),
    ...(load?.notes ?? []),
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
    // Quick mode has no timing results, so nothing to link the queries to.
    links: flows.flatMap((flow) => {
      const link = crossProbeLink(
        flow,
        loadSteps.get(flow),
        timings,
        sorted,
        loadStepExtraMs.get(flow),
      );
      return link === undefined ? [] : [link];
    }),
    flowIssues: issues,
    ...(memoryResult === undefined ? {} : { memory: memoryResult }),
    ...(serverMemoryResult === undefined ? {} : { serverMemory: serverMemoryResult }),
    ...(load?.result === undefined ? {} : { load: load.result }),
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

/** One metric's values, base and PR, of the pairs where both runs have it. */
function usableValues(
  pairs: readonly (readonly [SampleRun, SampleRun])[],
  spec: TimingMetricSpec,
): (readonly [number, number, number | undefined])[] {
  return pairs.flatMap(([b, p]) => {
    const bv = b.metrics[spec.key];
    const pv = p.metrics[spec.key];
    if (bv === undefined || pv === undefined) return [];
    if (spec.scale === 'log' && !(bv > 0 && pv > 0)) return [];
    return [[bv, pv, b.machine] as const];
  });
}

/**
 * One flow's paired differences of a timing metric, PR − base on the metric's own scale (log
 * for times), as the verdicts use them. For a bisection's steps (spec §13 F7e).
 */
export function pairedDifferences(
  runs: readonly SampleRun[],
  flow: string,
  metric: string,
  dropPairs: readonly { readonly flow: string; readonly pair: number }[] = [],
): number[] {
  const spec = TIMING_METRICS.find((m) => m.name === metric);
  if (spec === undefined) return [];
  const dropped = new Set(dropPairs.map((d) => pairKey(d.flow, d.pair)));
  const pairs = pairUp(
    runs.filter((r) => r.flow === flow && r.pair >= 0 && !dropped.has(pairKey(r.flow, r.pair))),
  );
  return usableValues(pairs, spec).map(([b, p]) =>
    spec.scale === 'log' ? Math.log(p / b) : p - b,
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

/**
 * How many database queries the flow ran in all, over the runs given: the pairs
 * where both runs recorded them (none for results saved before M7 and apps
 * without a database: no row). It never warns by itself: the database findings
 * say what changed.
 */
function queryCountResult(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): CountResult[] {
  const totals = (runs: readonly RunMetrics[]): number[] =>
    runs.flatMap((run) => (run.queries === undefined ? [] : [totalQueries(run.queries)]));
  const baseCounts = totals(base);
  const prCounts = totals(pr);
  if (baseCounts.length === 0 || baseCounts.length < base.length || prCounts.length < pr.length) {
    return [];
  }
  const comparison = compareCounts(baseCounts, prCounts);
  return [
    {
      kind: 'count',
      flow,
      metric: 'Queries',
      runs: base.length,
      ...(comparison.kind === 'exact' ? { base: comparison.base, pr: comparison.pr } : {}),
      baseRange: [Math.min(...baseCounts), Math.max(...baseCounts)],
      prRange: [Math.min(...prCounts), Math.max(...prCounts)],
      verdict: 'pass',
    },
  ];
}

/**
 * How many outgoing calls the flow's server made in all (D6e), over the pairs where both runs
 * had a receiver; no row when no run made any. Never warns by itself.
 */
function callCountResult(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): CountResult[] {
  if (![...base, ...pr].some((run) => run.serverCalls !== undefined)) return [];
  const totals = (runs: readonly RunMetrics[]): number[] =>
    runs.map((run) => (run.serverCalls === undefined ? 0 : totalCalls(run.serverCalls)));
  const baseCounts = totals(base);
  const prCounts = totals(pr);
  const comparison = compareCounts(baseCounts, prCounts);
  return [
    {
      kind: 'count',
      flow,
      metric: 'Server calls',
      runs: base.length,
      ...(comparison.kind === 'exact' ? { base: comparison.base, pr: comparison.pr } : {}),
      baseRange: [Math.min(...baseCounts), Math.max(...baseCounts)],
      prRange: [Math.min(...prCounts), Math.max(...prCounts)],
      verdict: 'pass',
    },
  ];
}

/** `mysql` → `MySQL`, for notes and labels (D3.5). */
export function systemName(system: string): string {
  const names: Readonly<Record<string, string>> = {
    mysql: 'MySQL',
    mariadb: 'MariaDB',
    sqlite: 'SQLite',
    postgresql: 'Postgres',
    mongodb: 'MongoDB',
    redis: 'Redis',
    mssql: 'SQL Server',
    h2: 'H2',
    oracle: 'Oracle',
    elasticsearch: 'Elasticsearch',
    cassandra: 'Cassandra',
    clickhouse: 'ClickHouse',
    dynamodb: 'DynamoDB',
  };
  return names[system] ?? system;
}

/**
 * The step most runs started their page load in (RunMetrics.loadStep), or
 * undefined when no run recorded one. On a tie, the one seen first.
 */
export function commonLoadStep(runs: readonly RunMetrics[]): string | undefined {
  const seen = new Map<string, number>();
  for (const run of runs) {
    if (run.loadStep !== undefined) seen.set(run.loadStep, (seen.get(run.loadStep) ?? 0) + 1);
  }
  let common: string | undefined;
  let most = 0;
  for (const [step, count] of seen) {
    if (count > most) [common, most] = [step, count];
  }
  return common;
}

/** The page-speed metrics of the flow's first page load, in the order the link prefers them. */
const LOAD_METRICS: readonly TimingMetricName[] = ['LCP', 'FCP', 'TTFB'];
const DATABASE_FINDINGS: ReadonlySet<Finding['type']> = new Set([
  'query-n-plus-one',
  'more-queries',
  'slow-query',
]);

/**
 * The cross-probe sentence for one flow (F5), or undefined when there's none
 * to make. It needs all of:
 * - `loadStep`, the step the flow's page load started in: LCP, FCP and TTFB
 *   are that load's, so only queries in that step can have slowed them;
 * - a database finding in that step;
 * - LCP, FCP or TTFB significantly slower (⛔ or ⚠️); the first of them that is, is used;
 * - the step's database queries taking longer by at least half of the slowdown (LINK_SHARE).
 *
 * That time is the findings' `extraMs` added up, but at most `stepExtraMs`, the
 * growth of the step's own database time. Each finding's time is measured per
 * query shape, from its first query to its last, so two loops that take turns
 * (ratings, then stock, per product) each cover the other's queries: added up
 * they'd claim twice the time the page really waited.
 */
export function crossProbeLink(
  flow: string,
  loadStep: string | undefined,
  timings: readonly TimingResult[],
  findings: readonly Finding[],
  stepExtraMs?: number,
): CrossProbeLink | undefined {
  if (loadStep === undefined) return undefined;
  const database = findings.filter(
    (f) => f.flow === flow && f.step === loadStep && DATABASE_FINDINGS.has(f.type),
  );
  if (database.length === 0) return undefined;
  const slower = LOAD_METRICS.flatMap((metric) =>
    timings.filter(
      (t) =>
        t.flow === flow &&
        t.metric === metric &&
        (t.verdict === 'regression' || t.verdict === 'warning'),
    ),
  )[0];
  if (slower === undefined) return undefined;
  const shiftMs = slower.base * (Math.exp(slower.shift) - 1);
  const extraQueries = database.reduce((sum, f) => sum + (f.extraQueries ?? 0), 0);
  const summed = database.reduce((sum, f) => sum + (f.extraMs ?? 0), 0);
  const extraMs = stepExtraMs === undefined ? summed : Math.min(summed, stepExtraMs);
  if (!(shiftMs > 0) || extraMs < LINK_SHARE * shiftMs) return undefined;
  const tenth = (value: number): number => Math.round(value * 10) / 10;
  return {
    flow,
    step: loadStep,
    metric: slower.metric,
    shiftMs: tenth(shiftMs),
    extraQueries,
    extraMs: tenth(extraMs),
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
