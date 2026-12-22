/**
 * Reading the history back (spec §13 H2): the last merged PRs' pairrun
 * comments, whose data lines keep each timing result (H1), and the weekly
 * release check's tracking issue (J3c). One GraphQL query for the PRs, one
 * REST call for the issue. Anything that fails is a log line, never an error:
 * the history is a second signal, and the report goes on without it.
 */

import type { ComparisonAnalysis } from '@pairrun/analysis';
import {
  COMMENT_MARKER,
  historyRows,
  type HistorySignal,
  type MergedResult,
  type ReleaseCheck,
} from '@pairrun/report';

import { parseCommentData } from './dismissal-count.js';
import type { GithubApi } from './report-workflow.js';
import { findTrendIssue } from './trend.js';

/** Comments read per merged PR: pairrun's comes early (it's made on the first measurement). */
const COMMENTS_PER_PR = 50;

const QUERY = `query($owner: String!, $name: String!, $base: String!, $n: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, baseRefName: $base, first: $n, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number mergedAt comments(first: ${String(COMMENTS_PER_PR)}) { nodes { author { login } body } } }
    }
  }
}`;

export interface HistorySettings {
  readonly repo: string;
  readonly defaultBranch: string;
  /** `history` from pairrun.yml: merged PRs to read, 1 to 50. */
  readonly prs: number;
  readonly bot: string;
}

/** The bot's login as REST (`github-actions[bot]`) and GraphQL (`github-actions`) give it. */
function sameLogin(a: string, b: string): boolean {
  const bare = (login: string): string => login.replace(/\[bot\]$/, '').toLowerCase();
  return bare(a) === bare(b);
}

interface PrNode {
  readonly number?: unknown;
  readonly mergedAt?: unknown;
  readonly comments?: {
    readonly nodes?: readonly ({ author?: { login?: unknown } | null; body?: unknown } | null)[];
  };
}

/** The merged PRs' timing results, newest merged first. */
export async function mergedResults(
  api: GithubApi,
  settings: HistorySettings,
  log: string[],
): Promise<{
  readonly looked: number;
  readonly merged: MergedResult[];
  /** Every merged PR looked at, newest merged first, with a comment or not. */
  readonly numbers: readonly number[];
}> {
  const [owner, name] = settings.repo.split('/');
  const { json } = await api.request('POST', '/graphql', {
    query: QUERY,
    variables: { owner, name, base: settings.defaultBranch, n: settings.prs },
  });
  const response = json as {
    data?: { repository?: { pullRequests?: { nodes?: readonly (PrNode | null)[] } } | null };
    errors?: readonly { message?: unknown }[];
  };
  if (response.errors !== undefined && response.errors.length > 0) {
    log.push(`History: GitHub's GraphQL API said: ${String(response.errors[0]?.message)}.`);
  }
  const nodes = (response.data?.repository?.pullRequests?.nodes ?? []).filter(
    (n): n is PrNode => n !== null && typeof n.number === 'number',
  );
  const mergedAt = (n: PrNode): string => (typeof n.mergedAt === 'string' ? n.mergedAt : '');
  const sorted = [...nodes].sort((a, b) => mergedAt(b).localeCompare(mergedAt(a)));
  const merged: MergedResult[] = [];
  for (const node of sorted) {
    const comment = (node.comments?.nodes ?? []).find(
      (c) =>
        typeof c?.author?.login === 'string' &&
        sameLogin(c.author.login, settings.bot) &&
        typeof c.body === 'string' &&
        c.body.startsWith(COMMENT_MARKER),
    );
    const data = typeof comment?.body === 'string' ? parseCommentData(comment.body) : undefined;
    if (data?.timing !== undefined && data.timing.length > 0) {
      merged.push({ pr: node.number as number, timing: data.timing });
    }
  }
  return { looked: nodes.length, merged, numbers: sorted.map((n) => n.number as number) };
}

/** The tracking issue's latest result, from its body (J3c). */
export async function releaseCheck(
  api: GithubApi,
  repo: string,
  bot: string,
): Promise<ReleaseCheck | undefined> {
  const issue = await findTrendIssue(api, repo, bot);
  if (issue === undefined) return undefined;
  const compared = /^\*\*`([^`]+)` @ `[0-9a-f]+` vs `([^`]+)` @ `[0-9a-f]+`\*\*/m.exec(issue.body);
  if (compared === null) return undefined;
  const data = parseCommentData(issue.body);
  return {
    date: issue.updatedAt ?? '',
    head: compared[1] ?? '',
    base: compared[2] ?? '',
    outcome: data?.outcome ?? 'error',
    regressions: data?.problems.filter((p) => p.verdict === 'regression').length ?? 0,
    warnings: data?.problems.filter((p) => p.verdict === 'warning').length ?? 0,
    url: issue.url ?? `https://github.com/${repo}/issues/${String(issue.number)}`,
  };
}

/**
 * The history for this PR's comment (H2–H4), or undefined when there's nothing to show: no
 * timing results here, history off, or nothing read.
 */
export async function readHistory(
  api: GithubApi,
  analysis: ComparisonAnalysis,
  settings: HistorySettings,
  log: string[],
): Promise<HistorySignal | undefined> {
  if (settings.prs <= 0 || !analysis.results.some((r) => r.kind === 'timing')) return undefined;
  let looked = 0;
  let merged: MergedResult[] = [];
  try {
    ({ looked, merged } = await mergedResults(api, settings, log));
  } catch (error) {
    log.push(`History: couldn't read the merged PRs (${String(error)}).`);
  }
  let release: ReleaseCheck | undefined;
  try {
    release = await releaseCheck(api, settings.repo, settings.bot);
  } catch (error) {
    log.push(`History: couldn't read the release check's issue (${String(error)}).`);
  }
  const rows = historyRows(analysis, merged);
  log.push(
    `History: ${String(merged.length)} of ${String(looked)} merged PRs had results; ${String(rows.length)} flow/metric sums, ${String(rows.filter((r) => r.creep).length)} creep${release === undefined ? '' : '; a release check'}.`,
  );
  if (rows.length === 0 && release === undefined) return undefined;
  return {
    looked,
    withData: merged.length,
    rows,
    ...(release === undefined ? {} : { release }),
  };
}
