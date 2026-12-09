export const PACKAGE_NAME = 'pairrun';

export {
  COMPARE_USAGE,
  ConfigError,
  DEFAULT_PAIRS,
  EXIT,
  exitCodeFor,
  parseCompareArgs,
  RESULT_SCHEMA,
  runCompare,
  type CompareArgs,
  type CompareIo,
  type RefArgs,
  type UrlArgs,
} from './compare-command.js';
export { main, USAGE } from './main.js';
// Lives in @pairrun/report since M10.
export { summaryLine } from '@pairrun/report';
