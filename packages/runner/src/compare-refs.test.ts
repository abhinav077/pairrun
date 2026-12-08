/**
 * The two-commit comparison end to end, on a tiny app in a temporary git
 * repository: plain commands, no database, a real browser, no Docker. The
 * example shop, with its database and Docker Compose, runs in CI's compare
 * jobs instead.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { compareRefs, UsageError, type CompareRefsOptions } from './compare-refs.js';

const CONFIG = `version: 1
app:
  start: node server.mjs
  ready: /healthz
flows:
  - url: /
`;

const SERVER = `import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Tiny</title><h1>Hello from the tiny app</h1>');
}).listen(Number(process.env.PORT));
`;

const BROKEN = `console.error('the tiny app is broken');
process.exit(1);
`;

let root = '';
let repo = '';
let cache = '';

/** git in the test repository, without the GIT_* variables a hook may have set. */
function git(...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: repo, env, encoding: 'utf8' },
  ).trim();
}

function write(file: string, text: string): void {
  writeFileSync(join(repo, file), text);
}

function options(base: string, pr: string): CompareRefsOptions {
  return {
    cwd: repo,
    base,
    pr,
    configFile: 'pairrun.yml',
    pairs: 2,
    outDir: join(root, 'out'),
    log: () => undefined,
    env: { ...process.env, PAIRRUN_CACHE_DIR: cache },
  };
}

/** pairrun's folder for the test repository: the only one in the cache folder. */
function workDir(): string {
  const [only, ...others] = readdirSync(cache);
  if (only === undefined || others.length > 0) throw new Error('expected one folder');
  return join(cache, only);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pairrun-compare-refs-'));
  repo = join(root, 'repo');
  cache = join(root, 'cache');
  mkdirSync(repo);
  git('init', '--quiet', '--initial-branch=main');
  write('pairrun.yml', CONFIG);
  write('server.mjs', SERVER);
  git('add', '.');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'tiny app');
  // A PR whose app doesn't start...
  git('switch', '--quiet', '--create', 'broken');
  write('server.mjs', BROKEN);
  git('commit', '--quiet', '--no-gpg-sign', '--all', '-m', 'break it');
  // ...and one made from it that fixes it, so its merge base (base) is broken.
  git('switch', '--quiet', '--create', 'fixed');
  write('server.mjs', SERVER);
  git('commit', '--quiet', '--no-gpg-sign', '--all', '-m', 'fix it');
  git('switch', '--quiet', 'main');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('compareRefs', () => {
  it('checks out, starts and compares two commits, then removes everything', async () => {
    const lines: string[] = [];
    const result = await compareRefs({
      ...options('main', 'main'),
      log: (line) => lines.push(line),
    });

    expect(result.kind).toBe('compared');
    if (result.kind !== 'compared') return;
    expect(result.base.sha).toBe(result.pr.sha);
    expect(result.configFrom).toBe('base');
    expect(result.comparison.flows.map((flow) => [flow.name, flow.status])).toEqual([
      ['/', 'measured'],
    ]);
    const timing = result.comparison.runs.filter((run) => run.kind === 'timing');
    expect(timing).toHaveLength(4);
    expect(timing.every((run) => run.failure === undefined && run.metrics !== undefined)).toBe(
      true,
    );
    expect(lines).toContain('pairrun: cleaning up…');

    // Nothing left: no worktrees, no lock, no pid files.
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(workDir())).toEqual([]);
  }, 120_000);

  it("reports the PR's app failing to start as the result, not as an error", async () => {
    const result = await compareRefs(options('main', 'broken'));
    expect(result.kind).toBe('pr-failed');
    if (result.kind !== 'pr-failed') return;
    expect(result.stage).toBe('start');
    expect(result.message).toMatch(/exited before it was ready/);
    expect(readdirSync(workDir())).toEqual([]);
  }, 120_000);

  it("throws when base's app doesn't start: that's not the PR's fault", async () => {
    await expect(compareRefs(options('broken', 'fixed'))).rejects.toMatchObject({
      name: 'AppStageError',
      side: 'base',
      stage: 'start',
    });
    expect(readdirSync(workDir())).toEqual([]);
  }, 120_000);

  it('refuses an unknown ref and a pairrun.yml neither commit has', async () => {
    await expect(compareRefs(options('main', 'no-such-branch'))).rejects.toBeInstanceOf(UsageError);
    await expect(
      compareRefs({ ...options('main', 'main'), configFile: 'nope.yml' }),
    ).rejects.toThrow(/Neither commit has nope\.yml/);
  });

  it("refuses to run while another comparison holds the lock, and takes over a dead one's", async () => {
    const lock = join(workDir(), 'lock');
    writeFileSync(lock, `${String(process.pid)}\n`);
    await expect(compareRefs(options('main', 'main'))).rejects.toThrow(
      /Another pairrun comparison is running/,
    );
    // A process that has ended: its lock is taken over.
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(lock, `${String(ended)}\n`);
    const result = await compareRefs(options('main', 'broken'));
    expect(result.kind).toBe('pr-failed');
    expect(readdirSync(workDir())).toEqual([]);
  }, 120_000);
});
