export const PACKAGE_NAME = '@pairrun/report';

export {
  COMMENT_MARKER,
  DATA_MARKER,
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
export { escape } from './escape.js';
export { bisectDetails, bisectLines, bisectTargets, nothingToBisect } from './bisect.js';
export {
  ENV_PREFIX,
  missingLines,
  setupHelpLines,
  type GuessContext,
  type SetupHelp,
} from './setup.js';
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
export {
  historyLines,
  flooredEntries,
  historyRows,
  MIN_HISTORY_PRS,
  timingEntries,
  type HistoryRow,
  type HistorySignal,
  type MergedResult,
  type ReleaseCheck,
  type TimingEntry,
} from './history.js';
export {
  resultsPage,
  trendSeries,
  type PageEntry,
  type ResultsPageInput,
  type TrendSeries,
} from './results-page.js';
