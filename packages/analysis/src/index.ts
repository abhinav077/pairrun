export const PACKAGE_NAME = '@pairrun/analysis';

export {
  analyzeComparison,
  appFailureAnalysis,
  median,
  TIMING_METRICS,
  type AnalyzeComparisonOptions,
  type AppFailure,
  type ComparisonAnalysis,
  type CountResult,
  type MetricResult,
  type Outcome,
  type SampleRun,
  type Side,
  type TimingMetricName,
  type TimingResult,
} from './analyze-comparison.js';
export { describeDrift, findDrift, type Drift } from './drift.js';
export {
  flakySide,
  flowIssues,
  type FlowIssue,
  type FlowIssueKind,
  type FlowOutcome,
  type FlowStatus,
  type RunFailureInfo,
} from './flow-issues.js';
