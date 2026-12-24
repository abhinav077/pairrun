/**
 * The two-commit comparison end to end, on a tiny app in a temporary git
 * repository: plain commands, no database, a real browser, no Docker. The
 * example shop, with its database and Docker Compose, runs in CI's compare
 * jobs instead.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { calibrationFingerprint, parseConfig } from '@pairrun/config';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppStageError } from './app-side.js';
import {
  calibrationStatus,
  compareRefs,
  comparisonProbe,
  noiseFromTip,
  probeNotes,
  processStart,
  readConfig,
  seedSide,
  takeLock,
  UsageError,
  type CompareRefsOptions,
  type GuessedSetup,
  type GuessInput,
} from './compare-refs.js';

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

/** The tiny app, refusing to start without a setting (§13 A7b). */
const SECRET_SERVER = `if (!process.env.APP_SECRET) {
  console.error('Error: APP_SECRET is not set');
  process.exit(1);
}
${SERVER}`;

const BROKEN = `console.error('the tiny app is broken');
process.exit(1);
`;

/** The tiny app's config with a flow file, a login and a build of its own. */
function config(extra: { flow?: string; setup?: string; build?: string }): string {
  return [
    'version: 1',
    'app:',
    '  start: node server.mjs',
    '  ready: /healthz',
    ...(extra.build === undefined ? [] : [`  build: ${JSON.stringify(extra.build)}`]),
    ...(extra.setup === undefined ? [] : ['auth:', `  setup: ${extra.setup}`]),
    'flows:',
    extra.flow === undefined ? '  - url: /' : `  - ${extra.flow}`,
    '',
  ].join('\n');
}

// Flow files get pairrun's `test` from where its module hook puts it: Vitest's
// own module loader bypasses the hook that answers `import … from '@playwright/test'`.
const TEST_API = "const { test } = globalThis[Symbol.for('pairrun.flowApi')];";

const HOME_FLOW = `${TEST_API}
test('home', async ({ page }) => {
  await page.goto('/');
});
`;

// A login that starts a call without `await`, which then fails.
const STRAY_SETUP = `${TEST_API}
test('log in', async () => {
  void Promise.reject(new Error('the login forgot an await'));
  await new Promise((done) => setTimeout(done, 100));
});
`;

// B3b and B1b: a login that leaves a value in IndexedDB (and a file in OPFS, which can't be
// kept), and a flow that needs the value back and finds the page by its data-test attribute.
const STATE_SERVER = `import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Tiny</title><h1 data-test="greeting">Hello</h1>');
}).listen(Number(process.env.PORT));
`;

const STATE_SETUP = `${TEST_API}
test('log in', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    await new Promise((done, fail) => {
      const open = indexedDB.open('pairrun-test', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('kv');
      open.onerror = () => fail(open.error);
      open.onsuccess = () => {
        const write = open.result.transaction('kv', 'readwrite');
        write.objectStore('kv').put('logged in', 'session');
        write.onerror = () => fail(write.error);
        write.oncomplete = () => {
          open.result.close();
          done();
        };
      };
    });
    const root = await navigator.storage.getDirectory();
    await root.getFileHandle('data.sqlite', { create: true });
  });
});
`;

const STATE_FLOW = `${TEST_API}
test('state', async ({ page }) => {
  await page.goto('/');
  const session = await page.evaluate(
    () =>
      new Promise((done, fail) => {
        const open = indexedDB.open('pairrun-test', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('kv');
        open.onerror = () => fail(open.error);
        open.onsuccess = () => {
          const read = open.result.transaction('kv').objectStore('kv').get('session');
          read.onerror = () => fail(read.error);
          read.onsuccess = () => {
            open.result.close();
            done(read.result ?? null);
          };
        };
      }),
  );
  if (session !== 'logged in') throw new Error('IndexedDB was not restored: ' + String(session));
  await page.getByTestId('greeting').waitFor({ timeout: 5000 });
});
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
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
}

function options(base: string, pr: string): CompareRefsOptions {
  return {
    cwd: repo,
    base,
    pr,
    configFile: 'pairrun.yml',
    defaultPairs: 20,
    pairs: 2,
    outDir: join(root, 'out'),
    log: () => undefined,
    env: { ...process.env, PAIRRUN_CACHE_DIR: cache },
  };
}

/** What's left in pairrun's folder, apart from the flow coverage it keeps on purpose (B6). */
function leftovers(): string[] {
  return readdirSync(workDir()).filter((name) => name !== 'coverage');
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

  const branch = (name: string, from: string, files: Record<string, string>): void => {
    git('switch', '--quiet', '--create', name, from);
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('add', '--all', '.');
    git('commit', '--quiet', '--no-gpg-sign', '-m', name);
  };
  // A PR whose app doesn't start the first time.
  branch('flaky-start', 'main', {
    'server.mjs': `import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync('tried')) {
  writeFileSync('tried', '');
  console.error('not this time');
  process.exit(1);
}
${SERVER}`,
  });
  // A flow file, and a PR that renames it while pairrun.yml still lists the old name.
  branch('with-flow', 'main', {
    'pairrun.yml': config({ flow: 'perf/home.spec.mjs' }),
    'perf/home.spec.mjs': HOME_FLOW,
  });
  git('switch', '--quiet', '--create', 'renamed-flow');
  git('mv', 'perf/home.spec.mjs', 'perf/home.flow.mjs');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'rename the flow');
  // pairrun.yml listing a flow file neither commit has.
  branch('missing-flow', 'main', { 'pairrun.yml': config({ flow: 'perf/nope.spec.mjs' }) });
  // A login with a stray error.
  branch('stray-login', 'main', {
    'pairrun.yml': config({ setup: 'perf/login.setup.mjs' }),
    'perf/login.setup.mjs': STRAY_SETUP,
  });
  // A build that takes a minute, to stop with Ctrl-C.
  branch('slow-build', 'main', {
    'pairrun.yml': config({ build: 'node -e "setTimeout(() => {}, 60000)"' }),
  });
  // A login kept in IndexedDB, and a custom test-id attribute.
  branch('browser-state', 'main', {
    'pairrun.yml': `${config({ setup: 'perf/login.setup.mjs', flow: 'perf/state.spec.mjs' })}test_id_attribute: data-test\n`,
    'server.mjs': STATE_SERVER,
    'perf/login.setup.mjs': STATE_SETUP,
    'perf/state.spec.mjs': STATE_FLOW,
  });
  // A PR that branched before main was calibrated (G6b).
  branch('old-pr', 'main', { 'notes.txt': 'a change\n' });
  branch('calibrated', 'main', {
    'pairrun.yml': `${CONFIG}noise:\n  /:\n    lcp: "6.1%"\n`,
  });
  // B6e: a PR that only changes docs, and one that only changes a script no flow loads.
  branch('docs-only', 'main', { 'README.md': 'docs\n' });
  branch('unused-script', 'main', { 'public/unused.js': 'one\n' });
  branch('unused-script-pr', 'unused-script', { 'public/unused.js': 'two\n' });
  // A7: the same app without pairrun.yml, and PRs from it.
  git('switch', '--quiet', '--create', 'no-config', 'main');
  git('rm', '--quiet', 'pairrun.yml');
  write('server.mjs', SECRET_SERVER);
  git('commit', '--quiet', '--no-gpg-sign', '--all', '-m', 'no pairrun.yml');
  branch('no-config-pr', 'no-config', { 'server.mjs': `${SECRET_SERVER}// changed\n` });
  branch('no-config-broken', 'no-config', {
    'server.mjs': "console.error('NEW_KEY is not set');\nprocess.exit(1);\n",
  });
  branch('config-later', 'no-config', { 'pairrun.yml': CONFIG });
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
    expect(leftovers()).toEqual([]);
    // Base's diagnostic runs are the commit's coverage (B6); an A/A run selects nothing.
    expect(result.selection).toEqual({ reason: 'off', ran: ['/'], notRun: [] });
    expect(lines.some((line) => line.startsWith("pairrun: saved base's flow coverage"))).toBe(true);
    const [file] = readdirSync(join(workDir(), 'coverage'));
    expect(file).toBe(`coverage-${result.base.sha}.json`);
  }, 120_000);

  it('builds nothing for a PR that only changes ignored files, or files no flow loads (B6e)', async () => {
    const lines: string[] = [];
    const docs = await compareRefs({
      ...options('main', 'docs-only'),
      log: (line) => lines.push(line),
    });
    expect(docs).toMatchObject({
      kind: 'not-run',
      selection: { reason: 'ignored', ran: [], files: ['README.md'] },
      buildMs: {},
    });
    expect(lines).toContain(
      "pairrun: this PR only changes files pairrun.yml's ignore lists (README.md): nothing to measure",
    );

    // A coverage file that says the script ships but no flow loads it.
    const coverageCache = join(root, 'coverage-not-covered');
    const base = git('rev-parse', 'unused-script');
    mkdirSync(coverageCache, { recursive: true });
    writeFileSync(
      join(coverageCache, `coverage-${base}.json`),
      JSON.stringify({
        schema: 1,
        commit: base,
        created: new Date().toISOString(),
        allFlows: ['/'],
        shipped: ['public/unused.js'],
        flows: { '/': [] },
      }),
    );
    const unused = await compareRefs({
      ...options('unused-script', 'unused-script-pr'),
      coverageCache,
    });
    expect(unused).toMatchObject({
      kind: 'not-run',
      selection: {
        reason: 'not-covered',
        coverageFrom: base,
        ran: [],
        notRun: ['/'],
        files: ['public/unused.js'],
      },
    });
    // --all-flows runs it anyway.
    const all = await compareRefs({
      ...options('unused-script', 'unused-script-pr'),
      coverageCache,
      allFlows: true,
      mode: 'quick',
      pairs: 1,
    });
    expect(all).toMatchObject({ kind: 'compared', selection: { reason: 'off', ran: ['/'] } });
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  }, 120_000);

  it('follows run.mode: quick from pairrun.yml, unless told otherwise (J6)', async () => {
    git('switch', '--quiet', '--create', 'quick-mode', 'main');
    write('pairrun.yml', `${CONFIG}run:\n  mode: quick\n`);
    git('commit', '--quiet', '--no-gpg-sign', '--all', '-m', 'quick mode');
    // Without `pairs`: the mode decides how many.
    const { pairs, ...unset } = options('quick-mode', 'quick-mode');
    expect(pairs).toBe(2);

    // 20 pairs can't be a quick run: say so before anything is built.
    await expect(compareRefs({ ...unset, pairs: 20 })).rejects.toThrow(
      /Quick mode does 1 to 3 runs per side, got 20 pairs \(run\.mode is quick in pairrun\.yml/,
    );

    const plans: unknown[] = [];
    const result = await compareRefs({ ...unset, onPlan: (plan) => plans.push(plan) });
    expect(plans).toEqual([{ mode: 'quick', pairs: 3 }]);
    expect(result).toMatchObject({ kind: 'compared', mode: 'quick', pairs: 3 });
    if (result.kind !== 'compared') return;
    // A warm-up and 3 runs per side, and no diagnostic runs.
    expect(result.comparison.runs.map((run) => run.kind)).toEqual([
      'warm-up',
      'warm-up',
      ...Array.from({ length: 6 }, () => 'timing'),
    ]);
    const [run] = result.comparison.runs.filter((r) => r.kind === 'timing');
    expect(run?.metrics?.steps?.map((s) => [s.step, s.requests.map((r) => r.key)])).toEqual([
      ['load', ['GET /']],
    ]);
    expect(run?.har).toMatch(/network.*\.har$/);
  }, 120_000);

  it("reports the PR's app failing to start as the result, not as an error", async () => {
    const result = await compareRefs(options('main', 'broken'));
    expect(result.kind).toBe('pr-failed');
    if (result.kind !== 'pr-failed') return;
    expect(result.stage).toBe('start');
    expect(result.message).toMatch(/exited before it was ready/);
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it('starts an app that failed once a second time, and says so', async () => {
    const lines: string[] = [];
    const result = await compareRefs({
      ...options('main', 'flaky-start'),
      log: (line) => lines.push(line),
    });
    expect(result.kind).toBe('compared');
    expect(lines.join('\n')).toMatch(
      /pr didn't start: .*Trying once more.*\n.*\n {2}│ not this time/,
    );
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it("throws when base's app doesn't start: that's not the PR's fault", async () => {
    const lines: string[] = [];
    const log = (line: string): void => void lines.push(line);
    await expect(compareRefs({ ...options('broken', 'fixed'), log })).rejects.toMatchObject({
      name: 'AppStageError',
      side: 'base',
      stage: 'start',
    });
    // The message promises the app's last lines, so the log has them.
    expect(lines.join('\n')).toMatch(/its last log lines:\n {2}│ the tiny app is broken/);
    expect(leftovers()).toEqual([]);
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
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it("reports a PR that breaks a flow file as the PR's result, and a flow neither has as a config error", async () => {
    const result = await compareRefs(options('with-flow', 'renamed-flow'));
    expect(result.kind).toBe('pr-failed');
    if (result.kind !== 'pr-failed') return;
    expect(result.stage).toBe('run');
    expect(result.message).toMatch(/couldn't load the PR's flows: .*home\.spec\.mjs/);

    await expect(compareRefs(options('missing-flow', 'missing-flow'))).rejects.toThrow(
      /Neither commit's flows can be loaded/,
    );
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it("fails the login on an error auth.setup didn't await, and still cleans up", async () => {
    // Vitest's own handlers would report the stray error as a test failure:
    // set them aside so only pairrun's see it, as in a real run.
    const vitest = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    try {
      await expect(compareRefs(options('stray-login', 'stray-login'))).rejects.toMatchObject({
        name: 'AppStageError',
        side: 'base',
        stage: 'login',
        message: expect.stringMatching(/the login forgot an await/) as unknown,
      });
      expect(process.listenerCount('unhandledRejection')).toBe(0);
    } finally {
      for (const listener of vitest) process.on('unhandledRejection', listener);
    }
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it("keeps the login's IndexedDB for every run, notes OPFS, and uses test_id_attribute", async () => {
    const lines: string[] = [];
    const result = await compareRefs({
      ...options('browser-state', 'browser-state'),
      log: (line) => lines.push(line),
    });
    expect(result.kind).toBe('compared');
    if (result.kind !== 'compared') return;
    expect(result.config.testIdAttribute).toBe('data-test');
    expect(result.comparison.flows.map((flow) => [flow.name, flow.status])).toEqual([
      ['state', 'measured'],
    ]);
    const failures = result.comparison.runs.flatMap((run) =>
      run.failure === undefined ? [] : [run.failure.message],
    );
    expect(failures).toEqual([]);
    for (const side of ['base', 'pr']) {
      expect(lines).toContain(
        `pairrun: note: ${side}: the login left data in the browser's private file system (OPFS), which pairrun can't keep between runs: set that data up in each flow instead`,
      );
    }
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it("uses the base branch's newest noise: block for a PR that branched before it (G6b)", async () => {
    const lines: string[] = [];
    const result = await compareRefs({
      ...options('calibrated', 'old-pr'),
      log: (line) => lines.push(line),
    });
    expect(result.configFrom).toBe('base');
    expect(result.config.noise).toEqual({ '/': { lcp: 6.1 } });
    expect(lines).toContain(
      "pairrun: noise: from calibrated's newest commit (calibrated after this PR branched); the rest of pairrun.yml from the merge base",
    );
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it('stops on Ctrl-C without calling it a failure, and cleans up once the stage stopped', async () => {
    const stop = new AbortController();
    const lines: string[] = [];
    // What's still there when the cleanup starts: it waits until the build has stopped.
    let leftAtCleanup: string[] = [];
    const comparison = compareRefs({
      ...options('slow-build', 'slow-build'),
      signal: stop.signal,
      log: (line) => {
        lines.push(line);
        if (line === 'pairrun: building pr…') {
          setTimeout(() => {
            stop.abort();
          }, 200);
        }
        if (line === 'pairrun: cleaning up…') leftAtCleanup = readdirSync(workDir());
      },
    });
    await expect(comparison).rejects.toThrow('pairrun: stopped');
    expect(leftAtCleanup).toEqual(expect.arrayContaining(['base', 'lock', 'pr']));
    const text = lines.join('\n');
    expect(text).not.toMatch(/doesn't build|base app failed|couldn't/);
    expect(lines.indexOf('pairrun: stopping…')).toBeLessThan(
      lines.indexOf('pairrun: cleaning up…'),
    );
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  }, 120_000);
});

describe('compareRefs without a pairrun.yml (§13 A7)', () => {
  /** Stands in for init's detection, which lives in the CLI. */
  const seen: GuessInput[] = [];
  const guess = async (input: GuessInput): Promise<GuessedSetup> => {
    seen.push(input);
    expect(readdirSync(input.dir)).toContain('server.mjs');
    // The PR's own files, for a guess that has to look at both (M35).
    const prDir = (await input.prDir?.()) ?? '';
    expect(prDir).not.toBe(input.dir);
    expect(readdirSync(prDir)).toContain('server.mjs');
    return {
      config: parseConfig(CONFIG, 'pairrun.yml'),
      text: CONFIG,
      pages: ['/'],
      newPages: [],
      envExample: [],
      files: [],
    };
  };
  const secrets = { PAIRRUN_ENV_APP_SECRET: 'test', APP_SECRET: 'production' };

  it('guesses from the merge base, only counts, and passes marked secrets only', async () => {
    const lines: string[] = [];
    seen.length = 0;
    const result = await compareRefs({
      ...options('no-config', 'no-config-pr'),
      mode: 'full',
      pairs: 9,
      secrets,
      guess,
      log: (line) => lines.push(line),
    });
    expect(result).toMatchObject({ kind: 'compared', mode: 'quick', pairs: 3 });
    expect(result.guessed?.text).toBe(CONFIG);
    expect(result.selection).toMatchObject({ reason: 'off', ran: ['/'] });
    expect(seen).toMatchObject([
      { configPath: 'pairrun.yml', baseFiles: ['server.mjs'], prFiles: ['server.mjs'] },
    ]);
    expect(lines).toContain('pairrun: note: quick mode, not full: timing needs a pairrun.yml');
    expect(lines).toContain('pairrun: the app gets APP_SECRET from PAIRRUN_ENV_ secrets');
    expect(lines.join('\n')).not.toContain('production');
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  }, 120_000);

  it('names the variable the app is missing, on both sides or only the PR (A7b)', async () => {
    await expect(
      compareRefs({ ...options('no-config', 'no-config-pr'), guess }),
    ).rejects.toMatchObject({ missing: ['APP_SECRET'] });
    expect(
      await compareRefs({ ...options('no-config', 'no-config-broken'), secrets, guess }),
    ).toMatchObject({ kind: 'pr-failed', missing: ['NEW_KEY'] });
  }, 120_000);

  it("doesn't guess when there's a file to use: not committed yet, or newer on the target", async () => {
    await expect(
      compareRefs({ ...options('config-later', 'no-config-pr'), guess }),
    ).rejects.toThrow(/config-later has a pairrun\.yml, but this PR branched before/);
    git('switch', '--quiet', 'no-config');
    write('pairrun.yml', CONFIG);
    try {
      await expect(compareRefs({ ...options('no-config', 'no-config-pr'), guess })).rejects.toThrow(
        /It exists in your folder: commit it first/,
      );
    } finally {
      rmSync(join(repo, 'pairrun.yml'));
      git('switch', '--quiet', 'main');
    }
  }, 60_000);
});

describe('takeLock', () => {
  it("takes over a lock whose process id now belongs to another process, but not a live one's", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-lock-'));
    const lock = join(dir, 'lock');
    try {
      const start = processStart(process.pid);
      if (start !== undefined) {
        // This process, started at another time: the id was reused, so the lock is stale.
        writeFileSync(lock, `${String(process.pid)} 1\n`);
        const release = takeLock(lock);
        await release();
        // This very process: still running.
        writeFileSync(lock, `${String(process.pid)} ${start}\n`);
        expect(() => takeLock(lock)).toThrow(/Another pairrun comparison is running/);
      }
      // An empty lock (never written) is stale.
      writeFileSync(lock, '');
      await takeLock(lock)();
      // Nothing left over: no lock, no draft.
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('probeNotes', () => {
  it('says nothing when both sides count queries, or the app has no database', () => {
    expect(probeNotes({ base: { on: true }, pr: { on: true } })).toEqual([]);
    expect(probeNotes({ base: undefined, pr: undefined })).toEqual([]);
  });

  it('gives one run-log line for each side that is off, with its reason', () => {
    expect(probeNotes({ base: { on: true }, pr: { on: false, reason: 'pr is off' } })).toEqual([
      'pairrun: note: database queries are not counted on pr: pr is off',
    ]);
    expect(
      probeNotes({
        base: { on: false, reason: 'base is off' },
        pr: { on: false, reason: 'pr is off' },
      }),
    ).toEqual([
      'pairrun: note: database queries are not counted on base: base is off',
      'pairrun: note: database queries are not counted on pr: pr is off',
    ]);
  });

  it('says nothing about a database whose queries only spans count (§13 M39)', () => {
    const mysql = { on: false, reason: 'from spans', spansOnly: true } as const;
    expect(probeNotes({ base: mysql, pr: mysql })).toEqual([]);
  });

  it('still gives a line when a side is off without a reason', () => {
    expect(probeNotes({ base: { on: false }, pr: { on: true } })).toEqual([
      "pairrun: note: database queries are not counted on base: the database's log isn't being read",
    ]);
  });

  it('after the runs, only reports a side that went off since the start', () => {
    const atStart = { base: { on: false, reason: 'base is off' }, pr: { on: true } };
    expect(probeNotes(atStart, atStart)).toEqual([]);
    const atEnd = { ...atStart, pr: { on: false, reason: 'docker logs kept ending' } };
    expect(probeNotes(atEnd, atStart)).toEqual([
      'pairrun: note: database queries are not counted on pr: docker logs kept ending',
    ]);
  });
});

describe('comparisonProbe', () => {
  it('is on only when both sides count queries, and gives the first reason otherwise', () => {
    expect(comparisonProbe({ on: true }, { on: true })).toEqual({ on: true });
    expect(comparisonProbe({ on: false, reason: 'base is off' }, { on: true })).toEqual({
      on: false,
      reason: 'base is off',
    });
    expect(comparisonProbe({ on: true }, { on: false, reason: 'pr is off' })).toEqual({
      on: false,
      reason: 'pr is off',
    });
    expect(
      comparisonProbe({ on: false, reason: 'base is off' }, { on: false, reason: 'pr is off' }),
    ).toEqual({ on: false, reason: 'base is off' });
  });

  it('is undefined when the app has no database', () => {
    expect(comparisonProbe(undefined, undefined)).toBeUndefined();
  });
});

describe('calibrationStatus (G6c)', () => {
  it("compares the merge base's setup with the calibration, and counts its age", async () => {
    const own = mkdtempSync(join(tmpdir(), 'pairrun-calibration-status-'));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    const run = (...args: string[]): string =>
      execFileSync(
        'git',
        ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
        { cwd: own, env, encoding: 'utf8' },
      ).trim();
    try {
      const flow = 'test("home", async ({ page }) => page.goto("/"));\n';
      const configText = `${config({ flow: 'perf/home.spec.ts' })}noise:\n  home:\n    lcp: "6%"\n`;
      mkdirSync(join(own, 'app/perf'), { recursive: true });
      writeFileSync(join(own, 'app/perf/home.spec.ts'), flow);
      writeFileSync(join(own, 'app/pairrun.yml'), configText);
      run('init', '-q');
      run('add', '-A');
      run('commit', '-qm', 'calibration status');
      const sha = run('rev-parse', 'HEAD');
      const fingerprint = calibrationFingerprint(configText, (file) =>
        file === 'perf/home.spec.ts' ? flow : undefined,
      );
      const withCalibration = (print: string) =>
        parseConfig(
          `${configText}calibration:\n  date: "2026-11-01"\n  comparisons: 20\n  fingerprint: "${print}"\n`,
        );
      const now = new Date('2026-12-15T12:00:00Z');
      const status = (c: ReturnType<typeof parseConfig>) =>
        calibrationStatus(own, sha, 'app/pairrun.yml', c, now);
      expect(await status(withCalibration(fingerprint))).toEqual({
        date: '2026-11-01',
        ageDays: 44,
        setupChanged: false,
      });
      expect(await status(withCalibration('ffffffffffffffff'))).toMatchObject({
        setupChanged: true,
      });
      // No calibration: key (a hand calibration): nothing to say.
      expect(await status(parseConfig(configText))).toBeUndefined();
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  });
});

describe('noiseFromTip (G6b)', () => {
  const BASE = `${CONFIG}noise:\n  /:\n    lcp: "5%"\n`;
  const fromTip = (tip: string | undefined) =>
    noiseFromTip(parseConfig(BASE), tip, 'pairrun.yml', 'origin/main');

  it('takes only noise: from the tip, and says so', () => {
    const tip = `${CONFIG.replace('/healthz', '/ready')}blocking: on\nnoise:\n  /:\n    lcp: "7%"\n`;
    const { config, note } = fromTip(tip);
    expect(config.noise).toEqual({ '/': { lcp: 7 } });
    // Everything else stays as the merge base has it.
    expect(config.app.ready).toBe('/healthz');
    expect(config.blocking).toBe(false);
    expect(note).toMatch(/^noise: from origin\/main's newest commit/);
  });

  it("takes the tip's calibration: with its noise: (E9)", () => {
    const calibration =
      'calibration:\n  date: "2026-12-15"\n  comparisons: 20\n  fingerprint: "0123456789abcdef"\n';
    const { config } = fromTip(`${CONFIG}noise:\n  /:\n    lcp: "7%"\n${calibration}`);
    expect(config.calibration).toEqual({
      date: '2026-12-15',
      comparisons: 20,
      fingerprint: '0123456789abcdef',
    });
    // A tip calibrated by hand (no calibration:) drops the merge base's.
    const based = noiseFromTip(
      parseConfig(`${BASE}${calibration}`),
      `${CONFIG}noise:\n  /:\n    lcp: "7%"\n`,
      'pairrun.yml',
      'origin/main',
    );
    expect(based.config.calibration).toBeUndefined();
    expect(based.config.noise).toEqual({ '/': { lcp: 7 } });
  });

  it('changes nothing, quietly, when the tip has the same noise: block', () => {
    expect(fromTip(BASE)).toEqual({ config: parseConfig(BASE) });
  });

  it("keeps the merge base's noise: when the tip's file is missing or broken", () => {
    const missing = fromTip(undefined);
    expect(missing.config.noise).toEqual({ '/': { lcp: 5 } });
    expect(missing.note).toMatch(/origin\/main's newest commit has no pairrun\.yml/);
    const broken = fromTip('version: 2\n');
    expect(broken.config.noise).toEqual({ '/': { lcp: 5 } });
    expect(broken.note).toMatch(/can't be read, so noise: comes from the merge base/);
  });
});

describe('readConfig (§13 J3a)', () => {
  it("takes base's pairrun.yml by default and the PR's with configFrom pr, each falling back to the other", async () => {
    const root = mkdtempSync(join(tmpdir(), 'pairrun-config-from-'));
    try {
      const git = (...args: string[]): string =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      writeFileSync(join(root, 'README'), 'no config yet\n');
      git('add', '.');
      git('commit', '-q', '-m', 'before pairrun');
      const old = git('rev-parse', 'HEAD');
      writeFileSync(join(root, 'pairrun.yml'), CONFIG.replace('url: /', 'url: /old'));
      git('add', '.');
      git('commit', '-q', '-m', 'release');
      const release = git('rev-parse', 'HEAD');
      writeFileSync(join(root, 'pairrun.yml'), CONFIG.replace('url: /', 'url: /new'));
      git('commit', '-q', '-am', 'main');
      const main = git('rev-parse', 'HEAD');
      const url = async (base: string, prefer?: 'base' | 'pr') => {
        const { config, from } = await readConfig(root, 'pairrun.yml', base, main, prefer);
        return [from, JSON.stringify(config.flows)];
      };
      expect(await url(release)).toEqual(['base', expect.stringContaining('/old')]);
      expect(await url(release, 'pr')).toEqual(['pr', expect.stringContaining('/new')]);
      // A release made before pairrun was added: main's either way.
      expect(await url(old)).toEqual(['pr', expect.stringContaining('/new')]);
      expect(await url(old, 'pr')).toEqual(['pr', expect.stringContaining('/new')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('seedSide', () => {
  /** A side whose seed gives these results, one after the other. */
  function fake(seeds: (AppStageError | undefined)[], canSeedAgain = true, over?: AppStageError) {
    const calls: string[] = [];
    const side = {
      side: 'pr' as const,
      canSeedAgain,
      start: () => Promise.resolve(),
      seed: () => {
        calls.push('seed');
        const error = seeds.shift();
        return error === undefined ? Promise.resolve() : Promise.reject(error);
      },
      startOver: (stage: string) => {
        calls.push(`over:${stage}`);
        return over === undefined ? Promise.resolve() : Promise.reject(over);
      },
    };
    return { side, calls };
  }
  const again = { log: () => undefined, aborted: () => false };
  const failure = (message: string, stage: 'seed' | 'start' = 'seed') =>
    new AppStageError('pr', stage, message);

  it('seeds once more, from nothing, when the first seed fails', async () => {
    const { side, calls } = fake([failure('hung')]);
    await seedSide(side, again);
    expect(calls).toEqual(['seed', 'over:seed', 'seed']);
  });

  it("gives the second failure, or the first when the side doesn't come back", async () => {
    await expect(seedSide(fake([failure('one'), failure('two')]).side, again)).rejects.toThrow(
      'two',
    );
    await expect(
      seedSide(fake([failure('one')], true, failure('down', 'start')).side, again),
    ).rejects.toThrow('one');
  });

  it('never seeds on top of half a seed, nor after Ctrl-C', async () => {
    const own = fake([failure('one')], false);
    await expect(seedSide(own.side, again)).rejects.toThrow('one');
    expect(own.calls).toEqual(['seed']);
    const stopped = fake([failure('one')]);
    await expect(seedSide(stopped.side, { ...again, aborted: () => true })).rejects.toThrow('one');
    expect(stopped.calls).toEqual(['seed']);
  });
});
