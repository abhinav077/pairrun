export const PACKAGE_NAME = '@pairrun/analysis';

export {
  analyzeComparison,
  appFailureAnalysis,
  commonLoadStep,
  crossProbeLink,
  LINK_SHARE,
  median,
  TIMING_METRICS,
  type AnalyzeComparisonOptions,
  type AppFailure,
  type ComparisonAnalysis,
  type CountResult,
  type CrossProbeLink,
  type MetricResult,
  type Outcome,
  type SampleRun,
  type Side,
  type TimingMetricName,
  type TimingResult,
} from './analyze-comparison.js';
export {
  CHECKPOINTS,
  DEFAULT_FLOORS,
  DEFAULT_PAIRS,
  NOISE_MULTIPLIER,
  PRIVATE_REPO,
} from './defaults.js';
export {
  attachCauses,
  CAUSE_LABELS,
  changeNear,
  HUNK_LINES,
  MIN_SHARED_WORDS,
  resolveFile,
  urlLiterals,
  words,
  type Cause,
  type CauseInput,
  type CauseLabel,
  type FlowDiagnostics,
  type FlowEvidence,
} from './causes.js';
export {
  DIFF_ARGS,
  parseDiff,
  type ChangedFile,
  type ChangedLine,
  type Hunk,
  type PrDiff,
} from './diff.js';
export { describeDrift, findDrift, type Drift } from './drift.js';
export {
  ERROR_SHARE,
  formatBytes,
  N_PLUS_ONE_BASE,
  N_PLUS_ONE_MIN,
  networkFindings,
  TRANSFER_BYTES,
  TRANSFER_SHARE,
  unsettledSteps,
  type Finding,
  type FindingType,
  type FindingVerdict,
} from './network-findings.js';
export {
  analyzeMemory,
  growthPerLoop,
  MEMORY_FLOOR_MB,
  MEMORY_QUIET_MB,
  MEMORY_SKIP_LOOPS,
  slope,
  type MemoryAnalysis,
  type MemoryResult,
  type MemorySampleRun,
  type MemorySamples,
} from './memory.js';
export {
  QUERY_COUNT_MIN,
  QUERY_COUNT_SHARE,
  queryFindings,
  totalQueries,
  type QueryFindings,
} from './query-findings.js';
export {
  flakySide,
  flowIssues,
  type FlowIssue,
  type FlowIssueKind,
  type FlowOutcome,
  type FlowStatus,
  type RunFailureInfo,
} from './flow-issues.js';
export {
  formatNoiseReport,
  formatSpread,
  noiseReport,
  quantile,
  REPORT_CHECKPOINTS,
  type MetricNoise,
  type NoiseGroup,
  type NoiseInput,
  type NoiseReport,
  type NoiseReportOptions,
  type NoiseRun,
  type SettingEffect,
  type VerdictCounts,
} from './noise-report.js';
