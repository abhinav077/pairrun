import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { shippedSources } from './shipped-sources.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, path: string, content: unknown): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), JSON.stringify(content));
}

describe('shippedSources', () => {
  it("lists the app's own sources of browser maps, not dependencies or server maps", () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-maps-'));
    dirs.push(root);
    write(root, '.next/static/chunks/a.js.map', {
      sources: [
        'turbopack:///[project]/src/components/A.tsx',
        'turbopack:///[project]/node_modules/react/index.js',
        'webpack://_N_E/./src/ignored.ts',
      ],
      ignoreList: [2],
    });
    write(root, '.next/static/chunks/b.js.map', {
      sections: [{ map: { sources: ['webpack://_N_E/./src/components/B.tsx'] } }],
    });
    write(root, '.next/server/chunks/s.js.map', { sources: ['src/lib/db.ts'] });
    write(root, 'node_modules/x/dist/x.js.map', { sources: ['src/x.ts'] });
    writeFileSync(join(root, '.next/static/chunks/broken.js.map'), '{');
    expect(shippedSources(root)).toEqual(['src/components/A.tsx', 'src/components/B.tsx']);
  });

  it('gives nothing for a folder without maps, or one that is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-maps-'));
    dirs.push(root);
    expect(shippedSources(root)).toEqual([]);
    expect(shippedSources(join(root, 'nope'))).toEqual([]);
  });
});
