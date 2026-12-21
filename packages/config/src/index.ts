export const PACKAGE_NAME = '@pairrun/config';

export {
  CONFIG_FILE,
  CONFIG_KEYS,
  ConfigFileError,
  DEFAULT_HISTORY,
  DEFAULT_LOAD,
  parseConfig,
  type AppConfig,
  type CalibrationInfo,
  type CommandsApp,
  type ComposeApp,
  type ConfigProblem,
  type FlowEntry,
  type NoiseLevels,
  type NoiseMetric,
  type LoadConfig,
  type PairrunConfig,
  type ThresholdFloors,
} from './config.js';
export { calibrationFingerprint, canonicalJson } from './fingerprint.js';
export { formatCalibrationKey, replaceCalibration } from './rewrite.js';
