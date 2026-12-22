export const PACKAGE_NAME = '@pairrun/probes';

export {
  RunCollector,
  type CollectableContext,
  type CollectableRequest,
  type RunMetrics,
  type SpanSummary,
} from './collector.js';
export {
  harDocument,
  isSecretName,
  scrubHeaders,
  scrubUrl,
  type HarEntry,
  type HarHeader,
} from './har.js';
export {
  NetworkRecorder,
  BLOCKING_BINDING,
  REJECTION_BINDING,
  SETTLE_DEFAULTS,
  type ErrorCount,
  type ErrorKind,
  type RecordableConsoleMessage,
  type RecordableContext,
  type RecordableRequest,
  type RecordableResponse,
  type RecordableWebError,
  type RequestCount,
  type SettleOptions,
  type StepNetwork,
} from './network-recorder.js';
export {
  EvidenceRecorder,
  LCP_BINDING,
  LCP_SCRIPT,
  parseStackText,
  type CdpSessionLike,
} from './evidence-recorder.js';
export {
  functionLines,
  hasMap,
  isDependency,
  lineOf,
  ranLines,
  sourcePath,
  SourceMaps,
  toRanges,
  type CoverageRange,
  type FetchText,
  type LoadedScript,
} from './source-maps.js';
export type {
  ErrorEvidence,
  LcpElement,
  LineRanges,
  RequestEvidence,
  RunEvidence,
  SourceFrame,
  StepEvidence,
} from './evidence.js';
export type {
  CallCount,
  RunServerCalls,
  StepCalls,
  QueryCount,
  QueryFrame,
  QueryMark,
  RequestWindow,
  RunQueries,
  StepQueries,
} from './queries.js';
export { normalizeMessage } from './normalize-message.js';
export {
  isSessionStatement,
  normalizeSql,
  sqlRoute,
  sourceFromTags,
  sqlSource,
  type SqlSource,
} from './normalize-sql.js';
export { normalizeUrl, requestKey } from './normalize-url.js';
export { isSecretSegment, scrubPath, SECRET_SEGMENT } from './url-secrets.js';
export { REMOVED, scrubTrace, scrubTraceFile } from './trace-scrub.js';
export { readZip, writeZip, type ZipEntry } from './zip-file.js';
export {
  LOG_LINE_PREFIX,
  markerSql,
  PAIRRUN_APPLICATION,
  parsePostgresLog,
  POSTGRES_LOG_FLAGS,
  runQueries,
  type LogStatement,
} from './postgres-log.js';
export { pageScript, REPORT_BINDING, type PageMetricReport } from './page-script.js';
export { BYTES_PER_MB, measureHeap, type HeapSession } from './memory.js';
export { isLockfile, LOCKFILES } from './lockfiles.js';
export {
  decodeTraceJson,
  decodeTraceProtobuf,
  encodeTraceJson,
  OtlpDecodeError,
  SPAN_KIND,
  type Span,
  type SpanValue,
} from './otlp.js';
export {
  callKey,
  mergeRunQueries,
  PAIRRUN_SCOPE,
  queryShape,
  relativeSpanPath,
  spanSystem,
  spansToRun,
  type HandlerTime,
  type SpanRun,
  type SpanRunOptions,
  type SpanSource,
} from './spans.js';
export {
  comparePlans,
  explainStatement,
  hasParameters,
  MAX_PLANNED_SHAPES,
  planCandidates,
  planKey,
  planSummary,
  type PlanChange,
  type PlanScan,
  type PlanSummary,
  type QueryPlans,
} from './query-plans.js';
export {
  FunctionLocator,
  functionKey,
  MAX_ALLOCATION_SITES,
  MAX_CPU_FUNCTIONS,
  mergeHeapSamplings,
  summarizeCpuProfiles,
  summarizeHeapSampling,
  type AllocationSite,
  type CpuFunction,
  type CpuProfileSummary,
  type FunctionRanges,
  type FunctionRef,
  type HeapSamplingSummary,
  type LocatedFrame,
  type V8CallFrame,
  type V8CpuProfile,
  type V8SamplingHeapProfile,
  type V8SamplingNode,
} from './profiles.js';
export {
  diffSnapshots,
  HEAP_SNAPSHOT_MAX_HEAP_MB,
  HEAP_SNAPSHOT_MAX_TEXT_BYTES,
  MAX_KEPT_GROUPS,
  MAX_PATH_STEPS,
  maxObjectId,
  type KeptGroup,
  type LeakEvidence,
  type RetainerStep,
  type ScriptPosition,
  type SnapshotDiff,
} from './heap-snapshot.js';
