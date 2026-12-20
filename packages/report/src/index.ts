export const PACKAGE_NAME = '@pairrun/report';

export {
  COMMENT_MARKER,
  DATA_MARKER,
  escape,
  formatChange,
  formatComment,
  formatDelta,
  formatValue,
  MAX_VISIBLE_ROWS,
  type CommentContext,
  type CommentSelection,
  type OtelContext,
  type SideOtel,
  type ComparedCommits,
  type ComparedUrls,
  type GithubContext,
  type RunStop,
  stopWords,
} from './comment.js';
export { findingKey, problemIcon, problems, summaryLine, type Problem } from './problems.js';
export {
  applyDismissals,
  commandHelp,
  dismissable,
  MAX_COMMANDS_PER_COMMENT,
  MAX_REASON_CHARS,
  parseCommands,
  problemId,
  targets,
  type Command,
  type DismissCommand,
  type Dismissal,
} from './dismiss.js';
export {
  htmlReport,
  type HtmlMetric,
  type HtmlReportInput,
  type HtmlRun,
  type HtmlScreenshot,
} from './html.js';
