/**
 * `node calibrate-main.js`: the calibration workflow's PR step (spec G16).
 * Runs after `pairrun calibrate-report --write` in the same job: reads the
 * files it wrote and its PR text, and opens or updates the calibration PR.
 *
 * Environment: GITHUB_TOKEN (contents: write, pull-requests: write,
 * statuses: write), GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_EVENT_PATH (for the
 * default branch), GITHUB_API_URL, GITHUB_SERVER_URL, GITHUB_RUN_ID,
 * GITHUB_STEP_SUMMARY; PAIRRUN_CONFIG and PAIRRUN_BADGE (repository-relative
 * paths of the files to commit; the badge may be empty), PAIRRUN_PR_FILE (the
 * JSON calibrate-report --pr wrote).
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

import { openCalibrationPr, type CalibrationPrOutcome } from './calibrate-workflow.js';
import { restApi } from './report-main.js';
import type { GithubApi } from './report-workflow.js';

export async function calibrateMain(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  api?: GithubApi,
): Promise<number> {
  const token = env['GITHUB_TOKEN'];
  const repo = env['GITHUB_REPOSITORY'];
  const sha = env['GITHUB_SHA'];
  const prFile = env['PAIRRUN_PR_FILE'];
  const config = nonEmpty(env['PAIRRUN_CONFIG']) ?? 'pairrun.yml';
  const badge = nonEmpty(env['PAIRRUN_BADGE']);
  if (!token || !repo || !sha || !prFile) {
    log(
      '::error title=pairrun calibration::GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA and PAIRRUN_PR_FILE are needed.',
    );
    return 1;
  }
  const pr = JSON.parse(readFileSync(prFile, 'utf8')) as { title?: unknown; body?: unknown };
  if (typeof pr.title !== 'string' || typeof pr.body !== 'string') {
    log(`::error title=pairrun calibration::${prFile} has no title and body.`);
    return 1;
  }
  const paths = [config, ...(badge === undefined ? [] : [badge])].map((path) =>
    posix.normalize(path.replaceAll('\\', '/')),
  );
  for (const path of paths) {
    if (path.startsWith('../') || posix.isAbsolute(path) || !existsSync(path)) {
      log(`::error title=pairrun calibration::${path} isn't a file in this repository.`);
      return 1;
    }
  }
  const serverUrl = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  const runId = env['GITHUB_RUN_ID'];
  const runUrl = runId === undefined ? undefined : `${serverUrl}/${repo}/actions/runs/${runId}`;
  let outcome: CalibrationPrOutcome;
  try {
    outcome = await openCalibrationPr(
      api ?? restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo }),
      {
        repo,
        sha,
        baseBranch: defaultBranch(env) ?? 'main',
        files: paths.map((path) => ({ path, content: readFileSync(path, 'utf8') })),
        title: pr.title,
        body: pr.body,
        serverUrl,
        ...(runUrl === undefined ? {} : { runUrl }),
      },
    );
  } catch (error) {
    log(`::error title=pairrun calibration::${oneLine(String(error))}`);
    return 1;
  }
  for (const line of outcome.log) log(line);
  if (outcome.kind === 'branch-only') {
    log(`::warning title=pairrun calibration::${oneLine(outcome.log.at(-1) ?? '')}`);
  }
  const summary = env['GITHUB_STEP_SUMMARY'];
  if (summary !== undefined && summary !== '') {
    const head =
      outcome.kind === 'opened' || outcome.kind === 'updated'
        ? `**Calibration PR:** ${outcome.url ?? ''} (${outcome.kind})`
        : outcome.kind === 'branch-only'
          ? `**Open the calibration PR by hand:** ${outcome.url ?? ''} (GitHub Actions may not open PRs in this repository)`
          : '**No PR:** the files already hold this calibration.';
    appendFileSync(summary, `${head}\n\n${pr.body}\n`);
  }
  return 0;
}

/** The repository's default branch, from the event that started the workflow. */
function defaultBranch(env: NodeJS.ProcessEnv): string | undefined {
  const path = env['GITHUB_EVENT_PATH'];
  if (path === undefined || !existsSync(path)) return undefined;
  try {
    const event = JSON.parse(readFileSync(path, 'utf8')) as {
      repository?: { default_branch?: unknown };
    };
    const branch = event.repository?.default_branch;
    return typeof branch === 'string' && branch !== '' ? branch : undefined;
  } catch {
    return undefined;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

function oneLine(text: string): string {
  return text.replaceAll(/[\r\n]+/g, ' ').slice(0, 1000);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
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
}
