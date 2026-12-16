/**
 * Starts the calibration workflow's PR step: `node calibrate-main.js` (the
 * npm package's name for this file) or `node calibrate-run.js` (a source
 * build). Kept apart from calibrate-main.ts so it starts whatever a bundler
 * does with the rest (see report-run.ts).
 */

import { calibrateMain } from './calibrate-main.js';

calibrateMain(process.env, (line) => {
  process.stdout.write(`${line}\n`);
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stdout.write(`::error title=pairrun calibration::${String(error)}\n`);
    process.exitCode = 1;
  },
);
