/**
 * The calibration workflow's last step (spec G16): commits the new
 * `pairrun.yml` and badge on top of the measured commit, on the branch
 * `pairrun/calibration`, and opens (or updates) the PR. It uses GitHub's Git
 * data API, so the checkout keeps no push credentials, and it never runs the
 * app's code.
 *
 * PRs opened with GITHUB_TOKEN start no workflows, so pairrun's measure and
 * report never run on this one: the step sets the `pairrun` status itself, or
 * a required `pairrun` check would wait forever.
 */

import type { GithubApi } from './report-workflow.js';

export const CALIBRATION_BRANCH = 'pairrun/calibration';

export interface CalibrationPrOptions {
  /** owner/name. */
  readonly repo: string;
  /** The commit the A/A comparisons measured: the new commit's parent. */
  readonly sha: string;
  /** The PR's target: the repository's default branch. */
  readonly baseBranch: string;
  readonly branch?: string;
  /** The files to commit, repository-relative paths. */
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly title: string;
  readonly body: string;
  readonly serverUrl: string;
  readonly runUrl?: string;
}

export interface CalibrationPrOutcome {
  /**
   * `opened` / `updated`: the PR is there. `branch-only`: the branch was pushed but Actions may
   * not open PRs here. `unchanged`: the files already say this.
   */
  readonly kind: 'opened' | 'updated' | 'branch-only' | 'unchanged';
  readonly pr?: number;
  readonly url?: string;
  readonly commit?: string;
  readonly log: readonly string[];
}

/** G16: commit, push the branch, open or update the PR, and set its status. */
export async function openCalibrationPr(
  api: GithubApi,
  options: CalibrationPrOptions,
): Promise<CalibrationPrOutcome> {
  const { repo, sha } = options;
  const branch = options.branch ?? CALIBRATION_BRANCH;
  const log: string[] = [];

  const changed: CalibrationPrOptions['files'][number][] = [];
  for (const file of options.files) {
    if ((await api.file(file.path, sha)) !== file.content) changed.push(file);
  }
  if (changed.length === 0) {
    log.push(`The files on ${sha.slice(0, 7)} already hold this calibration: nothing to commit.`);
    return { kind: 'unchanged', log };
  }

  // One commit on top of the measured commit, with the changed files.
  const parent = object((await api.request('GET', `/repos/${repo}/git/commits/${sha}`)).json);
  const baseTree = text(object(parent['tree'])['sha']);
  const tree = object(
    (
      await api.request('POST', `/repos/${repo}/git/trees`, {
        base_tree: baseTree,
        tree: changed.map((file) => ({
          path: file.path,
          mode: '100644',
          type: 'blob',
          content: file.content,
        })),
      })
    ).json,
  );
  const commit = object(
    (
      await api.request('POST', `/repos/${repo}/git/commits`, {
        message: `${options.title}\n\nWritten by pairrun's calibration workflow${options.runUrl === undefined ? '' : `: ${options.runUrl}`}.`,
        tree: text(tree['sha']),
        parents: [sha],
      })
    ).json,
  );
  const commitSha = text(commit['sha']);
  log.push(`Committed ${changed.map((f) => f.path).join(' and ')} as ${commitSha.slice(0, 7)}.`);

  // The branch: moved to the new commit (a calibration PR always holds one commit), or made.
  const ref = `heads/${branch}`;
  if (await exists(api, `/repos/${repo}/git/ref/${ref}`)) {
    await api.request('PATCH', `/repos/${repo}/git/refs/${ref}`, { sha: commitSha, force: true });
  } else {
    await api.request('POST', `/repos/${repo}/git/refs`, { ref: `refs/${ref}`, sha: commitSha });
  }
  log.push(`Branch ${branch} now points at it.`);

  // Required checks: nothing else will set `pairrun` on this commit.
  await api.request('POST', `/repos/${repo}/statuses/${commitSha}`, {
    state: 'success',
    context: 'pairrun',
    description: 'Calibration PR: only noise:, calibration: and the badge changed',
    ...(options.runUrl === undefined ? {} : { target_url: options.runUrl }),
  });

  const owner = repo.split('/')[0] ?? '';
  const open = await api.request(
    'GET',
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`,
  );
  const existing = Array.isArray(open.json) ? (open.json[0] as unknown) : undefined;
  if (existing !== undefined) {
    const pr = object(existing);
    const number = Number(pr['number']);
    await api.request('PATCH', `/repos/${repo}/pulls/${String(number)}`, {
      title: options.title,
      body: options.body,
    });
    log.push(`Updated PR #${String(number)}.`);
    return { kind: 'updated', pr: number, url: text(pr['html_url']), commit: commitSha, log };
  }
  try {
    const created = object(
      (
        await api.request('POST', `/repos/${repo}/pulls`, {
          title: options.title,
          head: branch,
          base: options.baseBranch,
          body: options.body,
        })
      ).json,
    );
    const number = Number(created['number']);
    log.push(`Opened PR #${String(number)}.`);
    return { kind: 'opened', pr: number, url: text(created['html_url']), commit: commitSha, log };
  } catch (error) {
    if (!notAllowedToOpenPrs(error)) throw error;
    const url = `${options.serverUrl}/${repo}/compare/${encodeURIComponent(options.baseBranch)}...${encodeURIComponent(branch)}?expand=1`;
    log.push(
      `GitHub Actions may not open pull requests in this repository (Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests"). The branch ${branch} is pushed: open the PR at ${url}`,
    );
    return { kind: 'branch-only', url, commit: commitSha, log };
  }
}

/** GitHub's 403 when the repository doesn't let Actions open PRs. */
function notAllowedToOpenPrs(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { status?: number }).status === 403 &&
    /not permitted to create or approve pull requests/i.test(error.message)
  );
}

async function exists(api: GithubApi, path: string): Promise<boolean> {
  try {
    await api.request('GET', path);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error("GitHub's answer wasn't an object");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new Error("GitHub's answer lacked a field");
  return value;
}
