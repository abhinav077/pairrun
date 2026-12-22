/**
 * `pairrun bisect` end to end (spec §13 F7), on a tiny app in a temporary git repository: plain
 * commands, a real browser, no database. A page error stands for the regression, so quick mode
 * is enough; timing is covered by analysis's bisect.test.ts and by CI's bisect job.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { BisectTarget, Bisection } from '@pairrun/analysis';
import type { ComparisonResult, RunRecord } from '@pairrun/runner';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { findingKey } from '@pairrun/report';
import { stepVerdicts } from './bisect-command.js';
import { EXIT, parseCompareArgs } from './compare-command.js';
import { main } from './main.js';

const TEST_API = "const { test } = globalThis[Symbol.for('pairrun.flowApi')];";
const server = (body: string, note = ''): string => `import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  response.setHeader('content-type', 'text/html');
  response.end(${JSON.stringify(`<!doctype html><title>Tiny</title><h1>Hello</h1>${body}`)});
}).listen(Number(process.env.PORT));
${note}`;
const THROWS = '<script>throw new Error("the cart is empty")</script>';
const flow = (rest = ''): string => `${TEST_API}
test('home', async ({ page }) => {
  await page.goto('/');${rest}
});
`;

let root = '';
let repo = '';
const shas: string[] = [];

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

function commit(subject: string, files: Record<string, string>): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  git('add', '--all', '.');
  git('commit', '--quiet', '--no-gpg-sign', '-m', subject);
  return git('rev-parse', 'HEAD');
}

/** Runs the command in the test repository; its files go to `out`. */
async function pairrun(out: string, ...args: string[]) {
  let stderr = '';
  let stdout = '';
  const code = await main(
    [...args, '--config', 'pairrun.yml', '--out', join(root, out), '--json'],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  return {
    code,
    stderr,
    json: (stdout === '' ? {} : JSON.parse(stdout)) as Record<string, unknown>,
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pairrun-bisect-test-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  vi.stubEnv('PAIRRUN_CACHE_DIR', join(root, 'cache'));
  vi.spyOn(process, 'cwd').mockReturnValue(repo);
  git('init', '--quiet', '--initial-branch=main');
  commit('tiny app', {
    'pairrun.yml':
      'version: 1\napp:\n  start: node server.mjs\n  ready: /healthz\nflows:\n  - perf/home.spec.mjs\n',
    'server.mjs': server(''),
    'perf/home.spec.mjs': flow(),
  });
  git('switch', '--quiet', '--create', 'pr');
  shas.push(
    commit('Add a paragraph', { 'server.mjs': server('<p>One</p>') }),
    commit('Say more in the README', { 'README.md': 'more\n' }),
    commit('Break the start', { 'server.mjs': 'process.exit(1);\n' }),
    commit('Show *the* cart', { 'server.mjs': server(THROWS) }),
    commit('Wait for the title', {
      'perf/home.spec.mjs': flow("\n  await page.waitForSelector('h1');"),
    }),
    commit('Tidy up', { 'server.mjs': server(THROWS, '// tidy\n') }),
  );
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('pairrun bisect', () => {
  it('compares, then names the commit, and the one next to it that did not start', async () => {
    const { code, json } = await pairrun(
      'found',
      'bisect',
      '--base',
      'main',
      '--pr',
      'pr',
      '--quick',
    );
    expect(code).toBe(EXIT.regression);
    const bisection = json['bisection'] as Bisection;
    expect(bisection.commits).toBe(6);
    expect(bisection.answers).toEqual([
      expect.objectContaining({
        found: { index: 4, sha: shas[3], subject: 'Show *the* cart' },
        others: [{ index: 3, sha: shas[2], why: 'start' }],
      }),
    ]);
    // The README commit is ignored, so it's never measured.
    expect(bisection.steps.map((s) => s.index)).not.toContain(2);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(git('status', '--porcelain')).toBe('');
  }, 180_000);

  it('starts from a saved result without measuring the PR again, and only from the same commits', async () => {
    const first = await pairrun('first', 'compare', '--base', 'main', '--pr', 'pr~2', '--quick');
    expect(first.json['prCommits']).toBe(4);
    expect(first.json['bisection']).toBeUndefined();
    const saved = execFileSync('find', [join(root, 'first'), '-name', 'report.json'], {
      encoding: 'utf8',
    }).trim();
    expect(JSON.parse(readFileSync(saved, 'utf8'))).toMatchObject({ kind: 'result' });

    const again = await pairrun(
      'again',
      'bisect',
      '--from',
      saved,
      '--base',
      'main',
      '--pr',
      'pr~2',
    );
    expect(again.code).toBe(EXIT.regression);
    expect(again.json).toMatchObject({ mode: 'bisect', bisection: { commits: 4 } });
    expect((again.json['bisection'] as Bisection).answers[0]?.found?.index).toBe(4);

    const other = await pairrun('other', 'bisect', '--from', saved, '--base', 'main', '--pr', 'pr');
    expect(other.code).toBe(EXIT.config);
    expect(other.stderr).toContain('--from:');
    const missing = await pairrun('none', 'bisect', '--from', join(root, 'nope'), '--base', 'main');
    expect(missing.code).toBe(EXIT.config);
  }, 180_000);

  it('says why there is nothing to bisect', async () => {
    const { code, json } = await pairrun(
      'pass',
      'bisect',
      '--base',
      'main',
      '--pr',
      'pr~5',
      '--quick',
    );
    expect(code).toBe(EXIT.pass);
    expect(json['bisection']).toMatchObject({ nothing: 'no-regression', steps: [] });
  }, 120_000);
});

describe('parseCompareArgs with --bisect', () => {
  it('reads --bisect and --from, which need two commits', () => {
    expect(parseCompareArgs(['--base', 'main', '--bisect'])).toMatchObject({ bisect: {} });
    expect(parseCompareArgs(['--base', 'main', '--bisect', '--from', 'x'])).toMatchObject({
      bisect: { from: 'x' },
    });
    expect(parseCompareArgs(['--base', 'main'])).not.toHaveProperty('bisect');
    expect(() => parseCompareArgs(['--base', 'main', '--from', 'x'])).toThrow('--from is for');
    expect(() =>
      parseCompareArgs([
        '--base-url',
        'http://a',
        '--pr-url',
        'http://b',
        '--flow',
        'f',
        '--bisect',
      ]),
    ).toThrow();
  });
});

describe('stepVerdicts (F7e)', () => {
  const S = Math.log(4);
  const target: BisectTarget = {
    key: 'timing|home|LCP',
    id: 'lcp-1',
    name: 'LCP in "home"',
    flow: 'home',
    timing: { metric: 'LCP', scale: 'log', base: 100, shift: S },
  };
  /** 12 pairs with base near 100 ms and the PR at `factor` times that. */
  const step = (factor: number, status: 'measured' | 'failed' = 'measured') =>
    ({
      flows: [{ name: 'home', status, firstFailure: {}, failures: { base: 0, pr: 0 } }],
      speedChecks: [],
      pairs: 12,
      runs: Array.from({ length: 12 }, (_, pair) =>
        (['base', 'pr'] as const).map((side, i) => ({
          kind: 'timing',
          flow: 'home',
          side,
          pair: pair + 1,
          sequence: pair * 2 + i,
          metrics: { lcp: (100 + (pair % 4)) * (side === 'pr' ? factor * (1 + pair / 1000) : 1) },
        })),
      ).flat() as unknown as RunRecord[],
    }) as unknown as ComparisonResult;
  const verdict = (factor: number, final = true) =>
    stepVerdicts(step(factor), [target], { seed: 's', mode: 'full', final })[0]?.verdict;

  it('asks whether at least half of the slowdown is there', () => {
    expect(verdict(1)).toBe('good');
    expect(verdict(1.2)).toBe('good');
    expect(verdict(3.9)).toBe('bad');
  });

  it("skips a flow that didn't run, and finds a page error by its absence", () => {
    const how = { seed: 's', mode: 'full', final: true } as const;
    expect(stepVerdicts(step(1, 'failed'), [target], how)[0]?.verdict).toBe('skipped');
    const error: BisectTarget = {
      key: 'finding|x',
      id: 'error-1',
      name: 'x',
      flow: 'home',
      finding: 'page-error',
    };
    expect(stepVerdicts(step(1), [error], how)[0]?.verdict).toBe('good');
    const queries = { ...error, finding: 'query-n-plus-one' } as BisectTarget;
    expect(stepVerdicts(step(1), [queries], how)[0]?.verdict).toBe('unclear');
  });

  it("calls a commit good for a slower query only when it clearly isn't slower there", () => {
    const sql = 'select * from notes where owner = ?';
    const slow: BisectTarget = {
      key: findingKey({
        type: 'slow-query',
        flow: 'home',
        step: 'home',
        verdict: 'regression',
        subject: sql,
        base: '',
        pr: '',
      }),
      id: 'slow-1',
      name: 'slow',
      flow: 'home',
      finding: 'slow-query',
    };
    /** Each pair's PR time over base's 10 ms. */
    const queries = (ratios: readonly number[], prSql = sql) =>
      ({
        flows: [
          { name: 'home', status: 'measured', firstFailure: {}, failures: { base: 0, pr: 0 } },
        ],
        speedChecks: [],
        pairs: ratios.length,
        runs: ratios.flatMap((ratio, pair) =>
          (['base', 'pr'] as const).map((side, i) => ({
            kind: 'timing',
            flow: 'home',
            side,
            pair: pair + 1,
            sequence: pair * 2 + i,
            metrics: {
              queries: {
                steps: [
                  {
                    step: 'home',
                    queries: [
                      {
                        sql: side === 'pr' ? prSql : sql,
                        count: 1,
                        execMs: side === 'pr' ? 10 * ratio : 10,
                      },
                    ],
                  },
                ],
              },
            },
          })),
        ) as unknown as RunRecord[],
      }) as unknown as ComparisonResult;
    const at = (final: boolean, ratios: readonly number[], prSql?: string) =>
      stepVerdicts(queries(ratios, prSql), [slow], { seed: 's', mode: 'full', final })[0]?.verdict;
    const noisy = [1.1, 3.4, 1.2, 2.9, 1.3, 2.4, 1.2, 2.6];
    expect(at(false, noisy)).toBeUndefined();
    expect(at(true, noisy)).toBe('unclear');
    expect(at(false, Array(8).fill(3))).toBe('bad');
    expect(at(false, [1, 1.02, 0.98, 1.01, 1, 0.99, 1.03, 1])).toBe('good');
    expect(at(false, noisy, 'select 1')).toBe('good');
  });
});
