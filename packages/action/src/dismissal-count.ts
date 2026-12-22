/**
 * Counting dismissals (spec §13 G7c): pairrun's comment on each PR ends with a
 * hidden data line listing the problems it showed and those dismissed. Read
 * over a repository's recent PRs, it says how often each kind of problem was
 * dismissed: a kind people keep dismissing is worth a look.
 */

import { COMMENT_MARKER, DATA_MARKER, type TimingEntry } from '@pairrun/report';

import { isLogin } from './login.js';
import { ACTIONS_BOT, type GithubApi } from './report-workflow.js';

interface DataProblem {
  readonly id: string;
  readonly kind: string;
  readonly verdict: string;
}

/** The data line of one pairrun comment. */
export interface CommentData {
  readonly sha?: string;
  readonly outcome?: string;
  /** Each timing result's change and interval (§13 H1); missing in comments before M23. */
  readonly timing?: readonly TimingEntry[];
  readonly problems: readonly DataProblem[];
  readonly dismissed: readonly (DataProblem & { readonly by: string })[];
}

/** The data line in pairrun's comment, or undefined when there's none or it doesn't read. */
export function parseCommentData(body: string): CommentData | undefined {
  const line = body.split('\n').find((l) => l.startsWith(DATA_MARKER));
  if (!line?.endsWith(' -->')) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(line.slice(DATA_MARKER.length, -' -->'.length));
  } catch {
    return undefined;
  }
  const d = data as Partial<CommentData> & { v?: unknown };
  if (d.v !== 1 || !Array.isArray(d.problems) || !Array.isArray(d.dismissed)) return undefined;
  const problem = (p: unknown): p is DataProblem => {
    const x = p as Partial<DataProblem> | null;
    return typeof x?.id === 'string' && typeof x.kind === 'string' && typeof x.verdict === 'string';
  };
  const entry = (t: unknown): t is TimingEntry => {
    const x = t as Partial<TimingEntry> | null;
    return (
      typeof x?.f === 'string' &&
      typeof x.m === 'string' &&
      [x.s, x.lo, x.hi].every((n) => typeof n === 'number' && Number.isFinite(n))
    );
  };
  return {
    ...(typeof d.sha === 'string' ? { sha: d.sha } : {}),
    ...(typeof d.outcome === 'string' ? { outcome: d.outcome } : {}),
    ...(Array.isArray(d.timing) ? { timing: (d.timing as unknown[]).filter(entry) } : {}),
    problems: d.problems.filter(problem),
    dismissed: d.dismissed.filter(
      (p): p is DataProblem & { by: string } =>
        problem(p) && typeof (p as { by?: unknown }).by === 'string',
    ),
  };
}

export interface KindCount {
  readonly kind: string;
  /** Problems of this kind pairrun's comments showed or dismissed. */
  readonly shown: number;
  readonly dismissed: number;
}

export interface DismissalCount {
  /** PRs looked at, and those with a pairrun comment that has a data line. */
  readonly prs: number;
  readonly withData: number;
  readonly kinds: readonly KindCount[];
  /** Who dismissed how many. */
  readonly by: readonly { readonly login: string; readonly dismissed: number }[];
}

/** Counts over the repository's last `prs` PRs, newest updated first, open and closed. */
export async function countDismissals(
  api: GithubApi,
  options: { readonly repo: string; readonly prs: number; readonly bot?: string },
): Promise<DismissalCount> {
  const { repo } = options;
  const bot = options.bot ?? ACTIONS_BOT;
  const numbers: number[] = [];
  for (let page = 1; numbers.length < options.prs && page <= 30; page++) {
    const { json } = await api.request(
      'GET',
      `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${String(page)}`,
    );
    const list = Array.isArray(json) ? (json as { number?: unknown }[]) : [];
    for (const pr of list) if (typeof pr.number === 'number') numbers.push(pr.number);
    if (list.length < 100) break;
  }
  const kinds = new Map<string, { shown: number; dismissed: number }>();
  const by = new Map<string, number>();
  let withData = 0;
  const looked = numbers.slice(0, options.prs);
  for (const pr of looked) {
    const data = await pairrunData(api, repo, pr, bot);
    if (data === undefined) continue;
    withData += 1;
    for (const p of data.problems) {
      const k = kinds.get(p.kind) ?? { shown: 0, dismissed: 0 };
      kinds.set(p.kind, { ...k, shown: k.shown + 1 });
    }
    for (const p of data.dismissed) {
      const k = kinds.get(p.kind) ?? { shown: 0, dismissed: 0 };
      kinds.set(p.kind, { shown: k.shown + 1, dismissed: k.dismissed + 1 });
      by.set(p.by, (by.get(p.by) ?? 0) + 1);
    }
  }
  return {
    prs: looked.length,
    withData,
    kinds: [...kinds.entries()]
      .map(([kind, k]) => ({ kind, ...k }))
      .sort(
        (a, b) => b.dismissed - a.dismissed || b.shown - a.shown || a.kind.localeCompare(b.kind),
      ),
    by: [...by.entries()]
      .map(([login, dismissed]) => ({ login, dismissed }))
      .sort((a, b) => b.dismissed - a.dismissed || a.login.localeCompare(b.login)),
  };
}

async function pairrunData(
  api: GithubApi,
  repo: string,
  pr: number,
  bot: string,
): Promise<CommentData | undefined> {
  for (let page = 1; page <= 30; page++) {
    const { json } = await api.request(
      'GET',
      `/repos/${repo}/issues/${String(pr)}/comments?per_page=100&page=${String(page)}`,
    );
    const list = Array.isArray(json)
      ? (json as { body?: string; user?: { login?: string } | null }[])
      : [];
    for (const c of list) {
      if (isLogin(c.user, bot) && (c.body ?? '').startsWith(COMMENT_MARKER)) {
        return parseCommentData(c.body ?? '');
      }
    }
    if (list.length < 100) break;
  }
  return undefined;
}

/** The count as a plain table for the terminal. */
export function formatDismissalCount(count: DismissalCount, repo: string): string {
  const lines = [
    `pairrun dismissals in ${repo}: ${String(count.withData)} of the last ${String(count.prs)} PRs have a pairrun comment with its data line.`,
  ];
  if (count.kinds.length === 0) {
    lines.push('', 'No problems shown on those PRs.');
    return `${lines.join('\n')}\n`;
  }
  const rows = count.kinds.map((k) => [
    k.kind,
    String(k.shown),
    String(k.dismissed),
    `${String(Math.round((100 * k.dismissed) / Math.max(1, k.shown)))}%`,
  ]);
  const head = ['Kind', 'Shown', 'Dismissed', 'Share'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0)))
      .join('  ');
  lines.push('', line(head), ...rows.map(line));
  const total = count.kinds.reduce((n, k) => n + k.shown, 0);
  const dismissed = count.kinds.reduce((n, k) => n + k.dismissed, 0);
  lines.push(
    '',
    `In all: ${String(dismissed)} of ${String(total)} problems dismissed (${String(Math.round((100 * dismissed) / Math.max(1, total)))}%).`,
  );
  if (count.by.length > 0) {
    lines.push(`By: ${count.by.map((b) => `@${b.login} ${String(b.dismissed)}`).join(', ')}.`);
  }
  return `${lines.join('\n')}\n`;
}
