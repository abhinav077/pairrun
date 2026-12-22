/**
 * `report.json`: what the measure job hands to the report workflow (spec I1,
 * I6, I11). It's small on purpose: the analysis and what the comment needs,
 * without the runs' samples, which stay in result.json in the `pairrun-results`
 * artifact. It's uploaded as its own artifact, `pairrun-report`, so the report
 * workflow downloads a few kilobytes, not the traces and screenshots.
 *
 * The report workflow treats it as untrusted: the measure job ran the PR's
 * code. It checks it (report-schema.ts) and builds the comment itself.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ComparisonAnalysis } from '@pairrun/analysis';
import type { CommentContext, SetupHelp } from '@pairrun/report';

/**
 * The format's version. A change that an older report workflow can't read
 * raises it; adding a field doesn't (the report ignores fields it doesn't know).
 */
export const REPORT_SCHEMA = 1;
export const REPORT_FILE = 'report.json';
/** The artifact the report workflow downloads. */
export const REPORT_ARTIFACT = 'pairrun-report';

export type ReportFile = ResultReport | ErrorReport;

export interface ResultReport {
  readonly schema: number;
  readonly kind: 'result';
  /** Whose pairrun.yml was used: base's, or the PR's when base has none yet (G15). */
  readonly configFrom?: 'base' | 'pr';
  readonly analysis: ComparisonAnalysis;
  readonly context: CommentContext;
}

/** pairrun failed before it had a result. */
export interface ErrorReport {
  readonly schema: number;
  readonly kind: 'error';
  readonly message: string;
  readonly exitCode: number;
  /** What would fix the setup (§13 A7b), when pairrun knows. */
  readonly setup?: SetupHelp;
}

/** The folder report.json goes in: the runner's temporary folder, outside the results. */
export function reportDir(env: NodeJS.ProcessEnv): string {
  const temp = env['RUNNER_TEMP'];
  return join(temp === undefined || temp === '' ? tmpdir() : temp, 'pairrun-report');
}

/** Writes report.json into `dir`, for a comparison of two commits that has a result. */
export function saveReport(
  dir: string,
  analysis: ComparisonAnalysis,
  context: CommentContext,
  configFrom?: 'base' | 'pr',
): string {
  return writeReport(dir, {
    schema: REPORT_SCHEMA,
    kind: 'result',
    ...(configFrom === undefined ? {} : { configFrom }),
    analysis,
    context,
  });
}

/** Writes report.json where the Action uploads it from, and returns its path. */
export function writeReportFile(env: NodeJS.ProcessEnv, report: ReportFile): string {
  return writeReport(reportDir(env), report);
}

function writeReport(dir: string, report: ReportFile): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, REPORT_FILE);
  writeFileSync(file, `${JSON.stringify(report)}\n`);
  return file;
}
