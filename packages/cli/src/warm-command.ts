/**
 * `pairrun warm` (spec C1b): builds one commit of the default branch, saves the build where
 * `compare --build-cache` finds it, and records which files each flow loads (B6), so the PRs
 * that branch from it build only their own side and run only the flows they reach.
 */

import { parseArgs } from 'node:util';

import { takeSecrets, warm } from '@pairrun/runner';

import { ConfigError, EXIT, type CompareIo } from './compare-command.js';

export const WARM_USAGE = `Usage: pairrun warm [options]

Gets a commit of your default branch ready for the PRs that branch from it:
builds it and saves the build, then runs each flow twice and records which of
your files each one loads. pairrun compare then reuses the build, and runs
only the flows a PR's changes can reach. The Action runs this on every push
to the default branch (mode: warm).

Options:
  --ref <ref>             the commit to warm (default HEAD)
  --config <file>         pairrun.yml's path (default pairrun.yml)
  --build-cache <dir>     save the build here, as compare --build-cache reads it
  --coverage-cache <dir>  write the coverage file here (default: pairrun's
                          cache folder, where compare looks by default)
  -h, --help              show this help`;

export interface WarmArgs {
  readonly ref: string;
  readonly configFile: string;
  readonly buildCache?: string;
  readonly coverageCache?: string;
}

export function parseWarmArgs(argv: readonly string[]): WarmArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        ref: { type: 'string' },
        config: { type: 'string' },
        'build-cache': { type: 'string' },
        'coverage-cache': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const v = parsed.values;
  if (v.help === true) return 'help';
  return {
    ref: v.ref ?? 'HEAD',
    configFile: v.config ?? 'pairrun.yml',
    ...(v['build-cache'] === undefined ? {} : { buildCache: v['build-cache'] }),
    ...(v['coverage-cache'] === undefined ? {} : { coverageCache: v['coverage-cache'] }),
  };
}

/** Exit code 0 when the commit was warmed (even if some flows failed), 3 when the app failed. */
export async function runWarm(
  args: WarmArgs,
  io: CompareIo,
  signal?: AbortSignal,
): Promise<number> {
  const result = await warm({
    cwd: process.cwd(),
    ref: args.ref,
    configFile: args.configFile,
    ...(args.buildCache === undefined ? {} : { buildCache: args.buildCache }),
    ...(args.coverageCache === undefined ? {} : { coverageCache: args.coverageCache }),
    secrets: takeSecrets(process.env),
    log: (line) => {
      io.stderr(`${line}\n`);
    },
    ...(signal === undefined ? {} : { signal }),
  });
  const failed = result.flows.filter((flow) => flow.failure !== undefined);
  const recorded = result.flows.length - failed.length;
  io.stdout(
    `pairrun: warmed ${result.commit.slice(0, 7)}: ${result.reusedBuild ? 'build reused' : 'built'}, ` +
      `coverage of ${String(recorded)} of ${String(result.flows.length)} flows` +
      (failed.length === 0
        ? '.\n'
        : ` (${failed.map((flow) => `"${flow.name}"`).join(', ')} failed: PRs will run them).\n`),
  );
  return EXIT.pass;
}
