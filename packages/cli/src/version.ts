/** pairrun's own version, for `pairrun --version`. */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The version in the nearest package.json named `pairrun` above this file: `packages/cli`'s
 * in the repository (source or tsc output), the published package's own in the npm bundle.
 */
export function pairrunVersion(from: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(from));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === 'pairrun' && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // No package.json here (or not readable): look one folder up.
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return 'unknown';
}
