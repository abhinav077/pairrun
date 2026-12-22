/** The `pairrun` command line: dispatches subcommands and turns errors into exit codes. */

import { reportErrorToGithub } from '@pairrun/action';

import { BISECT_USAGE } from './bisect-command.js';
import { CHECK_USAGE, parseCheckArgs, runCalibrateCheck } from './calibrate-check.js';
import { CALIBRATE_USAGE, parseCalibrateArgs, runCalibrateReport } from './calibrate-command.js';
import { COMBINE_USAGE, parseCombineArgs, runCombine } from './combine-command.js';
import {
  COMPARE_USAGE,
  ConfigError,
  EXIT,
  hideCredentials,
  parseCompareArgs,
  runCompare,
  type CompareIo,
} from './compare-command.js';
import { isUsageError } from './config-error.js';
import { DISMISSALS_USAGE, parseDismissalsArgs, runDismissals } from './dismissals-command.js';
import { DOCTOR_USAGE, parseDoctorArgs, runDoctor } from './doctor-command.js';
import { parseUninstallArgs, runUninstall, UNINSTALL_USAGE } from './uninstall-command.js';
import { INIT_USAGE, parseInitArgs, runInit, type InitIo } from './init-command.js';
import { setupHelpOf } from './setup-help.js';
import { MCP_USAGE, parseMcpArgs, runMcp } from './mcp-command.js';
import { pairrunVersion } from './version.js';
import { parseWarmArgs, runWarm, WARM_USAGE } from './warm-command.js';

/** What the commands need from the outside world. `ask` is missing when nobody can answer. */
export type MainIo = CompareIo & Pick<InitIo, 'ask' | 'cwd'>;

export const USAGE = `Usage: pairrun <command> [options]

Commands:
  init               set pairrun up in this repository: pairrun.yml, the
                     workflows and a starter flow
  doctor             check the setup: pairrun.yml, the files it names, and a
                     trial run of the app and every flow
  uninstall          remove pairrun's files and its required status check
  compare            compare two commits (--base) or two running copies of an app
                     (--base-url, --pr-url)
  combine            put the shares of a comparison that several machines
                     measured (compare --machine) together
  bisect             find the commit of a PR that introduced a blocking
                     regression
  calibrate-report   how noisy each metric is, from A/A comparisons' result.json;
                     with --write, puts the calibration into pairrun.yml
  calibrate-check    whether this repository needs a new calibration
  dismissals         how often each kind of problem was dismissed with
                     /pairrun dismiss on recent PRs
  mcp                serve pairrun's tools to AI coding agents (Model Context
                     Protocol, on stdin and stdout)
  warm               build a default-branch commit and record which files each
                     flow loads, so PRs reuse the build and run only the flows
                     they reach

Run "pairrun <command> --help" for a command's options, "pairrun --version"
for the version.`;

/**
 * Runs one command. `signal` is aborted on Ctrl-C: the command cleans up and
 * the exit code is 130.
 */
export async function main(
  argv: readonly string[],
  io: MainIo,
  signal?: AbortSignal,
): Promise<number> {
  const [command, ...rest] = argv;
  let github = false;
  try {
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      io.stdout(`${USAGE}\n`);
      return command === undefined ? EXIT.config : EXIT.pass;
    }
    if (command === '--version' || command === '-v' || command === 'version') {
      io.stdout(`${pairrunVersion()}\n`);
      return EXIT.pass;
    }
    if (command === 'calibrate-report') {
      const args = parseCalibrateArgs(rest);
      if (args === 'help') {
        io.stdout(`${CALIBRATE_USAGE}\n`);
        return EXIT.pass;
      }
      return runCalibrateReport(args, io);
    }
    if (command === 'calibrate-check') {
      const args = parseCheckArgs(rest);
      if (args === 'help') {
        io.stdout(`${CHECK_USAGE}\n`);
        return EXIT.pass;
      }
      return runCalibrateCheck(args, io);
    }
    if (command === 'dismissals') {
      const args = parseDismissalsArgs(rest);
      if (args === 'help') {
        io.stdout(`${DISMISSALS_USAGE}\n`);
        return EXIT.pass;
      }
      return await runDismissals(args, io);
    }
    if (command === 'init') {
      const args = parseInitArgs(rest);
      if (args === 'help') {
        io.stdout(`${INIT_USAGE}\n`);
        return EXIT.pass;
      }
      return await runInit(args, {
        ...io,
        runDoctor: () => runDoctor({ configFile: 'pairrun.yml', run: true }, io, signal),
      });
    }
    if (command === 'uninstall') {
      const args = parseUninstallArgs(rest);
      if (args === 'help') {
        io.stdout(`${UNINSTALL_USAGE}\n`);
        return EXIT.pass;
      }
      return await runUninstall(args, io);
    }
    if (command === 'mcp') {
      if (parseMcpArgs(rest) === 'help') {
        io.stdout(`${MCP_USAGE}\n`);
        return EXIT.pass;
      }
      return await runMcp(io, signal);
    }
    if (command === 'warm') {
      const args = parseWarmArgs(rest);
      if (args === 'help') {
        io.stdout(`${WARM_USAGE}\n`);
        return EXIT.pass;
      }
      return await runWarm(args, io, signal);
    }
    if (command === 'doctor') {
      const args = parseDoctorArgs(rest);
      if (args === 'help') {
        io.stdout(`${DOCTOR_USAGE}\n`);
        return EXIT.pass;
      }
      return await runDoctor(args, io, signal);
    }
    if (command === 'bisect') {
      // compare with --bisect: the same options, and --from (spec §13 F7).
      const args = parseCompareArgs([...rest, '--bisect']);
      if (args === 'help') {
        io.stdout(`${BISECT_USAGE}\n`);
        return EXIT.pass;
      }
      github = args.github;
      return await runCompare(args, io, signal);
    }
    if (command === 'combine') {
      const args = parseCombineArgs(rest);
      if (args === 'help') {
        io.stdout(`${COMBINE_USAGE}\n`);
        return EXIT.pass;
      }
      github = args.github;
      return await runCombine(args, io);
    }
    if (command !== 'compare') throw new ConfigError(`Unknown command "${command}"`);
    const args = parseCompareArgs(rest);
    if (args === 'help') {
      io.stdout(`${COMPARE_USAGE}\n`);
      return EXIT.pass;
    }
    github = args.github;
    return await runCompare(args, io, signal);
  } catch (error) {
    const code =
      signal?.aborted === true
        ? EXIT.interrupted
        : error instanceof ConfigError || isUsageError(error)
          ? EXIT.config
          : EXIT.error;
    const message = hideCredentials(error instanceof Error ? error.message : String(error));
    if (code === EXIT.interrupted) {
      io.stderr('pairrun: stopped.\n');
    } else if (code === EXIT.config) {
      const usage = error instanceof ConfigError ? `\n\n${usageFor(command)}` : '';
      io.stderr(`pairrun: ${message}${usage}\n`);
    } else {
      io.stderr(`pairrun error: ${message}\n`);
    }
    const setup = setupHelpOf(error);
    if (setup !== undefined && setup.missing.length > 0) {
      io.stderr(`pairrun: the app says these variables aren't set: ${setup.missing.join(', ')}\n`);
    }
    // On GitHub, the summary page says pairrun failed, so a run with no result isn't blank.
    if (github) {
      reportErrorToGithub(code === EXIT.interrupted ? 'stopped' : message, code, {
        env: io.env ?? process.env,
        log: io.stderr,
        ...(setup === undefined ? {} : { setup }),
      });
    }
    return code;
  }
}

/** The usage text to show after a bad option for this command. */
function usageFor(command: string | undefined): string {
  if (command === 'compare') return COMPARE_USAGE;
  if (command === 'bisect') return BISECT_USAGE;
  if (command === 'combine') return COMBINE_USAGE;
  if (command === 'calibrate-report') return CALIBRATE_USAGE;
  if (command === 'calibrate-check') return CHECK_USAGE;
  if (command === 'init') return INIT_USAGE;
  if (command === 'doctor') return DOCTOR_USAGE;
  if (command === 'uninstall') return UNINSTALL_USAGE;
  if (command === 'warm') return WARM_USAGE;
  if (command === 'mcp') return MCP_USAGE;
  if (command === 'dismissals') return DISMISSALS_USAGE;
  return USAGE;
}
