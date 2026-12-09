/**
 * `node app-mode.js <pairrun.yml>` prints how the app starts: `compose` or
 * `commands`, or `unknown` when the file can't be read. The Action sets up
 * Docker's build cache (C1) only for Compose apps. It reads the PR's copy of
 * the file; the comparison itself reads base's when base has one.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { parseConfig } from '@pairrun/config';

export function appMode(file: string): 'compose' | 'commands' | 'unknown' {
  try {
    return parseConfig(readFileSync(file, 'utf8'), file).app.mode;
  } catch {
    return 'unknown';
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(`${appMode(process.argv[2] ?? 'pairrun.yml')}\n`);
}
