export const PACKAGE_NAME = '@pairrun/runner';

export { AppStageError, type DatabaseProbe, type Stage } from './app-side.js';
export { launchBrowser, type LaunchedBrowser, type LaunchOptions } from './browser.js';
export { Cleanup } from './cleanup.js';
export { compareUrls, type CompareOptions, type CompareRunResult } from './compare.js';
export {
  compareRefs,
  UsageError,
  type CommitInfo,
  type BisectStepOptions,
  type CompareRefsOptions,
  type GuessedSetup,
  type GuessInput,
  calibrationStatus,
  type CalibrationStatus,
  type CompareRefsResult,
  type RefCheckpoints,
  type CompareRefsSetup,
  type SelectionSummary,
} from './compare-refs.js';
export {
  createTestFunction,
  finishFlows,
  withStepRecorder,
  type Flow,
  type FlowBody,
  type FlowFixtures,
  type FlowIssue,
  type FlowTarget,
  type FlowUse,
  type StepTiming,
  type StorageState,
  type TestFunction,
} from './flow-api.js';
export { changedLockfiles, changedPaths, findRepo, prDiff } from './git.js';
export { matchesAny } from './glob.js';
export { MYSQL_IMAGE } from './mysql.js';
export {
  machineDuties,
  MAX_MACHINES,
  pairsPerMachine,
  parseMachineShare,
  type MachineShare,
} from './machine-share.js';
export { ignorePatterns } from './plan-flows.js';
export { bisectPlan, type BisectPlan } from './bisect-plan.js';
export { warm, WARM_RUNS, type WarmOptions, type WarmResult } from './warm.js';
export { MAX_MISSING, missingVariables } from './missing-variables.js';
export {
  ENV_PREFIX,
  prefixedSecrets,
  SECRETS_VARIABLE,
  takeSecrets,
  withSecrets,
} from './secrets.js';
export { shippedSources } from './shipped-sources.js';
export {
  inspectFlowFile,
  loadFlows,
  loadFlowSources,
  shortWhere,
  urlFlow,
  type FlowFile,
  type FlowSource,
} from './load-flows.js';
export { flagOffSpeed, machineInfo, type MachineInfo } from './machine.js';
export {
  MEMORY_LOOPS,
  MEMORY_RUNS,
  runMemoryOnce,
  serverReadings,
  type MemoryEvidenceWanted,
  type MemoryReport,
  type MemoryRunArgs,
  type MemoryRunRecord,
} from './memory-loop.js';
export {
  QueryLog,
  withStatementLog,
  type LogFollower,
  type LogReader,
  type QueryLogOptions,
  type QueryRecorder,
  type StatementLogRewrite,
  type TextStream,
} from './query-log.js';
export {
  DIAGNOSTIC_RUNS,
  DIAGNOSTIC_SLOWDOWN,
  estimateRemainingMs,
  FLAKY_SHARE,
  flowStatus,
  pairOrder,
  QUICK_RUNS,
  RANDOM_SEED,
  appFetcher,
  runComparison,
  type CheckpointChoice,
  type CheckpointEvent,
  type CheckpointOptions,
  type ComparisonOptions,
  type ComparisonResult,
  type FlowReport,
  type FlowStatus,
  type LoadReport,
  type RunFailure,
  type RunKind,
  type RunMode,
  type RunRecord,
  type ServerTake,
  type Side,
  type SideTarget,
  type SpeedCheckRecord,
  type StopInfo,
  type StopReason,
} from './run-loop.js';
export {
  ApiCalls,
  cookieHeader,
  LOAD_REQUEST_TIMEOUT_MS,
  loadHeaders,
  MAX_LOAD_ENDPOINTS,
  percentile,
  runBurst,
  runLoad,
  type ApiCall,
  type BurstResult,
  type LoadEndpoint,
} from './load.js';
export {
  fetchUpstream,
  replayChromeArgs,
  startReplayServer,
  type ReplayHostSummary,
  type ReplayServer,
  type ReplaySummary,
} from './replay.js';
export { makeReplayCertificate, type ReplayCertificate } from './certificate.js';
export {
  DEFAULT_STUDY,
  parseStudy,
  studyLabel,
  type BlockMode,
  type CpuSplit,
  type StudySettings,
} from './study.js';
