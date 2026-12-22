/**
 * The comparison loop, shared by both ways of running pairrun: two URLs
 * someone else started (spec J4), or two commits pairrun built itself (M4).
 *
 * For each flow: a warm-up run per side, thrown away (C4); then timing runs in
 * alternating pairs, base-PR then PR-base (C3); then two diagnostic runs per
 * side with tracing on (C11), whose numbers are never used for verdicts.
 *
 * Every run gets a fresh browser context (C5) holding only the saved login
 * (B3), a fixed date and seeded random numbers (C8), and other sites answered
 * with an empty 204 (C12). Each side's own hooks unfreeze its app and reset its
 * database before a run, and freeze it again after (C5, C10). A 50 ms CPU speed
 * check runs before each pair, and each run's steal time is recorded (C13).
 *
 * A flow that fails is a result, not a crash (spec B: "the PR's flow files run
 * on both sides"). The run is recorded with its error and a screenshot, and
 * the flow's status says what happened: it doesn't run on base (new UI), it
 * fails in the PR, it's broken on both sides, or it fails too often (flaky).
 * That includes a run that takes too long (RUN_TIMEOUT_MS) and an error from a
 * Playwright call the flow forgot to `await`, which would otherwise end the
 * whole process without cleaning up.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EvidenceRecorder,
  type CpuProfileSummary,
  type HeapSamplingSummary,
  harDocument,
  mergeRunQueries,
  scrubTraceFile,
  requestKey,
  RunCollector,
  SourceMaps,
  type RunEvidence,
  type RunMetrics,
  type QueryPlans,
  type RunQueries,
  type SettleOptions,
  type SpanRun,
  type SpanSummary,
} from '@pairrun/probes';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import {
  NOTHING_BLOCKED,
  blockThirdParties,
  browserControlScript,
  runSeed,
  watchUnresolvedHosts,
  type ThirdPartyBlocker,
} from './browser-controls.js';
import { cpuDeltaMs, rendererSnapshot, type CpuSnapshot } from './cpu-time.js';
import { useTestIdAttribute } from './browser.js';
import { withStepRecorder, type Flow, type StepTiming, type StorageState } from './flow-api.js';
import { applyTimeouts, runContextOptions } from './flow-options.js';
import { createSpeedCheck, readStealMs } from './machine.js';
import {
  MEMORY_LOOPS,
  MEMORY_RUNS,
  runMemoryOnce,
  type MemoryEvidenceWanted,
  type MemoryReport,
  type MemoryRunRecord,
} from './memory-loop.js';
import type { ReplayServer, ReplaySummary } from './replay.js';
import {
  ApiCalls,
  cookieHeader,
  loadHeaders,
  runLoad,
  type ApiCall,
  type BurstResult,
} from './load.js';
import type { LoadConfig } from '@pairrun/config';
import type { SpanRecorder } from './otel-receiver.js';
import type { ServerCoverage } from './server-coverage.js';
import type { QueryRecorder } from './query-log.js';
import type { BlockMode } from './study.js';

export type Side = 'base' | 'pr';
export type RunKind = 'warm-up' | 'timing' | 'diagnostic';
export type RunMode = 'full' | 'quick';

/** One side of a comparison: where its app is, and how to get it ready for a run. */
export interface SideTarget {
  /** The app's address, e.g. `http://localhost:3001`. */
  readonly url: string;
  /** The browser state saved after `auth.setup` (spec B3), if any. */
  readonly storageState?: StorageState;
  /**
   * Called before every run, before the browser context opens: unfreeze the
   * app, reset its database, send one warm-up request (C5, C10). Resolves with
   * the database reset's time, if there was one.
   */
  readonly beforeRun?: () => Promise<{ readonly resetMs?: number }>;
  /** Called after every run: freeze the app again (C10). */
  readonly afterRun?: () => Promise<void>;
  /**
   * The app's CPU time so far (D1.7), read just before and just after each flow; the
   * difference is the run's server CPU time. undefined when it can't be read.
   */
  readonly serverCpu?: () => CpuSnapshot | undefined;
  /**
   * Starts recording this run's database queries (D3), just before the flow starts. undefined
   * when the side has no database probe.
   */
  readonly queries?: () => QueryRecorder | undefined;
  /**
   * Starts recording this run's spans (spec §13 D6), just before the flow starts. undefined
   * when the side has no OpenTelemetry receiver.
   */
  readonly spans?: () => SpanRecorder | undefined;
  /**
   * Server coverage (spec B6h), around diagnostic runs only: `start` just before the run,
   * `take` after its last settle. undefined when the side can't record it (Compose, no
   * receiver).
   */
  readonly serverMemory?: {
    /** Each Node process's used heap after garbage collection, bytes by pid (§13 D4.3). */
    readonly heap: () => Promise<Readonly<Record<number, number>> | undefined>;
    /** Starts V8's sampling heap profiler in the app's processes (§13 F4). */
    readonly startSampling: () => Promise<void>;
    /**
     * Takes it: where the memory still alive was allocated. undefined when the app's scripts
     * can't be read here (Compose).
     */
    readonly takeSampling?: () => Promise<HeapSamplingSummary | undefined>;
  };
  readonly serverCoverage?: {
    /** Starts the coverage, and the server's CPU profile with it (F3). */
    readonly start: () => Promise<void>;
    /** undefined when no process answered. */
    readonly take: () => Promise<ServerTake | undefined>;
  };
}

export interface RunFailure {
  /** The error, without Playwright's call log: its first lines, at most 500 characters. */
  readonly message: string;
  /** Where the screenshot taken at the failure was saved, if it was. */
  readonly screenshot?: string;
}

export interface RunRecord {
  readonly flow: string;
  readonly side: Side;
  readonly kind: RunKind;
  /** Pair index from 0 (timing runs), the run's index (diagnostic runs), or −1 (warm-ups). */
  readonly pair: number;
  /** Position in the whole sequence of runs, from 0. */
  readonly sequence: number;
  /** The machine it ran on, once the runs of several are pooled (spec §13 E11). */
  readonly machine?: number;
  /** What was measured. Missing when the flow failed. */
  readonly metrics?: RunMetrics;
  readonly steps: readonly StepTiming[];
  /** Wall time of the run, from opening the browser context to closing it, in ms. */
  readonly duration: number;
  readonly failure?: RunFailure;
  /** How long the database reset before this run took, in ms (C5). */
  readonly resetMs?: number;
  /** CPU time the machine's host gave to others during the run, in ms (C13; Linux only). */
  readonly stealMs?: number;
  /** Other sites the run's pages asked for, answered with an empty 204 (C12). */
  readonly blockedHosts: readonly string[];
  /** The trace file of a diagnostic run (C11). */
  readonly trace?: string;
  /** The run's saved network file, scrubbed (I6): diagnostic runs, and every quick-mode run. */
  readonly har?: string;
  /**
   * What the run recorded to find causes (F2, F9): diagnostic runs, and the PR's runs in
   * quick mode, which has no diagnostic runs.
   */
  readonly evidence?: RunEvidence;
  /** Which server functions a diagnostic run ran (B6h), as source paths and lines. */
  readonly serverCoverage?: ServerCoverage;
  /** The server's CPU profile in a diagnostic run, summarised (F3). */
  readonly serverProfile?: CpuProfileSummary;
}

/** What a diagnostic run's server coverage brought back. */
export interface ServerTake {
  readonly coverage: ServerCoverage;
  readonly profile?: CpuProfileSummary;
}

/**
 * What happened to a flow (spec B):
 * - `measured`: it ran on both sides;
 * - `new-ui`: it fails on base but passes in the PR, so it isn't compared;
 * - `failed-in-pr`: it passes on base but fails in the PR;
 * - `broken`: it fails on both sides;
 * - `flaky`: more than 10% of a side's timing runs failed, so its numbers aren't trusted.
 */
export type FlowStatus = 'measured' | 'new-ui' | 'failed-in-pr' | 'broken' | 'flaky';

export interface FlowReport {
  readonly name: string;
  readonly status: FlowStatus;
  /** Timing runs started on each side. */
  readonly runs: Readonly<Record<Side, number>>;
  /** How many of them failed. */
  readonly failures: Readonly<Record<Side, number>>;
  /**
   * The first failure on each side, warm-ups included: what the warm-ups
   * decided (`failed-in-pr`, `new-ui`, `broken`) is shown with this one.
   */
  readonly firstFailure: Readonly<Partial<Record<Side, RunFailure>>>;
  /**
   * The first failure among each side's timing runs: what the timing runs
   * decided (a `measured` flow's failed PR run, `flaky`) is shown with this
   * one, not with a warm-up that passed on its retry.
   */
  readonly firstTimingFailure: Readonly<Partial<Record<Side, RunFailure>>>;
}

/** One CPU speed check (C13), run just before a pair. */
export interface SpeedCheckRecord {
  readonly flow: string;
  readonly pair: number;
  readonly ms: number;
  /** As RunRecord's. */
  readonly machine?: number;
}

export interface ComparisonOptions {
  readonly browser: Browser;
  readonly flows: readonly Flow[];
  readonly sides: Readonly<Record<Side, SideTarget>>;
  readonly pairs: number;
  /**
   * `quick` (spec J6): counts only, so no diagnostic runs, and every timing run's network
   * file is saved instead. Default `full`.
   */
  readonly mode?: RunMode;
  /** Diagnostic runs per side and flow (C11). Default 2, and 0 in quick mode. */
  readonly diagnosticRuns?: number;
  /** The side that starts the warm-ups and the first pair. Default base (§13 E11k). */
  readonly firstSide?: Side;
  /** The settle wait that ends every step (spec D2). Tests shorten it. */
  readonly settle?: SettleOptions;
  /** Hosts never blocked, from `network.allow` (C12). */
  readonly allow?: readonly string[];
  /**
   * How other sites are kept out (C12; study.ts). Both comparisons pass `dns` and launch the
   * browser with hostResolverRules(), which `dns` needs. Default `route`, which works with any
   * browser.
   */
  readonly block?: BlockMode;
  /**
   * Other sites recorded and replayed (spec §13 C7): the server records during the warm-ups
   * only, and its summary goes in the result. The browser must have been launched with
   * replayChromeArgs(). Left out, other sites are blocked as `block` says.
   */
  readonly replay?: Pick<ReplayServer, 'setRecording' | 'summary'>;
  /** Where screenshots and traces are saved. Nothing is saved when it's missing. */
  readonly outDir?: string;
  /**
   * Record evidence for finding causes (F2, F9) in diagnostic runs, and in quick mode in the
   * PR's runs. Default true.
   */
  readonly evidence?: boolean;
  /** Called after every run, warm-ups and diagnostic runs included. */
  readonly onRun?: (run: RunRecord) => void;
  /**
   * The memory check (D4.1): which flow (one of `flows`), and optionally fewer runs or loops
   * (tests). Full mode only; left out, there's no memory check.
   */
  readonly memory?: {
    readonly flow: Flow;
    readonly runs?: number;
    readonly loops?: number;
    /**
     * Asked after the memory runs (§13 F4): where growth is suspected, one evidence run per
     * side records what stays. Left out, there's no evidence run.
     */
    readonly wantEvidence?: (report: MemoryReport) => MemoryEvidenceWanted;
  };
  /** Called after every memory run. */
  readonly onMemoryRun?: (run: MemoryRunRecord) => void;
  /**
   * The load run (spec §13 D5), after the memory runs: its settings. Full mode only; left out,
   * there's none.
   */
  readonly load?: LoadConfig;
  /** Called after every load burst. */
  readonly onLoadBurst?: (burst: BurstResult) => void;
  /** How long one run may take, in ms. Default RUN_TIMEOUT_MS. */
  readonly runTimeoutMs?: number;
  /**
   * Checkpoints (spec E7b, E7d): look at the results after each of these pair counts and stop
   * as soon as `decide` says so. Left out, the run does exactly `pairs` pairs.
   */
  readonly checkpoints?: CheckpointOptions;
  /**
   * Abort to stop early (Ctrl-C): the run in progress is cut short, no further
   * run starts, the apps aren't frozen again, and the promise rejects.
   */
  readonly signal?: AbortSignal;
}

/**
 * Why a run stopped where it did (spec E7b, E7d); the same words as @pairrun/analysis's
 * StopReason, which decides most of them.
 */
export type StopReason =
  | 'all-decided'
  | 'regression-found'
  | 'noise-too-high'
  | 'last-checkpoint'
  | 'time-cap'
  | 'nothing-to-decide';

export interface CheckpointOptions {
  /** Pair counts to stop and look at, ascending. The last one is the most the run will do. */
  readonly at: readonly number[];
  /**
   * Called at every checkpoint with the results so far (no diagnostic or memory runs yet): stop
   * here, or go on to the next checkpoint. At the last one the run stops anyway; only the
   * undecided metrics it names are kept.
   */
  readonly decide: (soFar: ComparisonResult) => CheckpointChoice;
  /** When the whole run must be over, in ms since 1970 (E7d). Left out: no time cap. */
  readonly deadline?: number;
  /** Called after every checkpoint, the last one too, with what was decided. */
  readonly onCheckpoint?: (event: CheckpointEvent) => void;
}

export type CheckpointChoice =
  | { readonly stop: false; readonly undecided?: readonly string[] }
  | {
      readonly stop: true;
      readonly reason: Exclude<StopReason, 'time-cap' | 'last-checkpoint'>;
      readonly undecided?: readonly string[];
    };

export interface CheckpointEvent {
  readonly pairs: number;
  /** The next checkpoint, when the run goes on. */
  readonly next?: number;
  /** Set when the run stops here. */
  readonly reason?: StopReason;
  /** The blocking metrics still undecided, as `decide` named them. */
  readonly undecided: readonly string[];
}

/** Where a run with checkpoints stopped, and why (E7b). */
export interface StopInfo {
  readonly reason: StopReason;
  /** The checkpoints looked at, in order; the last is where it stopped. */
  readonly checkedAt: readonly number[];
  /** The checkpoints it could have gone to. */
  readonly checkpoints: readonly number[];
  /** The blocking metrics still undecided when it stopped. */
  readonly undecided: readonly string[];
}

export interface ComparisonResult {
  readonly flows: readonly FlowReport[];
  /** Pairs run: the planned count, or the checkpoint the run stopped at. */
  readonly pairs: number;
  /** Set when the run had checkpoints (E7b). */
  readonly stop?: StopInfo;
  /** Every run in order: warm-ups, timing runs and diagnostic runs. */
  readonly runs: readonly RunRecord[];
  readonly speedChecks: readonly SpeedCheckRecord[];
  /** The memory check (D4.1), when it was asked for. */
  readonly memory?: MemoryReport;
  /** The date every page started at (C8), in ms since 1970. */
  readonly startTime: number;
  /**
   * Postgres's plans for the query shapes that may have got slower (spec §13 D3.4), read after
   * the last run. Missing when none qualified, plans are off, or the log wasn't read.
   */
  readonly queryPlans?: QueryPlans;
  /** What the replay server recorded, replayed and missed (spec §13 C7), when it was on. */
  readonly replay?: ReplaySummary;
  /** The load run (spec §13 D5), when it was asked for. */
  readonly load?: LoadReport;
}

/** The load run's bursts and what was loaded (spec §13 D5). */
export interface LoadReport {
  readonly connections: number;
  readonly seconds: number;
  /** The endpoints' keys, in the order they were chosen. */
  readonly endpoints: readonly string[];
  /** The flows whose calls were loaded. */
  readonly flows: readonly string[];
  /** Warm-ups first, then the pairs in order. Empty when it didn't run (`stopped`). */
  readonly bursts: readonly BurstResult[];
  /** Why there were no bursts. */
  readonly stopped?: string;
  /** API calls only one side made, so not loaded. */
  readonly oneSided?: readonly string[];
}

/** A flow whose failures pass this share of a side's timing runs is "flaky" (spec B). */
export const FLAKY_SHARE = 0.1;
/** Diagnostic runs per side and flow (C11). */
export const DIAGNOSTIC_RUNS = 2;
/** Runs per side and flow in quick mode (spec J6). */
export const QUICK_RUNS = 3;
/** Where the random numbers start (C8): each run's seed mixes it with the flow, kind and pair. */
export const RANDOM_SEED = 20_261_208;
/** How long any one Playwright action may take before the flow counts as failed. */
const ACTION_TIMEOUT_MS = 30_000;
/**
 * How long one run may take, the flow and its last paint together, before it
 * counts as failed. A flow waiting on something that never comes (its own
 * promise, or a page script) would otherwise hang the whole comparison.
 */
export const RUN_TIMEOUT_MS = 60_000;
/** How long waiting for a page's last paint may take after the flow passed. */
const SETTLE_TIMEOUT_MS = 5_000;
/** Failure screenshots kept per flow and side, so a broken flow can't fill the disk. */
const MAX_SCREENSHOTS = 3;

/**
 * The side order for each pair: base first on even pairs, PR first on odd ones,
 * which gives the ABBA sequence base, PR, PR, base, base, PR… (spec C3). With `first` 'pr'
 * it's the other way round: PR, base, base, PR…
 */
export function pairOrder(pair: number, first: Side = 'base'): readonly [Side, Side] {
  return (pair % 2 === 0) === (first === 'base') ? ['base', 'pr'] : ['pr', 'base'];
}

/** Mutable bookkeeping for one flow while the comparison runs. */
interface FlowState {
  status: FlowStatus;
  readonly runs: Record<Side, number>;
  readonly failures: Record<Side, number>;
  readonly firstFailure: Partial<Record<Side, RunFailure>>;
  readonly firstTimingFailure: Partial<Record<Side, RunFailure>>;
  readonly screenshots: Record<Side, number>;
}

export async function runComparison(options: ComparisonOptions): Promise<ComparisonResult> {
  // The statistics need 2 pairs; quick mode only counts, so one run per side will do.
  const least = options.mode === 'quick' ? 1 : 2;
  if (!Number.isInteger(options.pairs) || options.pairs < least) {
    throw new Error(
      `pairs must be a whole number of at least ${String(least)}, got ${String(options.pairs)}`,
    );
  }
  const at = options.checkpoints?.at;
  if (at !== undefined) {
    const ascending = at.every((n, i) => Number.isInteger(n) && n >= least && n > (at[i - 1] ?? 0));
    if (at.length === 0 || !ascending || at[at.length - 1] !== options.pairs) {
      throw new Error(
        `checkpoints must be whole numbers of at least ${String(least)}, ascending, ending at pairs (${String(options.pairs)}), got ${at.join(', ')}`,
      );
    }
  }
  const strays = catchStrayErrors();
  try {
    return await compare(options, strays);
  } finally {
    strays.remove();
  }
}

async function compare(options: ComparisonOptions, strays: StrayErrors): Promise<ComparisonResult> {
  const startTime = Date.now();
  let memorySequence = 0;
  const runs: RunRecord[] = [];
  const speedChecks: SpeedCheckRecord[] = [];
  const speedCheck = createSpeedCheck();
  // The API calls of the diagnostic runs, for the load run (§13 D5).
  const apiCalls =
    options.load !== undefined && options.mode !== 'quick' ? new ApiCalls() : undefined;
  // Each side's scripts and source maps, fetched once for all its runs (F2).
  const maps: Record<Side, SourceMaps> = {
    base: new SourceMaps(appFetcher(options.sides.base.url)),
    pr: new SourceMaps(appFetcher(options.sides.pr.url)),
  };
  const states = new Map<Flow, FlowState>(
    options.flows.map((flow) => [
      flow,
      {
        status: 'measured',
        runs: { base: 0, pr: 0 },
        failures: { base: 0, pr: 0 },
        firstFailure: {},
        firstTimingFailure: {},
        screenshots: { base: 0, pr: 0 },
      },
    ]),
  );
  const stateOf = (flow: Flow): FlowState => {
    const state = states.get(flow);
    if (state === undefined) throw new Error(`pairrun: unknown flow "${flow.name}"`);
    return state;
  };

  const run = async (flow: Flow, side: Side, kind: RunKind, pair: number): Promise<RunRecord> => {
    strays.throwIfFatal();
    throwIfStopped(options.signal);
    const state = stateOf(flow);
    const saveScreenshot = state.screenshots[side] < MAX_SCREENSHOTS;
    const evidence =
      options.evidence !== false &&
      (kind === 'diagnostic' || (kind === 'timing' && options.mode === 'quick' && side === 'pr'));
    const record = await runOnce({
      browser: options.browser,
      flow,
      side,
      target: options.sides[side],
      kind,
      pair,
      sequence: runs.length,
      // Each run's own seed: the same for base and PR in a pair, different across pairs (C8).
      controls: browserControlScript({
        startTime,
        seed: runSeed(RANDOM_SEED, { flow: flow.name, kind, pair }),
      }),
      allow: options.allow ?? [],
      block: options.block ?? 'route',
      ...(options.outDir === undefined ? {} : { outDir: options.outDir }),
      saveScreenshot,
      saveHar: kind === 'diagnostic' || (kind === 'timing' && options.mode === 'quick'),
      ...(evidence ? { maps: maps[side] } : {}),
      ...(kind === 'diagnostic' && apiCalls !== undefined
        ? {
            onApiCall: (call: ApiCall) => {
              apiCalls.add(side, { ...call, flow: flow.name });
            },
          }
        : {}),
      // One set of step screenshots per side and flow is enough to compare (F9).
      stepScreenshots: evidence && kind === 'diagnostic' && pair === 0,
      settle: options.settle ?? {},
      timeoutMs: options.runTimeoutMs ?? RUN_TIMEOUT_MS,
      strays,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    // A run cut short by Ctrl-C isn't a result: stop here, without recording it.
    throwIfStopped(options.signal);
    if (record.failure !== undefined) {
      if (record.failure.screenshot !== undefined) state.screenshots[side]++;
      state.firstFailure[side] ??= record.failure;
      if (kind === 'timing') state.firstTimingFailure[side] ??= record.failure;
    }
    runs.push(record);
    options.onRun?.(record);
    return record;
  };

  // Warm-ups (C4). A failed warm-up gets one more try, to tell a one-off hiccup
  // from a flow that can't run on that side; then the flow's status is set.
  // With replay (§13 C7), other sites are recorded now, and only replayed after.
  options.replay?.setRecording(true);
  for (const flow of options.flows) {
    const warmUp = async (side: Side): Promise<boolean> => {
      if ((await run(flow, side, 'warm-up', -1)).failure === undefined) return true;
      return (await run(flow, side, 'warm-up', -1)).failure === undefined;
    };
    const ran = { base: false, pr: false };
    for (const side of pairOrder(0, options.firstSide)) ran[side] = await warmUp(side);
    stateOf(flow).status = flowStatus(ran.base, ran.pr);
  }
  options.replay?.setRecording(false);

  const flowReports = (): FlowReport[] =>
    options.flows.map((flow) => {
      const state = stateOf(flow);
      return {
        name: flow.name,
        status: state.status,
        runs: { ...state.runs },
        failures: { ...state.failures },
        firstFailure: { ...state.firstFailure },
        firstTimingFailure: { ...state.firstTimingFailure },
      };
    });

  // Timing runs in pairs (C3), flows rotated within each pair index. With checkpoints (E7b)
  // the pairs come in stretches, each ending after a whole round: every flow has done that
  // pair index on both sides, so the order and the rotation are the same as in one long run.
  const plan = options.checkpoints?.at ?? [options.pairs];
  const diagnosticRuns = options.diagnosticRuns ?? (options.mode === 'quick' ? 0 : DIAGNOSTIC_RUNS);
  /** Per flow: how long each timing run took, wall clock, its reset and freeze included. */
  const runWallMs = new Map<string, number[]>();
  const checkedAt: number[] = [];
  let stop: StopInfo | undefined;
  let pair = 0;
  for (let index = 0; index < plan.length; index++) {
    const target = plan[index] ?? options.pairs;
    // Flaky (spec B) is judged against the pairs planned so far.
    const allowedFailures = Math.floor(target * FLAKY_SHARE);
    for (; pair < target; pair++) {
      for (const flow of options.flows) {
        const state = stateOf(flow);
        if (state.status !== 'measured') continue;
        speedChecks.push({ flow: flow.name, pair, ms: speedCheck.run() });
        for (const side of pairOrder(pair, options.firstSide)) {
          state.runs[side]++;
          const began = Date.now();
          const record = await run(flow, side, 'timing', pair);
          runWallMs.set(flow.name, [...(runWallMs.get(flow.name) ?? []), Date.now() - began]);
          if (record.failure === undefined) continue;
          state.failures[side]++;
          // Past this many failures the flow can't end at 10% or fewer: stop running it.
          if (state.failures[side] > allowedFailures) {
            state.status = 'flaky';
            break;
          }
        }
      }
    }
    const checkpoints = options.checkpoints;
    if (checkpoints === undefined) break;
    checkedAt.push(target);
    const next = plan[index + 1];
    const stopHere = (reason: StopReason, undecided: readonly string[]): void => {
      stop = { reason, checkedAt: [...checkedAt], checkpoints: [...plan], undecided };
      checkpoints.onCheckpoint?.({ pairs: target, reason, undecided });
    };
    const choice = checkpoints.decide({
      flows: flowReports(),
      pairs: target,
      runs: [...runs],
      speedChecks: [...speedChecks],
      startTime,
    });
    const undecided = choice.undecided ?? [];
    // At the last checkpoint the run stops whatever `decide` says; it's asked for what's open.
    if (next === undefined) {
      stopHere('last-checkpoint', undecided);
      break;
    }
    if (choice.stop) {
      stopHere(choice.reason, undecided);
      break;
    }
    if (checkpoints.deadline !== undefined) {
      const measured = options.flows.filter((flow) => stateOf(flow).status === 'measured');
      const memoryFlow =
        options.memory === undefined || options.mode === 'quick' ? undefined : options.memory.flow;
      const leftMs = estimateRemainingMs({
        runMs: new Map(measured.map((flow) => [flow.name, median(runWallMs.get(flow.name) ?? [])])),
        morePairs: next - target,
        diagnosticRuns,
        ...(memoryFlow === undefined
          ? {}
          : {
              memory: {
                flow: memoryFlow.name,
                runs: options.memory?.runs ?? MEMORY_RUNS,
                loops: options.memory?.loops ?? MEMORY_LOOPS,
              },
            }),
        ...(options.load === undefined || options.mode === 'quick'
          ? {}
          : { load: { pairs: options.load.pairs, seconds: options.load.seconds } }),
      });
      if (Date.now() + leftMs > checkpoints.deadline) {
        stopHere('time-cap', undecided);
        break;
      }
    }
    checkpoints.onCheckpoint?.({ pairs: target, next, undecided });
  }

  // Diagnostic runs (C11): tracing on, numbers never used for verdicts.
  for (const flow of options.flows) {
    if (stateOf(flow).status !== 'measured') continue;
    for (let index = 0; index < diagnosticRuns; index++) {
      for (const side of pairOrder(index)) await run(flow, side, 'diagnostic', index);
    }
  }
  strays.throwIfFatal();

  const memory =
    options.memory === undefined || options.mode === 'quick'
      ? undefined
      : await memoryCheck(options, options.memory, stateOf(options.memory.flow).status, {
          startTime,
          strays,
          maps,
          // Memory runs continue the sequence of runs.
          nextSequence: () => runs.length + memorySequence++,
        });
  strays.throwIfFatal();

  const load =
    options.load === undefined || apiCalls === undefined
      ? undefined
      : await loadCheck(options, options.load, apiCalls);

  return {
    flows: flowReports(),
    pairs: pair,
    ...(stop === undefined ? {} : { stop }),
    runs,
    speedChecks,
    ...(memory === undefined ? {} : { memory }),
    startTime,
    ...(options.replay === undefined ? {} : { replay: options.replay.summary() }),
    ...(load === undefined ? {} : { load }),
  };
}

/**
 * The load run (§13 D5): the endpoints both sides' diagnostic runs called, loaded in ABBA
 * bursts with each side's saved login, the idle side paused as in the runs.
 */
async function loadCheck(
  options: ComparisonOptions,
  settings: LoadConfig,
  calls: ApiCalls,
): Promise<LoadReport> {
  const { endpoints, oneSided } = calls.endpoints(settings.writes);
  const base = {
    connections: settings.connections,
    seconds: settings.seconds,
    endpoints: endpoints.map((e) => e.key),
    flows: [...new Set(endpoints.flatMap((e) => e.flows ?? []))].sort(),
    ...(oneSided.length === 0 ? {} : { oneSided }),
  };
  if (endpoints.length === 0) {
    const what = settings.writes ? 'API calls' : 'GET or HEAD API calls';
    return {
      ...base,
      bursts: [],
      stopped: `the flows' pages made no ${what} (fetch or XHR to the app) on both sides`,
    };
  }
  const side = (name: Side) => {
    const target = options.sides[name];
    const cookie = cookieHeader(target.storageState, target.url);
    return {
      url: target.url,
      ...(cookie === undefined ? {} : { cookie }),
      ...(target.beforeRun === undefined ? {} : { beforeRun: target.beforeRun }),
      ...(target.afterRun === undefined ? {} : { afterRun: target.afterRun }),
    };
  };
  const bursts = await runLoad({
    endpoints,
    connections: settings.connections,
    seconds: settings.seconds,
    pairs: settings.pairs,
    sides: { base: side('base'), pr: side('pr') },
    ...(options.onLoadBurst === undefined ? {} : { onBurst: options.onLoadBurst }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { ...base, bursts };
}

/** Reports the pages' fetch and XHR requests to the app's own origin (§13 D5). */
function watchApiCalls(
  context: BrowserContext,
  origin: string,
  onApiCall: (call: ApiCall) => void,
): void {
  context.on('request', (request) => {
    const type = request.resourceType();
    if (type !== 'fetch' && type !== 'xhr') return;
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const method = request.method().toUpperCase();
    const body = request.postData() ?? undefined;
    const headers = loadHeaders(request.headers());
    const contentType = headers['content-type'];
    onApiCall({
      key: requestKey(method, url.href, origin),
      method,
      path: `${url.pathname}${url.search}`,
      ...(body === undefined ? {} : { body }),
      ...(contentType === undefined ? {} : { contentType }),
      headers,
      origin,
    });
  });
}

/** Diagnostic runs trace everything (C11): this much slower than a timing run, roughly. */
export const DIAGNOSTIC_SLOWDOWN = 1.5;

/**
 * How long the rest of a run would take if it went on `morePairs` pairs (spec E7d): per
 * measured flow, its median timing run (wall clock) × 2 sides × the extra pairs, plus the
 * diagnostic runs (slower by DIAGNOSTIC_SLOWDOWN), plus the memory runs (a loop ≈ one run).
 */
export function estimateRemainingMs(input: {
  /** Per measured flow: its median timing run, in ms. */
  readonly runMs: ReadonlyMap<string, number>;
  readonly morePairs: number;
  /** Diagnostic runs per side and flow. */
  readonly diagnosticRuns: number;
  readonly memory?: { readonly flow: string; readonly runs: number; readonly loops: number };
  /** The load run (§13 D5): a warm-up and `pairs` bursts per side, `seconds` each. */
  readonly load?: { readonly pairs: number; readonly seconds: number };
}): number {
  let total = 0;
  for (const ms of input.runMs.values()) {
    total += ms * 2 * input.morePairs;
    total += ms * 2 * input.diagnosticRuns * DIAGNOSTIC_SLOWDOWN;
  }
  const memoryRunMs = input.memory === undefined ? undefined : input.runMs.get(input.memory.flow);
  if (input.memory !== undefined && memoryRunMs !== undefined) {
    total += memoryRunMs * input.memory.loops * input.memory.runs * 2;
  }
  if (input.load !== undefined) total += (input.load.pairs + 1) * 2 * input.load.seconds * 1000;
  return total;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * The memory runs (D4.1), after the diagnostic runs: MEMORY_RUNS per side, in the
 * same alternating order as the pairs. A run that can't stay in one document stops
 * the check, with its reason.
 */
async function memoryCheck(
  options: ComparisonOptions,
  memory: NonNullable<ComparisonOptions['memory']>,
  status: FlowStatus,
  shared: {
    startTime: number;
    strays: StrayErrors;
    maps: Record<Side, SourceMaps>;
    nextSequence: () => number;
  },
): Promise<MemoryReport> {
  const { flow } = memory;
  if (status !== 'measured') {
    return { flow: flow.name, runs: [], stopped: "the flow didn't run on both sides" };
  }
  const runs: MemoryRunRecord[] = [];
  const loops = memory.loops ?? MEMORY_LOOPS;
  const count = memory.runs ?? MEMORY_RUNS;
  const once = (
    side: Side,
    pair: number,
    evidence?: MemoryEvidenceWanted,
  ): Promise<MemoryRunRecord> => {
    shared.strays.throwIfFatal();
    throwIfStopped(options.signal);
    return runMemoryOnce({
      browser: options.browser,
      flow,
      side,
      target: options.sides[side],
      pair,
      sequence: shared.nextSequence(),
      controls: browserControlScript({
        startTime: shared.startTime,
        seed: runSeed(RANDOM_SEED, { flow: flow.name, kind: 'memory', pair }),
      }),
      allow: options.allow ?? [],
      block: options.block ?? 'route',
      settle: options.settle ?? {},
      // Each loop gets as long as a whole timing run; an evidence run twice that (snapshots).
      timeoutMs:
        (options.runTimeoutMs ?? RUN_TIMEOUT_MS) * loops * (evidence === undefined ? 1 : 2),
      loops,
      strays: shared.strays,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(evidence === undefined ? {} : { evidence, maps: shared.maps[side] }),
    });
  };
  for (let pair = 0; pair < count; pair++) {
    for (const side of pairOrder(pair)) {
      const record = await once(side, pair);
      throwIfStopped(options.signal);
      runs.push(record);
      options.onMemoryRun?.(record);
      if (record.notLooped !== undefined) {
        return { flow: flow.name, runs, stopped: record.notLooped };
      }
    }
  }
  // §13 F4: where the PR's memory seems to grow more, one more run per side records what stays.
  const wanted = memory.wantEvidence?.({ flow: flow.name, runs });
  if (wanted === undefined || (!wanted.browser && !wanted.server)) return { flow: flow.name, runs };
  const evidence: MemoryRunRecord[] = [];
  for (const side of ['base', 'pr'] as const) {
    const record = await once(side, count, wanted);
    throwIfStopped(options.signal);
    evidence.push(record);
    options.onMemoryRun?.(record);
  }
  return { flow: flow.name, runs, evidence };
}

/** A flow's status from whether its warm-up passed on each side (spec B's table). */
export function flowStatus(basePasses: boolean, prPasses: boolean): FlowStatus {
  if (basePasses) return prPasses ? 'measured' : 'failed-in-pr';
  return prPasses ? 'new-ui' : 'broken';
}

export interface RunOnceArgs {
  readonly browser: Browser;
  readonly flow: Flow;
  readonly side: Side;
  readonly target: SideTarget;
  readonly kind: RunKind;
  readonly pair: number;
  readonly sequence: number;
  readonly controls: string;
  readonly allow: readonly string[];
  readonly block: BlockMode;
  readonly outDir?: string;
  readonly saveScreenshot: boolean;
  /** Save the run's network file (HAR), scrubbed. Needs `outDir`. */
  readonly saveHar: boolean;
  /** Record evidence for causes (F2) with these source maps. */
  readonly maps?: SourceMaps;
  /** Save a screenshot at the end of each step (F9). Needs `outDir` and `maps`. */
  readonly stepScreenshots: boolean;
  readonly settle: SettleOptions;
  readonly timeoutMs: number;
  readonly strays: StrayErrors;
  readonly signal?: AbortSignal;
  /** Called for each request the pages make to the app with fetch or XHR (§13 D5). */
  readonly onApiCall?: (call: ApiCall) => void;
}

/** Throws once the comparison has been stopped (Ctrl-C). */
export function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('pairrun: stopped');
}

/**
 * Errors from flow code that nothing awaited, such as a Playwright call a flow
 * started without `await` that rejects later. Node would end the process on
 * one, skipping all cleanup (apps left running, or frozen). While a comparison
 * runs (and while `auth.setup` logs in) they fail the flow they happen in
 * instead, as Playwright Test does.
 */
export interface StrayErrors {
  /** Sends stray errors to `fail` until the returned function is called. */
  capture(fail: (error: unknown) => void): () => void;
  /** Throws an exception that came between runs, so the comparison stops through its cleanup. */
  throwIfFatal(): void;
  /** Gives the errors back to Node's own handling. */
  remove(): void;
}

/** The one capture shared by everyone who asked for it, so nested users don't each get the error. */
interface StrayState {
  fail: ((error: unknown) => void) | undefined;
  fatal: { readonly error: unknown } | undefined;
  fatalThrown: boolean;
  users: number;
  readonly onRejection: (reason: unknown) => void;
  readonly onException: (error: unknown) => void;
}

let strayState: StrayState | undefined;

/**
 * Starts capturing stray errors until `remove()` is called. Nested calls (a
 * two-commit comparison around the run loop) share one capture: Node's own
 * handling only comes back when the last one is removed.
 */
export function catchStrayErrors(): StrayErrors {
  const state = strayState ?? installStrayState();
  strayState = state;
  state.users++;
  let removed = false;
  return {
    capture(handler) {
      state.fail = handler;
      return () => {
        if (state.fail === handler) state.fail = undefined;
      };
    },
    throwIfFatal() {
      if (state.fatal === undefined) return;
      state.fatalThrown = true;
      throw state.fatal.error;
    },
    remove() {
      if (removed) return;
      removed = true;
      state.users--;
      if (state.users > 0) return;
      // One that no run was left to throw (it came during cleanup, say): at least say so.
      if (state.fatal !== undefined && !state.fatalThrown) {
        process.emitWarning(
          `pairrun: an error from a flow came outside any run: ${errorMessage(state.fatal.error)}`,
        );
      }
      process.off('unhandledRejection', state.onRejection);
      process.off('uncaughtException', state.onException);
      if (strayState === state) strayState = undefined;
    },
  };
}

function installStrayState(): StrayState {
  const state: StrayState = {
    fail: undefined,
    fatal: undefined,
    fatalThrown: false,
    users: 0,
    onRejection: (reason) => {
      if (state.fail !== undefined) state.fail(reason);
      // Between runs, almost always a call the last run left behind, failing as its page closed.
      else
        process.emitWarning(
          `pairrun: ignored an error from a flow between runs: ${errorMessage(reason)}`,
        );
    },
    onException: (error) => {
      if (state.fail !== undefined) state.fail(error);
      // Not from inside a run, so not safe to go on: stop at the next run, through cleanup.
      else state.fatal ??= { error };
    },
  };
  process.on('unhandledRejection', state.onRejection);
  process.on('uncaughtException', state.onException);
  return state;
}

/** A promise that rejects after `ms`, and a way to stop its timer. */
export function timeLimit(
  ms: number,
  message: string,
): { promise: Promise<never>; clear: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, ms);
  });
  return {
    promise,
    clear: () => {
      clearTimeout(timer);
    },
  };
}

/** `60 s`, or `0.05 s` for the short limits tests use. */
function seconds(ms: number): string {
  return `${String(ms / 1000)} s`;
}

/** One run of one flow on one side. Only errors from the flow itself are caught. */
export async function runOnce(args: RunOnceArgs): Promise<RunRecord> {
  const { browser, flow, side, target, kind, outDir } = args;
  const { signal } = args;
  const { resetMs } = (await args.target.beforeRun?.()) ?? {};
  // B6h: diagnostic runs only, since counting calls slows the server. Never fails a run.
  const coverage = kind === 'diagnostic' ? target.serverCoverage : undefined;
  const coverageStarted =
    coverage !== undefined &&
    (await coverage.start().then(
      () => true,
      () => false,
    ));
  const stealBefore = readStealMs();
  const started = performance.now();
  const origin = new URL(target.url).origin;
  const contextOptions = runContextOptions(flow.use, target.url, target.storageState);
  const restoreTestId = useTestIdAttribute(flow.use.testIdAttribute);
  const tracing = kind === 'diagnostic' && outDir !== undefined;
  let opened: BrowserContext | undefined;
  // A stray error during the run fails it: it stops the flow if it's still going,
  // and it's kept in case it came after the flow finished.
  const strayErrors: unknown[] = [];
  let interrupt: (error: unknown) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = reject;
  });
  interrupted.catch(() => undefined); // Only ever raced; never an error of its own.
  const release = args.strays.capture((error) => {
    strayErrors.push(error);
    interrupt(error);
  });
  // Ctrl-C cuts the run short; the caller then stops without recording it.
  const onAbort = (): void => {
    interrupt(new Error('pairrun: stopped'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted === true) onAbort();
  let record: Omit<RunRecord, 'metrics' | 'failure'>;
  let failure: RunFailure | undefined;
  let metrics: RunMetrics | undefined;
  let work: { mainThreadCpu?: number | undefined; serverCpu?: number | undefined } = {};
  let queries: RunQueries | undefined;
  try {
    const context = await browser.newContext(contextOptions);
    opened = context;
    applyTimeouts(context, flow.use, ACTION_TIMEOUT_MS);
    // The fixed date and seeds go first, so they're in place before any other script runs.
    await context.addInitScript({ content: args.controls });
    const blocker = await keepOutOtherSites(context, args.block, origin, args.allow);
    const savingHar = args.saveHar && outDir !== undefined;
    const collector = new RunCollector(origin, { har: savingHar });
    await collector.attach(context);
    if (args.onApiCall !== undefined) watchApiCalls(context, origin, args.onApiCall);
    const { network } = collector;
    // Like the database probe, evidence never fails a run: without it, there's simply none.
    let evidence =
      args.maps === undefined
        ? undefined
        : new EvidenceRecorder(origin, args.maps, { profile: kind === 'diagnostic' });
    const starting = evidence;
    if (starting !== undefined && !(await succeeds(() => starting.attachContext(context)))) {
      evidence = undefined;
    }
    if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });

    const steps: StepTiming[] = [];
    const page = await context.newPage();
    const watching = evidence;
    if (watching !== undefined && !(await succeeds(() => watchPages(context, page, watching)))) {
      evidence = undefined;
    }
    let stepIndex = 0;
    // The work metrics (D1.6, D1.7), read around the flow and its last paint only.
    const rendererBefore = rendererSnapshot();
    const serverBefore = target.serverCpu?.();
    // The database probe (D3). Like everything about it, starting it can't fail the run.
    const recorder = quietly(() => target.queries?.());
    // The span probe (D6): the same marks, by pairrun's clock.
    const spanRecorder = quietly(() => target.spans?.());
    const markStep = (step: string): void => {
      quietly(() => recorder?.mark(step));
      quietly(() => spanRecorder?.mark(step));
    };
    const limit = timeLimit(
      args.timeoutMs,
      `pairrun: the run timed out after ${seconds(args.timeoutMs)} (the flow, or its page's last paint, never finished)`,
    );
    try {
      // Every step ends with the settle wait (spec D2), so its requests and errors land in
      // it on every run. What the flow does outside its steps gets the same wait at the end.
      let settledAt = -1;
      const settleNetwork = async (): Promise<void> => {
        await network.settle(args.settle);
        settledAt = performance.now();
      };
      const body = async (): Promise<void> => {
        await withStepRecorder(
          steps,
          () => flow.body({ page, context, browser, baseURL: target.url, contextOptions }),
          {
            start: (title) => {
              network.startStep(title);
              evidence?.startStep(title);
              markStep(title);
            },
            settle: async () => {
              await settleNetwork();
              if (evidence === undefined) return;
              const index = stepIndex++;
              await evidence.takeCoverage();
              if (args.stepScreenshots && outDir !== undefined) {
                const shot = await saveScreenshot(
                  page,
                  join(outDir, 'diagnostics'),
                  fileName(args, `step-${String(index + 1)}.png`),
                );
                if (shot !== undefined) evidence.recordScreenshot(network.currentStep, shot);
              }
            },
            end: () => {
              network.endStep();
              evidence?.endStep();
              // What the database logs from here on is outside any step again.
              markStep('');
            },
          },
        );
        // Not again if the last step has just settled and nothing has happened since.
        if (settledAt < 0 || network.lastActivity > settledAt) await settleNetwork();
        await settle(context);
        await evidence?.takeCoverage();
      };
      await Promise.race([body(), limit.promise, interrupted]);
      work = {
        mainThreadCpu: cpuDeltaMs(rendererBefore, rendererSnapshot()),
        serverCpu: cpuDeltaMs(serverBefore, target.serverCpu?.()),
      };
    } catch (error) {
      const screenshot =
        args.saveScreenshot && outDir !== undefined
          ? await saveScreenshot(page, join(outDir, 'failures'), fileName(args, 'png'))
          : undefined;
      failure = {
        message: errorMessage(error),
        ...(screenshot === undefined ? {} : { screenshot }),
      };
    } finally {
      limit.clear();
    }
    // Always called, so the recording stops; a failed flow's queries are thrown away.
    try {
      const finished = recorder?.finish(network.requestWindows());
      // After Ctrl-C nobody wants the result, and waiting for the log would hold up the cleanup.
      if (signal?.aborted === true) finished?.catch(() => undefined);
      else if (failure === undefined) queries = await finished;
      else await finished;
    } catch {
      // No query data for this run. The probe never fails a run.
    }
    let spanRun: SpanRun | undefined;
    try {
      const finished = spanRecorder?.finish(network.requestWindows());
      if (signal?.aborted === true) finished?.catch(() => undefined);
      else if (failure === undefined) spanRun = await finished;
      else await finished;
    } catch {
      // No span data for this run. Never fails a run either.
    }
    if (spanRun !== undefined) queries = mergeRunQueries(queries, spanRun.queries);
    // Taken even after a failure, so the app's processes stop counting.
    let serverCoverage: ServerCoverage | undefined;
    let serverProfile: CpuProfileSummary | undefined;
    if (coverageStarted && signal?.aborted !== true) {
      const taken = await coverage.take().catch(() => undefined);
      if (failure === undefined) {
        serverCoverage = taken?.coverage;
        serverProfile = taken?.profile;
      }
    }

    // Mapped while the app still runs: its scripts and maps are fetched from it. Never fails a run.
    let runEvidence: RunEvidence | undefined;
    if (evidence !== undefined && failure === undefined && signal?.aborted !== true) {
      runEvidence = await evidence.result().catch(() => undefined);
    }

    let trace: string | undefined;
    if (tracing) {
      const dir = join(outDir, 'diagnostics');
      mkdirSync(dir, { recursive: true });
      trace = join(dir, fileName(args, 'zip'));
      await context.tracing.stop({ path: trace });
      // Playwright keeps every cookie, header and body in it (I6c): cleaned at once, or deleted.
      if (!scrubTraceFile(trace)) trace = undefined;
    }
    const stealAfter = readStealMs();
    if (failure === undefined) {
      const { mainThreadCpu, serverCpu } = work;
      metrics = {
        ...(await collector.metrics()),
        ...(mainThreadCpu === undefined ? {} : { mainThreadCpu }),
        ...(serverCpu === undefined ? {} : { serverCpu }),
        ...(queries === undefined ? {} : { queries }),
        ...(spanRun?.calls === undefined ? {} : { serverCalls: spanRun.calls }),
        ...(spanRun?.handlers === undefined ? {} : { handlers: spanRun.handlers }),
        ...(spanRun === undefined ? {} : { spans: spanSummary(spanRun) }),
      };
    }
    // Saved after the metrics, which wait for the last response sizes.
    let har: string | undefined;
    if (savingHar) {
      const dir = join(outDir, 'network');
      mkdirSync(dir, { recursive: true });
      har = join(dir, fileName(args, 'har'));
      writeFileSync(har, `${JSON.stringify(harDocument(network.harEntries()), null, 1)}\n`);
    }
    record = {
      flow: flow.name,
      side,
      kind,
      pair: args.pair,
      sequence: args.sequence,
      // A copy: a flow that timed out may still be running until its context closes.
      steps: [...steps],
      duration: performance.now() - started,
      ...(resetMs === undefined ? {} : { resetMs }),
      ...(stealBefore === undefined || stealAfter === undefined
        ? {}
        : { stealMs: stealAfter - stealBefore }),
      blockedHosts: blocker.blockedHosts(),
      ...(trace === undefined ? {} : { trace }),
      ...(har === undefined ? {} : { har }),
      ...(runEvidence === undefined ? {} : { evidence: runEvidence }),
      ...(serverCoverage === undefined ? {} : { serverCoverage }),
      ...(serverProfile === undefined ? {} : { serverProfile }),
    };
  } finally {
    // Stop listening before the context closes: closing it rejects any call the flow
    // left without `await` (a waitForResponse that never matched, say), and that
    // shouldn't fail a run that passed. Those only become warnings.
    release();
    signal?.removeEventListener('abort', onAbort);
    try {
      await opened?.close();
    } finally {
      restoreTestId();
      // Once stopped, the app is left running: the cleanup is about to stop it,
      // and freezing it (SIGSTOP, docker pause) would only get in its way.
      if (signal?.aborted !== true) await target.afterRun?.();
    }
  }
  // A stray error that came after the flow passed (while settling) still fails it.
  if (failure === undefined && strayErrors.length > 0) {
    failure = { message: errorMessage(strayErrors[0]) };
  }
  if (failure !== undefined) return { ...record, failure };
  return metrics === undefined ? record : { ...record, metrics };
}

/**
 * Gives every page of the run a DevTools session for the evidence recorder: the first page
 * now, before it loads anything, and any page the flow opens later (a popup) as it opens.
 */
async function watchPages(
  context: BrowserContext,
  first: Page,
  evidence: EvidenceRecorder,
): Promise<void> {
  await evidence.attach(await context.newCDPSession(first));
  context.on('page', (page) => {
    if (page === first) return;
    context
      .newCDPSession(page)
      .then((session) => evidence.attach(session))
      .catch(() => undefined);
  });
}

/** Whether `action` finished without throwing. */
async function succeeds(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}

/** Fetches the app's own scripts and source maps (F2); other sites, and failures, give nothing. */
export function appFetcher(appUrl: string): (url: string) => Promise<string | undefined> {
  const origin = new URL(appUrl).origin;
  return async (url) => {
    if (URL.parse(url)?.origin !== origin) return undefined;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  };
}

/** Runs `action`; if it throws, gives undefined instead. For the database probe, which must never fail a run. */
function quietly<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}

/** Keeps other sites out of a run's context the way `block` says (C12; study.ts). */
export async function keepOutOtherSites(
  context: BrowserContext,
  block: BlockMode,
  appOrigin: string,
  allow: readonly string[],
): Promise<ThirdPartyBlocker> {
  if (block === 'route') return blockThirdParties(context, { appOrigin, allow });
  if (block === 'dns') return watchUnresolvedHosts(context);
  return NOTHING_BLOCKED;
}

/**
 * Lets the last paint happen and its metric reports reach Node. A page that
 * navigated away or closed at the very end is fine: the flow itself passed.
 */
async function settle(context: BrowserContext): Promise<void> {
  for (const open of context.pages()) {
    if (open.isClosed()) continue;
    // A string, because this package is compiled without the DOM types.
    const painted = open.evaluate(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0))))',
    );
    // A page that never paints (hidden, or stuck in a script) doesn't hold the run up.
    const limit = timeLimit(SETTLE_TIMEOUT_MS, 'no paint');
    try {
      await Promise.race([painted, limit.promise]).catch(() => undefined);
    } finally {
      limit.clear();
    }
  }
}

/** Takes a screenshot for a failed run. Undefined if the page can't take one any more. */
async function saveScreenshot(page: Page, dir: string, name: string): Promise<string | undefined> {
  if (page.isClosed()) return undefined;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  try {
    await page.screenshot({ path, timeout: 5_000 });
    return path;
  } catch {
    return undefined;
  }
}

/** `checkout-pr-12.png`: the flow, the side and the run's position, safe for any file system. */
function fileName(args: RunOnceArgs, extension: string): string {
  const flow = args.flow.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${flow || 'flow'}-${args.side}-${String(args.sequence)}.${extension}`;
}

/** Terminal colour codes, as in Playwright's error messages. */
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const COLOUR_CODES = /\u001b\[[0-9;]*m/g;

/**
 * A failure's message without Playwright's call log or terminal colours: the
 * first lines up to the log, at most 500 characters.
 */
export function errorMessage(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(COLOUR_CODES, '');
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\s*Call log:/.test(line)) break;
    if (line.trim() !== '') lines.push(line.trim());
  }
  const message = lines.join(' · ');
  return message.length > 500 ? `${message.slice(0, 499)}…` : message;
}

function spanSummary(run: SpanRun): SpanSummary {
  return {
    count: run.spans,
    systems: run.systems,
    ...(run.callsFrom === undefined ? {} : { calls: run.callsFrom }),
  };
}
