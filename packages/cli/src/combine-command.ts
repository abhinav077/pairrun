/**
 * `pairrun combine <folder>` (spec §13 E11): one result from the shares several machines
 * measured with `pairrun compare --machine i/n`. It builds and runs nothing.
 */

import { parseArgs } from 'node:util';

import {
  ConfigError,
  finishRefs,
  resultDir,
  type CompareIo,
  type PrintArgs,
} from './compare-command.js';
import { bisectResult } from './bisect-command.js';
import { findRepo } from '@pairrun/runner';
import { poolParts, readParts } from './machine-parts.js';
import { rememberSetup } from './setup-help.js';

export const COMBINE_USAGE = `Usage: pairrun combine <folder> [options]

Puts the shares that several machines measured together and prints the verdict.
Each share comes from "pairrun compare … --machine 2/4". <folder> holds each
machine's results folder (the one with its part.json).

The verdict is made as for one machine, with one addition: when the machines
disagree about a metric, it takes a clearer difference to decide it. A machine
that is missing, or whose numbers don't fit the others', is named.

Options:
  --out <dir>        where results are saved (default .pairrun)
  --json             print the result as JSON instead of the comment
  --github           on GitHub Actions: as in "pairrun compare"
  -h, --help         show this help

Exit codes: as "pairrun compare".`;

export interface CombineArgs extends PrintArgs {
  readonly folder: string;
  readonly outDir: string;
}

export function parseCombineArgs(argv: readonly string[]): CombineArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        out: { type: 'string' },
        json: { type: 'boolean' },
        github: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help === true) return 'help';
  const [folder] = positionals;
  if (folder === undefined || positionals.length > 1) {
    throw new ConfigError('Name one folder: the one with the machines’ results');
  }
  return {
    folder,
    outDir: values.out ?? '.pairrun',
    json: values.json === true,
    github: values.github === true,
  };
}

export async function runCombine(args: CombineArgs, io: CompareIo): Promise<number> {
  const dir = resultDir(args.outDir);
  const found = readParts(args.folder);
  const pooled = poolParts(found, dir);
  if ('error' in pooled) {
    const { message, exitCode, setup } = pooled.error;
    const error = exitCode === 4 ? new UsageFailure(message) : new Error(message);
    if (setup !== undefined) rememberSetup(error, setup);
    throw error;
  }
  const { result, durationMs, ...rest } = pooled;
  for (const { machine, pairs, cpuModel } of rest.machines?.used ?? []) {
    io.stderr(`pairrun: machine ${String(machine)}: ${String(pairs)} pairs (${cpuModel})\n`);
  }
  for (const note of [...rest.notes, ...rest.skipped]) io.stderr(`pairrun: ${note}\n`);
  if (result.config.run.bisect === 'auto') {
    io.stderr(
      'pairrun: note: with several machines, run.bisect: auto waits for "/pairrun bisect" on the PR\n',
    );
  }
  // The repository, when this runs inside it: only to count the PR's commits on a ⛔.
  const repo = await findRepo(process.cwd()).catch(() => undefined);
  const fixed = found.some(({ part }) => part.pairsFixed === true);
  return finishRefs(result, {
    args: {
      json: args.json,
      github: args.github,
      ...(fixed ? { pairs: result.pairs } : {}),
    },
    io,
    dir,
    durationMs,
    pooled: rest,
    // Only how many commits the PR has, so a ⛔ can offer "/pairrun bisect" (E11i).
    ...(repo === undefined
      ? {}
      : {
          bisect: (analysis) =>
            bisectResult({
              cwd: repo.root,
              base: result.base.sha,
              pr: result.pr.sha,
              configFile: result.configPath,
              secrets: {},
              outDir: dir,
              privateRepo: false,
              study: result.study,
              analysis,
              setup: result.guessed !== undefined || result.configFrom === 'pr',
              wanted: false,
              log: (line) => {
                io.stderr(`${line}\n`);
              },
            }),
        }),
  });
}

/** A machine's own configuration problem, told again: exit code 4, without this command's usage. */
class UsageFailure extends Error {
  override name = 'UsageError';
}
