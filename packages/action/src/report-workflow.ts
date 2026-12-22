/**
 * The report workflow (spec I1, G1–G6, G13, G14, I3, I6, I11). It runs on
 * `workflow_run` after the measure workflow, from the default branch, with a
 * write token, and never runs the PR's code. It:
 *
 * 1. finds the PR from the measured commit: `pulls?head=<owner>:<branch>`,
 *    then checks that the PR's head is still that commit (a newer push
 *    supersedes it: nothing is written);
 * 2. says "not trusted" if the PR changes pairrun's workflows or pairrun.yml;
 * 3. downloads report.json from the run's `pairrun-report` artifact, in
 *    memory, refusing anything over 5 MB, and checks it (report-schema.ts);
 * 4. builds the comment itself from the checked data, writes or updates the
 *    one comment (quiet when nothing changed, G13), and sets the `pairrun`
 *    status on the commit, every time, skipped runs and errors included.
 *
 * Everything it reads from GitHub's API goes through `GithubApi`, so tests can
 * stand in for GitHub.
 */

import type { ComparisonAnalysis } from '@pairrun/analysis';
import { DEFAULT_HISTORY, parseConfig } from '@pairrun/config';
import {
  applyDismissals,
  COMMENT_MARKER,
  escape,
  formatComment,
  parseCommands,
  problems,
  setupHelpLines,
  type CommentContext,
  type DismissCommand,
  type SetupHelp,
} from '@pairrun/report';

import { readHistory } from './history.js';
import { isLogin } from './login.js';
import { REPORT_ARTIFACT, REPORT_FILE } from './report-file.js';
import { lineComments, syncReviewComments, type PrFile } from './review-comments.js';
import { MAX_REPORT_BYTES, parseReport } from './report-schema.js';
import { readZipEntry, ZipError } from './zip.js';

/** GitHub refuses a comment over 65,536 characters; this leaves room. */
export const MAX_COMMENT_CHARS = 60_000;
/** GitHub cuts a status description at 140 characters. */
const MAX_STATUS_CHARS = 140;
/** GitHub's price for a 2-core Linux runner minute on a private repo (I3). */
export const USD_PER_MINUTE = 0.006;
/** The user GitHub's own token comments as. */
export const ACTIONS_BOT = 'github-actions[bot]';

/**
 * The `bot-login` input (§13 I1b): the user a custom token comments as. Undefined when it's
 * empty, for GitHub's own token.
 */
export function botLogin(text: string | undefined): string | undefined {
  const login = text?.trim() ?? '';
  if (login === '') return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(\[bot\])?$/.test(login)) {
    throw new Error(
      `bot-login must be a GitHub user name, like my-bot or my-app[bot]; got "${login.slice(0, 60)}"`,
    );
  }
  return login;
}

/**
 * The label `/pairrun bisect` adds and the measure workflow reads (§13 G8e). The report takes it
 * off again once the bisection is there, so later pushes aren't bisected.
 */
export const BISECT_LABEL = 'pairrun: bisect';
/** At most this many pages of a PR's files (100 each): GitHub lists at most 3,000. */
const MAX_FILE_PAGES = 30;

// --- what the report reads ---------------------------------------------------

/** The parts of the `workflow_run` event the report uses. */
export interface WorkflowRunEvent {
  readonly workflow_run: {
    readonly id: number;
    readonly run_attempt?: number;
    readonly event: string;
    readonly conclusion: string | null;
    readonly head_sha: string;
    readonly head_branch: string | null;
    readonly path: string;
    readonly run_started_at?: string;
    readonly updated_at?: string;
    readonly head_repository: { readonly owner: { readonly login: string } } | null;
  };
  readonly repository: {
    readonly full_name: string;
    readonly default_branch: string;
    readonly private: boolean;
  };
}

export interface ReportSettings {
  readonly event: WorkflowRunEvent;
  /** pairrun.yml's path, from the repository's top folder. */
  readonly configPath: string;
  /** e.g. `https://github.com`, for the run's link. */
  readonly serverUrl: string;
  /** The login whose comment is pairrun's: the token's own user. */
  readonly botLogin?: string;
}

export interface ApiResponse {
  readonly status: number;
  readonly json: unknown;
}

/** GitHub's REST API, as the report uses it. Paths start with `/repos/…`. */
export interface GithubApi {
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<ApiResponse>;
  /** The file at `path` on `ref`, or undefined if there's none. */
  file(path: string, ref: string): Promise<string | undefined>;
  /** An artifact's zip, refused above `maxBytes`. */
  artifactZip(id: number, maxBytes: number): Promise<Buffer>;
}

/** What the report did, for its log and summary page. */
export interface ReportOutcome {
  /** `superseded` and `not-a-pr` write nothing. */
  readonly kind:
    | 'reported'
    | 'not-trusted'
    | 'refused'
    | 'error'
    | 'cancelled'
    | 'skipped'
    | 'superseded'
    | 'not-a-pr';
  readonly pr?: number;
  readonly status?: CommitStatus;
  readonly comment?: 'created' | 'updated' | 'none' | undefined;
  /** How many problems were dismissed (§13 G7b). */
  readonly dismissed?: number;
  /** The result's problems that can be dismissed, before any was (§13 G8c checks targets). */
  readonly problems?: readonly { readonly key: string; readonly kind: string }[];
  /** Plain lines for the log. */
  readonly log: readonly string[];
}

export interface CommitStatus {
  readonly state: 'success' | 'failure';
  readonly description: string;
}

export interface PullRequest {
  readonly number: number;
  readonly title?: string;
  readonly head: { readonly sha: string };
  readonly base: { readonly repo: { readonly full_name: string } };
  readonly labels?: readonly { readonly name?: string }[];
}

// --- the report --------------------------------------------------------------

export async function runReport(api: GithubApi, settings: ReportSettings): Promise<ReportOutcome> {
  const { event } = settings;
  const run = event.workflow_run;
  const repo = event.repository.full_name;
  const log: string[] = [];
  if (run.event !== 'pull_request') {
    return { kind: 'not-a-pr', log: [`The measure run was for "${run.event}", not a PR.`] };
  }

  const pr = await findPullRequest(api, event);
  if (pr === undefined) {
    return {
      kind: 'superseded',
      log: [`No open PR has ${run.head_sha} as its head: superseded or closed, nothing written.`],
    };
  }
  log.push(`PR #${String(pr.number)} at ${run.head_sha}.`);
  const sha = run.head_sha;
  const runUrl = `${settings.serverUrl}/${repo}/actions/runs/${String(run.id)}`;
  const setStatus = async (status: CommitStatus): Promise<CommitStatus> => {
    await api.request('POST', `/repos/${repo}/statuses/${sha}`, {
      state: status.state,
      context: 'pairrun',
      description: cut(status.description, MAX_STATUS_CHARS),
      target_url: runUrl,
    });
    return status;
  };
  const config = await readConfig(api, settings.configPath, event.repository.default_branch, log);
  const comments = new Comments(api, repo, pr.number, settings.botLogin ?? ACTIONS_BOT);
  const bisectDone = async (): Promise<void> => {
    if (pr.labels?.some((l) => l.name === BISECT_LABEL) !== true) return;
    try {
      await removeLabel(api, repo, pr.number, BISECT_LABEL);
      log.push(`Took the label "${BISECT_LABEL}" off.`);
    } catch (error) {
      log.push(`Couldn't take the label "${BISECT_LABEL}" off: ${String(error)}`);
    }
  };
  const done = (
    kind: ReportOutcome['kind'],
    status: CommitStatus,
    comment: ReportOutcome['comment'],
  ): ReportOutcome => ({ kind, pr: pr.number, status, comment, log });

  // §13 G8e: `/pairrun bisect` runs the same run again on the same commit, which has a result
  // already. A bisection that gave none (cancelled, out of time, an error) must not replace it:
  // that would turn a blocking ⛔ green.
  const failedBisect =
    (run.run_attempt ?? 1) > 1 && pr.labels?.some((l) => l.name === BISECT_LABEL) === true;
  const keepEarlier = async (kind: ReportOutcome['kind'], why: string): Promise<ReportOutcome> => {
    await bisectDone();
    log.push(`The bisection gave no result (${why}): the earlier status and comment stay.`);
    if (config.comment !== 'never') {
      await api.request('POST', `/repos/${repo}/issues/${String(pr.number)}/comments`, {
        body: `The bisection ended without an answer: ${why}. pairrun's earlier result stands. ([run](${runUrl}))`,
      });
    }
    return { kind, pr: pr.number, comment: 'none', log };
  };

  if (failedBisect && (run.conclusion === 'cancelled' || run.conclusion === 'skipped')) {
    return keepEarlier(run.conclusion, `its run was ${run.conclusion}`);
  }
  if (run.conclusion === 'cancelled') {
    await bisectDone();
    // Only a cancel without a newer push gets here: a newer push moves the PR's head.
    const status = await setStatus({ state: 'success', description: 'cancelled: no result' });
    return done('cancelled', status, 'none');
  }
  if (run.conclusion === 'skipped') {
    const status = await setStatus({
      state: 'success',
      description: "skipped: the measure job didn't run (a draft PR?)",
    });
    return done('skipped', status, 'none');
  }

  // G14: a PR that changes pairrun's workflow or settings measured itself with them.
  const files = await listFiles(api, repo, pr.number);
  const touched = pairrunFilesChanged(files, run.path, settings.configPath);
  // §13 G15b: with no pairrun.yml on the default branch, a PR that adds just that file sets
  // pairrun up. There's no check to weaken: without the file nothing blocks.
  const addsConfig = !config.found && touched.length === 1 && touched[0] === settings.configPath;
  if (addsConfig) log.push(`The PR adds ${settings.configPath}: reported as a setup PR.`);
  if (touched.length > 0 && !addsConfig) {
    log.push(`Not trusted: the PR changes ${touched.join(', ')}.`);
    await bisectDone();
    const comment =
      config.comment === 'never'
        ? 'none'
        : await comments.write(notTrustedComment(touched, runUrl), sha);
    const status = await setStatus({
      state: config.blocking ? 'failure' : 'success',
      description: "not trusted: PR changes pairrun's workflow or config",
    });
    return done('not-trusted', status, comment);
  }

  const loaded = await loadReport(api, repo, run.id, log);
  if (!loaded.ok && failedBisect) {
    return keepEarlier(loaded.kind, 'its run ended in an error, see its log');
  }
  // A result without a bisection was measured before the label: the next run still needs it.
  if (!loaded.ok || loaded.context.bisection !== undefined) await bisectDone();
  if (!loaded.ok) {
    // §13 A7b: an error whoever set pairrun up can fix is worth a comment of its own.
    const comment =
      config.comment === 'always' ||
      (config.comment === 'changes' && (loaded.setup !== undefined || (await comments.exists())))
        ? await comments.write(errorComment(loaded.reason, runUrl, loaded.setup), sha)
        : 'none';
    const status = await setStatus({
      state: 'success',
      description: `pairrun error: ${loaded.reason}`,
    });
    return done(loaded.kind, status, comment);
  }

  // §13 G7b: problems dismissed with `/pairrun dismiss` by people allowed to.
  const commands =
    config.commands === 'off'
      ? []
      : await dismissCommands(api, repo, await comments.all(), config.commands, log);
  const { analysis, dismissed } = applyDismissals(loaded.analysis, commands);
  if (dismissed.length > 0) {
    log.push(`Dismissed: ${dismissed.map((d) => `${d.id} by @${d.by}`).join(', ')}.`);
  }
  // §13 H2: the merged PRs' results and the last release check, as a second signal.
  const history =
    config.comment === 'never'
      ? undefined
      : await readHistory(
          api,
          analysis,
          {
            repo,
            defaultBranch: event.repository.default_branch,
            prs: config.history,
            bot: settings.botLogin ?? ACTIONS_BOT,
          },
          log,
        );
  // §13 A7: a guessed setup never blocks, also when only the default branch has a pairrun.yml.
  const blocking = config.blocking && loaded.context.guess === undefined;
  const context: CommentContext = {
    ...loaded.context,
    ...(history === undefined ? {} : { history }),
    github: {
      blocking,
      runUrl,
      ...runnerMinutes(event, loaded.context.machines),
      ...(addsConfig ? { addsConfig } : {}),
      commands: config.commands,
    },
    ...(dismissed.length > 0 ? { dismissed } : {}),
  };
  const body = fitComment(formatComment(analysis, context));
  // "Not covered" (B6e) asks for a flow, so it's worth a comment; "skipped" isn't.
  // A dismissal is worth one too: the comment is the record of who dismissed what (§13 G7b).
  const worth =
    problems(analysis).length > 0 ||
    dismissed.length > 0 ||
    analysis.outcome === 'regression' ||
    analysis.notRun?.reason === 'not-covered';
  const comment =
    config.comment === 'always' || (config.comment === 'changes' && worth)
      ? await comments.write(body, sha)
      : config.comment === 'changes' && (await comments.exists())
        ? await comments.write(body, sha)
        : 'none';
  const status = await setStatus(statusFor(analysis, blocking, dismissed.length));
  // §13 G9: notes on the changed lines, on the commit the result is for.
  if (config.comment !== 'never' && config.reviewComments && analysis.notRun === undefined) {
    if (await stillAt(api, repo, pr.number, sha)) {
      const synced = await syncReviewComments(api, {
        repo,
        pr: pr.number,
        sha,
        bot: settings.botLogin ?? ACTIONS_BOT,
        wanted: lineComments(analysis, files),
        dismissed,
      });
      log.push(...synced.log);
      if (synced.posted + synced.updated > 0) {
        log.push(
          `Line comments: ${String(synced.posted)} posted, ${String(synced.updated)} updated.`,
        );
      }
    }
  }
  return {
    ...done('reported', status, comment),
    dismissed: dismissed.length,
    problems: problems(loaded.analysis)
      .filter((p) => p.key !== 'app')
      .map((p) => ({ key: p.key, kind: p.kind })),
  };
}

/** Takes a label off a PR. */
export async function removeLabel(
  api: GithubApi,
  repo: string,
  pr: number,
  label: string,
): Promise<void> {
  await api.request(
    'DELETE',
    `/repos/${repo}/issues/${String(pr)}/labels/${encodeURIComponent(label)}`,
  );
}

// --- comment commands (§13 G7b, G8b) ------------------------------------------------

/** What GitHub's API says about one PR comment. */
export interface IssueComment {
  readonly id: number;
  readonly body?: string;
  readonly created_at?: string;
  readonly user?: { readonly login?: string; readonly type?: string } | null;
}

/** Access levels, lowest first; `triage` and `read` are below what commands need. */
const LEVELS = ['read', 'triage', 'write', 'maintain', 'admin'] as const;
export type AccessLevel = (typeof LEVELS)[number];

/** A comment's author is a bot: GitHub's own apps, Dependabot, pairrun itself. */
export function isBot(comment: IssueComment): boolean {
  return comment.user?.type === 'Bot' || (comment.user?.login ?? '').endsWith('[bot]');
}

/**
 * Whether `login` has `level` access or more to the repository (§13 G8b), from
 * `GET /repos/{repo}/collaborators/{login}/permission` (the workflow token may call it: M22
 * spike). Not a collaborator (404) or no answer: not allowed.
 */
export async function hasAccess(
  api: GithubApi,
  repo: string,
  login: string,
  level: Exclude<AccessLevel, 'read' | 'triage'>,
): Promise<boolean> {
  let json: unknown;
  try {
    ({ json } = await api.request(
      'GET',
      `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
    ));
  } catch {
    return false;
  }
  const answer = json as {
    permission?: string;
    role_name?: string;
    user?: { permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } };
  } | null;
  const flags = answer?.user?.permissions;
  if (flags !== undefined) {
    if (level === 'admin') return flags.admin === true;
    if (level === 'maintain') return flags.maintain === true || flags.admin === true;
    return flags.push === true || flags.maintain === true || flags.admin === true;
  }
  const named = (LEVELS as readonly string[]).includes(answer?.role_name ?? '')
    ? (answer?.role_name ?? '')
    : (answer?.permission ?? '');
  const rank = (LEVELS as readonly string[]).indexOf(named);
  return rank >= 0 && rank >= LEVELS.indexOf(level);
}

/** The dismissals written on a PR, read from its comments. */
export async function dismissalsOn(
  api: GithubApi,
  repo: string,
  pr: number,
  bot: string | undefined,
  level: Exclude<AccessLevel, 'read' | 'triage'>,
  log: string[],
): Promise<DismissCommand[]> {
  const comments = new Comments(api, repo, pr, bot ?? ACTIONS_BOT);
  return dismissCommands(api, repo, await comments.all(), level, log);
}

/**
 * The dismiss and undismiss commands in the PR's comments, oldest comment first, from people
 * with the access `pairrun.yml` asks for, checked now (§13 G7b). Bots never count.
 */
export async function dismissCommands(
  api: GithubApi,
  repo: string,
  comments: readonly IssueComment[],
  level: Exclude<AccessLevel, 'read' | 'triage'>,
  log: string[],
): Promise<DismissCommand[]> {
  const allowed = new Map<string, boolean>();
  const ordered = [...comments].sort(
    (a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id - b.id,
  );
  const found: DismissCommand[] = [];
  for (const comment of ordered) {
    const login = comment.user?.login;
    if (login === undefined || isBot(comment)) continue;
    const mine = parseCommands(comment.body ?? '').filter(
      (c) => c.name === 'dismiss' || c.name === 'undismiss',
    );
    if (mine.length === 0) continue;
    if (!allowed.has(login)) allowed.set(login, await hasAccess(api, repo, login, level));
    if (allowed.get(login) !== true) {
      log.push(`Ignored @${login}'s commands: they need ${level} access.`);
      continue;
    }
    for (const c of mine) {
      if (c.name === 'dismiss') {
        found.push({
          action: 'dismiss',
          target: c.target,
          by: login,
          ...(c.reason === undefined ? {} : { reason: c.reason }),
        });
      } else {
        found.push({ action: 'undismiss', target: c.target, by: login });
      }
    }
  }
  return found;
}

// --- the first PR (G15) -------------------------------------------------------

export interface FirstPrSettings {
  readonly repo: string;
  readonly pr: number;
  readonly sha: string;
  /** The measure run's page. */
  readonly runUrl: string;
  /** report.json as the measure job wrote it. */
  readonly report: Uint8Array;
  readonly botLogin?: string;
}

/**
 * On the PR that adds pairrun, the report workflow can't run yet (`workflow_run`
 * workflows only run from the default branch), so the measure job posts the
 * comment and status itself, with its own token (same-repo PRs only). Always
 * warn-only, and report.json is checked the same way.
 */
export async function reportFirstPr(
  api: GithubApi,
  settings: FirstPrSettings,
): Promise<ReportOutcome> {
  const { repo, pr, sha, runUrl } = settings;
  const comments = new Comments(api, repo, pr, settings.botLogin ?? ACTIONS_BOT);
  const parsed = parseReport(settings.report);
  let status: CommitStatus;
  let comment: ReportOutcome['comment'];
  const log: string[] = [];
  if (!parsed.ok || parsed.report.kind === 'error') {
    const reason = !parsed.ok
      ? parsed.reason
      : `the comparison failed: ${parsed.report.kind === 'error' ? parsed.report.message : ''}`;
    if (!parsed.ok) log.push(`Refused report.json: ${parsed.detail}`);
    const setup = parsed.ok && parsed.report.kind === 'error' ? parsed.report.setup : undefined;
    comment = await comments.write(errorComment(reason, runUrl, setup), sha);
    status = { state: 'success', description: `pairrun error: ${reason}` };
  } else {
    const { analysis, context } = parsed.report;
    const body = fitComment(
      formatComment(analysis, { ...context, github: { blocking: false, runUrl, firstPr: true } }),
    );
    comment = await comments.write(body, sha);
    status = statusFor(analysis, false);
  }
  await api.request('POST', `/repos/${repo}/statuses/${sha}`, {
    state: status.state,
    context: 'pairrun',
    description: cut(status.description, MAX_STATUS_CHARS),
    target_url: runUrl,
  });
  return { kind: 'reported', pr, status, comment, log };
}

// --- finding the PR (G14 step 1; M10 spike) ----------------------------------

/**
 * The open PR whose head is the measured commit. `workflow_run.pull_requests`
 * is empty for fork PRs, and `commits/{sha}/pulls` finds nothing for them, so
 * the PR is looked up by its head branch, then its head commit is compared.
 */
export async function findPullRequest(
  api: GithubApi,
  event: WorkflowRunEvent,
  state: 'open' | 'all' = 'open',
): Promise<PullRequest | undefined> {
  const run = event.workflow_run;
  const owner = run.head_repository?.owner.login;
  if (owner === undefined || run.head_branch === null || run.head_branch === '') return undefined;
  const repo = event.repository.full_name;
  const head = encodeURIComponent(`${owner}:${run.head_branch}`);
  const { json } = await api.request(
    'GET',
    `/repos/${repo}/pulls?state=${state}&head=${head}&per_page=100`,
  );
  const pulls = Array.isArray(json) ? (json as PullRequest[]) : [];
  return pulls.find((pr) => pr.head.sha === run.head_sha && pr.base.repo.full_name === repo);
}

/** Whether the PR is still at `sha`: checked again right before the comment is written. */
async function stillAt(api: GithubApi, repo: string, pr: number, sha: string): Promise<boolean> {
  const { json } = await api.request('GET', `/repos/${repo}/pulls/${String(pr)}`);
  return (json as Partial<PullRequest> | null)?.head?.sha === sha;
}

// --- the trust check (G14) ---------------------------------------------------

/** The PR's changed files, with their patches (G9). */
export async function listFiles(api: GithubApi, repo: string, pr: number): Promise<PrFile[]> {
  const all: PrFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const { json } = await api.request(
      'GET',
      `/repos/${repo}/pulls/${String(pr)}/files?per_page=100&page=${String(page)}`,
    );
    const files = Array.isArray(json)
      ? (json as { filename?: unknown; previous_filename?: unknown; patch?: unknown }[])
      : [];
    for (const file of files) {
      if (typeof file.filename !== 'string') continue;
      all.push({
        filename: file.filename,
        ...(typeof file.previous_filename === 'string'
          ? { previous_filename: file.previous_filename }
          : {}),
        ...(typeof file.patch === 'string' ? { patch: file.patch } : {}),
      });
    }
    if (files.length < 100) break;
  }
  return all;
}

/** pairrun's files the PR changes: its workflows, the measure workflow, and pairrun.yml. */
export function pairrunFilesChanged(
  files: readonly PrFile[],
  measureWorkflow: string,
  configPath: string,
): string[] {
  const watched = (path: string): boolean =>
    /^\.github\/workflows\/pairrun[^/]*$/i.test(path) ||
    path === measureWorkflow ||
    path === configPath;
  const found = new Set<string>();
  for (const file of files) {
    for (const path of [file.filename, file.previous_filename]) {
      if (path !== undefined && watched(path)) found.add(path);
    }
  }
  return [...found].sort();
}

// --- pairrun.yml on the default branch -----------------------------------------

export interface ReportConfig {
  readonly blocking: boolean;
  readonly comment: 'changes' | 'always' | 'never';
  readonly commands: 'write' | 'maintain' | 'admin' | 'off';
  readonly reviewComments: boolean;
  /** Merged PRs the comment's history reads (spec §13 H2); 0 = off. */
  readonly history: number;
  /** The default branch has the file. */
  readonly found: boolean;
}

/**
 * `blocking` and `comment` come from the default branch's pairrun.yml, never
 * the PR's: a PR can't turn its own check off. Defaults when there's none.
 */
export async function readConfig(
  api: GithubApi,
  configPath: string,
  defaultBranch: string,
  log: string[],
): Promise<ReportConfig> {
  const defaults: ReportConfig = {
    blocking: false,
    comment: 'changes',
    commands: 'write',
    reviewComments: true,
    history: DEFAULT_HISTORY,
    found: false,
  };
  const text = await api.file(configPath, defaultBranch);
  if (text === undefined) {
    log.push(`No ${configPath} on the default branch: warn-only, comment on changes.`);
    return defaults;
  }
  try {
    const config = parseConfig(text, configPath);
    return {
      blocking: config.blocking,
      comment: config.comment,
      commands: config.commands,
      reviewComments: config.reviewComments,
      history: config.history,
      found: true,
    };
  } catch (error) {
    log.push(
      `${configPath} on the default branch doesn't parse (${String(error)}): warn-only, comment on changes.`,
    );
    return { ...defaults, found: true };
  }
}

// --- report.json (I6, I11) -----------------------------------------------------

type LoadedReport =
  | {
      readonly ok: true;
      readonly analysis: ComparisonAnalysis;
      readonly context: CommentContext;
      readonly configFrom?: 'base' | 'pr';
    }
  | {
      readonly ok: false;
      readonly kind: 'refused' | 'error';
      readonly reason: string;
      readonly setup?: SetupHelp;
    };

export async function loadReport(
  api: GithubApi,
  repo: string,
  runId: number,
  log: string[],
): Promise<LoadedReport> {
  const { json } = await api.request(
    'GET',
    `/repos/${repo}/actions/runs/${String(runId)}/artifacts?name=${REPORT_ARTIFACT}&per_page=100`,
  );
  const artifacts = (
    (json as { artifacts?: { id: number; expired: boolean; created_at?: string }[] } | null)
      ?.artifacts ?? []
  ).filter((a) => !a.expired);
  // A re-run uploads again under the same name: the newest is the latest attempt's.
  const artifact = artifacts.sort((a, b) =>
    (b.created_at ?? '').localeCompare(a.created_at ?? ''),
  )[0];
  if (artifact === undefined) {
    log.push(`The run has no ${REPORT_ARTIFACT} artifact.`);
    return { ok: false, kind: 'error', reason: 'the measure run left no result' };
  }
  let bytes: Buffer | undefined;
  try {
    // The zip is a little bigger than what's in it, at most.
    const zip = await api.artifactZip(artifact.id, MAX_REPORT_BYTES + 64 * 1024);
    bytes = readZipEntry(zip, REPORT_FILE, MAX_REPORT_BYTES + 1);
  } catch (error) {
    log.push(`Refused the artifact: ${String(error)}`);
    const tooLarge = error instanceof TooLargeError || String(error).includes('too large');
    if (!(error instanceof ZipError) && !tooLarge) throw error;
    return {
      ok: false,
      kind: 'refused',
      reason: tooLarge ? 'the result is too large' : 'the result is not a readable zip',
    };
  }
  if (bytes === undefined) {
    return { ok: false, kind: 'refused', reason: `the artifact has no ${REPORT_FILE}` };
  }
  const parsed = parseReport(bytes);
  if (!parsed.ok) {
    log.push(`Refused ${REPORT_FILE}: ${parsed.detail}`);
    return { ok: false, kind: 'refused', reason: parsed.reason };
  }
  if (parsed.report.kind === 'error') {
    log.push(`pairrun failed in the measure run (exit code ${String(parsed.report.exitCode)}).`);
    return {
      ok: false,
      kind: 'error',
      reason: `the comparison failed: ${parsed.report.message}`,
      ...(parsed.report.setup === undefined ? {} : { setup: parsed.report.setup }),
    };
  }
  const { analysis, context, configFrom } = parsed.report;
  return { ok: true, analysis, context, ...(configFrom === undefined ? {} : { configFrom }) };
}

/** An artifact bigger than the report reads. */
export class TooLargeError extends Error {
  override name = 'TooLargeError';
}

// --- the comment (G2–G5, G13) --------------------------------------------------

/** pairrun's one comment on the PR: the newest that starts with the marker and is its own. */
class Comments {
  #existing: { id: number } | null | undefined;
  #all: IssueComment[] = [];

  constructor(
    private readonly api: GithubApi,
    private readonly repo: string,
    private readonly pr: number,
    private readonly bot: string,
  ) {}

  async exists(): Promise<boolean> {
    return (await this.#find()) !== null;
  }

  /** Every comment on the PR, for the commands in them (§13 G7b). */
  async all(): Promise<readonly IssueComment[]> {
    await this.#find();
    return this.#all;
  }

  /** Writes the comment, unless the PR moved on meanwhile. */
  async write(body: string, sha: string): Promise<'created' | 'updated' | 'none'> {
    if (!(await stillAt(this.api, this.repo, this.pr, sha))) return 'none';
    const existing = await this.#find();
    if (existing === null) {
      await this.api.request('POST', `/repos/${this.repo}/issues/${String(this.pr)}/comments`, {
        body,
      });
      return 'created';
    }
    await this.api.request('PATCH', `/repos/${this.repo}/issues/comments/${String(existing.id)}`, {
      body,
    });
    return 'updated';
  }

  async #find(): Promise<{ id: number } | null> {
    if (this.#existing !== undefined) return this.#existing;
    let found: { id: number } | null = null;
    for (let page = 1; page <= 30; page++) {
      const { json } = await this.api.request(
        'GET',
        `/repos/${this.repo}/issues/${String(this.pr)}/comments?per_page=100&page=${String(page)}`,
      );
      const list = Array.isArray(json) ? (json as IssueComment[]) : [];
      this.#all.push(...list);
      for (const c of list) {
        // Anyone can write the marker; only pairrun's own comment counts.
        if (isLogin(c.user, this.bot) && (c.body ?? '').startsWith(COMMENT_MARKER)) {
          found ??= { id: c.id };
        }
      }
      if (list.length < 100) break;
    }
    this.#existing = found;
    return found;
  }
}

function notTrustedComment(files: readonly string[], runUrl: string): string {
  const shown = files.slice(0, 10).map((f) => `\`${f.replace(/[`|\r\n]/g, '_')}\``);
  return [
    COMMENT_MARKER,
    '## pairrun · 🔒 not trusted',
    '',
    "This PR changes pairrun's own workflow or settings, so the measure run used the PR's version of them and its result can't be trusted. Nothing from it is shown here.",
    '',
    `Changed: ${shown.join(', ')}${files.length > 10 ? `, and ${String(files.length - 10)} more` : ''}`,
    '',
    `A maintainer can review the change. Once it's merged, the next PRs are measured as usual. [The run's summary page](${runUrl}) shows what the PR's version measured.`,
    '',
  ].join('\n');
}

function errorComment(reason: string, runUrl: string, setup?: SetupHelp): string {
  return [
    COMMENT_MARKER,
    '## pairrun · pairrun error',
    '',
    `pairrun has no result for this commit: ${escape(cut(reason, 500))}.`,
    '',
    ...(setup === undefined ? [] : setupHelpLines(setup)),
    setup === undefined
      ? `This is pairrun's problem, not the PR's, and it never blocks a merge. [The run](${runUrl}) has the details.`
      : `This is about pairrun's setup, not this PR's change, and it never blocks a merge. [The run](${runUrl}) has the app's log.`,
    '',
  ].join('\n');
}

/** The comment, cut to fit GitHub's limit at a line end, with open folded sections closed. */
export function fitComment(comment: string): string {
  if (comment.length <= MAX_COMMENT_CHARS) return comment;
  const note =
    "\n\n*Cut to fit GitHub's comment limit; the whole comment is on the run's summary page.*\n";
  let cutAt = comment.lastIndexOf('\n', MAX_COMMENT_CHARS - note.length - 1000);
  if (cutAt <= 0) cutAt = MAX_COMMENT_CHARS - note.length - 1000;
  const kept = comment.slice(0, cutAt);
  const open = kept.split('<details>').length - kept.split('</details>').length;
  return `${kept}${'\n</details>'.repeat(Math.max(0, open))}${note}`;
}

// --- the status (G1) ---------------------------------------------------------

/** The `pairrun` status for a result: fails only for a blocking regression with `blocking: on`. */
export function statusFor(
  analysis: ComparisonAnalysis,
  blocking: boolean,
  dismissed = 0,
): CommitStatus {
  if (analysis.notRun !== undefined) {
    return {
      state: 'success',
      description:
        analysis.notRun.reason === 'ignored'
          ? "skipped: this PR only changes files pairrun.yml's ignore lists"
          : 'not covered: no flow loads the files this PR changed',
    };
  }
  const found = problems(analysis);
  const regressions = Math.max(
    found.filter((p) => p.verdict === 'regression').length,
    analysis.outcome === 'regression' ? 1 : 0,
  );
  const warnings = found.filter((p) => p.verdict === 'warning').length;
  const prefix = analysis.mode === 'quick' ? 'quick: ' : '';
  const parts: string[] = [];
  if (regressions > 0) parts.push(`⛔ ${plural(regressions, 'regression')}`);
  if (warnings > 0) parts.push(`⚠️ ${plural(warnings, 'warning')}`);
  if (analysis.outcome === 'inconclusive') parts.push('❔ inconclusive');
  if (parts.length === 0) parts.push('✅ passed');
  if (regressions > 0 && !blocking) parts.push('(warn-only)');
  const description = `${prefix}${parts.join(', ').replace(', (warn-only)', ' (warn-only)')}`;
  return {
    state: regressions > 0 && blocking ? 'failure' : 'success',
    description: dismissed > 0 ? `${description} (${String(dismissed)} dismissed)` : description,
  };
}

/**
 * The measure run's runner minutes, and on a private repo their approximate cost (I3). Several
 * machines (§13 E11) each count: how long each measured, and what the run took around that.
 */
function runnerMinutes(
  event: WorkflowRunEvent,
  machines: CommentContext['machines'],
): { minutes?: number; costUsd?: number } {
  const { run_started_at: started, updated_at: ended } = event.workflow_run;
  if (started === undefined || ended === undefined) return {};
  const ms = Date.parse(ended) - Date.parse(started);
  if (!Number.isFinite(ms) || ms < 0) return {};
  const measured = (machines?.used ?? []).map((machine) => machine.durationMs ?? 0);
  const around = Math.max(0, ms - Math.max(0, ...measured));
  const jobs = measured.length === 0 ? [ms] : measured.map((own) => own + around);
  const minutes = jobs.reduce((sum, job) => sum + Math.max(1, Math.ceil(job / 60_000)), 0);
  return event.repository.private
    ? { minutes, costUsd: Math.round(minutes * USD_PER_MINUTE * 100) / 100 }
    : { minutes };
}

function plural(n: number, word: string): string {
  return `${String(n)} ${n === 1 ? word : `${word}s`}`;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
