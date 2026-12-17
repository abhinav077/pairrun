/**
 * Tests for plan-flows.ts (spec B6–B6e): choosing flows from a coverage folder and a real
 * throwaway git repository, and writing coverage from a comparison's runs.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfig, type PairrunConfig } from '@pairrun/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseCoverage, writeCoverage, type CoverageFile } from './coverage.js';
import { git } from './git.js';
import {
  baseRunsFitBase,
  chooseFlows,
  flowFiles,
  ignorePatterns,
  planFlows,
  recordCoverage,
  unknownReason,
} from './plan-flows.js';
import type { RunRecord } from './run-loop.js';

const CONFIG = `version: 1
app:
  start: node server.mjs
flows:
  - perf/shop.spec.ts
auth:
  setup: perf/login.setup.ts
`;

let dir = '';
let repo = '';
const commits = {
  main: '',
  login: '',
  docs: '',
  css: '',
  unused: '',
  later: '',
  flowEdit: '',
  testFlow: '',
};

async function commit(
  branch: string,
  from: string,
  files: Record<string, string>,
): Promise<string> {
  await git(['switch', '--quiet', '--create', branch, from], repo);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  await git(['add', '--all', '.'], repo);
  await git(['commit', '--quiet', '-m', branch], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

function config(text = CONFIG): PairrunConfig {
  return parseConfig(text, 'pairrun.yml');
}

function coverage(commit: string, created = '2026-12-15T10:00:00.000Z'): CoverageFile {
  return {
    schema: 1,
    commit,
    created,
    allFlows: ['browse', 'login'],
    shipped: ['src/LoginForm.tsx', 'src/Grid.tsx', 'src/Unused.tsx'],
    flows: { browse: ['src/Grid.tsx'], login: ['src/LoginForm.tsx', 'src/Grid.tsx'] },
  };
}

beforeAll(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pairrun-plan-')));
  vi.stubEnv('GIT_CEILING_DIRECTORIES', dir);
  repo = join(dir, 'repo');
  await git(['init', '--quiet', '--initial-branch=start', repo], dir);
  await git(['config', 'user.name', 'pairrun test'], repo);
  await git(['config', 'user.email', 'test@example.com'], repo);
  writeFileSync(join(repo, '.keep'), '');
  await git(['add', '.keep'], repo);
  await git(['commit', '--quiet', '-m', 'start'], repo);
  commits.main = await commit('main', 'start', {
    'pairrun.yml': CONFIG,
    'perf/shop.spec.ts': 'flows\n',
    'perf/login.setup.ts': 'login\n',
    'src/LoginForm.tsx': "'use client';\nexport const form = 1;\n",
    'src/Grid.tsx': "'use client';\nexport const grid = 1;\n",
    'src/Unused.tsx': "'use client';\nexport const unused = 1;\n",
    'src/page.tsx': "import { form } from './LoginForm';\n",
    'src/globals.css': 'body {}\n',
    'README.md': 'shop\n',
  });
  commits.login = await commit('login', commits.main, {
    'src/LoginForm.tsx': "'use client';\n2\n",
  });
  commits.docs = await commit('docs', commits.main, { 'README.md': 'more\n', 'docs/a.md': 'x\n' });
  commits.css = await commit('css', commits.main, { 'src/globals.css': 'body { color: red }\n' });
  commits.unused = await commit('unused', commits.main, { 'src/Unused.tsx': "'use client';\n2\n" });
  // main moves on: a server file changes after the coverage's commit.
  commits.later = await commit('later', commits.main, { 'src/page.tsx': '// changed\n' });
  commits.flowEdit = await commit('flow-edit', commits.main, { 'perf/helpers.ts': 'help\n' });
  commits.testFlow = await commit('test-flow', commits.main, { 'perf/cart.test.ts': 'cart\n' });
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function coverageDir(...files: CoverageFile[]): string {
  const folder = mkdtempSync(join(dir, 'coverage-'));
  for (const file of files) writeCoverage(folder, file);
  return folder;
}

const plan = (base: string, pr: string, folder: string, off = false) =>
  planFlows({ root: repo, base, pr, config: config(), appPath: '.', coverageDir: folder, off });

describe('planFlows', () => {
  it('runs only the flows that load the changed file', async () => {
    const result = await plan(commits.main, commits.login, coverageDir(coverage(commits.main)));
    expect(result.selection).toEqual({
      reason: 'selected',
      coverageFrom: commits.main,
      reached: ['login'],
      notReached: ['browse'],
    });
    expect(result.coverage?.commit).toBe(commits.main);
    expect(result.line).toBe(`coverage from ${commits.main.slice(0, 7)}: the changes reach login`);
  });

  it('skips a PR that only changes ignored files, even without coverage', async () => {
    const result = await plan(commits.main, commits.docs, coverageDir());
    expect(result.selection).toEqual({ reason: 'ignored', files: ['README.md', 'docs/a.md'] });
    expect(result.line).toMatch(
      /only changes files pairrun.yml's ignore lists .*nothing to measure/,
    );
  });

  it('never skips a changed flow file as ignored, even one named *.test.ts', async () => {
    // A real test file used as a flow (M16) often matches the default ignore's **/*.test.*.
    const withTestFlow = config(
      CONFIG.replace('  - perf/shop.spec.ts', '  - perf/shop.spec.ts\n  - perf/cart.test.ts'),
    );
    const result = await planFlows({
      root: repo,
      base: commits.main,
      pr: commits.testFlow,
      config: withTestFlow,
      appPath: '.',
      coverageDir: coverageDir(coverage(commits.main)),
      off: false,
    });
    expect(result.selection.reason).not.toBe('ignored');
    // The same file, not a flow, is ignored as before.
    expect((await plan(commits.main, commits.testFlow, coverageDir())).selection).toEqual({
      reason: 'ignored',
      files: ['perf/cart.test.ts'],
    });
  });

  it('says "not covered" for a file no flow loads', async () => {
    const result = await plan(commits.main, commits.unused, coverageDir(coverage(commits.main)));
    expect(result.selection).toMatchObject({ reason: 'not-covered', files: ['src/Unused.tsx'] });
  });

  it('runs every flow for styles, and says why', async () => {
    const result = await plan(commits.main, commits.css, coverageDir(coverage(commits.main)));
    expect(result.selection).toMatchObject({
      reason: 'all-unknown',
      unknown: { path: 'src/globals.css', why: 'not-in-coverage' },
    });
    expect(unknownReason(result.selection)).toBe(
      "`src/globals.css` isn't in the browser coverage (server code, styles, config or a new file), so every flow ran",
    );
  });

  it("counts the default branch's changes since an older coverage", async () => {
    // A PR from `later` changing only LoginForm: the coverage is main's, and page.tsx changed
    // between main and the merge base, so every flow runs.
    const pr = await commit('login-later', commits.later, {
      'src/LoginForm.tsx': "'use client';\n3\n",
    });
    const result = await plan(commits.later, pr, coverageDir(coverage(commits.main)));
    expect(result.selection).toMatchObject({
      reason: 'all-unknown',
      coverageFrom: commits.main,
      unknown: { path: 'src/page.tsx' },
    });
  });

  it('ignores coverage of a commit that is not an ancestor', async () => {
    const result = await plan(commits.main, commits.login, coverageDir(coverage(commits.later)));
    expect(result.selection).toEqual({ reason: 'no-coverage' });
    expect(result.line).toMatch(/no coverage yet/);
  });

  it('is off for A/A and when asked', async () => {
    const folder = coverageDir(coverage(commits.main));
    expect((await plan(commits.main, commits.main, folder)).selection).toEqual({ reason: 'off' });
    expect((await plan(commits.main, commits.login, folder, true)).selection).toEqual({
      reason: 'off',
    });
  });

  it('runs every flow when git fails', async () => {
    const result = await plan('f'.repeat(40), commits.login, coverageDir());
    expect(result.selection).toEqual({ reason: 'no-coverage' });
    expect(result.line).toMatch(/couldn't work out which flows/);
  });
});

describe('the pieces', () => {
  it('applies ignore inside the app folder too', () => {
    expect(ignorePatterns(config(), 'apps/web')).toEqual([
      '**/*.md',
      'docs/**',
      '**/*.test.*',
      'apps/web/**/*.md',
      'apps/web/docs/**',
      'apps/web/**/*.test.*',
    ]);
    expect(ignorePatterns(config(), '.')).toEqual(['**/*.md', 'docs/**', '**/*.test.*']);
  });

  it('lists the flow files and auth.setup from the top', () => {
    expect(flowFiles(config(), 'apps/web')).toEqual([
      'apps/web/perf/shop.spec.ts',
      'apps/web/perf/login.setup.ts',
    ]);
  });

  it('keeps every flow when a selection would leave none', () => {
    const flows = [{ name: 'a' }, { name: 'b' }];
    expect(
      chooseFlows(
        { reason: 'selected', coverageFrom: 'x', reached: ['a'], notReached: ['b'] },
        flows,
      ),
    ).toEqual({ run: [{ name: 'a' }], notRun: [{ name: 'b' }] });
    expect(
      chooseFlows(
        { reason: 'selected', coverageFrom: 'x', reached: [], notReached: ['a', 'b'] },
        flows,
      ),
    ).toEqual({ run: flows, notRun: [] });
    expect(chooseFlows({ reason: 'off' }, flows)).toEqual({ run: flows, notRun: [] });
  });

  it("knows when base's runs used the PR's own flows", async () => {
    const yaml = config();
    expect(await baseRunsFitBase(repo, commits.main, commits.login, yaml, 'pairrun.yml')).toBe(
      true,
    );
    expect(await baseRunsFitBase(repo, commits.main, commits.main, yaml, 'pairrun.yml')).toBe(true);
    expect(await baseRunsFitBase(repo, commits.main, commits.flowEdit, yaml, 'pairrun.yml')).toBe(
      false,
    );
  });
});

const run = (
  flow: string,
  side: 'base' | 'pr',
  kind: RunRecord['kind'],
  loaded: string[] | undefined,
  failed = false,
): RunRecord => ({
  flow,
  side,
  kind,
  pair: 0,
  sequence: 0,
  steps: [],
  duration: 1,
  blockedHosts: [],
  ...(failed ? { failure: { message: 'boom' } } : {}),
  ...(loaded === undefined ? {} : { evidence: { steps: [], loaded } }),
});

describe('recordCoverage', () => {
  it("records base's diagnostic runs of flows that passed, merged with the earlier file", async () => {
    const folder = coverageDir();
    const earlier: CoverageFile = {
      ...coverage(commits.main),
      allFlows: ['browse', 'login', 'old'],
      flows: { old: ['src/Unused.tsx'] },
    };
    const file = await recordCoverage({
      root: repo,
      commit: commits.main,
      appPath: '.',
      coverageDir: folder,
      allFlows: ['browse', 'login', 'broken'],
      runs: [
        run('browse', 'base', 'diagnostic', ['src/Grid.tsx', 'webpack-only/thing.ts']),
        run('browse', 'base', 'diagnostic', ['src/Grid.tsx']),
        run('browse', 'pr', 'diagnostic', ['src/LoginForm.tsx']),
        run('browse', 'base', 'timing', ['src/Unused.tsx']),
        run('login', 'base', 'diagnostic', ['src/LoginForm.tsx']),
        run('login', 'base', 'diagnostic', undefined),
        run('broken', 'base', 'diagnostic', ['src/Grid.tsx'], true),
      ],
      shipped: ['src/Unused.tsx'],
      earlier,
      now: new Date('2026-12-15T12:00:00Z'),
    });
    expect(file).toBe(join(folder, `coverage-${commits.main}.json`));
    expect(parseCoverage(file ?? '')).toEqual({
      schema: 2,
      commit: commits.main,
      created: '2026-12-15T12:00:00.000Z',
      allFlows: ['broken', 'browse', 'login', 'old'],
      shipped: ['src/Grid.tsx', 'src/LoginForm.tsx', 'src/Unused.tsx'],
      flows: { browse: ['src/Grid.tsx'], old: ['src/Unused.tsx'] },
    });
  });

  it("records each flow's server coverage with the build's (spec B6h)", async () => {
    const served = (ran: Record<string, [number, number][]>): RunRecord['serverCoverage'] => ({
      ran,
      loaded: ['src/page.tsx', 'src/Grid.tsx'],
    });
    const withServer = (
      flow: string,
      server: RunRecord['serverCoverage'] | undefined,
    ): RunRecord => ({
      ...run(flow, 'base', 'diagnostic', ['src/Grid.tsx']),
      ...(server === undefined ? {} : { serverCoverage: server }),
    });
    const runs = [
      withServer('browse', served({ 'src/page.tsx': [[1, 1]] })),
      withServer('browse', served({ 'src/page.tsx': [[1, 1]], 'src/Grid.tsx': [[2, 2]] })),
      withServer('login', served({})),
      withServer('login', undefined),
    ];
    const record = (folder: string, build?: RunRecord['serverCoverage']) =>
      recordCoverage({
        root: repo,
        commit: commits.main,
        appPath: '.',
        coverageDir: folder,
        allFlows: ['browse', 'login'],
        runs,
        shipped: [],
        ...(build === undefined ? {} : { build }),
        now: new Date('2026-12-17T12:00:00Z'),
      });
    const folder = coverageDir();
    const file = await record(folder, {
      ran: { 'src/Unused.tsx': [[1, 2]] },
      loaded: ['src/Unused.tsx'],
    });
    expect(parseCoverage(file ?? '')?.server).toEqual({
      loaded: ['src/Grid.tsx', 'src/Unused.tsx', 'src/page.tsx'],
      build: { 'src/Unused.tsx': [[1, 2]] },
      // login is left out: one of its runs had no server coverage.
      flows: { browse: { 'src/Grid.tsx': [[2, 2]], 'src/page.tsx': [[1, 1]] } },
    });
    // A restored build: the earlier file of the same commit has what the build ran.
    expect(parseCoverage((await record(folder)) ?? '')?.server?.build).toEqual({
      'src/Unused.tsx': [[1, 2]],
    });
    // Nothing to go on: no server section.
    expect(parseCoverage((await record(coverageDir())) ?? '')?.server).toBeUndefined();
  });

  it('runs only the flows a server change reaches, from git (spec B6h)', async () => {
    const withServer: CoverageFile = {
      ...coverage(commits.main),
      schema: 2,
      server: {
        loaded: ['src/page.tsx'],
        build: {},
        flows: { browse: { 'src/page.tsx': [[1, 1]] }, login: {} },
      },
    };
    const result = await plan(commits.main, commits.later, coverageDir(withServer));
    expect(result.selection).toEqual({
      reason: 'selected',
      coverageFrom: commits.main,
      reached: ['browse'],
      notReached: ['login'],
    });
    const atLoad: CoverageFile = {
      ...withServer,
      server: { loaded: ['src/page.tsx'], build: {}, flows: { browse: {}, login: {} } },
    };
    const all = await plan(commits.main, commits.later, coverageDir(atLoad));
    expect(all.line).toBe(
      'src/page.tsx:1 runs when the module loads, or ran in no flow, so every flow ran',
    );
  });

  it('writes nothing when no flow could be recorded', async () => {
    const folder = coverageDir();
    expect(
      await recordCoverage({
        root: repo,
        commit: commits.main,
        appPath: '.',
        coverageDir: folder,
        allFlows: ['a'],
        runs: [run('a', 'base', 'diagnostic', ['src/Grid.tsx'], true)],
        shipped: [],
        now: new Date(),
      }),
    ).toBeUndefined();
  });
});
