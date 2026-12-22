/**
 * Bisection in the comment (spec §13 F7b, F7g): the problems to search for, the line that names
 * the commit, and the folded table of steps. Commit messages are the PR author's text, so
 * everything shown here is escaped.
 */

import type {
  BisectAnswer,
  Bisection,
  BisectStep,
  BisectTarget,
  ComparisonAnalysis,
  NothingToBisect,
  TimingResult,
} from '@pairrun/analysis';
import { logShiftToPercent } from '@pairrun/stats';

import { problemId } from './dismiss.js';
import { escape, escapeCode } from './escape.js';
import { findingKey, problems } from './problems.js';

/** A commit message is cut to this many characters. */
const MAX_SUBJECT_CHARS = 100;
/** A problem's name in a line, and how many share a line before "and 2 more". */
const MAX_NAME_CHARS = 120;
const MAX_NAMES = 3;

/** The ⛔ problems of a result, as a bisection searches for them (F7b). None when its app failed. */
export function bisectTargets(analysis: ComparisonAnalysis): BisectTarget[] {
  if (analysis.appFailure !== undefined) return [];
  return problems(analysis).flatMap((problem): BisectTarget[] => {
    if (problem.verdict !== 'regression') return [];
    const base = { key: problem.key, id: problemId(problem) };
    const timing = analysis.results.find(
      (r): r is TimingResult =>
        r.kind === 'timing' && `timing|${r.flow}|${r.metric}` === problem.key,
    );
    if (timing !== undefined) {
      return [
        {
          ...base,
          name: `${timing.metric} in "${timing.flow}"`,
          flow: timing.flow,
          timing: {
            metric: timing.metric,
            scale: timing.scale,
            base: timing.base,
            shift: timing.shift,
          },
        },
      ];
    }
    const finding = analysis.findings.find((f) => findingKey(f) === problem.key);
    if (finding === undefined) return [];
    return [{ ...base, name: problem.text, flow: finding.flow, finding: finding.type }];
  });
}

const NOTHING_WORDS: Record<NothingToBisect, string> = {
  'no-regression': 'this result has no ⛔ to look for',
  'app-failed': "the PR's app failed, so there was nothing to measure",
  'one-commit': 'the PR has only one commit',
  setup: 'this PR sets pairrun up, so there is no earlier setup to compare its commits with',
  'too-many-commits': 'the PR has more than 500 commits',
};

/** Why there was nothing to search, for the comment, the terminal and `/pairrun bisect`. */
export function nothingToBisect(why: NothingToBisect): string {
  return NOTHING_WORDS[why];
}

/** The comment's lines for a bisection: one per answer, answers with the same commit together. */
export function bisectLines(
  bisection: Bisection,
  /** The ids of problems dismissed since: not worth a line any more. */
  dismissed: ReadonlySet<string> = new Set(),
): string[] {
  if (bisection.nothing !== undefined) {
    return [`🔎 Not bisected: ${NOTHING_WORDS[bisection.nothing]}.`];
  }
  const groups = new Map<string, BisectAnswer[]>();
  for (const answer of bisection.answers) {
    if (dismissed.has(answer.id)) continue;
    const text = answerText(answer, bisection);
    groups.set(text, [...(groups.get(text) ?? []), answer]);
  }
  return [...groups].map(([text, answers]) => `🔎 **${namesOf(answers)}** ${text}`);
}

function namesOf(answers: readonly BisectAnswer[]): string {
  const names = answers.slice(0, MAX_NAMES).map((a) => escape(cut(a.name, MAX_NAME_CHARS)));
  const more = answers.length - names.length;
  return `${names.join('; ')}${more > 0 ? `; and ${String(more)} more` : ''}`;
}

function answerText(answer: BisectAnswer, bisection: Bisection): string {
  const total = bisection.commits;
  if (answer.parts !== undefined) {
    const { index, sha, shift } = answer.parts;
    return `could not be pinned to one commit: ${share(answer, shift)} was there by ${commitRef(sha)} (commit ${String(index)} of ${String(total)}). Either the rest came later, or the machine that searched shows less of the slowdown and that commit is the one.`;
  }
  if (answer.range !== undefined) {
    const { from, to, why } = answer.range;
    const where =
      from + 1 === to
        ? `in commit ${String(to)} of ${String(total)}`
        : from === 0
          ? `in the first ${String(to)} of ${String(total)} commits`
          : `after commit ${String(from)} and up to commit ${String(to)} of ${String(total)}`;
    const because =
      why === 'noise'
        ? 'too noisy to say which one'
        : bisection.stopped === 'time'
          ? 'the time budget ended the search there'
          : bisection.stopped === 'error'
            ? 'an error ended the search there (the run log says which)'
            : 'too many commits could not be measured';
    return `was introduced ${where}: ${because}.`;
  }
  const { found } = answer;
  if (found === undefined) return 'could not be traced to a commit.';
  const merge = found.merge === true ? ', a merge commit' : '';
  let text = `introduced in ${commitRef(found.sha)} (commit ${String(found.index)} of ${String(total)}${merge}): *${escape(cut(found.subject, MAX_SUBJECT_CHARS)).trim() || 'no message'}*`;
  const [only, ...rest] = answer.others ?? [];
  if (only !== undefined && rest.length === 0) {
    text += `, or in ${commitRef(only.sha)} just before it, which couldn't be measured (${SKIP_WORDS[only.why]})`;
  } else if (answer.others !== undefined && answer.others.length > 0) {
    const shown = answer.others
      .slice(-5)
      .map((o) => `${commitRef(o.sha)} (${SKIP_WORDS[o.why]})`)
      .join(', ');
    const more = answer.others.length - 5;
    text += `, or in one of these just before it, which couldn't be measured: ${shown}${more > 0 ? ` and ${String(more)} more` : ''}`;
  }
  text += '.';
  if (answer.before !== undefined) {
    text += ` Earlier commits had already added ${share(answer, answer.before)}.`;
  }
  if (answer.after !== undefined) {
    text += ` Later commits added the rest: ${share(answer, answer.after, true)}.`;
  }
  return text;
}

const SKIP_WORDS = {
  merge: 'merge commit',
  build: "didn't build",
  start: "didn't start",
  seed: "couldn't be seeded",
  login: "couldn't log in",
  run: "its flow didn't run",
  unclear: 'too noisy to tell',
} as const;

function commitRef(sha: string): string {
  return `\`${escapeCode(sha.slice(0, 7))}\``;
}

/** `about +90 of +310 ms`; at the end of the slowdown (`last`), what that part added in ms. */
function share(answer: BisectAnswer, shift: number, last = false): string {
  const timing = answer.timing;
  if (timing === undefined) return 'part of it';
  if (timing.scale === 'diff') return `about ${signed(shift, 3)} of ${signed(timing.shift, 3)}`;
  const at = (value: number): number => timing.base * (Math.exp(value) - 1);
  const part = last ? at(timing.shift) - at(timing.shift - shift) : at(shift);
  return `about ${signed(part, 0)} of ${signed(at(timing.shift), 0)} ms`;
}

function signed(value: number, digits: number): string {
  const text = Math.abs(value).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${value < 0 ? '−' : '+'}${text}`;
}

const VERDICT_WORDS = {
  good: 'not there yet',
  bad: 'there',
  partial: 'partly there',
  unclear: 'unclear',
  skipped: "didn't run",
} as const;

/** The folded table of the commits measured (F7g). Empty when none was. */
export function bisectDetails(bisection: Bisection): string[] {
  if (bisection.steps.length === 0) return [];
  const names = new Map(bisection.answers.map((a) => [a.key, a]));
  const row = (step: BisectStep): string => {
    const result =
      step.skipped !== undefined
        ? `skipped: ${SKIP_WORDS[step.skipped]}`
        : step.results
            .map((r) => {
              const answer = names.get(r.key);
              const shift = r.shift === undefined ? '' : ` (${change(answer, r.shift)})`;
              return `${escape(cut(answer?.name ?? r.key, 60))}: ${VERDICT_WORDS[r.verdict]}${shift}`;
            })
            .join('<br>');
    return `| ${String(step.index)} | ${commitRef(step.sha)} ${escape(cut(step.subject, 60))} | ${step.pairs === undefined ? '' : String(step.pairs)} | ${result} |`;
  };
  const minutes = Math.max(1, Math.round(bisection.durationMs / 60_000));
  return [
    `<details><summary>How the commit was found (${plural(bisection.steps.length, 'step')}, ${plural(minutes, 'minute')})</summary>`,
    '',
    'Each step compared one commit with the merge base, on the flows that regressed, with the flows of the newest commit. A slowdown counts as there when at least half of it is.',
    '',
    '| Commit | | Pairs | Result |',
    '|---|---|---|---|',
    ...bisection.steps.map(row),
    '</details>',
  ];
}

function change(answer: BisectAnswer | undefined, shift: number): string {
  if (answer?.timing?.scale === 'diff') return signed(shift, 3);
  return `${signed(logShiftToPercent(shift), 0)}%`;
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}
