/**
 * `pairrun calibrate-check` (spec G16): does this repository need a new
 * calibration? Yes when there's none, when the flows or the app setup changed
 * after it (the fingerprint differs), when it's older than --max-age-days, or
 * with --force. The calibration workflow's first job runs it, so the 20 A/A
 * comparisons only run when they're needed.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  calibrationFingerprint,
  CONFIG_FILE,
  parseConfig,
  type CalibrationInfo,
} from '@pairrun/config';

import { ConfigError, type CompareIo } from './compare-command.js';

export const CHECK_USAGE = `Usage: pairrun calibrate-check [options]

Says whether this repository needs a new calibration: when pairrun.yml has no
calibration: yet, when the flows or the app setup changed after it, or when
it's older than --max-age-days. Exit code 0 either way.

Options:
  --config <file>            pairrun.yml (default: ./pairrun.yml)
  --calibration-from <file>  read calibration: from this file instead (an open
                             calibration PR's pairrun.yml); the setup is still
                             --config's
  --max-age-days <n>         a calibration this old needs redoing (default 28)
  --force                    always say yes
  --github                   also write needed=true|false and reason=… to
                             $GITHUB_OUTPUT
  -h, --help                 show this help`;

/** A calibration this many days old is redone (G16), before the comment calls it old (30, G6c). */
export const DEFAULT_MAX_AGE_DAYS = 28;

export interface CheckArgs {
  readonly config: string;
  readonly calibrationFrom?: string;
  readonly maxAgeDays: number;
  readonly force: boolean;
  readonly github: boolean;
}

export function parseCheckArgs(argv: readonly string[]): CheckArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        config: { type: 'string' },
        'calibration-from': { type: 'string' },
        'max-age-days': { type: 'string' },
        force: { type: 'boolean' },
        github: { type: 'boolean' },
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
  const age = v['max-age-days'] ?? String(DEFAULT_MAX_AGE_DAYS);
  if (!/^\d+$/.test(age) || Number(age) < 1) {
    throw new ConfigError(`--max-age-days must be a whole number of days, 1 or more; got "${age}"`);
  }
  return {
    config: v.config ?? CONFIG_FILE,
    ...(v['calibration-from'] === undefined ? {} : { calibrationFrom: v['calibration-from'] }),
    maxAgeDays: Number(age),
    force: v.force === true,
    github: v.github === true,
  };
}

export interface CheckDecision {
  readonly needed: boolean;
  /** One line, for people. */
  readonly reason: string;
}

/** Whole days from `date` (YYYY-MM-DD, UTC) to `now`. */
export function ageInDays(date: string, now: Date): number {
  return Math.floor((now.getTime() - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
}

/** G16's rule: is a calibration needed, and why. */
export function calibrationDecision(options: {
  readonly calibration: CalibrationInfo | undefined;
  readonly hasNoise: boolean;
  readonly fingerprint: string;
  readonly now: Date;
  readonly maxAgeDays: number;
  readonly force: boolean;
}): CheckDecision {
  const { calibration } = options;
  if (options.force) return { needed: true, reason: 'a new calibration was asked for (force)' };
  if (calibration === undefined) {
    return {
      needed: true,
      reason: options.hasNoise
        ? "pairrun.yml's noise: has no calibration: key (calibrated by hand), so its age and setup are unknown"
        : 'pairrun.yml has no calibration yet',
    };
  }
  if (calibration.fingerprint !== options.fingerprint) {
    return {
      needed: true,
      reason: `the flows or the app setup changed after the calibration of ${calibration.date}`,
    };
  }
  const age = ageInDays(calibration.date, options.now);
  if (age >= options.maxAgeDays) {
    return {
      needed: true,
      reason: `the calibration of ${calibration.date} is ${String(age)} days old (redone at ${String(options.maxAgeDays)})`,
    };
  }
  return {
    needed: false,
    reason: `the calibration of ${calibration.date} still fits: same setup, ${String(age)} day${age === 1 ? '' : 's'} old`,
  };
}

export function runCalibrateCheck(args: CheckArgs, io: CompareIo, now: Date = new Date()): number {
  const configPath = resolve(args.config);
  const text = readText(configPath, args.config);
  const setup = parseConfig(text, args.config);
  const dir = dirname(configPath);
  const fingerprint = calibrationFingerprint(
    text,
    (path) => {
      const file = join(dir, path);
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    },
    args.config,
  );
  const source =
    args.calibrationFrom === undefined
      ? setup
      : parseConfig(
          readText(resolve(args.calibrationFrom), args.calibrationFrom),
          args.calibrationFrom,
        );
  const decision = calibrationDecision({
    calibration: source.calibration,
    hasNoise: Object.keys(source.noise).length > 0,
    fingerprint,
    now,
    maxAgeDays: args.maxAgeDays,
    force: args.force,
  });
  io.stdout(
    `${decision.needed ? 'Calibrate' : 'No calibration needed'}: ${decision.reason}. (Setup ${fingerprint}.)\n`,
  );
  if (args.github) {
    const output = (io.env ?? process.env)['GITHUB_OUTPUT'];
    if (output === undefined || output === '') {
      throw new ConfigError('--github needs $GITHUB_OUTPUT (it runs in a GitHub Actions step)');
    }
    const reason = decision.reason.replaceAll(/[\r\n]+/g, ' ');
    appendFileSync(
      output,
      `needed=${String(decision.needed)}\nreason=${reason}\nfingerprint=${fingerprint}\n`,
    );
  }
  return 0;
}

function readText(path: string, name: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`${name} doesn't exist`);
  }
}
