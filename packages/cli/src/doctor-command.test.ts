import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  parseDoctorArgs,
  runDoctor,
  snapshotCommit,
  queryCount,
  spanProblem,
  staticChecks,
  TRIAL_LOG,
  TRIAL_RESULT,
  writeTrialFiles,
} from './doctor-command.js';
import { CODES } from './doctor/codes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-doctor-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const io = { stdout: () => undefined, stderr: () => undefined, dockerRunning: () => true };
const codes = (dir: string): string[] => staticChecks(dir, 'pairrun.yml', io).map((p) => p.code);

describe('pairrun doctor: quick checks', () => {
  it('finds a dev server behind npm start, a missing flow and missing workflows', () => {
    const dir = repo({
      'package.json': JSON.stringify({ scripts: { start: 'next dev' } }),
      'pairrun.yml': 'version: 1\napp:\n  start: npm start\nflows:\n  - perf/home.spec.ts\n',
    });
    expect(codes(dir)).toEqual(['PR010', 'PR011', 'PR021']);
  });

  it('checks the Compose file: service names, the Postgres version, stateful services', () => {
    const dir = repo({
      '.github/workflows/pairrun-measure.yml': 'x',
      '.github/workflows/pairrun-report.yml': 'x',
      'perf/a.spec.ts': '',
      'db.yml': 'services:\n  postgres:\n    image: postgres:14\n  cache:\n    image: redis:7\n',
      'pairrun.yml':
        'version: 1\napp:\n  start: node server.js\n  services: db.yml\n  database: { service: db }\nflows: [perf/a.spec.ts]\n',
    });
    expect(codes(dir)).toEqual(['PR014', 'PR016']);
    writeFileSync(
      join(dir, 'pairrun.yml'),
      'version: 1\napp:\n  start: node server.js\n  services: db.yml\n  database: { service: postgres }\nflows: [perf/a.spec.ts]\n',
    );
    expect(codes(dir)).toEqual(['PR015', 'PR016']);
  });

  it('stays quiet about a stateful service app.reset resets, and checks its name (C5b)', () => {
    const dir = repo({
      '.github/workflows/pairrun-measure.yml': 'x',
      '.github/workflows/pairrun-report.yml': 'x',
      'perf/a.spec.ts': '',
      'services.yml': 'services:\n  cache:\n    image: redis:7\n  queue:\n    image: rabbitmq:4\n',
      'pairrun.yml':
        'version: 1\napp:\n  start: node server.js\n  services: services.yml\n  reset: { cache: redis-cli FLUSHALL }\nflows: [perf/a.spec.ts]\n',
    });
    const problems = staticChecks(dir, 'pairrun.yml', io);
    expect(problems.map((p) => [p.code, p.detail])).toEqual([
      ['PR016', 'services.yml runs queue (rabbitmq:4).'],
    ]);
    writeFileSync(
      join(dir, 'pairrun.yml'),
      'version: 1\napp:\n  start: node server.js\n  services: services.yml\n  reset: { redis: redis-cli FLUSHALL }\nflows: [perf/a.spec.ts]\n',
    );
    expect(staticChecks(dir, 'pairrun.yml', io).map((p) => [p.code, p.detail])).toEqual([
      ['PR014', 'app.reset.redis is redis, but services.yml (app.services) has cache, queue.'],
      ['PR016', 'services.yml runs cache (redis:7).'],
      ['PR016', 'services.yml runs queue (rabbitmq:4).'],
    ]);
  });

  it('reports a config that does not parse, and stops there', () => {
    const dir = repo({ 'pairrun.yml': 'version: 2\n' });
    const problems = staticChecks(dir, 'pairrun.yml', io);
    expect(problems.map((p) => p.code)).toEqual(['PR001']);
    expect(problems[0]?.detail).toContain('pairrun.yml:1:10: version must be 1');
  });

  it('needs Docker for Compose files', () => {
    const dir = repo({
      'db.yml': 'services:\n  db:\n    image: postgres:17\n',
      'pairrun.yml':
        'version: 1\napp:\n  start: node s.js\n  services: db.yml\nflows: [{ url: / }]\n',
    });
    const problems = staticChecks(dir, 'pairrun.yml', { ...io, dockerRunning: () => false });
    expect(problems.map((p) => p.code)).toContain('PR020');
  });

  it('every code has a section in guide/errors.md', async () => {
    const { readFileSync } = await import('node:fs');
    const guide = readFileSync(join(import.meta.dirname, '../../../guide/errors.md'), 'utf8');
    for (const code of Object.keys(CODES)) expect(guide).toContain(`## ${code}`);
  });
});

describe('pairrun doctor --out (A6b)', () => {
  it('reads --out', () => {
    expect(parseDoctorArgs(['--out', 'doctor-files'])).toEqual({
      configFile: 'pairrun.yml',
      run: true,
      out: 'doctor-files',
    });
    expect(parseDoctorArgs([])).toEqual({ configFile: 'pairrun.yml', run: true });
  });

  it('refuses a folder that already has files, before checking anything', async () => {
    const dir = repo({ 'pairrun.yml': 'version: 1\n', 'old/result.json': '{}' });
    const printed: string[] = [];
    const quiet = { ...io, stdout: (text: string) => printed.push(text), cwd: dir };
    await expect(
      runDoctor({ configFile: 'pairrun.yml', run: true, out: 'old' }, quiet),
    ).rejects.toThrow("--out old isn't empty: give a new or empty folder");
    expect(printed).toEqual([]);
  });

  it('keeps a run log and a result file next to the screenshots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-doctor-files-'));
    try {
      writeTrialFiles(dir, ['building base', 'flow "login" failed'], {
        problems: [{ code: 'PR040', detail: '"login" fails: timeout (screenshot: /x/a.png)' }],
        passed: ['the app builds, starts and seeds'],
      });
      expect(readFileSync(join(dir, TRIAL_LOG), 'utf8')).toBe(
        'building base\nflow "login" failed\n',
      );
      expect(JSON.parse(readFileSync(join(dir, TRIAL_RESULT), 'utf8'))).toEqual({
        finished: true,
        problems: [
          {
            code: 'PR040',
            severity: CODES.PR040.severity,
            detail: '"login" fails: timeout (screenshot: /x/a.png)',
          },
        ],
        passed: ['the app builds, starts and seeds'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says the trial run did not finish when it stopped with an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-doctor-files-'));
    try {
      writeTrialFiles(dir, ['building base'], undefined);
      expect(JSON.parse(readFileSync(join(dir, TRIAL_RESULT), 'utf8'))).toEqual({
        finished: false,
        problems: [],
        passed: [],
      });
      expect(readFileSync(join(dir, TRIAL_LOG), 'utf8')).toBe('building base\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('snapshotCommit', () => {
  it('commits the working tree without touching the index or branches', () => {
    const dir = repo({ 'a.txt': 'one\n', '.gitignore': 'secret.txt\n' });
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('add', 'a.txt');
    writeFileSync(join(dir, 'b.txt'), 'untracked\n');
    writeFileSync(join(dir, 'secret.txt'), 'ignored\n');
    const sha = snapshotCommit(dir);
    expect(git('ls-tree', '--name-only', sha).split('\n')).toEqual([
      '.gitignore',
      'a.txt',
      'b.txt',
    ]);
    expect(git('diff', '--cached', '--name-only')).toBe('a.txt');
    expect(git('status', '--porcelain')).toContain('?? b.txt');
  });
});

describe('pairrun doctor: flow files (A6c)', () => {
  const config =
    'version: 1\napp:\n  start: node server.js\nflows:\n  - perf/a.spec.ts\n  - perf/b.spec.ts\nauth:\n  setup: perf/login.setup.ts\n';

  it('names each refused feature with its line, each ignored part, and a file that won’t load', async () => {
    const dir = repo({
      'pairrun.yml': config,
      'perf/a.spec.ts': '',
      'perf/b.spec.ts': '',
      'perf/login.setup.ts': '',
      '.github/workflows/pairrun-measure.yml': '',
      '.github/workflows/pairrun-report.yml': '',
    });
    const inspected: string[] = [];
    const lines: string[] = [];
    const code = await runDoctor(
      { configFile: 'pairrun.yml', run: false },
      {
        ...io,
        cwd: dir,
        stdout: (text) => lines.push(text),
        inspectFlow: (file) => {
          inspected.push(file.slice(dir.length + 1));
          if (file.endsWith('b.spec.ts')) {
            return Promise.reject(new Error("Cannot find package '@/lib/x'\nmore"));
          }
          const where = join(dir, 'perf/a.spec.ts:3');
          return Promise.resolve(
            file.endsWith('a.spec.ts')
              ? {
                  flows: [],
                  problems: [{ message: "test.fail isn't supported", where }],
                  notes: [{ message: '"x" is left out: test.skip', where }],
                }
              : { flows: [], problems: [], notes: [] },
          );
        },
      },
    );
    expect(code).toBe(4);
    expect(inspected).toEqual(['perf/a.spec.ts', 'perf/b.spec.ts', 'perf/login.setup.ts']);
    const text = lines.join('');
    expect(text).toContain(
      "✗ PR042 A flow uses a Playwright feature pairrun doesn't support\n  perf/a.spec.ts:3: test.fail isn't supported\n",
    );
    expect(text).toContain(
      'ℹ PR043 Part of a flow file is ignored\n  perf/a.spec.ts:3: "x" is left out: test.skip\n',
    );
    expect(text).toContain(
      "⚠ PR044 A flow file can't be loaded\n  perf/b.spec.ts: Cannot find package '@/lib/x'\n",
    );
  });
});

describe('PR050: queries that should be counted (spec §13 M36)', () => {
  const result = (probe: object | undefined, queries?: boolean, systems = {}) =>
    ({
      kind: 'compared',
      config: { app: { database: { service: 'db', urlEnv: 'DATABASE_URL', queries } } },
      ...(probe === undefined ? {} : { databaseProbe: probe }),
      comparison: { runs: [{ metrics: { spans: { count: 3, systems } } }] },
    }) as unknown as Parameters<typeof queryCount>[0];
  const off = { on: false, reason: 'app.database.queries is false in pairrun.yml' };

  it("doesn't warn about queries: false when the app's spans arrive", () => {
    expect(queryCount(result(off, false, { postgresql: 'app' }), true)).toBe(
      "database queries are counted, from the app's spans",
    );
    // The flows made no query: nothing to warn about, and nothing to claim.
    expect(queryCount(result(off, false), true)).toBeUndefined();
  });

  it('gives advice that fits when none arrive', () => {
    expect(queryCount(result(off, false), false)).toMatchObject({
      code: 'PR050',
      detail: expect.stringContaining('none arrived') as string,
      fix: expect.stringContaining('Take queries: false out') as string,
    });
  });

  it('asks for the tracing file when a MySQL app sends no spans (§13 M39)', () => {
    const mysql = { on: false, reason: 'pairrun counts from spans', spansOnly: true };
    expect(queryCount(result(mysql, true, { mysql: 'app' }), true)).toBe(
      "database queries are counted, from the app's spans",
    );
    expect(queryCount(result(mysql, true), false)).toMatchObject({
      code: 'PR050',
      detail: 'pairrun counts from spans, and none arrived while the flows ran.',
      fix: expect.stringContaining('tracing file') as string,
    });
  });

  it('still warns when the log should be read and is not', () => {
    const problem = queryCount(result({ on: false, reason: 'no log' }, true), true);
    expect(problem).toEqual({ code: 'PR050', detail: 'no log' });
    expect(queryCount(result({ on: true }, true), false)).toBe('database queries are counted');
    expect(queryCount(result(undefined), false)).toBeUndefined();
  });
});

describe('PR054: spans that should arrive (spec §13 D6f)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const app = (manifest?: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-pr054-'));
    dirs.push(dir);
    if (manifest !== undefined) writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
    return dir;
  };
  const result = (spans: number | undefined, otelProbe?: { on: boolean; reason?: string }) =>
    ({
      kind: 'compared',
      ...(otelProbe === undefined ? {} : { otelProbe }),
      comparison: {
        runs: [
          {
            flow: 'f',
            side: 'base',
            kind: 'timing',
            metrics: {
              cls: 0,
              requests: 1,
              ...(spans === undefined ? {} : { spans: { count: spans, systems: {} } }),
            },
          },
        ],
      },
    }) as unknown as Parameters<typeof spanProblem>[0];

  it('warns only when an app that should send spans sent none', () => {
    const on = { on: true };
    expect(spanProblem(result(3, on), app({}))).toBe('ok');
    expect(spanProblem(result(0, on), app({ dependencies: { mysql2: '3' } }))).toMatch(
      /uses mysql2, whose queries/,
    );
    expect(
      spanProblem(result(0, on), app({ dependencies: { '@opentelemetry/sdk-node': '0.200' } })),
    ).toMatch(/depends on @opentelemetry\/sdk-node/);
    // Nothing that would send spans, or no package.json: nothing to say.
    expect(spanProblem(result(0, on), app({ dependencies: { next: '16' } }))).toBeUndefined();
    expect(spanProblem(result(0, on), app())).toBeUndefined();
    // The guide's tracing file is there, and nothing came from it (M37, a Laravel app).
    const laravel = repo({
      'composer.json': '{}',
      'app/Providers/TracingServiceProvider.php': "<?php ['code.stacktrace' => 1];",
    });
    expect(spanProblem(result(0, on), laravel)).toMatch(
      /tracing file \(app\/Providers\/TracingServiceProvider\.php\), but no span/,
    );
    expect(spanProblem(result(3, on), laravel)).toBe('ok');
    // The receiver off by choice, or it couldn't start.
    expect(spanProblem(result(0), app({ dependencies: { mysql2: '3' } }))).toBeUndefined();
    expect(spanProblem(result(0, { on: false, reason: 'no port' }), app({}))).toBe(
      "The receiver didn't start: no port.",
    );
  });
});
