/**
 * `pairrun calibrate-report <folders…>` (spec H2): reads the result.json of
 * A/A comparisons (`pairrun compare --base X --pr X`, or the noise study's
 * scripts/noise-study.sh) and prints the noise report.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import {
  calibration,
  formatNoiseBlock,
  formatNoiseReport,
  NOISE_KEYS,
  noiseReport,
  TIMING_METRICS,
  type Calibration,
  type NoiseInput,
  type NoiseReport,
  type VerdictCounts,
} from '@pairrun/analysis';
import {
  calibrationFingerprint,
  CONFIG_FILE,
  ConfigFileError,
  formatCalibrationKey,
  parseConfig,
  replaceCalibration,
  type NoiseMetric,
} from '@pairrun/config';
import { flagOffSpeed, UsageError } from '@pairrun/runner';
import { CHECKPOINTS } from '@pairrun/stats';

import { badgeJson, blockingSafety, formatCalibrationPr, type Safety } from './calibration-pr.js';
import { ConfigError, floorsFrom, noiseFrom, type CompareIo } from './compare-command.js';

export const CALIBRATE_USAGE = `Usage: pairrun calibrate-report <folder or result.json>… [options]

Reads A/A comparisons (the same commit on both sides) and prints how much each
metric moves from run to run, how much pairing removes, the smallest change a
run could catch at 16, 20, 24, 30 and 40 pairs, and how many verdicts were
wrong. Folders are searched for result.json files.

Options:
  --json             print the numbers as JSON instead of Markdown
  --no-verdicts      skip analysing every comparison again at each checkpoint
                     (much faster)
  --write            write the noise: and calibration: blocks into pairrun.yml
                     (in place; the rest of the file stays as it is) and say
                     whether blocking: on is safe
  --config <file>    with --write: the pairrun.yml to write (default: ./pairrun.yml)
  --badge <file>     with --write: also write a shields.io badge file
  --pr <file>        with --write: also write the calibration PR's title and
                     body, as JSON
  --private          with --write: judge blocking as on a private repository
                     (2-CPU machines: 16 pairs, LCP spread 10% or less)
  --commit <sha>     with --write: the commit the comparisons measured, for the PR
  --run-url <url>    with --write: the workflow run, for the PR
  -h, --help         show this help

It ends with a noise: block for pairrun.yml. With it there, the smallest change
a run reports comes from this calibration instead of each run's own pairs.
The calibration workflow runs this with --write; see the guide.`;

export interface CalibrateArgs {
  readonly paths: readonly string[];
  readonly json: boolean;
  readonly verdicts: boolean;
  /** E9b: write pairrun.yml (and the badge and PR text) instead of only printing. */
  readonly write?: {
    readonly config: string;
    readonly badge?: string;
    readonly pr?: string;
    readonly private: boolean;
    readonly commit?: string;
    readonly runUrl?: string;
  };
}

/** E9b: fewer usable A/A comparisons than this, and --write writes nothing. */
export const MIN_WRITE_COMPARISONS = 10;

export function parseCalibrateArgs(argv: readonly string[]): CalibrateArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        json: { type: 'boolean' },
        'no-verdicts': { type: 'boolean' },
        write: { type: 'boolean' },
        config: { type: 'string' },
        badge: { type: 'string' },
        pr: { type: 'string' },
        private: { type: 'boolean' },
        commit: { type: 'string' },
        'run-url': { type: 'string' },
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
  const v = parsed.values;
  const writeOnly = (['config', 'badge', 'pr', 'private', 'commit', 'run-url'] as const).filter(
    (name) => v[name] !== undefined,
  );
  if (v.write !== true) {
    const [first] = writeOnly;
    if (first !== undefined) throw new ConfigError(`--${first} only goes with --write`);
  } else if (v['no-verdicts'] === true) {
    throw new ConfigError(
      '--write needs the verdicts (to say whether blocking is safe): drop --no-verdicts',
    );
  }
  return {
    paths: parsed.positionals,
    json: v.json === true,
    verdicts: v['no-verdicts'] !== true,
    ...(v.write === true
      ? {
          write: {
            config: v.config ?? CONFIG_FILE,
            ...(v.badge === undefined ? {} : { badge: v.badge }),
            ...(v.pr === undefined ? {} : { pr: v.pr }),
            private: v.private === true,
            ...(v.commit === undefined ? {} : { commit: v.commit }),
            ...(v['run-url'] === undefined ? {} : { runUrl: v['run-url'] }),
          },
        }
      : {}),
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
  const date = now.toISOString().slice(0, 10);
  if (args.write !== undefined) {
    return writeCalibration(args.write, inputs, io, date, args.json);
  }
  const report = noiseReport(inputs, { skipVerdicts: !args.verdicts });
  // G6: the block to paste into pairrun.yml, so Δ uses this calibration.
  const calibrated = calibration(inputs);
  const block = formatNoiseBlock(calibrated, date);
  io.stdout(
    args.json
      ? `${JSON.stringify({ ...report, calibration: { ...calibrated, block } }, null, 2)}\n`
      : `${formatNoiseReport(report)}\n\n## For pairrun.yml\n\nPaste this into pairrun.yml so the smallest change pairrun reports (Δ) uses this calibration:\n\n\`\`\`yaml\n${block}\n\`\`\`\n`,
  );
  return 0;
}

/**
 * E9b: writes the calibration into pairrun.yml in place, with the setup's fingerprint, and
 * (E9c, G16b, G17) says whether blocking is safe, in the PR text and the badge when asked.
 */
function writeCalibration(
  w: NonNullable<CalibrateArgs['write']>,
  inputs: readonly NoiseInput[],
  io: CompareIo,
  date: string,
  json: boolean,
): number {
  if (inputs.length < MIN_WRITE_COMPARISONS) {
    throw new UsageError(
      `Too few A/A comparisons finished to calibrate: ${String(inputs.length)} of the ${String(MIN_WRITE_COMPARISONS)} needed; nothing was written`,
    );
  }
  const configPath = resolve(w.config);
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    throw new ConfigError(`${w.config} doesn't exist (--config names the pairrun.yml to write)`);
  }
  const before = parseConfig(text, w.config);
  const dir = dirname(configPath);
  const fingerprint = calibrationFingerprint(
    text,
    (path) => readOptional(join(dir, path)),
    w.config,
  );
  const calibrated = calibration(inputs);
  if (calibrated.flows.length === 0) {
    throw new UsageError(
      'No flow was measured in 5 or more of these comparisons, so there is no calibration to write',
    );
  }
  const info = { date, comparisons: inputs.length, fingerprint };
  const block = `${formatNoiseBlock(calibrated, date)}\n${formatCalibrationKey(info)}`;
  let after;
  try {
    ({ text: text, config: after } = replaceCalibration(text, block, w.config));
  } catch (error) {
    if (error instanceof ConfigFileError) {
      throw new UsageError(
        `The new calibration wouldn't leave a valid ${w.config}, so nothing was written:\n${error.message}`,
      );
    }
    throw error;
  }

  const checkpoint = (w.private ? CHECKPOINTS.private : CHECKPOINTS.public)[0];
  const report = noiseReport(inputs, {
    checkpoints: [checkpoint],
    noise: noiseFrom(after.noise),
    floors: floorsFrom(after.thresholds),
  });
  const verdicts = verdictsAt(report, checkpoint);
  const measuredFlows = [
    ...new Set(
      inputs.flatMap((i) => i.flows.filter((f) => f.status === 'measured').map((f) => f.name)),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const safety = blockingSafety({
    calibration: calibrated,
    verdicts,
    checkpoint,
    measuredFlows,
    private: w.private,
  });

  writeFileSync(configPath, text);
  if (w.badge !== undefined) writeFile(w.badge, badgeJson({ date, safe: safety.safe }));
  const pairs = Math.max(
    0,
    ...inputs.flatMap((i) => i.runs.filter((r) => r.kind === 'timing').map((r) => r.pair + 1)),
  );
  const pr =
    w.pr === undefined
      ? undefined
      : formatCalibrationPr({
          calibration: calibrated,
          info,
          before: {
            noise: before.noise,
            ...(before.calibration === undefined ? {} : { calibration: before.calibration }),
          },
          after: after.noise,
          floors: after.thresholds,
          defaultFloors: DEFAULT_NOISE_FLOORS,
          safety,
          verdicts,
          checkpoint,
          ...(pairs > 0 ? { pairs } : {}),
          blocking: after.blocking,
          configPath: relativePath(w.config),
          ...(w.badge === undefined ? {} : { badgePath: relativePath(w.badge) }),
          ...(w.commit === undefined ? {} : { commit: w.commit }),
          ...(w.runUrl === undefined ? {} : { runUrl: w.runUrl }),
        });
  if (w.pr !== undefined && pr !== undefined) {
    writeFile(
      w.pr,
      `${JSON.stringify({ ...pr, safe: safety.safe, date, comparisons: inputs.length, fingerprint }, null, 2)}\n`,
    );
  }

  if (json) {
    io.stdout(
      `${JSON.stringify({ wrote: w.config, calibration: info, safety, verdicts: verdicts ?? null }, null, 2)}\n`,
    );
  } else {
    io.stdout(`${formatWriteSummary(w.config, calibrated, info, safety)}\n`);
  }
  return 0;
}

/** pairrun.yml's default floors (D1) under its lowercase names, for the PR's Δ column. */
const DEFAULT_NOISE_FLOORS = Object.fromEntries(
  TIMING_METRICS.map((spec) => [NOISE_KEYS[spec.name], spec.floor]),
) as Record<NoiseMetric, number>;

/** Every machine class's verdict counts at `pairs`, added up. */
function verdictsAt(report: NoiseReport, pairs: number): VerdictCounts | undefined {
  const counts = report.groups.flatMap((g) => g.verdicts.filter((v) => v.pairs === pairs));
  if (counts.length === 0) return undefined;
  return {
    pairs,
    comparisons: counts.reduce((sum, c) => sum + c.comparisons, 0),
    falseBlocking: counts.reduce((sum, c) => sum + c.falseBlocking, 0),
    falseWarning: counts.reduce((sum, c) => sum + c.falseWarning, 0),
    inconclusive: counts.reduce((sum, c) => sum + c.inconclusive, 0),
  };
}

function formatWriteSummary(
  configName: string,
  c: Calibration,
  info: { readonly fingerprint: string },
  safety: Safety,
): string {
  return [
    `Wrote noise: (${String(c.flows.length)} flow${c.flows.length === 1 ? '' : 's'}) and calibration: (setup ${info.fingerprint}) into ${configName}.`,
    `blocking: on is ${safety.safe ? 'safe' : 'not safe yet'}:`,
    ...safety.rules.map((r) => `  ${r.ok ? '✓' : '✗'} ${r.text}`),
  ].join('\n');
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, text);
}

/** A path as the repository shows it: relative to here, with forward slashes. */
function relativePath(path: string): string {
  return relative(process.cwd(), resolve(path)).split(sep).join('/');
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
