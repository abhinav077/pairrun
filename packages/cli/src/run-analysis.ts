/** From a comparison's runs to its analysis, shared by `compare` and a bisection's steps. */

import {
  analyzeComparison,
  type AnalyzeComparisonOptions,
  type ComparisonAnalysis,
  type SampleRun,
  type TimingMetricName,
} from '@pairrun/analysis';
import { flagOffSpeed, type ComparisonResult, type RunMode } from '@pairrun/runner';

/** The timing runs that have numbers, as the analysis takes them. */
export function sampleRuns(result: Pick<ComparisonResult, 'runs'>): SampleRun[] {
  return result.runs.flatMap((run) =>
    run.kind === 'timing' && run.metrics !== undefined
      ? [
          {
            flow: run.flow,
            side: run.side,
            pair: run.pair,
            sequence: run.sequence,
            ...(run.machine === undefined ? {} : { machine: run.machine }),
            metrics: run.metrics,
          },
        ]
      : [],
  );
}

/** The pairs whose speed check was off (C13), each machine judged by its own usual speed (E11e). */
export function offSpeedPairs(
  checks: readonly {
    readonly flow: string;
    readonly pair: number;
    readonly ms: number;
    readonly machine?: number;
  }[],
): { readonly flow: string; readonly pair: number }[] {
  return [...new Set(checks.map((check) => check.machine))].flatMap((machine) => {
    const own = checks.filter((check) => check.machine === machine);
    const flagged = flagOffSpeed(own.map((check) => check.ms));
    return own.filter((_, i) => flagged[i] === true).map(({ flow, pair }) => ({ flow, pair }));
  });
}

/**
 * Leaves out the pairs whose CPU speed check was off (C13), then analyses the
 * timing runs that have numbers. Warm-ups and diagnostic runs never count (C4, C11).
 */
export function analyzeRuns(
  result: ComparisonResult,
  seed: string,
  runMode: RunMode,
  floors?: Partial<Record<TimingMetricName, number>>,
  noise?: AnalyzeComparisonOptions['noise'],
  interim = false,
): {
  readonly analysis: ComparisonAnalysis;
  readonly dropPairs: readonly { readonly flow: string; readonly pair: number }[];
} {
  // Counts don't depend on the machine's speed, so quick mode leaves no pair out.
  const dropPairs = runMode === 'quick' ? [] : offSpeedPairs(result.speedChecks);
  const analysis = analyzeComparison(sampleRuns(result), {
    seed,
    flows: result.flows,
    dropPairs,
    mode: runMode,
    ...(result.memory === undefined ? {} : { memory: result.memory }),
    ...(result.load === undefined ? {} : { load: result.load }),
    ...(floors === undefined ? {} : { floors }),
    ...(noise === undefined ? {} : { noise }),
    ...(interim ? { interim } : {}),
    ...(result.queryPlans === undefined ? {} : { queryPlans: result.queryPlans }),
  });
  return { analysis, dropPairs };
}
