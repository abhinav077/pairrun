/**
 * What pairrun knows about a setup that failed (spec §13 A7b), kept next to the error until
 * the command line reports it: the variables the app says are missing, and what was guessed.
 */

import type { SetupHelp } from '@pairrun/report';

const HELP = new WeakMap<Error, SetupHelp>();

export function rememberSetup(error: unknown, help: SetupHelp): void {
  if (error instanceof Error && (help.missing.length > 0 || help.guessed)) HELP.set(error, help);
}

export function setupHelpOf(error: unknown): SetupHelp | undefined {
  return error instanceof Error ? HELP.get(error) : undefined;
}
