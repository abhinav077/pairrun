/**
 * What `pairrun compare --github` adds on GitHub Actions (spec G12): the line
 * notes in the step's log, the comment on the run's summary page, and the step's
 * outputs for the steps after it (the artifact upload, the final verdict).
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import type { ComparisonAnalysis } from '@pairrun/analysis';

import { annotations, workflowCommand } from './annotations.js';
import { errorSummary, jobSummary, runUrl } from './summary.js';

export interface GithubReport {
  readonly analysis: ComparisonAnalysis;
  /** The comment, as the terminal and comment.md have it. */
  readonly comment: string;
  /** The folder with result.json and the raw files. */
  readonly resultDir: string;
  readonly exitCode: number;
}

export interface GithubIo {
  readonly env: NodeJS.ProcessEnv;
  /**
   * Where the line notes go. GitHub reads workflow commands from stdout and stderr alike;
   * the CLI uses stderr, so `--json` output stays clean.
   */
  readonly log: (text: string) => void;
}

/** Writes the line notes, the summary page and the outputs. */
export function reportToGithub(report: GithubReport, io: GithubIo): void {
  const notes = annotations(report.analysis);
  for (const note of notes) io.log(`${workflowCommand(note)}\n`);
  const link = runUrl(io.env);
  appendTo(
    io.env['GITHUB_STEP_SUMMARY'],
    jobSummary(report.comment, link === undefined ? {} : { runUrl: link }),
  );
  writeOutputs(io.env, {
    'result-dir': report.resultDir,
    outcome: report.analysis.outcome,
    'exit-code': String(report.exitCode),
    annotations: String(notes.length),
  });
}

/** When pairrun failed before it had a result: a short summary page and the exit code. */
export function reportErrorToGithub(message: string, exitCode: number, io: GithubIo): void {
  const link = runUrl(io.env);
  appendTo(
    io.env['GITHUB_STEP_SUMMARY'],
    errorSummary(message, link === undefined ? {} : { runUrl: link }),
  );
  writeOutputs(io.env, { outcome: 'error', 'exit-code': String(exitCode) });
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
