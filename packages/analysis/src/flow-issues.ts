/**
 * What happened to each flow, as spec B's table says ("the PR's flow files run
 * on both sides"):
 *
 * | Base   | PR               | Result                                        |
 * | ------ | ---------------- | --------------------------------------------- |
 * | passes | fails in any run | ⚠️ "Flow failed in the PR", with the error    |
 * | fails  | passes           | new UI: the flow isn't compared               |
 * | fails  | fails            | skipped: the flow is broken                   |
 * | more than 10% of a side's runs fail | ❔ flaky flow                  |
 *
 * The runner decides each flow's status as it runs (run-loop.ts); this turns
 * it into something the comment can show.
 */

import type { Side } from './analyze-comparison.js';

/** The runner's word for what happened to a flow. */
export type FlowStatus = 'measured' | 'new-ui' | 'failed-in-pr' | 'broken' | 'flaky';

/** A run's failure: the error's first lines, and the screenshot taken then, if one was saved. */
export interface RunFailureInfo {
  readonly message: string;
  readonly screenshot?: string;
}

/** What the runner reports about one flow (its `FlowReport`). */
export interface FlowOutcome {
  readonly name: string;
  readonly status: FlowStatus;
  /** Timing runs started on each side, and how many of them failed. */
  readonly runs: Readonly<Record<Side, number>>;
  readonly failures: Readonly<Record<Side, number>>;
  /** The first failure on each side, warm-ups included: shown for what the warm-ups decided. */
  readonly firstFailure: Readonly<Partial<Record<Side, RunFailureInfo>>>;
  /**
   * The first failure among each side's timing runs: shown for what the timing
   * runs decided (a measured flow's failed PR run, a flaky flow), so a warm-up
   * that passed on its retry isn't shown as the error.
   */
  readonly firstTimingFailure: Readonly<Partial<Record<Side, RunFailureInfo>>>;
}

export type FlowIssueKind = 'failed-in-pr' | 'new-ui' | 'broken' | 'flaky';

/** A flow that didn't simply run on both sides. */
export interface FlowIssue {
  readonly kind: FlowIssueKind;
  readonly flow: string;
  /**
   * ⚠️ `warning`: it failed in the PR. ❔ `inconclusive`: it's flaky.
   * `skipped`: it isn't compared (new UI, or broken on both sides).
   */
  readonly verdict: 'warning' | 'inconclusive' | 'skipped';
  /** Timing runs on each side, and how many failed. No runs: it failed at the warm-up. */
  readonly runs: Readonly<Record<Side, number>>;
  readonly failures: Readonly<Record<Side, number>>;
  /** The failure to show: the PR's when the PR failed, else base's. */
  readonly failure?: RunFailureInfo;
}

/** The flows with something to report, in the order given. */
export function flowIssues(flows: readonly FlowOutcome[]): FlowIssue[] {
  return flows.flatMap((flow) => {
    const issue = issueOf(flow);
    return issue === undefined ? [] : [issue];
  });
}

function issueOf(flow: FlowOutcome): FlowIssue | undefined {
  // The warm-ups decide failed-in-pr, new-ui and broken; the timing runs decide the rest.
  const { base, pr } = flow.firstFailure;
  const timing = flow.firstTimingFailure;
  const make = (
    kind: FlowIssueKind,
    verdict: FlowIssue['verdict'],
    failure: RunFailureInfo | undefined,
  ): FlowIssue => ({
    kind,
    flow: flow.name,
    verdict,
    runs: { ...flow.runs },
    failures: { ...flow.failures },
    ...(failure === undefined ? {} : { failure }),
  });
  switch (flow.status) {
    case 'measured':
      // A PR run failed now and then, too rarely to call the flow flaky: still "fails in any run".
      return flow.failures.pr > 0 ? make('failed-in-pr', 'warning', timing.pr) : undefined;
    case 'failed-in-pr':
      return make('failed-in-pr', 'warning', pr);
    case 'new-ui':
      return make('new-ui', 'skipped', base);
    case 'broken':
      return make('broken', 'skipped', pr ?? base);
    case 'flaky':
      return make('flaky', 'inconclusive', timing[flakySide(flow)]);
  }
}

/** The side whose failures made the flow flaky: the one with the larger share failed. */
export function flakySide(flow: Pick<FlowOutcome, 'runs' | 'failures'>): Side {
  const share = (side: Side): number =>
    flow.runs[side] === 0 ? 0 : flow.failures[side] / flow.runs[side];
  return share('pr') >= share('base') ? 'pr' : 'base';
}
