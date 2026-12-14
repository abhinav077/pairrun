/**
 * `pairrun calibrate-report <folders…>` (spec H2): reads the result.json of
 * A/A comparisons (`pairrun compare --base X --pr X`, or the noise study's
 * scripts/noise-study.sh) and prints the noise report.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { parseArgs } from 'node:util';

import {
  calibration,
  formatNoiseBlock,
  formatNoiseReport,
  noiseReport,
  type NoiseInput,
} from '@pairrun/analysis';
import { flagOffSpeed } from '@pairrun/runner';

import { ConfigError, type CompareIo } from './compare-command.js';

export const CALIBRATE_USAGE = `Usage: pairrun calibrate-report <folder or result.json>… [options]

Reads A/A comparisons (the same commit on both sides) and prints how much each
metric moves from run to run, how much pairing removes, the smallest change a
run could catch at 16, 20, 24, 30 and 40 pairs, and how many verdicts were
wrong. Folders are searched for result.json files.

Options:
  --json             print the numbers as JSON instead of Markdown
  --no-verdicts      skip analysing every comparison again at each checkpoint
                     (much faster)
  -h, --help         show this help

It ends with a noise: block for pairrun.yml. With it there, the smallest change
a run reports comes from this calibration instead of each run's own pairs.`;

export interface CalibrateArgs {
  readonly paths: readonly string[];
  readonly json: boolean;
  readonly verdicts: boolean;
}

export function parseCalibrateArgs(argv: readonly string[]): CalibrateArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        json: { type: 'boolean' },
        'no-verdicts': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.values.help === true) return 'help';
  if (parsed.positionals.length === 0) {
    throw new ConfigError('Name at least one folder (or result.json) to read');
  }
  return {
    paths: parsed.positionals,
    json: parsed.values.json === true,
    verdicts: parsed.values['no-verdicts'] !== true,
  };
}

export function runCalibrateReport(
  args: CalibrateArgs,
  io: CompareIo,
  now: Date = new Date(),
): number {
  const files = args.paths.flatMap((path) => resultFiles(path));
  const inputs: NoiseInput[] = [];
  let skipped = 0;
  for (const file of files) {
    const input = readInput(file);
    if (input === undefined) skipped++;
    else inputs.push(input);
  }
  if (inputs.length === 0) {
    throw new ConfigError(
      `No A/A comparisons found in ${args.paths.join(', ')} (${String(files.length)} result.json files, none with runs)`,
    );
  }
  io.stderr(
    `pairrun: ${String(inputs.length)} comparisons${skipped > 0 ? `, ${String(skipped)} skipped (no runs, or not base = PR)` : ''}\n`,
  );
  const report = noiseReport(inputs, { skipVerdicts: !args.verdicts });
  // G6: the block to paste into pairrun.yml, so Δ uses this calibration.
  const calibrated = calibration(inputs);
  const block = formatNoiseBlock(calibrated, now.toISOString().slice(0, 10));
  io.stdout(
    args.json
      ? `${JSON.stringify({ ...report, calibration: { ...calibrated, block } }, null, 2)}\n`
      : `${formatNoiseReport(report)}\n\n## For pairrun.yml\n\nPaste this into pairrun.yml so the smallest change pairrun reports (Δ) uses this calibration:\n\n\`\`\`yaml\n${block}\n\`\`\`\n`,
  );
  return 0;
}

/** Every result.json under `path` (or `path` itself), in a stable order. */
export function resultFiles(path: string): string[] {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new ConfigError(`${path} doesn't exist`);
  }
  if (stats.isFile()) return [path];
  const found: string[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) found.push(...resultFiles(child));
    else if (entry.name === 'result.json') found.push(child);
  }
  return found;
}

interface RawResult {
  readonly base?: { readonly sha?: string };
  readonly pr?: { readonly sha?: string };
  readonly startMode?: string;
  readonly machine?: {
    readonly runner?: string;
    readonly vcpus?: number;
    readonly cpuModel?: string;
  };
  readonly study?: { readonly label?: string };
  readonly runs?: NoiseInput['runs'];
  readonly flows?: NoiseInput['flows'];
  readonly droppedPairs?: NoiseInput['droppedPairs'];
  readonly speedChecks?: readonly {
    readonly flow: string;
    readonly pair: number;
    readonly ms: number;
  }[];
  readonly mode?: string;
  readonly baseUrl?: string;
  readonly prUrl?: string;
}

/**
 * One result.json as a noise input, or undefined when it has no runs or isn't an A/A comparison:
 * two different commits, or two different addresses (pairrun can't know they run the same code).
 */
export function readInput(file: string): NoiseInput | undefined {
  let raw: RawResult;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as RawResult;
  } catch {
    return undefined;
  }
  if (raw.runs === undefined || raw.flows === undefined) return undefined;
  // Only comparisons pairrun knows are A/A: one commit on both sides, or one address twice.
  const sameCommit = raw.base?.sha !== undefined && raw.base.sha === raw.pr?.sha;
  const sameUrl = raw.baseUrl !== undefined && raw.baseUrl === raw.prUrl;
  if (!sameCommit && !sameUrl) return undefined;
  const checks = raw.speedChecks;
  const machine = raw.machine ?? {};
  const where = machine.runner === 'github-hosted' ? 'GitHub' : (machine.runner ?? 'unknown');
  return {
    machine: machineId(file),
    machineClass: `${where}, ${String(machine.vcpus ?? '?')} CPUs`,
    startMode: raw.startMode ?? 'urls',
    study: raw.study?.label ?? 'default',
    runs: raw.runs,
    flows: raw.flows,
    droppedPairs: raw.droppedPairs ?? [],
    ...(checks === undefined
      ? {}
      : {
          // As compare does (C13), but with only the checks a run stopped at n pairs had.
          droppedPairsAt: (n: number) => {
            const sofar = checks.filter((check) => check.pair < n);
            const flagged = flagOffSpeed(sofar.map((check) => check.ms));
            return sofar
              .filter((_, i) => flagged[i] === true)
              .map(({ flow, pair }) => ({ flow, pair }));
          },
        }),
  };
}

/**
 * Which machine ran a comparison, from its path: the noise study keeps each machine's results
 * under a `…machine-<n>` folder (its artifact). Without one, every result counts as one machine.
 */
function machineId(file: string): string {
  const parts = file.split(sep);
  const named = parts.filter((part) => /machine-\d+$/.test(part));
  return named.length === 0 ? 'this machine' : named.join('/');
}
