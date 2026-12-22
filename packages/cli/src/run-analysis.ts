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
            metrics: run.metrics,
          },
        ]
      : [],
  );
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
  const flagged =
    runMode === 'quick' ? [] : flagOffSpeed(result.speedChecks.map((check) => check.ms));
  const dropPairs = result.speedChecks
    .filter((_, index) => flagged[index] === true)
    .map(({ flow, pair }) => ({ flow, pair }));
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
