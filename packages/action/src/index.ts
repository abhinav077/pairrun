export const PACKAGE_NAME = '@pairrun/action';

export {
  annotations,
  escapeData,
  escapeProperty,
  MAX_ANNOTATIONS_PER_LEVEL,
  workflowCommand,
  type Annotation,
} from './annotations.js';
export {
  reportErrorToGithub,
  reportPartToGithub,
  reportToGithub,
  writeOutputs,
  type GithubIo,
  type GithubReport,
} from './github.js';
export {
  REPORT_ARTIFACT,
  REPORT_FILE,
  REPORT_SCHEMA,
  reportDir,
  saveReport,
  writeReportFile,
  type ErrorReport,
  type ReportFile,
  type ResultReport,
} from './report-file.js';
export {
  countDismissals,
  formatDismissalCount,
  parseCommentData,
  type CommentData,
  type DismissalCount,
  type KindCount,
} from './dismissal-count.js';
export { restApi } from './report-main.js';
export { parseReport, type ParsedReport } from './report-schema.js';
export { botLogin } from './report-workflow.js';
export {
  errorSummary,
  jobSummary,
  MAX_SUMMARY_BYTES,
  runUrl,
  type SummaryLinks,
} from './summary.js';
