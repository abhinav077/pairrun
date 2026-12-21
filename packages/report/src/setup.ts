/**
 * What the comment says about a setup pairrun worked out itself (spec §13 A7) and about the
 * environment variables an app is missing (A7b).
 */

import { escape, escapeCode } from './escape.js';

/** A setup pairrun guessed because the repository has no pairrun.yml. */
export interface GuessContext {
  /** Where pairrun.yml would be, from the repository's top folder. */
  readonly path: string;
  /** The guessed pairrun.yml, exactly as used. */
  readonly text: string;
  /** Like "Next.js". */
  readonly framework?: string;
  readonly pages: readonly string[];
  /** Pages only the PR has: they can't be compared yet. */
  readonly newPages: readonly string[];
  /** A database file the setup needs, which `pairrun init` writes too. */
  readonly file?: string;
}

/** What went wrong with a setup, and what could fix it. */
export interface SetupHelp {
  /** Variables the app's log says are missing. Names only. */
  readonly missing: readonly string[];
  /** There was no pairrun.yml. */
  readonly guessed: boolean;
  /** Names in the app's example environment, for when the log names none. */
  readonly example?: readonly string[];
  /** The guess, when there is one. */
  readonly guess?: GuessContext;
}

/** The prefix of the secrets a guessed setup passes to the app (I5b). */
export const ENV_PREFIX = 'PAIRRUN_ENV_';

const code = (text: string): string => `\`${escapeCode(text)}\``;
const names = (list: readonly string[]): string => list.map(code).join(', ');

/** Under the headline: that there was no file, and what pairrun did instead. */
export function guessLines(guess: GuessContext): string[] {
  const what = guess.framework === undefined ? '' : ` for this ${escape(guess.framework)} app`;
  const added =
    guess.newPages.length === 0
      ? ''
      : ` Only the PR has ${names(guess.newPages)}, so there was nothing to compare ${guess.newPages.length === 1 ? 'it' : 'them'} with.`;
  return [
    `🔎 **No ${code(guess.path)} yet, so pairrun worked out a setup${what}** with ${guess.pages.length === 1 ? 'the page' : 'the pages'} ${names(guess.pages)}.${added} Until the file exists, runs count requests, errors and queries only, and never block.`,
  ];
}

/** The folded section with the file that was used, ready to commit. */
export function guessDetails(guess: GuessContext): string[] {
  const file =
    guess.file === undefined
      ? ''
      : ` It also needs ${code(guess.file)}, which \`npx pairrun init\` writes.`;
  // The report workflow gets this text from a run of the PR's code: the fence is longer than
  // any run of backticks in it, so nothing in it can end the block.
  const longest = Math.max(0, ...[...guess.text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  // A forged marker or data line must not be read back as pairrun's own.
  const text = guess.text.replaceAll('<!--', '<! --').trimEnd();
  return [
    `<details><summary>The setup pairrun used, to keep as ${code(guess.path)}</summary>`,
    '',
    `Commit this as ${code(guess.path)} to turn on page speed and choose what runs.${file} \`npx pairrun init\` writes a file like it, with a first flow to extend.`,
    '',
    `${fence}yaml`,
    text,
    fence,
    '</details>',
  ];
}

/** Which variables to set and where; nothing when there's no name to give. */
export function missingLines(help: SetupHelp): string[] {
  const found = help.missing.length > 0;
  const list = found ? help.missing : help.guessed ? (help.example ?? []).slice(0, 10) : [];
  if (list.length === 0) return [];
  const one = list.length === 1;
  const says = found
    ? `🔑 **The app says ${names(list)} ${one ? "isn't" : "aren't"} set.**`
    : `🔑 **It may be missing an environment variable.** The app's example environment lists ${names(list)}.`;
  const where = help.guessed
    ? `Add ${one && found ? 'an Actions secret' : 'Actions secrets'} with a test value, named ${names(list.map((name) => `${ENV_PREFIX}${name}`))}, and re-run. pairrun passes a secret on only with that prefix, so the app never gets your production secrets by accident.`
    : `Add ${one ? 'an Actions secret with that name' : 'Actions secrets with those names'} and a test value, and list ${one ? 'it' : 'them'} under \`app.secrets\` in \`pairrun.yml\`.`;
  return [`${says} ${where} PRs from forks get no secrets.`];
}

/** Everything a failed setup's comment adds (both sides failed, or nothing could be guessed). */
export function setupHelpLines(help: SetupHelp): string[] {
  const missing = missingLines(help);
  return [
    ...(help.guess === undefined ? [] : [...guessLines(help.guess), '']),
    ...(missing.length === 0 ? [] : [...missing, '']),
    ...(help.guess === undefined ? [] : [...guessDetails(help.guess), '']),
  ];
}
