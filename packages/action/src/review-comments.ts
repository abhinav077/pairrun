/**
 * Review comments on the changed lines (spec §13 G9): the report workflow puts
 * one comment on each line of the PR's diff that a regression or warning names
 * as its likely cause, never twice, and marks its older ones when their problem
 * is gone or dismissed.
 */

import { createHash } from 'node:crypto';

import { CAUSE_LABELS, type Cause, type ComparisonAnalysis } from '@pairrun/analysis';
import { escape, problemId, problems, type Dismissal } from '@pairrun/report';

import { isLogin } from './login.js';

/** At most this many lines get a comment per result, regressions first (as G12's notes). */
export const MAX_LINE_COMMENTS = 10;
const LINE_MARKER = '<!-- pairrun-line ';
const STATUS_MARKER = '\n\n<!-- pairrun-status -->\n';

/** A file of the PR, as `GET /pulls/{n}/files` lists it. */
export interface PrFile {
  readonly filename: string;
  readonly previous_filename?: string;
  /** The unified diff; missing for binary and very large files. */
  readonly patch?: string;
}

/** The PR's lines a review comment can sit on: added and context lines of a file's patch. */
export function diffLines(patch: string): Set<number> {
  const lines = new Set<number>();
  let right = 0;
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk !== null) {
      right = Number(hunk[1]);
      continue;
    }
    if (right === 0) continue;
    if (line.startsWith('+') || line.startsWith(' ')) {
      lines.add(right);
      right += 1;
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    } else if (!line.startsWith('-')) {
      // An empty context line can lose its leading space.
      lines.add(right);
      right += 1;
    }
  }
  return lines;
}

export interface LineComment {
  readonly path: string;
  readonly line: number;
  /** 16 hex of SHA-256 over the file, the line and the problems' ids: posted once. */
  readonly key: string;
  readonly ids: readonly string[];
  readonly level: 'regression' | 'warning';
  readonly body: string;
}

/** The comments this result wants, most important first, at most 10 lines. */
export function lineComments(
  analysis: ComparisonAnalysis,
  files: readonly PrFile[],
): LineComment[] {
  const lines = new Map<string, Set<number>>();
  for (const file of files) {
    if (file.patch !== undefined) lines.set(file.filename, diffLines(file.patch));
  }
  const groups = new Map<
    string,
    { cause: Cause; level: LineComment['level']; items: { id: string; text: string }[] }
  >();
  for (const problem of problems(analysis)) {
    const cause = problem.cause;
    if (cause === undefined || problem.key === 'app') continue;
    if (!(lines.get(cause.file)?.has(cause.line) ?? false)) continue;
    const where = `${cause.file}\0${String(cause.line)}`;
    const group = groups.get(where) ?? { cause, level: problem.verdict, items: [] };
    const id = problemId(problem);
    if (!group.items.some((item) => item.id === id)) group.items.push({ id, text: problem.text });
    groups.set(where, group);
  }
  const ordered = [...groups.values()].sort(
    (a, b) => (a.level === 'regression' ? 0 : 1) - (b.level === 'regression' ? 0 : 1),
  );
  return ordered.slice(0, MAX_LINE_COMMENTS).map(({ cause, level, items }) => {
    const ids = items.map((i) => i.id).sort();
    const key = createHash('sha256')
      .update(JSON.stringify([cause.file, cause.line, ids]))
      .digest('hex')
      .slice(0, 16);
    const icon = (text: string): string => `${level === 'regression' ? '⛔' : '⚠️'} ${text}`;
    const body = [
      `${LINE_MARKER}${key} ${ids.join(',')} -->`,
      `**pairrun** · ${cause.label === 'likely' ? 'likely cause' : `cause (${CAUSE_LABELS[cause.label]})`}`,
      '',
      ...items.map((i) => `- ${icon(escape(i.text))} · \`${i.id}\``),
      '',
      "pairrun's comment on this PR has the numbers. Not a real problem? Comment `/pairrun dismiss <id> <why>` on the PR.",
    ].join('\n');
    return { path: cause.file, line: cause.line, key, ids, level, body };
  });
}

/** pairrun's earlier line comment: its key and ids from the hidden marker. */
interface Posted {
  readonly id: number;
  readonly key: string;
  readonly ids: readonly string[];
  readonly body: string;
}

export interface ReviewApi {
  request(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<{ json: unknown }>;
}

export interface SyncResult {
  readonly posted: number;
  readonly updated: number;
  readonly log: readonly string[];
}

/**
 * Posts the comments not posted before as one review on `sha`, and keeps each older one's
 * last line right: none while its key is current, else "Dismissed by @x." or "No longer found".
 */
export async function syncReviewComments(
  api: ReviewApi,
  options: {
    readonly repo: string;
    readonly pr: number;
    readonly sha: string;
    readonly bot: string;
    readonly wanted: readonly LineComment[];
    readonly dismissed: readonly Dismissal[];
  },
): Promise<SyncResult> {
  const { repo, pr, sha, bot, wanted, dismissed } = options;
  const log: string[] = [];
  const posted = await listPosted(api, repo, pr, bot);
  const known = new Set(posted.map((p) => p.key));
  const current = new Set(wanted.map((w) => w.key));
  const fresh = wanted.filter((w) => !known.has(w.key));
  let updated = 0;
  for (const old of posted) {
    const status = current.has(old.key) ? undefined : statusFor(old, dismissed, sha);
    const base = old.body.split(STATUS_MARKER)[0] ?? old.body;
    const body = status === undefined ? base : `${base}${STATUS_MARKER}${status}`;
    if (body === old.body) continue;
    await api.request('PATCH', `/repos/${repo}/pulls/comments/${String(old.id)}`, { body });
    updated += 1;
  }
  if (fresh.length === 0) return { posted: 0, updated, log };
  try {
    await api.request('POST', `/repos/${repo}/pulls/${String(pr)}/reviews`, {
      commit_id: sha,
      event: 'COMMENT',
      body: `pairrun · notes on ${fresh.length === 1 ? 'the changed line' : `${String(fresh.length)} changed lines`} that likely caused a regression or warning.`,
      comments: fresh.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body })),
    });
  } catch (error) {
    // A line GitHub won't comment on (the diff moved) refuses the whole review: say so, go on.
    log.push(`Review comments not posted: ${String(error).replace(/[\r\n]+/g, ' ')}`);
    return { posted: 0, updated, log };
  }
  return { posted: fresh.length, updated, log };
}

function statusFor(old: Posted, dismissed: readonly Dismissal[], sha: string): string {
  const by = old.ids.map((id) => dismissed.find((d) => d.id === id)?.by);
  const known = by.filter((login): login is string => login !== undefined);
  if (known.length > 0 && known.length === by.length) {
    const logins = [...new Set(known)].map((l) => `@${l}`).join(', ');
    return `*Dismissed by ${logins}.*`;
  }
  return `*No longer found as of \`${sha.slice(0, 7)}\`.*`;
}

async function listPosted(
  api: ReviewApi,
  repo: string,
  pr: number,
  bot: string,
): Promise<Posted[]> {
  const found: Posted[] = [];
  for (let page = 1; page <= 30; page++) {
    const { json } = await api.request(
      'GET',
      `/repos/${repo}/pulls/${String(pr)}/comments?per_page=100&page=${String(page)}`,
    );
    const list = Array.isArray(json)
      ? (json as { id: number; body?: string; user?: { login?: string } | null }[])
      : [];
    for (const c of list) {
      const body = c.body ?? '';
      // Anyone can write the marker; only pairrun's own comments count.
      if (!isLogin(c.user, bot) || !body.startsWith(LINE_MARKER)) continue;
      const m = /^<!-- pairrun-line ([0-9a-f]{16}) ([a-z0-9,-]*) -->/.exec(body);
      if (m === null) continue;
      found.push({ id: c.id, key: m[1] ?? '', ids: (m[2] ?? '').split(',').filter(Boolean), body });
    }
    if (list.length < 100) break;
  }
  return found;
}
