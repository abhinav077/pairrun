/**
 * Dismissing problems from PR comments (spec §13 G7a, G7b, G8): each problem's
 * short id, the `/pairrun` commands in a comment, and the analysis with the
 * dismissed problems taken out, so the comment, the headline and the status
 * all leave them out the same way.
 */

import { createHash } from 'node:crypto';

import type { ComparisonAnalysis, Outcome } from '@pairrun/analysis';

import { findingKey, problems, type Problem } from './problems.js';

/** At most this many commands are read from one comment (G8). */
export const MAX_COMMANDS_PER_COMMENT = 10;
/** A dismissal's reason is cut to this many characters (G7b). */
export const MAX_REASON_CHARS = 200;

/** `lcp-3fa2c1`: the problem's kind and the first 6 hex characters of its key's SHA-256 (G7a). */
export function problemId(problem: Pick<Problem, 'key' | 'kind'>): string {
  const hash = createHash('sha256').update(problem.key).digest('hex').slice(0, 6);
  return `${problem.kind}-${hash}`;
}

/** A problem that can be dismissed: every one but the PR's app failing (nothing was measured). */
export function dismissable(problem: Problem): boolean {
  return problem.key !== 'app';
}

// --- commands (G8) ---------------------------------------------------------------

export type Command =
  | { readonly name: 'dismiss'; readonly target: string; readonly reason?: string }
  | { readonly name: 'undismiss'; readonly target: string }
  | { readonly name: 'run-full' }
  | { readonly name: 'bisect' }
  | { readonly name: 'help' }
  | { readonly name: 'unknown'; readonly text: string };

/**
 * The `/pairrun` commands in a comment: lines that start with `/pairrun` once trimmed,
 * outside fenced code blocks and `>` quotes (a quoted command is someone else's), at most 10.
 */
export function parseCommands(body: string): Command[] {
  const commands: Command[] = [];
  let fence: string | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    const opens = /^(`{3,}|~{3,})/.exec(line);
    if (opens !== null) {
      const mark = opens[1] ?? '';
      if (fence === undefined) fence = mark;
      else if (mark.startsWith(fence.charAt(0)) && mark.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined || line.startsWith('>')) continue;
    const match = /^\/pairrun(?:\s+(.*))?$/i.exec(line);
    if (match === null) continue;
    commands.push(parseCommand((match[1] ?? '').trim()));
    if (commands.length >= MAX_COMMANDS_PER_COMMENT) break;
  }
  return commands;
}

function parseCommand(rest: string): Command {
  const words = rest.split(/\s+/).filter((w) => w !== '');
  const verb = (words[0] ?? '').toLowerCase();
  const target = (words[1] ?? '').toLowerCase();
  const validTarget = /^[a-z0-9][a-z0-9-]{0,63}$/.test(target);
  if (verb === 'dismiss' && validTarget) {
    const reason = rest
      .replace(/^\S+\s+\S+\s*/, '')
      .replace(/^[-—–:]\s*/, '')
      .trim();
    return reason === ''
      ? { name: 'dismiss', target }
      : { name: 'dismiss', target, reason: cutReason(reason) };
  }
  if (verb === 'undismiss' && validTarget && words.length === 2) {
    return { name: 'undismiss', target };
  }
  if (verb === 'run' && target === 'full' && words.length === 2) return { name: 'run-full' };
  if (verb === 'bisect' && words.length === 1) return { name: 'bisect' };
  if (verb === 'help' && words.length === 1) return { name: 'help' };
  return { name: 'unknown', text: rest.slice(0, 100) };
}

function cutReason(reason: string): string {
  const chars = Array.from(new Intl.Segmenter().segment(reason), (s) => s.segment);
  return chars.length > MAX_REASON_CHARS
    ? `${chars.slice(0, MAX_REASON_CHARS - 1).join('')}…`
    : reason;
}

/** The help text, for `/pairrun help` and unknown commands. */
export function commandHelp(permission: string): string {
  return [
    "pairrun's commands (one per line, for people with " + permission + ' access or more):',
    '',
    "- `/pairrun dismiss <id> <why>`: dismiss one problem; the id is in the last column of pairrun's table. A kind dismisses all of that kind (`/pairrun dismiss lcp`), and `all` all of them.",
    '- `/pairrun undismiss <id>`: undo a dismissal.',
    '- `/pairrun run full`: measure again, every flow, in full mode (it adds the label `pairrun: full`, which later pushes keep until it is removed).',
    '- `/pairrun bisect`: find the commit of this PR that introduced each ⛔, by measuring a few of them.',
    '- `/pairrun help`: this list.',
  ].join('\n');
}

// --- dismissals (G7b) ----------------------------------------------------------------

/** A dismiss or undismiss command from someone allowed to give it, in comment order. */
export interface DismissCommand {
  readonly action: 'dismiss' | 'undismiss';
  readonly target: string;
  /** The commenter's login, without `@`. */
  readonly by: string;
  readonly reason?: string;
}

/** A problem that was dismissed, as the comment and the data line show it. */
export interface Dismissal {
  readonly id: string;
  readonly kind: string;
  readonly verdict: Problem['verdict'];
  readonly text: string;
  readonly by: string;
  readonly reason?: string;
}

/** Whether a target names a problem: its id, its kind, or `all`. */
export function targets(target: string, problem: Pick<Problem, 'key' | 'kind'>): boolean {
  const t = target.toLowerCase();
  return t === 'all' || t === problem.kind.toLowerCase() || t === problemId(problem);
}

/**
 * The analysis without its dismissed problems, and what was dismissed. Per problem, the last
 * command whose target names it decides. With no regression left, the outcome becomes
 * `inconclusive` if a blocking metric, a flow or a measurement is still undecided, else `pass`.
 */
export function applyDismissals(
  analysis: ComparisonAnalysis,
  commands: readonly DismissCommand[],
): { readonly analysis: ComparisonAnalysis; readonly dismissed: readonly Dismissal[] } {
  if (commands.length === 0) return { analysis, dismissed: [] };
  const dismissed: Dismissal[] = [];
  const keys = new Set<string>();
  for (const problem of problems(analysis)) {
    if (!dismissable(problem) || keys.has(problem.key)) continue;
    let last: DismissCommand | undefined;
    for (const command of commands) if (targets(command.target, problem)) last = command;
    if (last?.action !== 'dismiss') continue;
    keys.add(problem.key);
    dismissed.push({
      id: problemId(problem),
      kind: problem.kind,
      verdict: problem.verdict,
      text: problem.text,
      by: last.by,
      ...(last.reason === undefined ? {} : { reason: last.reason }),
    });
  }
  if (dismissed.length === 0) return { analysis, dismissed };

  const results = analysis.results.filter(
    (r) =>
      r.kind !== 'timing' ||
      (r.verdict !== 'regression' && r.verdict !== 'warning') ||
      !keys.has(`timing|${r.flow}|${r.metric}`),
  );
  const findings = analysis.findings.filter(
    (f) => f.verdict === 'info' || !keys.has(findingKey(f)),
  );
  const flowIssues = analysis.flowIssues.filter(
    (i) => i.kind !== 'failed-in-pr' || !keys.has(`failed|${i.flow}`),
  );
  const memoryGone =
    analysis.memory?.verdict === 'warning' && keys.has(`memory|${analysis.memory.flow}`);
  const serverMemoryGone =
    analysis.serverMemory?.verdict === 'warning' &&
    keys.has(`server-memory|${analysis.serverMemory.flow}`);
  const { memory, serverMemory, load, ...rest } = analysis;
  // §13 D5: the load numbers stay; a dismissed warning is no longer a problem.
  const loadGone = (['load-latency', 'load-errors'] as const).filter((key) => keys.has(key));
  const kept: ComparisonAnalysis = {
    ...rest,
    ...(memory === undefined || memoryGone ? {} : { memory }),
    ...(serverMemory === undefined || serverMemoryGone ? {} : { serverMemory }),
    ...(load === undefined
      ? {}
      : { load: loadGone.length === 0 ? load : { ...load, dismissed: loadGone } }),
    results,
    findings,
    flowIssues,
  };
  const outcome = outcomeAfter(kept, analysis.outcome);
  return { analysis: { ...kept, outcome }, dismissed };
}

/** The outcome once dismissed problems are out (G7b): a regression only while one is left. */
function outcomeAfter(analysis: ComparisonAnalysis, before: Outcome): Outcome {
  if (before !== 'regression') return before;
  if (analysis.appFailure !== undefined) return 'regression';
  if (problems(analysis).some((p) => p.verdict === 'regression')) return 'regression';
  if (analysis.mode === 'quick') return 'pass';
  const undecided =
    analysis.skipped.length > 0 ||
    analysis.flowIssues.some((i) => i.verdict === 'inconclusive') ||
    analysis.results.some(
      (r) =>
        r.kind === 'timing' &&
        r.blocking &&
        r.verdict !== 'pass' &&
        r.verdict !== 'improvement' &&
        r.verdict !== 'regression',
    );
  return undecided ? 'inconclusive' : 'pass';
}
