import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppConfig } from '@pairrun/config';
import { describe, expect, it } from 'vitest';

import { baseBuildFile, restoreBuild, saveBuild } from './build-cache.js';

const app = {
  mode: 'commands',
  build: 'npm ci && npm run build',
  start: 'npm start',
} as unknown as AppConfig;

describe("reusing base's build (C1)", () => {
  it('keys the file on the commit, the app settings and the folder', () => {
    const file = baseBuildFile('/c', 'a'.repeat(40), app, 'shop');
    expect(file).toMatch(/^\/c\/base-[0-9a-f]{16}\.tar$/);
    expect(baseBuildFile('/c', 'a'.repeat(40), app, 'shop')).toBe(file);
    expect(baseBuildFile('/c', 'b'.repeat(40), app, 'shop')).not.toBe(file);
    expect(
      baseBuildFile('/c', 'a'.repeat(40), { ...app, build: 'make' } as AppConfig, 'shop'),
    ).not.toBe(file);
    expect(baseBuildFile('/c', 'a'.repeat(40), app, '.')).not.toBe(file);
  });

  it('saves a built worktree without its .git link, and unpacks it into a fresh one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-build-'));
    const built = join(root, 'built');
    mkdirSync(join(built, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(built, 'node_modules', 'x', 'index.js'), 'built');
    writeFileSync(join(built, '.git'), 'gitdir: /somewhere/else');
    const dir = join(root, 'cache');
    const older = join(dir, 'base-0000000000000000.tar');
    mkdirSync(dir);
    writeFileSync(older, 'old');
    const file = baseBuildFile(dir, 'a'.repeat(40), app, '.');
    await saveBuild(file, built);
    // Only the newest build is kept, and no half-written file is left.
    expect(readdirSync(dir)).toEqual([file.split('/').at(-1)]);

    const fresh = join(root, 'fresh');
    mkdirSync(fresh);
    writeFileSync(join(fresh, '.git'), 'gitdir: /the/real/one');
    expect(await restoreBuild(file, fresh)).toBe(true);
    expect(readFileSync(join(fresh, 'node_modules', 'x', 'index.js'), 'utf8')).toBe('built');
    expect(readFileSync(join(fresh, '.git'), 'utf8')).toBe('gitdir: /the/real/one');
  });

  it('reports no saved build, or one that cannot be unpacked, as nothing reused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-build-'));
    expect(await restoreBuild(join(root, 'base-none.tar'), root)).toBe(false);
    const broken = join(root, 'base-broken.tar');
    writeFileSync(broken, 'not a tar file');
    expect(await restoreBuild(broken, root)).toBe(false);
    expect(existsSync(broken)).toBe(true);
  });
});
