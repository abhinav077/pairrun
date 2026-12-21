/**
 * The run's summary page (spec G12): the full comment, written to
 * `$GITHUB_STEP_SUMMARY`, with a link to the raw files. Needs no write token.
 */

import { escape, setupHelpLines, type SetupHelp } from '@pairrun/report';

/** GitHub refuses a step summary over 1 MiB. */
export const MAX_SUMMARY_BYTES = 1024 * 1024;

export interface SummaryLinks {
  /** The run's page, where the uploaded raw files are listed (I4). */
  readonly runUrl?: string;
}

/** The comment for the summary page, with the raw files' link, cut to fit 1 MiB. */
export function jobSummary(comment: string, links: SummaryLinks = {}): string {
  const footer =
    links.runUrl === undefined
      ? ''
      : `\n\nRaw files (samples, traces, network files, screenshots): the \`pairrun-results\` artifact on [this run's page](${links.runUrl}#artifacts).\n`;
  const text = `${comment.trimEnd()}${footer}\n`;
  if (byteLength(text) <= MAX_SUMMARY_BYTES) return text;
  const note = `\n\n*Cut to fit GitHub's 1 MiB summary limit; the whole comment is \`comment.md\` in the raw files.*${footer}\n`;
  // Room for the note and for closing the folded sections the cut leaves open.
  const cut = cutToBytes(comment, MAX_SUMMARY_BYTES - byteLength(note) - 1000);
  const open = count(cut, '<details>') - count(cut, '</details>');
  return `${cut}${'\n</details>'.repeat(Math.max(0, open))}${note}`;
}

/** A short summary for when pairrun itself failed before it had a result. */
export function errorSummary(message: string, links: SummaryLinks = {}, setup?: SetupHelp): string {
  const lines = [
    '<!-- pairrun -->',
    '## pairrun · pairrun error',
    '',
    `pairrun couldn't finish the comparison: ${escape(message)}`,
    '',
    ...(setup === undefined ? [] : setupHelpLines(setup)),
    setup === undefined
      ? "This is pairrun's problem, not the PR's. The run log has the details."
      : "This is about pairrun's setup, not this PR's change. The run log has the app's own lines.",
  ];
  return jobSummary(lines.join('\n'), links);
}

/** The run's page from GitHub's environment variables, when they're all there. */
export function runUrl(env: NodeJS.ProcessEnv): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run } = env;
  if (server === undefined || repo === undefined || run === undefined) return undefined;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(run)) return undefined;
  return `${server}/${repo}/actions/runs/${run}`;
}

function count(text: string, tag: string): number {
  return text.split(tag).length - 1;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** The start of `text`, at most `max` bytes, cut at a line end and never inside a character. */
function cutToBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8').subarray(0, Math.max(0, max));
  // A cut inside a character leaves a replacement character at the end: drop it.
  const cut = bytes.toString('utf8').replace(/�$/, '');
  const lineEnd = cut.lastIndexOf('\n');
  return lineEnd > 0 ? cut.slice(0, lineEnd) : cut;
}
