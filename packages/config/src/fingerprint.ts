/**
 * The setup fingerprint (spec E9): what a calibration was measured on. A
 * `noise:` block describes how much one setup's numbers spread; when the app's
 * start, the flows or the login change, the calibration may no longer fit.
 *
 * It covers `pairrun.yml`'s `app`, `flows`, `auth`, `network`,
 * `test_id_attribute` and `run.profile`, as the file has them (keys sorted, so
 * formatting, comments and the defaults a newer pairrun fills in don't count),
 * then the contents of every flow file and of `auth.setup`. Not the settings
 * that don't change what a run measures (`noise`, `calibration`, `blocking`,
 * `thresholds`, `comment`, `run.mode`, `run.drafts`, `ignore`, `artifacts`),
 * and not the files the flows import.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { parse } from 'yaml';

import { CONFIG_FILE, parseConfig } from './config.js';

/** The top-level settings that change what a run measures. */
const MEASURED_KEYS = ['app', 'flows', 'auth', 'network', 'test_id_attribute'] as const;

/**
 * The fingerprint of the setup `configText` describes: 16 lowercase hex characters.
 * `readFile` gets a path relative to `pairrun.yml`'s folder and returns the file's text,
 * or undefined when it doesn't exist. Throws ConfigFileError when the file isn't valid.
 */
export function calibrationFingerprint(
  configText: string,
  readFile: (path: string) => string | undefined,
  fileName: string = CONFIG_FILE,
): string {
  const config = parseConfig(configText, fileName);
  const raw = (parse(configText) ?? {}) as Record<string, unknown>;
  const settings: Record<string, unknown> = {};
  for (const key of MEASURED_KEYS) {
    if (raw[key] !== undefined) settings[key] = raw[key];
  }
  const run = raw['run'];
  if (isRecord(run) && run['profile'] !== undefined) settings['run.profile'] = run['profile'];

  const files = new Set<string>();
  for (const flow of config.flows) if (flow.kind === 'file') files.add(posix.normalize(flow.file));
  if (config.auth !== undefined) files.add(posix.normalize(config.auth.setup));

  const hash = createHash('sha256');
  hash.update(`pairrun setup 1\n${canonicalJson(settings)}\n`);
  for (const file of [...files].sort()) {
    const text = readFile(file);
    hash.update(`--- ${file}\n`);
    hash.update(text === undefined ? '\u0000missing\n' : `${String(text.length)}\n${text}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/** JSON with every object's keys sorted, so the same settings always give the same text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
