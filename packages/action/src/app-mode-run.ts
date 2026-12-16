/**
 * `node app-mode.js <pairrun.yml>` (the npm package's name for this file) or
 * `node app-mode-run.js` (a source build): prints app-mode.ts's answer. Kept
 * apart so it runs whatever a bundler does with the rest (see report-run.ts).
 */

import { appMode } from './app-mode.js';

process.stdout.write(`${appMode(process.argv[2] ?? 'pairrun.yml')}\n`);
