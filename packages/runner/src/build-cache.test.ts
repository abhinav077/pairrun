import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { AppConfig } from '@pairrun/config';
import { describe, expect, it } from 'vitest';

import { baseBuildFile, commitBuildFile, restoreBuild, saveBuild } from './build-cache.js';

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
    // A secret set since the build was saved may go into it (§13 A7b: "add it and run again").
    expect(baseBuildFile('/c', 'a'.repeat(40), app, 'shop', ['APP_SECRET'])).not.toBe(file);
  });

  it('saves a built worktree without its .git link, and unpacks it into a fresh one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-build-'));
    const built = join(root, 'built');
    mkdirSync(join(built, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(built, 'node_modules', 'x', 'index.js'), 'built');
    writeFileSync(join(built, '.git'), 'gitdir: /somewhere/else');
    const dir = join(root, 'cache');
    mkdirSync(dir);
    for (const [i, name] of ['oldest', 'older'].entries()) {
      writeFileSync(join(dir, `base-${name}.tar`), 'old');
      utimesSync(join(dir, `base-${name}.tar`), 1000 + i, 1000 + i);
    }
    const file = baseBuildFile(dir, 'a'.repeat(40), app, '.');
    await saveBuild(file, built);
    // The newest two are kept (a bisection can have two merge bases), and no half-written file.
    expect(readdirSync(dir).sort()).toEqual([basename(file), 'base-older.tar'].sort());

    const fresh = join(root, 'fresh');
    mkdirSync(fresh);
    writeFileSync(join(fresh, '.git'), 'gitdir: /the/real/one');
    expect(await restoreBuild(file, fresh)).toBe(true);
    expect(readFileSync(join(fresh, 'node_modules', 'x', 'index.js'), 'utf8')).toBe('built');
    expect(readFileSync(join(fresh, '.git'), 'utf8')).toBe('gitdir: /the/real/one');
  });

  it("keeps the 3 newest builds of a PR's commits, apart from base's (F7h)", async () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-build-'));
    const built = join(root, 'built');
    const dir = join(root, 'cache');
    mkdirSync(built);
    mkdirSync(dir);
    const base = baseBuildFile(dir, 'f'.repeat(40), app, '.');
    writeFileSync(base, 'base');
    const files = ['a', 'b', 'c', 'd'].map((c) => commitBuildFile(dir, c.repeat(40), app, '.'));
    for (const [i, file] of files.entries()) {
      await saveBuild(file, built);
      utimesSync(file, 1000 + i, 1000 + i);
    }
    const name = (path: string) => path.split('/').at(-1);
    expect(readdirSync(dir).sort()).toEqual([base, ...files.slice(1)].map(name).sort());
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
