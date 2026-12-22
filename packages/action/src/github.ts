/**
 * What `pairrun compare --github` adds on GitHub Actions (spec G12): the line
 * notes in the step's log, the comment on the run's summary page, and the step's
 * outputs for the steps after it (the artifact upload, the final verdict).
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import type { ComparisonAnalysis } from '@pairrun/analysis';
import type { CommentContext, SetupHelp } from '@pairrun/report';

import { annotations, workflowCommand } from './annotations.js';
import { REPORT_SCHEMA, writeReportFile } from './report-file.js';
import { errorSummary, jobSummary, runUrl } from './summary.js';

export interface GithubReport {
  readonly analysis: ComparisonAnalysis;
  /** The comment, as the terminal and comment.md have it. */
  readonly comment: string;
  /** The folder with result.json and the raw files. */
  readonly resultDir: string;
  readonly exitCode: number;
  /** What the comment was made with, so the report workflow can make it again (I1). */
  readonly context: CommentContext;
  readonly configFrom?: 'base' | 'pr';
}

export interface GithubIo {
  readonly env: NodeJS.ProcessEnv;
  /**
   * Where the line notes go. GitHub reads workflow commands from stdout and stderr alike;
   * the CLI uses stderr, so `--json` output stays clean.
   */
  readonly log: (text: string) => void;
}

/** Writes the line notes, the summary page, report.json and the outputs. */
export function reportToGithub(report: GithubReport, io: GithubIo): void {
  const notes = annotations(report.analysis);
  for (const note of notes) io.log(`${workflowCommand(note)}\n`);
  const link = runUrl(io.env);
  appendTo(
    io.env['GITHUB_STEP_SUMMARY'],
    jobSummary(report.comment, link === undefined ? {} : { runUrl: link }),
  );
  const reportFile = writeReportFile(io.env, {
    schema: REPORT_SCHEMA,
    kind: 'result',
    ...(report.configFrom === undefined ? {} : { configFrom: report.configFrom }),
    analysis: report.analysis,
    context: report.context,
  });
  writeOutputs(io.env, {
    'result-dir': report.resultDir,
    'report-file': reportFile,
    outcome: report.analysis.outcome,
    'exit-code': String(report.exitCode),
    // A7: the Action never fails its job for a setup pairrun guessed.
    guessed: String(report.context.guess !== undefined),
    annotations: String(notes.length),
  });
}

/**
 * When this was one machine's share of a comparison (spec §13 E11): where its files are, for the
 * job that pools the machines. `exitCode` only when it worked; the error is reported by itself.
 */
export function reportPartToGithub(
  dir: string,
  share: { readonly index: number; readonly of: number },
  io: GithubIo,
  exitCode?: number,
): void {
  if (exitCode !== undefined) {
    appendTo(
      io.env['GITHUB_STEP_SUMMARY'],
      `Machine ${String(share.index)} of ${String(share.of)} measured its share of the pairs. The result is on the summary of the job that puts them together.\n`,
    );
  }
  writeOutputs(io.env, {
    'part-dir': dir,
    ...(exitCode === undefined ? {} : { 'exit-code': String(exitCode) }),
  });
}

/** When pairrun failed before it had a result: a short summary page and the exit code. */
export function reportErrorToGithub(
  message: string,
  exitCode: number,
  io: GithubIo & {
    /** What would fix the setup (§13 A7b), when pairrun knows. */
    readonly setup?: SetupHelp;
  },
): void {
  const link = runUrl(io.env);
  appendTo(
    io.env['GITHUB_STEP_SUMMARY'],
    errorSummary(message, link === undefined ? {} : { runUrl: link }, io.setup),
  );
  const reportFile = writeReportFile(io.env, {
    schema: REPORT_SCHEMA,
    kind: 'error',
    message,
    exitCode,
    ...(io.setup === undefined ? {} : { setup: io.setup }),
  });
  writeOutputs(io.env, {
    'report-file': reportFile,
    outcome: 'error',
    'exit-code': String(exitCode),
  });
}

/**
 * Appends `name<<delimiter` blocks to `$GITHUB_OUTPUT`. A random delimiter, so
 * no value can end its block early and set another output.
 */
export function writeOutputs(
  env: NodeJS.ProcessEnv,
  outputs: Readonly<Record<string, string>>,
): void {
  const lines = Object.entries(outputs).map(([name, value]) => {
    const delimiter = `pairrun_${randomBytes(12).toString('hex')}`;
    return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
  });
  appendTo(env['GITHUB_OUTPUT'], lines.join(''));
}

function appendTo(file: string | undefined, text: string): void {
  if (file === undefined || file === '') return;
  appendFileSync(file, text);
}
