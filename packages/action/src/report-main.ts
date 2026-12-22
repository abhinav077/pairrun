/**
 * `node report-main.js`: the report workflow's step (spec I1). Reads the
 * `workflow_run` event and GitHub's variables, runs the report against
 * GitHub's REST API, and writes what it did to the log and the summary page.
 *
 * Environment: GITHUB_TOKEN (needs pull-requests: write, statuses: write,
 * actions: read, contents: read), GITHUB_EVENT_PATH, GITHUB_API_URL,
 * GITHUB_SERVER_URL, GITHUB_STEP_SUMMARY, PAIRRUN_CONFIG (pairrun.yml's path) and
 * PAIRRUN_BOT_LOGIN (the user a custom token comments as; empty for GitHub's own).
 */

import { appendFileSync, readFileSync } from 'node:fs';

import { runCommands, type IssueCommentEvent } from './command-workflow.js';
import {
  botLogin,
  reportFirstPr,
  runReport,
  TooLargeError,
  type ApiResponse,
  type GithubApi,
  type ReportOutcome,
  type WorkflowRunEvent,
} from './report-workflow.js';
import { publishPages } from './pages.js';
import { publishTrend } from './trend.js';

export class GithubApiError extends Error {
  override name = 'GithubApiError';
  constructor(
    readonly status: number,
    what: string,
    message: string,
  ) {
    super(`${what}: HTTP ${String(status)} ${message}`);
  }
}

/** GitHub's REST API over fetch, for one repository. */
export function restApi(options: {
  readonly apiUrl: string;
  readonly token: string;
  readonly repo: string;
  readonly fetch?: typeof fetch;
}): GithubApi {
  const doFetch = options.fetch ?? fetch;
  const headers = (accept = 'application/vnd.github+json'): Record<string, string> => ({
    Accept: accept,
    Authorization: `Bearer ${options.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'pairrun-report',
  });
  return {
    async request(method, path, body): Promise<ApiResponse> {
      const response = await doFetch(`${options.apiUrl}${path}`, {
        method,
        headers: {
          ...headers(),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new GithubApiError(
          response.status,
          `${method} ${path.split('?')[0] ?? ''}`,
          text.slice(0, 300),
        );
      }
      return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
    },

    async file(path, ref): Promise<string | undefined> {
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const url = `${options.apiUrl}/repos/${options.repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`;
      const response = await doFetch(url, { headers: headers('application/vnd.github.raw+json') });
      if (response.status === 404) return undefined;
      if (!response.ok) {
        throw new GithubApiError(
          response.status,
          `GET contents/${path}`,
          (await response.text()).slice(0, 300),
        );
      }
      return response.text();
    },

    async artifactZip(id, maxBytes): Promise<Buffer> {
      // GitHub answers with a redirect to its storage: follow it by hand, so the
      // token never goes to another host.
      const what = `GET artifacts/${String(id)}/zip`;
      const first = await doFetch(
        `${options.apiUrl}/repos/${options.repo}/actions/artifacts/${String(id)}/zip`,
        { headers: headers(), redirect: 'manual' },
      );
      let response = first;
      if (first.status >= 300 && first.status < 400) {
        const location = first.headers.get('location');
        if (location === null) throw new GithubApiError(first.status, what, 'no Location');
        response = await doFetch(location);
      }
      if (!response.ok) throw new GithubApiError(response.status, what, '');
      return readCapped(response, maxBytes);
    },
  };
}

/** A response's body, refused as soon as it passes `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? NaN);
  if (length > maxBytes) throw new TooLargeError(`artifact too large (${String(length)} bytes)`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body === null) return Buffer.alloc(0);
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw new TooLargeError('artifact too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The report's step, from the environment. Returns the exit code. */
export async function reportMain(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const eventPath = env['GITHUB_EVENT_PATH'];
  const token = env['GITHUB_TOKEN'];
  if (eventPath === undefined || token === undefined || token === '') {
    log('::error title=pairrun report::GITHUB_EVENT_PATH and GITHUB_TOKEN are needed.');
    return 1;
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8')) as Partial<
    WorkflowRunEvent & IssueCommentEvent
  >;
  if (event.comment !== undefined && event.issue !== undefined && event.repository !== undefined) {
    return commandMain(event as IssueCommentEvent, env, token, log);
  }
  if (event.workflow_run === undefined || event.repository === undefined) {
    log(
      '::error title=pairrun report::This step runs on the workflow_run and issue_comment events only.',
    );
    return 1;
  }
  const repo = event.repository.full_name;
  const api = restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo });
  const serverUrl = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  let outcome: ReportOutcome;
  try {
    outcome = await runReport(api, {
      event: event as WorkflowRunEvent,
      configPath: nonEmpty(env['PAIRRUN_CONFIG']) ?? 'pairrun.yml',
      serverUrl,
      ...bot(env),
    });
  } catch (error) {
    log(`::error title=pairrun report::${oneLine(String(error))}`);
    // Best effort: the PR shouldn't wait on a status that never comes (G1).
    try {
      await api.request('POST', `/repos/${repo}/statuses/${event.workflow_run.head_sha}`, {
        state: 'success',
        context: 'pairrun',
        description: 'pairrun error: the report step failed; it never blocks a merge',
        target_url: `${serverUrl}/${repo}/actions/runs/${String(event.workflow_run.id)}`,
      });
    } catch {
      // Nothing more to do: the log says why.
    }
    return 1;
  }
  for (const line of outcome.log) log(line);
  const summary = [
    `pairrun report: ${outcome.kind}`,
    ...(outcome.pr === undefined ? [] : [`PR #${String(outcome.pr)}`]),
    ...(outcome.status === undefined
      ? []
      : [`status: ${outcome.status.state}, "${outcome.status.description}"`]),
    ...(outcome.comment === undefined ? [] : [`comment: ${outcome.comment}`]),
  ];
  for (const line of summary) log(line);
  const file = env['GITHUB_STEP_SUMMARY'];
  if (file !== undefined && file !== '') {
    appendFileSync(
      file,
      `${['### pairrun report', '', ...summary.map((l) => `- ${oneLine(l).replace(/[<>`]/g, '')}`)].join('\n')}\n`,
    );
  }
  return 0;
}

/**
 * `node report-main.js first-pr`: the measure job's last step on the PR that
 * adds pairrun (G15). Needs GITHUB_TOKEN with pull-requests: write and
 * statuses: write; without them it only warns. PAIRRUN_REPORT_FILE is the
 * report.json to post, PAIRRUN_PR and PAIRRUN_SHA the PR and its head commit.
 */
export async function firstPrMain(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const token = env['GITHUB_TOKEN'];
  const repo = env['GITHUB_REPOSITORY'];
  const file = env['PAIRRUN_REPORT_FILE'];
  const pr = Number(env['PAIRRUN_PR']);
  const sha = env['PAIRRUN_SHA'];
  const runId = env['GITHUB_RUN_ID'];
  if (!token || !repo || !file || !Number.isInteger(pr) || !sha || !runId) {
    log("::warning title=pairrun::Can't post the first PR's comment: a variable is missing.");
    return 0;
  }
  const serverUrl = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  const api = restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo });
  try {
    const outcome = await reportFirstPr(api, {
      repo,
      pr,
      sha,
      runUrl: `${serverUrl}/${repo}/actions/runs/${runId}`,
      report: readFileSync(file),
      ...bot(env),
    });
    for (const line of outcome.log) log(line);
    log(
      `pairrun: first PR: comment ${outcome.comment ?? 'none'}, status "${outcome.status?.description ?? ''}"`,
    );
  } catch (error) {
    const hint =
      error instanceof GithubApiError && (error.status === 403 || error.status === 404)
        ? ' Give the measure workflow pull-requests: write and statuses: write to get a comment on the setup PR.'
        : '';
    log(
      `::warning title=pairrun::Couldn't post the first PR's comment: ${oneLine(String(error))}.${hint} The result is on the run's summary page.`,
    );
  }
  return 0;
}

/**
 * `node report-main.js trend`: the trend workflow's publish job (spec §13 J3c). Writes the
 * release check's result to its tracking issue. Needs GITHUB_TOKEN with issues: write.
 * PAIRRUN_REPORT_FILE is report.json (missing when the measure job left none),
 * PAIRRUN_TREND_BASE / _BASE_SHA the release, GITHUB_REF_NAME and GITHUB_SHA the branch tip.
 */
export async function trendMain(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const token = env['GITHUB_TOKEN'];
  const repo = env['GITHUB_REPOSITORY'];
  const base = env['PAIRRUN_TREND_BASE'];
  const baseSha = env['PAIRRUN_TREND_BASE_SHA'];
  const headSha = env['GITHUB_SHA'];
  const runId = env['GITHUB_RUN_ID'];
  if (!token || !repo || !base || !baseSha || !headSha || !runId) {
    log('::error title=pairrun trend::A variable is missing (GITHUB_TOKEN, PAIRRUN_TREND_BASE…).');
    return 1;
  }
  const file = nonEmpty(env['PAIRRUN_REPORT_FILE']);
  let report: Uint8Array | undefined;
  try {
    report = file === undefined ? undefined : readFileSync(file);
  } catch {
    report = undefined;
  }
  const serverUrl = env['GITHUB_SERVER_URL'] ?? 'https://github.com';
  const api = restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo });
  try {
    const outcome = await publishTrend(api, {
      repo,
      report,
      base: { ref: base, sha: baseSha },
      head: { ref: nonEmpty(env['GITHUB_REF_NAME']) ?? 'main', sha: headSha },
      runUrl: `${serverUrl}/${repo}/actions/runs/${runId}`,
      now: new Date(),
      ...bot(env),
    });
    for (const line of outcome.log) log(line);
    const url = `${serverUrl}/${repo}/issues/${String(outcome.issue)}`;
    const summary = env['GITHUB_STEP_SUMMARY'];
    if (summary !== undefined && summary !== '') {
      appendFileSync(
        summary,
        `### pairrun release check\n\nResult written to [issue #${String(outcome.issue)}](${url}).\n`,
      );
    }
    return 0;
  } catch (error) {
    const hint =
      error instanceof GithubApiError && (error.status === 403 || error.status === 404)
        ? ' Give the workflow issues: write, or set issue: false.'
        : '';
    log(`::error title=pairrun trend::${oneLine(String(error))}.${hint}`);
    return 1;
  }
}

/** The command workflow's step (§13 G8c): the `/pairrun` commands in a new PR comment. */
async function commandMain(
  event: IssueCommentEvent,
  env: NodeJS.ProcessEnv,
  token: string,
  log: (line: string) => void,
): Promise<number> {
  const repo = event.repository.full_name;
  const api = restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo });
  try {
    const outcome = await runCommands(api, {
      event,
      configPath: nonEmpty(env['PAIRRUN_CONFIG']) ?? 'pairrun.yml',
      serverUrl: env['GITHUB_SERVER_URL'] ?? 'https://github.com',
      ...bot(env),
    });
    for (const line of outcome.log) log(line);
    log(
      `pairrun commands: ${outcome.kind}${outcome.reactions.length > 0 ? `, reacted ${outcome.reactions.join(' ')}` : ''}${outcome.reply === undefined ? '' : ', replied'}`,
    );
    return 0;
  } catch (error) {
    log(`::error title=pairrun commands::${oneLine(String(error))}`);
    return 1;
  }
}

/** §13 I1b: whose comments are pairrun's, when the token isn't GitHub's own. */
/**
 * `node report-main.js pages`: adds the measure run to the results page (§13 G10), or only
 * rebuilds it when the event isn't a workflow_run. Needs contents: write.
 */
export async function pagesMain(
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const eventPath = env['GITHUB_EVENT_PATH'];
  const token = env['GITHUB_TOKEN'];
  if (!eventPath || !token) {
    log('::error title=pairrun pages::GITHUB_EVENT_PATH and GITHUB_TOKEN are needed.');
    return 1;
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8')) as Partial<WorkflowRunEvent>;
  if (event.repository === undefined) {
    log('::error title=pairrun pages::The event names no repository.');
    return 1;
  }
  const repo = event.repository.full_name;
  const api = restApi({ apiUrl: env['GITHUB_API_URL'] ?? 'https://api.github.com', token, repo });
  const folder = nonEmpty(env['PAIRRUN_PAGES_FOLDER']);
  const keep = nonEmpty(env['PAIRRUN_PAGES_KEEP']);
  try {
    const outcome = await publishPages(api, {
      event: { ...event, repository: event.repository },
      configPath: nonEmpty(env['PAIRRUN_CONFIG']) ?? 'pairrun.yml',
      serverUrl: env['GITHUB_SERVER_URL'] ?? 'https://github.com',
      ...(folder === undefined ? {} : { folder }),
      ...(keep === undefined ? {} : { keep: Number(keep) }),
      allowPrivate: env['PAIRRUN_PAGES_ALLOW_PRIVATE'] === 'true',
      now: new Date(),
      ...bot(env),
    });
    for (const line of outcome.log) log(line);
    log(`pairrun pages: ${outcome.kind}`);
    return 0;
  } catch (error) {
    const hint =
      error instanceof GithubApiError && (error.status === 403 || error.status === 404)
        ? ' Give the workflow contents: write.'
        : '';
    log(`::error title=pairrun pages::${oneLine(String(error))}.${hint}`);
    return 1;
  }
}

function bot(env: NodeJS.ProcessEnv): { readonly botLogin?: string } {
  const login = botLogin(env['PAIRRUN_BOT_LOGIN']);
  return login === undefined ? {} : { botLogin: login };
}

function nonEmpty(text: string | undefined): string | undefined {
  return text === '' ? undefined : text;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}
