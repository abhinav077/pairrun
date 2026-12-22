/**
 * Starts the report step: `node report-main.js` (the npm package's name for
 * this file) or `node report-run.js` (a source build), with `first-pr` for the
 * measure job's first-PR comment, `trend` for the release check's issue, `pages` for the results page. It only runs report-main.ts's functions, so
 * it starts whatever a bundler does with the rest: 1.2.0 put report-main's own
 * "was I the file node started?" check into a shared file, where it was never
 * true and the report did nothing.
 */

import { firstPrMain, pagesMain, reportMain, trendMain } from './report-main.js';

const run =
  process.argv[2] === 'first-pr'
    ? firstPrMain
    : process.argv[2] === 'trend'
      ? trendMain
      : process.argv[2] === 'pages'
        ? pagesMain
        : reportMain;
run(process.env, (line) => {
  process.stdout.write(`${line}\n`);
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`pairrun report: ${String(error)}\n`);
    process.exitCode = 1;
  },
);
