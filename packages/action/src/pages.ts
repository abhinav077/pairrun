/**
 * The results page (spec §13 G10): after each measure run, adds the run to the
 * `gh-pages` branch and rebuilds the index, as one commit through GitHub's API.
 *
 * It publishes on the owner's github.io address, so it never copies a file the
 * measure job made (that job ran the PR's code): it reads report.json through
 * the same checks as the PR's comment and writes every page itself. The branch
 * is fixed here, and every path starts with the site's folder.
 */

import {
  flooredEntries,
  formatComment,
  htmlReport,
  problems,
  resultsPage,
  type PageEntry,
  type ReleaseCheck,
  type TimingEntry,
} from '@pairrun/report';

import { mergedResults, releaseCheck } from './history.js';
import { REPORT_SCHEMA, type ResultReport } from './report-file.js';
import {
  ACTIONS_BOT,
  findPullRequest,
  listFiles,
  loadReport,
  pairrunFilesChanged,
  readConfig,
  type GithubApi,
  type WorkflowRunEvent,
} from './report-workflow.js';

export const PAGES_BRANCH = 'gh-pages';
export const PAGES_FOLDER = 'pairrun';
export const PAGES_KEEP = 200;
/** Merged PRs the trend reads. */
const TREND_PRS = 50;
const MAX_PROBLEMS = 3;
const MAX_TITLE = 200;
const MAX_PROBLEM_TEXT = 300;
const ATTEMPTS = 6;

export interface PagesSettings {
  /** Without `workflow_run`, only the index is rebuilt (G10f). */
  readonly event: Pick<WorkflowRunEvent, 'repository'> & Partial<WorkflowRunEvent>;
  readonly configPath: string;
  readonly serverUrl: string;
  readonly folder?: string;
  readonly keep?: number;
  readonly allowPrivate?: boolean;
  readonly botLogin?: string;
  readonly now: Date;
  /** Waits between tries, in milliseconds. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface PagesOutcome {
  readonly kind: 'added' | 'rebuilt' | 'skipped';
  readonly log: readonly string[];
}

interface NewRun {
  readonly entry: PageEntry;
  readonly files: Readonly<Record<string, string>>;
}

export async function publishPages(api: GithubApi, settings: PagesSettings): Promise<PagesOutcome> {
  const { event } = settings;
  const folder = checkFolder(settings.folder ?? PAGES_FOLDER);
  const keep = settings.keep ?? PAGES_KEEP;
  if (!Number.isInteger(keep) || keep < 1 || keep > 1000) {
    throw new Error('keep must be a whole number from 1 to 1000');
  }
  const log: string[] = [];
  if (event.repository.private && settings.allowPrivate !== true) {
    return {
      kind: 'skipped',
      log: [
        'This repository is private and a GitHub Pages site is usually public, so nothing was written. Set allow-private: true if only the right people can open your site.',
      ],
    };
  }
  let run: NewRun | undefined;
  if (event.workflow_run !== undefined) {
    run = await newRun(api, event as WorkflowRunEvent, settings, log);
    if (run === undefined) return { kind: 'skipped', log };
  }
  const repo = event.repository.full_name;
  const bot = settings.botLogin ?? ACTIONS_BOT;
  let merged: readonly number[] = [];
  let release: ReleaseCheck | undefined;
  try {
    ({ numbers: merged } = await mergedResults(
      api,
      { repo, defaultBranch: event.repository.default_branch, prs: TREND_PRS, bot },
      log,
    ));
  } catch (error) {
    log.push(`Couldn't read the merged PRs for the trend (${String(error)}).`);
  }
  try {
    release = await releaseCheck(api, repo, bot);
  } catch (error) {
    log.push(`Couldn't read the release check's issue (${String(error)}).`);
  }

  await commit(api, repo, settings, log, async (head) => {
    const path = `${folder}/entries.json`;
    const before = head === undefined ? [] : parseEntries(await api.file(path, head), path);
    const all = [
      ...(run === undefined ? [] : [run.entry]),
      ...before.filter((e) => e.run !== run?.entry.run),
    ].sort((a, b) => b.date.localeCompare(a.date));
    const entries = withNewestTiming(all.slice(0, keep));
    const files: Record<string, string | null> = {
      [`${folder}/index.html`]: resultsPage({
        repo,
        serverUrl: settings.serverUrl,
        entries,
        merged: merged.flatMap((pr) => {
          const timing = entries.find((e) => e.pr === pr && e.timing !== undefined)?.timing;
          return timing === undefined ? [] : [{ pr, timing }];
        }),
        ...(release === undefined ? {} : { release }),
      }),
      [path]: `${JSON.stringify({ schema: 1, entries }, null, 1)}\n`,
    };
    for (const old of all.slice(keep)) {
      for (const name of ['index.html', 'report.json']) {
        const file = `${folder}/runs/${String(old.run)}/${name}`;
        // GitHub refuses to delete a file that isn't there.
        if (head !== undefined && (await api.file(file, head)) !== undefined) files[file] = null;
      }
    }
    if (run !== undefined && entries.some((e) => e.run === run.entry.run)) {
      for (const [name, content] of Object.entries(run.files)) {
        files[`${folder}/runs/${String(run.entry.run)}/${name}`] = content;
      }
    }
    if (head === undefined) files['.nojekyll'] = '';
    return {
      files,
      message:
        run === undefined
          ? 'pairrun: rebuild the results page'
          : `pairrun: results of PR #${String(run.entry.pr)} at ${run.entry.sha.slice(0, 7)}`,
    };
  });
  return { kind: run === undefined ? 'rebuilt' : 'added', log };
}

/**
 * The trend adds up each merged PR's newest measured run, from this list and not from the PR
 * comments: a PR with nothing to report has no comment by default, and a sum of only the others
 * would lean towards "slower" (G10d). Older runs' timings are dropped, to keep the file small.
 */
function withNewestTiming(entries: readonly PageEntry[]): PageEntry[] {
  const seen = new Set<number>();
  return entries.map((entry) => {
    if (entry.timing === undefined) return entry;
    if (!seen.has(entry.pr)) {
      seen.add(entry.pr);
      return entry;
    }
    const older = { ...entry };
    delete older.timing;
    return older;
  });
}

/** The run's entry and its two files, or undefined when it doesn't belong on the page. */
async function newRun(
  api: GithubApi,
  event: WorkflowRunEvent,
  settings: PagesSettings,
  log: string[],
): Promise<NewRun | undefined> {
  const run = event.workflow_run;
  const repo = event.repository.full_name;
  if (run.event !== 'pull_request') {
    log.push(`The measure run was for "${run.event}", not a PR: nothing to add.`);
    return undefined;
  }
  if (run.conclusion === 'cancelled' || run.conclusion === 'skipped') {
    log.push(`The measure run was ${run.conclusion}: nothing to add.`);
    return undefined;
  }
  // A PR merged before its measurement ended still belongs on the page.
  const pr = await findPullRequest(api, event, 'all');
  if (pr === undefined) {
    log.push(`No PR has ${run.head_sha} as its head any more (a newer push?): nothing to add.`);
    return undefined;
  }
  const touched = pairrunFilesChanged(
    await listFiles(api, repo, pr.number),
    run.path,
    settings.configPath,
  );
  if (touched.length > 0) {
    log.push(`Not added: PR #${String(pr.number)} changes ${touched.join(', ')} (not trusted).`);
    return undefined;
  }
  const loaded = await loadReport(api, repo, run.id, log);
  if (!loaded.ok) {
    log.push(`Not added: ${loaded.reason}.`);
    return undefined;
  }
  const { analysis } = loaded;
  const timing = flooredEntries(analysis);
  const config = await readConfig(api, settings.configPath, event.repository.default_branch, log);
  const comment = formatComment(analysis, {
    ...loaded.context,
    github: {
      blocking: config.blocking,
      runUrl: `${settings.serverUrl}/${repo}/actions/runs/${String(run.id)}`,
      commands: 'off',
    },
  });
  const found = problems(analysis);
  const repoUrl = `${settings.serverUrl}/${repo}`;
  const links = [
    '[← All results](../../)',
    `[PR #${String(pr.number)}](${repoUrl}/pull/${String(pr.number)}) at \`${run.head_sha.slice(0, 7)}\``,
    `[the measure run](${repoUrl}/actions/runs/${String(run.id)}), with the full report`,
  ].join(' · ');
  const report: ResultReport = {
    schema: REPORT_SCHEMA,
    kind: 'result',
    ...(loaded.configFrom === undefined ? {} : { configFrom: loaded.configFrom }),
    analysis,
    context: loaded.context,
  };
  log.push(`PR #${String(pr.number)} at ${run.head_sha}: ${analysis.outcome}.`);
  return {
    entry: {
      run: run.id,
      pr: pr.number,
      title: cut(pr.title ?? '', MAX_TITLE),
      sha: run.head_sha,
      date: settings.now.toISOString(),
      outcome: analysis.notRun === undefined ? analysis.outcome : 'not-run',
      regressions: found.filter((p) => p.verdict === 'regression').length,
      warnings: found.filter((p) => p.verdict === 'warning').length,
      problems: [
        ...found
          .slice(0, MAX_PROBLEMS)
          .map((p) => cut(p.text.trim().split('\n')[0] ?? '', MAX_PROBLEM_TEXT)),
        ...(found.length > MAX_PROBLEMS ? [`and ${String(found.length - MAX_PROBLEMS)} more`] : []),
      ],
      ...(timing.length === 0 ? {} : { timing }),
    },
    files: {
      'index.html': htmlReport({
        title: `pairrun · PR #${String(pr.number)} at ${run.head_sha.slice(0, 7)}`,
        comment: `${links}\n\n${comment}`,
        runs: [],
        screenshots: [],
      }),
      'report.json': `${JSON.stringify(report)}\n`,
    },
  };
}

/** The first `max` characters, never half of an emoji. */
function cut(text: string, max: number): string {
  const characters = Array.from(text);
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
}

/** A folder below the site's top: other files on the branch are never written. */
function checkFolder(folder: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(folder)) {
    throw new Error(
      `folder must be a path like "pairrun" or "docs/pairrun", not ${JSON.stringify(folder)}`,
    );
  }
  return folder;
}

/** `entries.json` back, or an error when it isn't pairrun's: writing would lose what's there. */
export function parseEntries(json: string | undefined, path: string): PageEntry[] {
  if (json === undefined) return [];
  let entries: unknown;
  try {
    entries = (JSON.parse(json) as { entries?: unknown } | null)?.entries;
  } catch {
    entries = undefined;
  }
  if (!Array.isArray(entries) || !entries.every(isEntry)) {
    throw new Error(
      `${path} on ${PAGES_BRANCH} isn't one pairrun wrote. Fix it, or delete its whole folder to start over`,
    );
  }
  return entries;
}

function isEntry(value: unknown): value is PageEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Record<string, unknown>;
  const whole = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) >= 0;
  return (
    [e['run'], e['pr'], e['regressions'], e['warnings']].every(whole) &&
    [e['title'], e['sha'], e['date']].every((x) => typeof x === 'string') &&
    ['pass', 'regression', 'inconclusive', 'not-run'].includes(e['outcome'] as string) &&
    Array.isArray(e['problems']) &&
    e['problems'].every((x) => typeof x === 'string') &&
    (e['timing'] === undefined || (Array.isArray(e['timing']) && e['timing'].every(isTiming)))
  );
}

function isTiming(value: unknown): value is TimingEntry {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t['f'] === 'string' &&
    typeof t['m'] === 'string' &&
    [t['s'], t['lo'], t['hi'], t['fl'] ?? 0].every(Number.isFinite)
  );
}

// --- the commit ----------------------------------------------------------------

interface Change {
  /** Path to content; null deletes the file. */
  readonly files: Readonly<Record<string, string | null>>;
  readonly message: string;
}

/**
 * One commit on `gh-pages`. Two runs can end together: when the branch moved in between, the
 * update is refused (never forced), and it's built again on the new tip.
 */
async function commit(
  api: GithubApi,
  repo: string,
  settings: PagesSettings,
  log: string[],
  build: (head: string | undefined) => Promise<Change>,
): Promise<void> {
  const git = `/repos/${repo}/git`;
  const sleep = settings.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    const head = await branchTip(api, git);
    const change = await build(head);
    const parent =
      head === undefined ? undefined : (await api.request('GET', `${git}/commits/${head}`)).json;
    const base = (parent as { tree?: { sha?: string } } | undefined)?.tree?.sha;
    const tree = await sha(api, `${git}/trees`, {
      ...(base === undefined ? {} : { base_tree: base }),
      tree: Object.entries(change.files).map(([path, content]) => ({
        path,
        mode: '100644',
        type: 'blob',
        ...(content === null ? { sha: null } : { content }),
      })),
    });
    const made = await sha(api, `${git}/commits`, {
      message: change.message,
      tree,
      parents: head === undefined ? [] : [head],
    });
    try {
      if (head === undefined) {
        await api.request('POST', `${git}/refs`, { ref: `refs/heads/${PAGES_BRANCH}`, sha: made });
        log.push(`Made the branch ${PAGES_BRANCH}.`);
      } else {
        await api.request('PATCH', `${git}/refs/heads/${PAGES_BRANCH}`, {
          sha: made,
          force: false,
        });
      }
      log.push(`Wrote ${made.slice(0, 7)} to ${PAGES_BRANCH}.`);
      return;
    } catch (error) {
      const moved = statusOf(error) === 422 && (await branchTip(api, git)) !== head;
      if (!moved || attempt >= ATTEMPTS) throw error;
      log.push(`${PAGES_BRANCH} moved while this was being written: trying again.`);
      await sleep(attempt * 500);
    }
  }
}

async function branchTip(api: GithubApi, git: string): Promise<string | undefined> {
  try {
    const { json } = await api.request('GET', `${git}/ref/heads/${PAGES_BRANCH}`);
    const tip = (json as { object?: { sha?: string } } | null)?.object?.sha;
    if (tip === undefined) throw new Error(`GitHub gave no commit for ${PAGES_BRANCH}`);
    return tip;
  } catch (error) {
    if (statusOf(error) === 404) return undefined;
    throw error;
  }
}

async function sha(api: GithubApi, path: string, body: unknown): Promise<string> {
  const { json } = await api.request('POST', path, body);
  const made = (json as { sha?: string } | null)?.sha;
  if (made === undefined) throw new Error(`GitHub gave no sha for ${path}`);
  return made;
}

function statusOf(error: unknown): number | undefined {
  return (error as { status?: number } | null)?.status;
}
