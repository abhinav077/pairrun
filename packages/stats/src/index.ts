export const PACKAGE_NAME = '@pairrun/stats';

export {
  analyzePairs,
  logShiftToPercent,
  pairDifferences,
  percentToLogShift,
  standardError,
  type AnalyzeOptions,
  type PairAnalysis,
  type Scale,
} from './analyze.js';
export {
  bcaInterval,
  DEFAULT_CONFIDENCE,
  DEFAULT_RESAMPLES,
  type BootstrapOptions,
  type Interval,
} from './bootstrap.js';
export {
  CHECKPOINTS,
  checkpointsFor,
  isDecided,
  earlyStop,
  isFinalCheckpoint,
  type BlockingMetricState,
  type RepoVisibility,
  type StopDecision,
} from './checkpoints.js';
export { benjaminiHochberg, holm } from './corrections.js';
export { compareCounts, type CountComparison } from './exact-counts.js';
export { fTestP } from './f-test.js';
export { hodgesLehmann } from './hodges-lehmann.js';
export {
  compareMachines,
  machineSpread,
  studentP,
  type MachineSpread,
  type OddMachineTest,
} from './machines.js';
export { createRandom, normalSample, seedFromString, type Random } from './random.js';
export {
  NOISE_MULTIPLIER,
  projectThreshold,
  threshold,
  type Threshold,
  type ThresholdInput,
} from './threshold.js';
export {
  ALPHA,
  decideVerdicts,
  INTERIM_ALPHA,
  type DecideOptions,
  type MetricDecision,
  type MetricInput,
  type Verdict,
} from './verdict.js';
export { trendTest, type TrendResult } from './trend.js';
export { exactSignedRank, wilcoxonSignedRank, type WilcoxonResult } from './wilcoxon.js';
