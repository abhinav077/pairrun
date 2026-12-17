/**
 * `pairrun warm` and flow selection end to end (spec B6, C1b), on a tiny app in a temporary
 * git repository: two pages, each loading its own script with a source map, and a third
 * script no flow loads. A real browser, plain commands, no Docker.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { compareRefs, type CompareRefsOptions } from './compare-refs.js';
import { parseCoverage } from './coverage.js';
import { warm } from './warm.js';

const CONFIG = `version: 1
app:
  build: node build.mjs
  start: node server.mjs
  ready: /healthz
flows:
  - url: /
  - url: /other
`;

// Pages load public/<name>.js; each script's map names its source in src/.
const SERVER = `import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
function otherScript() {
  return 'second';
}
createServer((request, response) => {
  const url = request.url ?? '/';
  if (url === '/healthz') return response.end('ok');
  if (url.endsWith('.js') || url.endsWith('.map')) {
    response.setHeader('content-type', url.endsWith('.js') ? 'text/javascript' : 'application/json');
    return response.end(readFileSync('public' + url));
  }
  const script = url === '/other' ? otherScript() : 'first';
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Tiny</title><h1>Hi</h1><script src="/' + script + '.js"></script>');
}).listen(Number(process.env.PORT));
`;

// The "build": writes each script and its map from src/.
const BUILD = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('public', { recursive: true });
// The paths are put together, so no string names a source (that would count as an importer).
for (const [name, part] of [['first', 'one'], ['second', 'two'], ['third', 'three']]) {
  const source = 'src/widget-' + part + '.ts';
  const code = readFileSync(source, 'utf8').replace(/: number/g, '');
  writeFileSync('public/' + name + '.js', code + '\\n//# sourceMappingURL=' + name + '.js.map\\n');
  writeFileSync('public/' + name + '.js.map', JSON.stringify({ version: 3, sources: [source], names: [], mappings: 'AAAA' }));
}
`;

let root = '';
let repo = '';
let cache = '';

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

function branch(name: string, from: string, files: Record<string, string>): void {
  git('switch', '--quiet', '--create', name, from);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  git('add', '--all', '.');
  git('commit', '--quiet', '--no-gpg-sign', '-m', name);
}

const env = (): NodeJS.ProcessEnv => ({ ...process.env, PAIRRUN_CACHE_DIR: cache });

function options(base: string, pr: string): CompareRefsOptions {
  return {
    cwd: repo,
    base,
    pr,
    configFile: 'pairrun.yml',
    defaultPairs: 20,
    pairs: 2,
    memory: false,
    outDir: join(root, 'out'),
    buildCache: join(root, 'builds'),
    coverageCache: join(root, 'coverage'),
    log: () => undefined,
    env: env(),
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pairrun-warm-'));
  repo = join(root, 'repo');
  cache = join(root, 'cache');
  mkdirSync(repo);
  git('init', '--quiet', '--initial-branch=start');
  writeFileSync(join(repo, '.gitignore'), 'public/\n');
  git('add', '.gitignore');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'start');
  branch('main', 'start', {
    'pairrun.yml': CONFIG,
    'server.mjs': SERVER,
    'build.mjs': BUILD,
    'src/widget-one.ts': 'window.one = 1;\n',
    'src/widget-two.ts': 'window.two = 2;\n',
    'src/widget-three.ts': 'window.three = 3;\n',
  });
  branch('change-one', 'main', { 'src/widget-one.ts': 'window.one = 11;\n' });
  branch('change-three', 'main', { 'src/widget-three.ts': 'window.three = 33;\n' });
  branch('change-server', 'main', { 'server.mjs': `${SERVER}// a comment\n` });
  branch('change-other-server', 'main', {
    'server.mjs': SERVER.replace("return 'second';", "return 'sec' + 'ond';"),
  });
  git('switch', '--quiet', 'main');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('warm', () => {
  it('builds and saves the commit, and records which files each flow loads', async () => {
    const lines: string[] = [];
    const result = await warm({
      cwd: repo,
      ref: 'main',
      configFile: 'pairrun.yml',
      buildCache: join(root, 'builds'),
      coverageCache: join(root, 'coverage'),
      env: env(),
      log: (line) => lines.push(line),
    });
    const main = git('rev-parse', 'main');
    expect(result).toMatchObject({
      commit: main,
      reusedBuild: false,
      flows: [{ name: '/' }, { name: '/other' }],
      coverageFile: join(root, 'coverage', `coverage-${main}.json`),
    });
    expect(parseCoverage(result.coverageFile ?? '')).toMatchObject({
      commit: main,
      allFlows: ['/', '/other'],
      shipped: ['src/widget-one.ts', 'src/widget-three.ts', 'src/widget-two.ts'],
      flows: { '/': ['src/widget-one.ts'], '/other': ['src/widget-two.ts'] },
      // B6h: the request handler (lines 6–16) ran in both flows, otherScript (3–5) in /other.
      server: {
        loaded: ['build.mjs', 'server.mjs'],
        build: {},
        flows: {
          '/': { 'server.mjs': [[6, 16]] },
          '/other': {
            'server.mjs': [
              [3, 5],
              [6, 16],
            ],
          },
        },
      },
    });
    expect(readdirSync(join(root, 'builds'))).toHaveLength(1);
    expect(lines).toContain('pairrun: cleaning up…');
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);

    // Again: the saved build is reused.
    const again = await warm({
      cwd: repo,
      ref: 'main',
      configFile: 'pairrun.yml',
      buildCache: join(root, 'builds'),
      coverageCache: join(root, 'coverage'),
      env: env(),
      log: () => undefined,
    });
    expect(again).toMatchObject({ reusedBuild: true, buildMs: 0 });
  }, 120_000);

  it('lets a PR run only the flow it reaches, reusing the saved build', async () => {
    const result = await compareRefs(options('main', 'change-one'));
    expect(result).toMatchObject({
      kind: 'compared',
      reusedBaseBuild: true,
      selection: { reason: 'selected', ran: ['/'], notRun: ['/other'] },
    });
    if (result.kind !== 'compared') return;
    expect(new Set(result.comparison.runs.map((run) => run.flow))).toEqual(new Set(['/']));
  }, 120_000);

  it('says "not covered" without building when no flow loads the change', async () => {
    const result = await compareRefs(options('main', 'change-three'));
    expect(result).toMatchObject({
      kind: 'not-run',
      selection: { reason: 'not-covered', files: ['src/widget-three.ts'] },
    });
  }, 120_000);

  it('runs every flow for a change to server code', async () => {
    const result = await compareRefs({
      ...options('main', 'change-server'),
      mode: 'quick',
      pairs: 1,
    });
    expect(result).toMatchObject({
      kind: 'compared',
      selection: {
        reason: 'all-unknown',
        ran: ['/', '/other'],
        notRun: [],
        // Added after the request handler's last line: code that runs when the module loads.
        unknown: { path: 'server.mjs', why: 'server-module-level', line: 17, count: 1 },
      },
    });
  }, 120_000);

  it('runs only the flows whose server code changed (B6h)', async () => {
    const result = await compareRefs({
      ...options('main', 'change-other-server'),
      mode: 'quick',
      pairs: 1,
    });
    expect(result).toMatchObject({
      kind: 'compared',
      selection: { reason: 'selected', ran: ['/other'], notRun: ['/'] },
    });
  }, 120_000);

  it('fails when the commit has no pairrun.yml', async () => {
    await expect(
      warm({
        cwd: repo,
        ref: 'start',
        configFile: 'pairrun.yml',
        env: env(),
        log: () => undefined,
      }),
    ).rejects.toThrow(/Neither commit has pairrun.yml/);
    expect(existsSync(join(repo, 'pairrun.yml'))).toBe(true);
  }, 60_000);
});
