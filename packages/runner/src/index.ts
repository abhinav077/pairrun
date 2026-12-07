export const PACKAGE_NAME = '@pairrun/runner';

export { launchBrowser, type LaunchedBrowser } from './browser.js';
export {
  compareUrls,
  FlowFailedError,
  pairOrder,
  type CompareOptions,
  type CompareRunResult,
  type RunRecord,
  type Side,
} from './compare.js';
export {
  createTestFunction,
  withStepRecorder,
  type Flow,
  type FlowBody,
  type FlowFixtures,
  type FlowTarget,
  type StepTiming,
  type TestFunction,
} from './flow-api.js';
export { loadFlows } from './load-flows.js';
