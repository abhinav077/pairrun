/** The `pairrun` command line: dispatches subcommands and turns errors into exit codes. */

import {
  COMPARE_USAGE,
  ConfigError,
  EXIT,
  parseCompareArgs,
  runCompare,
  type CompareIo,
} from './compare-command.js';

export const USAGE = `Usage: pairrun <command> [options]

Commands:
  compare   compare two running copies of an app (--base-url, --pr-url)

Run "pairrun <command> --help" for a command's options.`;

export async function main(argv: readonly string[], io: CompareIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      io.stdout(`${USAGE}\n`);
      return command === undefined ? EXIT.config : EXIT.pass;
    }
    if (command !== 'compare') throw new ConfigError(`Unknown command "${command}"`);
    const args = parseCompareArgs(rest);
    if (args === 'help') {
      io.stdout(`${COMPARE_USAGE}\n`);
      return EXIT.pass;
    }
    return await runCompare(args, io);
  } catch (error) {
    if (error instanceof ConfigError) {
      io.stderr(`pairrun: ${error.message}\n\n${command === 'compare' ? COMPARE_USAGE : USAGE}\n`);
      return EXIT.config;
    }
    io.stderr(`pairrun error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.error;
  }
}
