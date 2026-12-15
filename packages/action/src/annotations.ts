/**
 * Line notes on the PR's changed lines (spec G12): one GitHub annotation per
 * changed line that caused a problem, written as a workflow command
 * (`::error file=…,line=…,title=…::message`) on the step's output. Needs no
 * write token, so it works on fork and Dependabot PRs too.
 */

import {
  CAUSE_LABELS,
  causePackageText,
  type Cause,
  type ComparisonAnalysis,
} from '@pairrun/analysis';
import { problems } from '@pairrun/report';

/** GitHub shows at most 10 of each level per step; pairrun sends no more (G12). */
export const MAX_ANNOTATIONS_PER_LEVEL = 10;

export interface Annotation {
  /** `error` for a regression (⛔), `warning` for a warning (⚠️). */
  readonly level: 'error' | 'warning';
  /** From the repository's top folder, as in the PR's diff. */
  readonly file: string;
  readonly line: number;
  readonly title: string;
  readonly message: string;
}

/**
 * The line notes for a comparison, most important first, at most 10 per level. Problems on
 * the same line share one note (one per level), which lists each of them on its own line:
 * one changed line often causes the same problem in several flows.
 */
export function annotations(analysis: ComparisonAnalysis): Annotation[] {
  const notes = new Map<string, { level: Annotation['level']; cause: Cause; lines: string[] }>();
  for (const problem of problems(analysis)) {
    const cause = problem.cause;
    if (cause === undefined) continue;
    const level = problem.verdict === 'regression' ? 'error' : 'warning';
    const key = JSON.stringify([level, cause.file, cause.line]);
    const seen =
      cause.seen === undefined
        ? ''
        : ` The browser saw it at ${cause.seen.file}:${String(cause.seen.line)}.`;
    const bump =
      cause.package === undefined ? '' : ` The package bump: ${causePackageText(cause.package)}.`;
    const line = `${problem.text}.${bump}${seen}`;
    const note = notes.get(key);
    if (note === undefined) notes.set(key, { level, cause, lines: [line] });
    else if (!note.lines.includes(line)) note.lines.push(line);
  }
  const counts = { error: 0, warning: 0 };
  const shown: Annotation[] = [];
  for (const { level, cause, lines } of notes.values()) {
    if (counts[level] >= MAX_ANNOTATIONS_PER_LEVEL) continue;
    counts[level] += 1;
    shown.push({
      level,
      file: cause.file,
      line: cause.line,
      title: `pairrun · likely cause (${CAUSE_LABELS[cause.label]})`,
      message: [
        ...lines,
        `This changed line is the likely cause; the run's summary page has the details.`,
      ].join('\n'),
    });
  }
  return shown;
}

/** One annotation as a workflow command, escaped so its text can't end or forge the command. */
export function workflowCommand(annotation: Annotation): string {
  const properties = [
    `file=${escapeProperty(annotation.file)}`,
    `line=${String(annotation.line)}`,
    `title=${escapeProperty(annotation.title)}`,
  ].join(',');
  return `::${annotation.level} ${properties}::${escapeData(annotation.message)}`;
}

/** A command's message: `%`, CR and LF encoded, as GitHub's own toolkit does. */
export function escapeData(text: string): string {
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/** A command's property value: as escapeData, and `:` and `,` too, which end a property. */
export function escapeProperty(text: string): string {
  return escapeData(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
}
