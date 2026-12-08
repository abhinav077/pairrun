/** The `pairrun` command line: dispatches subcommands and turns errors into exit codes. */

import { CALIBRATE_USAGE, parseCalibrateArgs, runCalibrateReport } from './calibrate-command.js';
import {
  COMPARE_USAGE,
  ConfigError,
  EXIT,
  hideCredentials,
  parseCompareArgs,
  runCompare,
  type CompareIo,
} from './compare-command.js';

export const USAGE = `Usage: pairrun <command> [options]

Commands:
  compare            compare two commits (--base) or two running copies of an app
                     (--base-url, --pr-url)
  calibrate-report   how noisy each metric is, from A/A comparisons' result.json

Run "pairrun <command> --help" for a command's options.`;

/**
 * Runs one command. `signal` is aborted on Ctrl-C: the command cleans up and
 * the exit code is 130.
 */
export async function main(
  argv: readonly string[],
  io: CompareIo,
  signal?: AbortSignal,
): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      io.stdout(`${USAGE}\n`);
      return command === undefined ? EXIT.config : EXIT.pass;
    }
    if (command === 'calibrate-report') {
      const args = parseCalibrateArgs(rest);
      if (args === 'help') {
        io.stdout(`${CALIBRATE_USAGE}\n`);
        return EXIT.pass;
      }
      return runCalibrateReport(args, io);
    }
    if (command !== 'compare') throw new ConfigError(`Unknown command "${command}"`);
    const args = parseCompareArgs(rest);
    if (args === 'help') {
      io.stdout(`${COMPARE_USAGE}\n`);
      return EXIT.pass;
    }
    return await runCompare(args, io, signal);
  } catch (error) {
    if (signal?.aborted === true) {
      io.stderr('pairrun: stopped.\n');
      return EXIT.interrupted;
    }
    if (error instanceof ConfigError || isUsageError(error)) {
      const usage = error instanceof ConfigError ? `\n\n${usageFor(command)}` : '';
      io.stderr(`pairrun: ${hideCredentials(error.message)}${usage}\n`);
      return EXIT.config;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`pairrun error: ${hideCredentials(message)}\n`);
    return EXIT.error;
  }
}

/**
 * A problem with how pairrun was asked to run (the runner's UsageError, or a
 * pairrun.yml that doesn't parse): exit code 4, like a bad option.
 */
function isUsageError(error: unknown): error is Error {
  return (
    error instanceof Error && (error.name === 'UsageError' || error.name === 'ConfigFileError')
  );
}

/** The usage text to show after a bad option for this command. */
function usageFor(command: string | undefined): string {
  if (command === 'compare') return COMPARE_USAGE;
  if (command === 'calibrate-report') return CALIBRATE_USAGE;
  return USAGE;
}
