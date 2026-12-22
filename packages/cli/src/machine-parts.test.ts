/**
 * Pooling the shares of several machines (spec §13 E11): the rules on made-up results, then
 * `compare --machine` and `combine` end to end on a tiny app with a real browser.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseReport } from '@pairrun/action';
import type { ComparisonResult, FlowReport, RunRecord } from '@pairrun/runner';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { EXIT, parseCompareArgs } from './compare-command.js';
import {
  poolComparisons,
  poolParts,
  readParts,
  savePart,
  type FoundPart,
  type MachinePart,
} from './machine-parts.js';
import { main } from './main.js';
import { offSpeedPairs } from './run-analysis.js';

let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pairrun-machines-test-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const flowReport = (rest: Partial<FlowReport> = {}): FlowReport => ({
  name: 'home',
  status: 'measured',
  runs: { base: 2, pr: 2 },
  failures: { base: 0, pr: 0 },
  firstFailure: {},
  firstTimingFailure: {},
  ...rest,
});

const run = (kind: RunRecord['kind'], pair: number, sequence: number): RunRecord => ({
  flow: 'home',
  side: 'base',
  kind,
  pair,
  sequence,
  steps: [],
  duration: 1,
  blockedHosts: [],
});

function comparison(rest: Partial<ComparisonResult> = {}): ComparisonResult {
  return {
    flows: [flowReport()],
    pairs: 2,
    runs: [run('warm-up', -1, 0), run('timing', 0, 1), run('timing', 1, 2)],
    speedChecks: [
      { flow: 'home', pair: 0, ms: 10 },
      { flow: 'home', pair: 1, ms: 10 },
    ],
    startTime: 5,
    ...rest,
  };
}

const pool = (...all: ComparisonResult[]): ComparisonResult =>
  poolComparisons(all.map((c, i) => ({ machine: i + 1, comparison: c })));

describe('poolComparisons (E11d, E11e)', () => {
  it('continues the pair numbers and the order of the runs, and says whose they are', () => {
    const pooled = pool(comparison(), comparison({ startTime: 3 }));
    expect(pooled.pairs).toBe(4);
    expect(pooled.startTime).toBe(3);
    expect(pooled.runs.map((r) => [r.machine, r.pair, r.sequence])).toEqual([
      [1, -1, 0],
      [1, 0, 1],
      [1, 1, 2],
      [2, -1, 3],
      [2, 2, 4],
      [2, 3, 5],
    ]);
    expect(pooled.speedChecks.map((c) => [c.machine, c.pair])).toEqual([
      [1, 0],
      [1, 1],
      [2, 2],
      [2, 3],
    ]);
    expect(pooled.stop).toBeUndefined();
  });

  it('judges a machine’s speed by its own usual speed', () => {
    const checks = (machine: number, ms: readonly number[]) =>
      ms.map((value, pair) => ({ flow: 'home', pair: pair + machine * 10, ms: value, machine }));
    // Machine 2 is twice as slow all along: that's its speed. Machine 1 was busy once.
    const dropped = offSpeedPairs([
      ...checks(1, [10, 10, 10, 20, 10, 10]),
      ...checks(2, [20, 20, 20, 20, 20, 20]),
    ]);
    expect(dropped).toEqual([{ flow: 'home', pair: 13 }]);
  });

  it('adds failures up before the 10% rule', () => {
    // 2 of 10 is flaky on its machine, but 2 of 40 isn't.
    const of = (failures: number, status: FlowReport['status']): ComparisonResult =>
      comparison({
        pairs: 10,
        flows: [
          flowReport({ status, runs: { base: 10, pr: 10 }, failures: { base: 0, pr: failures } }),
        ],
      });
    const good = of(0, 'measured');
    expect(pool(of(2, 'flaky'), good, good, good).flows[0]).toMatchObject({
      status: 'measured',
      runs: { base: 40, pr: 40 },
      failures: { base: 0, pr: 2 },
    });
    expect(
      pool(of(2, 'flaky'), of(1, 'measured'), of(1, 'measured'), of(1, 'measured')).flows[0],
    ).toMatchObject({ status: 'flaky', failures: { pr: 5 } });
  });

  it('calls a flow flaky when it could run on one machine and not on another', () => {
    const failure = { message: 'no button' };
    const broken = flowReport({
      status: 'failed-in-pr',
      runs: { base: 0, pr: 0 },
      firstFailure: { pr: failure },
    });
    expect(pool(comparison(), comparison({ flows: [broken] })).flows[0]).toMatchObject({
      status: 'flaky',
      runs: { base: 2, pr: 4 },
      failures: { base: 0, pr: 2 },
      firstTimingFailure: { pr: failure },
    });
    expect(
      pool(comparison({ flows: [broken] }), comparison({ flows: [broken] })).flows[0],
    ).toMatchObject({ status: 'failed-in-pr', runs: { base: 0, pr: 0 } });
  });

  it('keeps both plans of a query from one machine, and adds up replayed hosts', () => {
    const plan = (table: string) => ({ scans: [{ table }] }) as never;
    const host = { host: 'cdn.test', recorded: 1, replayed: 4, missed: 0 };
    const pooled = pool(
      comparison({
        queryPlans: { base: {}, pr: { q: plan('one') } },
        replay: { hosts: [host], notes: ['a'] },
      }),
      comparison({
        queryPlans: { base: { q: plan('two') }, pr: { q: plan('three') } },
        replay: { hosts: [host], notes: ['a', 'b'] },
      }),
    );
    expect(pooled.queryPlans).toEqual({ base: { q: plan('two') }, pr: { q: plan('three') } });
    expect(pooled.replay).toEqual({
      hosts: [{ host: 'cdn.test', recorded: 2, replayed: 8, missed: 0 }],
      notes: ['a', 'b'],
    });
  });
});

describe('poolParts (E11g)', () => {
  let count = 0;
  /** A saved part, read back as the pooling job would. */
  function part(index: number, rest: Partial<MachinePart>, folder?: string): FoundPart {
    const at = folder ?? join(root, `parts-${String(count++)}`);
    savePart(at, { share: { index, of: 4 }, durationMs: index * 1000, ...rest }, (text) => text);
    const [found] = readParts(at);
    if (found === undefined) throw new Error('not saved');
    return found;
  }
  const result = (rest: object, pr = 'bbb'): Partial<MachinePart> => ({
    result: {
      kind: 'compared',
      mode: 'full',
      pairs: 2,
      base: { ref: 'main', sha: 'aaa', tip: 'aaa' },
      pr: { ref: 'HEAD', sha: pr },
      machine: { cpuModel: 'Test CPU' },
      comparison: comparison(),
      ...rest,
    } as never,
  });
  const failed = result({ kind: 'pr-failed', stage: 'build', message: 'tsc failed\nmore' });
  const target = (): string => join(root, `out-${String(count++)}`);

  it('names the machines that are missing or stopped', () => {
    const pooled = poolParts(
      [part(1, result({})), part(3, { error: { message: 'no disk', exitCode: 3 } })],
      target(),
    );
    expect(pooled).toMatchObject({
      machines: { of: 4, used: [{ machine: 1, pairs: 2, cpuModel: 'Test CPU' }] },
      skipped: [],
      durationMs: 3000,
      notes: [
        "Machines 2, 3 and 4 of 4 gave no result (its job's log says why), so this compares 2 pairs from one machine.",
      ],
    });
  });

  it('doesn’t pass a PR whose app failed on one machine', () => {
    const all = [1, 2, 3].map((i) => part(i, result({})));
    expect(poolParts([...all, part(4, failed)], target())).toMatchObject({
      notes: [],
      skipped: [
        "every flow on machine 4: the PR's app failed there (build: tsc failed), though it ran on the others",
      ],
    });
  });

  it('is the app’s failure when it failed wherever it was tried', () => {
    expect(poolParts([part(1, failed), part(2, failed)], target())).toMatchObject({
      result: { kind: 'pr-failed' },
      notes: [],
    });
  });

  it('takes quick mode’s result from the first machine, as it is', () => {
    const pooled = poolParts(
      [part(1, result({ mode: 'quick' })), part(2, result({ kind: 'spare', mode: 'quick' }))],
      target(),
    );
    expect(pooled).not.toHaveProperty('machines');
    expect(pooled).toMatchObject({ notes: [], result: { comparison: { pairs: 2 } } });
    expect(pooled).not.toHaveProperty('result.comparison.runs.0.machine');
  });

  it('gives the first error when no machine has a result', () => {
    const error = { message: 'base does not build', exitCode: 3 };
    expect(poolParts([part(2, { error })], target())).toEqual({ error });
  });

  it('refuses parts of different commits, or of different splits', () => {
    expect(() => poolParts([part(1, result({})), part(2, result({}, 'ccc'))], target())).toThrow(
      'different commits',
    );
    const folder = join(root, 'mixed');
    part(1, result({}), join(folder, 'a'));
    part(1, result({}), join(folder, 'b'));
    expect(() => readParts(folder)).toThrow('more than one comparison');
  });

  it('refuses a file that isn’t a part', () => {
    const folder = join(root, 'not-a-part');
    mkdirSync(folder);
    for (const text of [
      '{',
      'null',
      '{}',
      '{"schema":1,"kind":"part","share":{"index":9,"of":2}}',
    ]) {
      writeFileSync(join(folder, 'part.json'), text);
      expect(() => readParts(folder), text).toThrow(/Can't read|isn't a part/);
    }
    expect(readParts(join(root, 'nowhere'))).toEqual([]);
  });

  it('moves each machine’s files along, but no links and no paths that lead out', () => {
    const folder = join(root, 'files');
    const shot = (path: string) =>
      flowReport({ status: 'broken', firstFailure: { pr: { message: 'x', screenshot: path } } });
    const found = part(
      2,
      result({
        comparison: comparison({
          flows: [
            shot(join(folder, 'failures/a.png')),
            { ...shot(`${folder}/../../secret`), name: 'b' },
          ],
        }),
      }),
      folder,
    );
    mkdirSync(join(folder, 'failures'));
    writeFileSync(join(folder, 'failures/a.png'), 'png');
    symlinkSync('/etc/hostname', join(folder, 'failures/link.png'));
    const to = target();
    const pooled = poolParts([found], to);
    expect(pooled).toMatchObject({
      result: {
        comparison: {
          flows: [
            { firstFailure: { pr: { screenshot: join(to, 'machine-2/failures/a.png') } } },
            { firstFailure: { pr: { screenshot: '' } } },
          ],
        },
      },
    });
    expect(readFileSync(join(to, 'machine-2/failures/a.png'), 'utf8')).toBe('png');
    expect(existsSync(join(to, 'machine-2/failures/link.png'))).toBe(false);
    expect(existsSync(join(to, 'machine-2/part.json'))).toBe(false);
  });
});

describe('--machine', () => {
  it('is a share, for two commits only and not with --bisect', () => {
    expect(parseCompareArgs(['--base', 'main', '--machine', '2/4'])).toMatchObject({
      machine: { index: 2, of: 4 },
    });
    expect(parseCompareArgs(['--base', 'main'])).not.toHaveProperty('machine');
    expect(() => parseCompareArgs(['--base', 'main', '--machine', '5/4'])).toThrow('like 2/4');
    expect(() => parseCompareArgs(['--base', 'main', '--machine', '1/2', '--bisect'])).toThrow(
      'one machine',
    );
    expect(() =>
      parseCompareArgs([
        '--base-url',
        'http://a',
        '--pr-url',
        'http://b',
        '--flow',
        'f',
        '--machine',
        '1/2',
      ]),
    ).toThrow('not both');
  });
});

describe('compare --machine and combine, end to end', () => {
  const server = (body: string): string => `import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  response.setHeader('content-type', 'text/html');
  response.end(${JSON.stringify(`<!doctype html><title>Tiny</title><h1>Hello</h1>${body}`)});
}).listen(Number(process.env.PORT));
`;
  let repo = '';
  const git = (...args: string[]): void => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    );
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: repo, env },
    );
  };
  async function pairrun(args: string[], env: Record<string, string> = {}) {
    let stdout = '';
    let stderr = '';
    const code = await main(args, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
      env,
    });
    return { code, stdout, stderr };
  }

  beforeAll(() => {
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'perf'), { recursive: true });
    vi.stubEnv('PAIRRUN_CACHE_DIR', join(root, 'cache'));
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    writeFileSync(
      join(repo, 'pairrun.yml'),
      'version: 1\napp:\n  start: node server.mjs\n  ready: /healthz\nflows:\n  - perf/home.spec.mjs\n',
    );
    writeFileSync(
      join(repo, 'perf/home.spec.mjs'),
      "const { test } = globalThis[Symbol.for('pairrun.flowApi')];\ntest('home', async ({ page }) => {\n  await page.goto('/');\n});\n",
    );
    writeFileSync(join(repo, 'server.mjs'), server(''));
    git('init', '--quiet', '--initial-branch=main');
    git('add', '--all', '.');
    git('commit', '--quiet', '--no-gpg-sign', '-m', 'tiny app');
    git('switch', '--quiet', '--create', 'pr');
    writeFileSync(
      join(repo, 'server.mjs'),
      server('<script>throw new Error("the cart is empty")</script>'),
    );
    git('commit', '--quiet', '--no-gpg-sign', '-am', 'Show the cart');
  });
  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('pools two shares into one result, with its report', { timeout: 120_000 }, async () => {
    const parts = join(root, 'e2e');
    for (const machine of ['1/2', '2/2']) {
      const outputs = join(root, `outputs-${machine.replace('/', '-')}`);
      const done = await pairrun(
        [
          'compare',
          '--base',
          'main',
          '--full',
          '--pairs',
          '4',
          '--machine',
          machine,
          '--no-memory',
          '--github',
          '--out',
          parts,
        ],
        { GITHUB_OUTPUT: outputs },
      );
      expect(done.stderr).toContain(`machine ${machine[0] ?? ''} of 2: 2 of the 4 pairs`);
      expect(done.code).toBe(EXIT.pass);
      expect(readFileSync(outputs, 'utf8')).toMatch(/^part-dir<<.*\n.*compare-/);
      expect(readFileSync(outputs, 'utf8')).not.toContain('report-file');
    }
    const [first, second] = readParts(parts).map(({ part }) => part.result);
    if (first?.kind !== 'compared' || second?.kind !== 'compared') throw new Error('not compared');
    const kinds = (r: typeof first) => new Set(r.comparison.runs.map((x) => x.kind));
    expect(kinds(first)).toContain('diagnostic');
    expect(kinds(second)).not.toContain('diagnostic');

    const temp = join(root, 'temp');
    const combined = await pairrun(
      ['combine', parts, '--github', '--json', '--out', join(root, 'combined')],
      { RUNNER_TEMP: temp, GITHUB_OUTPUT: join(root, 'outputs-combine') },
    );
    expect(combined.code).toBe(EXIT.regression);
    const json = JSON.parse(combined.stdout) as Record<string, unknown>;
    expect(json).toMatchObject({
      outcome: 'regression',
      pairs: 4,
      machines: {
        of: 2,
        used: [
          { machine: 1, pairs: 2 },
          { machine: 2, pairs: 2 },
        ],
      },
      findings: [{ type: 'new-error', verdict: 'regression' }],
    });
    expect(json).not.toHaveProperty('stop');
    // One commit: nothing to bisect, but it was counted.
    expect(combined.stderr).not.toContain("couldn't list");
    // The report workflow accepts it, machines and all.
    const report = parseReport(readFileSync(join(temp, 'pairrun-report/report.json')));
    expect(JSON.stringify(report)).toContain('"machines":{"of":2');
    const [folder] = readdirSync(join(root, 'combined'));
    const comment = readFileSync(join(root, 'combined', folder ?? '', 'comment.md'), 'utf8');
    expect(comment).toContain('2 machines at once');
    expect(comment).toContain(', every second machine starting with the PR, one warm-up');
  });

  it('needs one machine in quick mode', { timeout: 60_000 }, async () => {
    const parts = join(root, 'quick');
    const compare = ['compare', '--base', 'main', '--quick', '--out', parts];
    const second = await pairrun([...compare, '--machine', '2/2']);
    expect(second.code).toBe(EXIT.pass);
    expect(second.stderr).toContain('nothing to do here');
    expect(second.stderr).not.toContain('checking out');
    expect((await pairrun([...compare, '--machine', '1/2'])).code).toBe(EXIT.pass);
    const combined = await pairrun(['combine', parts, '--out', join(root, 'quick-out')]);
    expect(combined.code).toBe(EXIT.regression);
    expect(combined.stdout).toContain('on one machine');
  });

  it('tells a machine’s error again, with its exit code', { timeout: 60_000 }, async () => {
    const parts = join(root, 'errors');
    const failed = await pairrun([
      'compare',
      '--base',
      'main',
      '--config',
      'nope.yml',
      '--machine',
      '1/2',
      '--out',
      parts,
      '--pr',
      'main',
    ]);
    const combined = await pairrun(['combine', parts, '--out', join(root, 'errors-out')]);
    expect(combined.code).toBe(failed.code);
    expect(combined.code).toBeGreaterThanOrEqual(EXIT.error);
    expect((await pairrun(['combine', join(root, 'nothing')])).stderr).toContain(
      'nothing to combine',
    );
    expect((await pairrun(['combine'])).code).toBe(EXIT.config);
  });
});
