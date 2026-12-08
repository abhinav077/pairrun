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
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { RunCollector, type RunMetrics } from '@pairrun/probes';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import { blockThirdParties, browserControlScript } from './browser-controls.js';
import { withStepRecorder, type Flow, type StepTiming, type StorageState } from './flow-api.js';
import { createSpeedCheck, readStealMs } from './machine.js';

export type Side = 'base' | 'pr';
export type RunKind = 'warm-up' | 'timing' | 'diagnostic';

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
  /** The first failure on each side, warm-ups included. */
  readonly firstFailure: Readonly<Partial<Record<Side, RunFailure>>>;
}

/** One CPU speed check (C13), run just before a pair. */
export interface SpeedCheckRecord {
  readonly flow: string;
  readonly pair: number;
  readonly ms: number;
}

export interface ComparisonOptions {
  readonly browser: Browser;
  readonly flows: readonly Flow[];
  readonly sides: Readonly<Record<Side, SideTarget>>;
  readonly pairs: number;
  /** Diagnostic runs per side and flow (C11). Default 2. */
  readonly diagnosticRuns?: number;
  /** Hosts never blocked, from `network.allow` (C12). */
  readonly allow?: readonly string[];
  /** Where screenshots and traces are saved. Nothing is saved when it's missing. */
  readonly outDir?: string;
  /** Called after every run, warm-ups and diagnostic runs included. */
  readonly onRun?: (run: RunRecord) => void;
}

export interface ComparisonResult {
  readonly flows: readonly FlowReport[];
  readonly pairs: number;
  /** Every run in order: warm-ups, timing runs and diagnostic runs. */
  readonly runs: readonly RunRecord[];
  readonly speedChecks: readonly SpeedCheckRecord[];
  /** The date every page started at (C8), in ms since 1970. */
  readonly startTime: number;
}

/** A flow whose failures pass this share of a side's timing runs is "flaky" (spec B). */
export const FLAKY_SHARE = 0.1;
/** Diagnostic runs per side and flow (C11). */
export const DIAGNOSTIC_RUNS = 2;
/** Where every page's random numbers start (C8): the same on both sides, in every run. */
export const RANDOM_SEED = 20_261_208;
/** How long any one Playwright action may take before the flow counts as failed. */
const ACTION_TIMEOUT_MS = 30_000;
/** Failure screenshots kept per flow and side, so a broken flow can't fill the disk. */
const MAX_SCREENSHOTS = 3;

/**
 * The side order for each pair: base first on even pairs, PR first on odd ones,
 * which gives the ABBA sequence base, PR, PR, base, base, PR… (spec C3).
 */
export function pairOrder(pair: number): readonly [Side, Side] {
  return pair % 2 === 0 ? ['base', 'pr'] : ['pr', 'base'];
}

/** Mutable bookkeeping for one flow while the comparison runs. */
interface FlowState {
  status: FlowStatus;
  readonly runs: Record<Side, number>;
  readonly failures: Record<Side, number>;
  readonly firstFailure: Partial<Record<Side, RunFailure>>;
  readonly screenshots: Record<Side, number>;
}

export async function runComparison(options: ComparisonOptions): Promise<ComparisonResult> {
  if (!Number.isInteger(options.pairs) || options.pairs < 2) {
    throw new Error(`pairs must be a whole number of at least 2, got ${String(options.pairs)}`);
  }
  const startTime = Date.now();
  const controls = browserControlScript({ startTime, seed: RANDOM_SEED });
  const runs: RunRecord[] = [];
  const speedChecks: SpeedCheckRecord[] = [];
  const speedCheck = createSpeedCheck();
  const states = new Map<Flow, FlowState>(
    options.flows.map((flow) => [
      flow,
      {
        status: 'measured',
        runs: { base: 0, pr: 0 },
        failures: { base: 0, pr: 0 },
        firstFailure: {},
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
    const state = stateOf(flow);
    const saveScreenshot = state.screenshots[side] < MAX_SCREENSHOTS;
    const record = await runOnce({
      browser: options.browser,
      flow,
      side,
      target: options.sides[side],
      kind,
      pair,
      sequence: runs.length,
      controls,
      allow: options.allow ?? [],
      ...(options.outDir === undefined ? {} : { outDir: options.outDir }),
      saveScreenshot,
    });
    if (record.failure !== undefined) {
      if (record.failure.screenshot !== undefined) state.screenshots[side]++;
      state.firstFailure[side] ??= record.failure;
    }
    runs.push(record);
    options.onRun?.(record);
    return record;
  };

  // Warm-ups (C4). A failed warm-up gets one more try, to tell a one-off hiccup
  // from a flow that can't run on that side; then the flow's status is set.
  for (const flow of options.flows) {
    const warmUp = async (side: Side): Promise<boolean> => {
      if ((await run(flow, side, 'warm-up', -1)).failure === undefined) return true;
      return (await run(flow, side, 'warm-up', -1)).failure === undefined;
    };
    const base = await warmUp('base');
    const pr = await warmUp('pr');
    stateOf(flow).status = flowStatus(base, pr);
  }

  // Timing runs in pairs (C3), flows rotated within each pair index.
  const allowedFailures = Math.floor(options.pairs * FLAKY_SHARE);
  for (let pair = 0; pair < options.pairs; pair++) {
    for (const flow of options.flows) {
      const state = stateOf(flow);
      if (state.status !== 'measured') continue;
      speedChecks.push({ flow: flow.name, pair, ms: speedCheck.run() });
      for (const side of pairOrder(pair)) {
        state.runs[side]++;
        const record = await run(flow, side, 'timing', pair);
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

  // Diagnostic runs (C11): tracing on, numbers never used for verdicts.
  const diagnosticRuns = options.diagnosticRuns ?? DIAGNOSTIC_RUNS;
  for (const flow of options.flows) {
    if (stateOf(flow).status !== 'measured') continue;
    for (let index = 0; index < diagnosticRuns; index++) {
      for (const side of pairOrder(index)) await run(flow, side, 'diagnostic', index);
    }
  }

  return {
    flows: options.flows.map((flow) => {
      const state = stateOf(flow);
      return {
        name: flow.name,
        status: state.status,
        runs: { ...state.runs },
        failures: { ...state.failures },
        firstFailure: { ...state.firstFailure },
      };
    }),
    pairs: options.pairs,
    runs,
    speedChecks,
    startTime,
  };
}

/** A flow's status from whether its warm-up passed on each side (spec B's table). */
export function flowStatus(basePasses: boolean, prPasses: boolean): FlowStatus {
  if (basePasses) return prPasses ? 'measured' : 'failed-in-pr';
  return prPasses ? 'new-ui' : 'broken';
}

interface RunOnceArgs {
  readonly browser: Browser;
  readonly flow: Flow;
  readonly side: Side;
  readonly target: SideTarget;
  readonly kind: RunKind;
  readonly pair: number;
  readonly sequence: number;
  readonly controls: string;
  readonly allow: readonly string[];
  readonly outDir?: string;
  readonly saveScreenshot: boolean;
}

/** One run of one flow on one side. Only errors from the flow itself are caught. */
async function runOnce(args: RunOnceArgs): Promise<RunRecord> {
  const { browser, flow, side, target, kind, outDir } = args;
  const { resetMs } = (await args.target.beforeRun?.()) ?? {};
  const stealBefore = readStealMs();
  const started = performance.now();
  const origin = new URL(target.url).origin;
  const storageState = flow.use.storageState ?? target.storageState;
  const tracing = kind === 'diagnostic' && outDir !== undefined;
  let opened: BrowserContext | undefined;
  try {
    const context = await browser.newContext({
      baseURL: target.url,
      ...(storageState === undefined ? {} : { storageState }),
    });
    opened = context;
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    // The fixed date and seeds go first, so they're in place before any other script runs.
    await context.addInitScript({ content: args.controls });
    const blocker = await blockThirdParties(context, { appOrigin: origin, allow: args.allow });
    const collector = new RunCollector(origin);
    await collector.attach(context);
    if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });

    const steps: StepTiming[] = [];
    const page = await context.newPage();
    let failure: RunFailure | undefined;
    try {
      await withStepRecorder(steps, () =>
        flow.body({ page, context, browser, baseURL: target.url }),
      );
      await settle(context);
    } catch (error) {
      const screenshot =
        args.saveScreenshot && outDir !== undefined
          ? await saveScreenshot(page, join(outDir, 'failures'), fileName(args, 'png'))
          : undefined;
      failure = {
        message: errorMessage(error),
        ...(screenshot === undefined ? {} : { screenshot }),
      };
    }

    let trace: string | undefined;
    if (tracing) {
      const dir = join(outDir, 'diagnostics');
      mkdirSync(dir, { recursive: true });
      trace = join(dir, fileName(args, 'zip'));
      await context.tracing.stop({ path: trace });
    }
    const stealAfter = readStealMs();
    return {
      flow: flow.name,
      side,
      kind,
      pair: args.pair,
      sequence: args.sequence,
      ...(failure === undefined ? { metrics: collector.metrics() } : { failure }),
      steps,
      duration: performance.now() - started,
      ...(resetMs === undefined ? {} : { resetMs }),
      ...(stealBefore === undefined || stealAfter === undefined
        ? {}
        : { stealMs: stealAfter - stealBefore }),
      blockedHosts: blocker.blockedHosts(),
      ...(trace === undefined ? {} : { trace }),
    };
  } finally {
    try {
      await opened?.close();
    } finally {
      await target.afterRun?.();
    }
  }
}

/**
 * Lets the last paint happen and its metric reports reach Node. A page that
 * navigated away or closed at the very end is fine: the flow itself passed.
 */
async function settle(context: BrowserContext): Promise<void> {
  for (const open of context.pages()) {
    if (open.isClosed()) continue;
    // A string, because this package is compiled without the DOM types.
    await open
      .evaluate(
        'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0))))',
      )
      .catch(() => undefined);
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
