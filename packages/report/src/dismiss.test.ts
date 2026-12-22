import type { ComparisonAnalysis, Finding, LoadResult, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  applyDismissals,
  commandHelp,
  DATA_MARKER,
  formatComment,
  parseCommands,
  problemId,
  problems,
  targets,
  type CommentContext,
  type DismissCommand,
} from './index.js';

const lcp = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'checkout',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 1900,
  pr: 2200,
  shift: Math.log(1.16),
  interval: { low: Math.log(1.11), high: Math.log(1.22) },
  delta: Math.log(1.05),
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
  ...overrides,
});

const nPlusOne: Finding = {
  type: 'n-plus-one',
  flow: 'browse',
  step: 'open shop',
  verdict: 'regression',
  subject: 'GET /api/ratings/:id',
  base: '1×',
  pr: '24×',
  cause: { file: 'src/app/shop.tsx', line: 12, label: 'in-diff', how: 'stack' },
};

const consoleError: Finding = {
  type: 'new-error',
  flow: 'browse',
  step: '',
  verdict: 'warning',
  errorKind: 'console',
  subject: 'Failed to load chart config',
  base: '—',
  pr: '20 of 20 runs',
};

const analysisWith = (parts: Partial<ComparisonAnalysis>): ComparisonAnalysis => ({
  mode: 'full',
  results: [],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'pass',
  skipped: [],
  notes: [],
  ...parts,
});

const github: CommentContext = {
  pairs: 20,
  browser: 'chrome 158',
  durationMs: 65_000,
  compared: {
    kind: 'commits',
    base: { ref: 'main', sha: 'a1b2c3d4e5f6' },
    pr: { ref: 'slow', sha: 'f6e5d4c3b2a1' },
    startMode: 'commands',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
  },
  github: { blocking: true, runUrl: 'https://github.com/o/r/actions/runs/1', commands: 'write' },
};

const by = (
  action: DismissCommand['action'],
  target: string,
  who = 'alice',
  reason?: string,
): DismissCommand => ({ action, target, by: who, ...(reason === undefined ? {} : { reason }) });

describe('problem ids (G7a)', () => {
  it('are the kind and 6 hex characters, the same for the same problem in another run', () => {
    const one = problems(analysisWith({ results: [lcp()] }))[0];
    const two = problems(analysisWith({ results: [lcp({ pr: 2500, shift: Math.log(1.3) })] }))[0];
    expect(one && problemId(one)).toMatch(/^lcp-[0-9a-f]{6}$/);
    expect(one && problemId(one)).toBe(two && problemId(two));
  });

  it('differ between flows, metrics and findings', () => {
    const ids = problems(
      analysisWith({
        results: [
          lcp(),
          lcp({ flow: 'browse' }),
          lcp({ metric: 'CLS', unit: 'score' }),
          lcp({
            metric: 'Main-thread CPU' as TimingResult['metric'],
            blocking: false,
            verdict: 'warning',
          }),
        ],
        findings: [nPlusOne, consoleError],
      }),
    ).map(problemId);
    expect(new Set(ids).size).toBe(6);
    expect(ids.map((id) => id.replace(/-[0-9a-f]{6}$/, ''))).toEqual([
      'lcp',
      'lcp',
      'cls',
      'n-plus-one',
      'main-thread-cpu',
      'new-error',
    ]);
    // Every id can be typed in a command.
    for (const id of ids)
      expect(parseCommands(`/pairrun dismiss ${id}`)[0]).toMatchObject({ target: id });
  });

  it('a target names a problem by id, kind or all', () => {
    const p = problems(analysisWith({ results: [lcp()] }))[0];
    if (p === undefined) throw new Error('no problem');
    expect(targets(problemId(p), p)).toBe(true);
    expect(targets('LCP', p)).toBe(true);
    expect(targets('all', p)).toBe(true);
    expect(targets('cls', p)).toBe(false);
    expect(targets('lcp-000000', p)).toBe(false);
  });
});

describe('parseCommands (G8)', () => {
  it("finds no command in pairrun's own help, so a custom token's reply doesn't answer itself", () => {
    expect(parseCommands(commandHelp('write'))).toEqual([]);
  });

  it('reads each /pairrun line, with a reason', () => {
    expect(
      parseCommands(
        'Thanks!\n/pairrun dismiss LCP-3fa2c1 the hero image is meant to be bigger\n  /pairrun run full\n/pairrun help',
      ),
    ).toEqual([
      { name: 'dismiss', target: 'lcp-3fa2c1', reason: 'the hero image is meant to be bigger' },
      { name: 'run-full' },
      { name: 'help' },
    ]);
  });

  it('reads bisect, alone on its line', () => {
    expect(parseCommands('/pairrun bisect')).toEqual([{ name: 'bisect' }]);
    expect(parseCommands('/pairrun bisect now')[0]?.name).toBe('unknown');
  });

  it('drops a dash or colon before the reason, and cuts a long one', () => {
    expect(parseCommands('/pairrun dismiss lcp — on purpose')).toEqual([
      { name: 'dismiss', target: 'lcp', reason: 'on purpose' },
    ]);
    const [long] = parseCommands(`/pairrun dismiss lcp ${'x'.repeat(300)}`);
    expect(
      long?.name === 'dismiss' &&
        Array.from(new Intl.Segmenter().segment(long.reason ?? '')).length,
    ).toBe(200);
  });

  it('skips code blocks, quotes and lines that only mention pairrun', () => {
    expect(
      parseCommands(
        [
          '```',
          '/pairrun dismiss all',
          '```',
          '> /pairrun dismiss all',
          'You can say /pairrun dismiss all',
          '~~~~',
          '/pairrun dismiss all',
          '~~~~',
          '/pairrun undismiss lcp',
        ].join('\n'),
      ),
    ).toEqual([{ name: 'undismiss', target: 'lcp' }]);
  });

  it('calls anything else unknown, and reads at most 10', () => {
    expect(parseCommands('/pairrun dismiss\n/pairrun run\n/pairrun dismiss a/b\n/pairrun')).toEqual(
      [
        { name: 'unknown', text: 'dismiss' },
        { name: 'unknown', text: 'run' },
        { name: 'unknown', text: 'dismiss a/b' },
        { name: 'unknown', text: '' },
      ],
    );
    expect(parseCommands('/pairrun help\n'.repeat(15))).toHaveLength(10);
  });
});

describe('applyDismissals (G7b)', () => {
  const analysis = analysisWith({
    outcome: 'regression',
    results: [lcp()],
    findings: [nPlusOne, consoleError],
  });

  it('changes nothing without commands', () => {
    expect(applyDismissals(analysis, [])).toEqual({ analysis, dismissed: [] });
  });

  it('takes a dismissed problem out; the outcome stays a regression while one is left', () => {
    const { analysis: after, dismissed } = applyDismissals(analysis, [
      by('dismiss', 'lcp', 'alice', 'bigger on purpose'),
    ]);
    expect(after.results).toEqual([]);
    expect(after.outcome).toBe('regression');
    expect(dismissed).toEqual([
      expect.objectContaining({
        kind: 'lcp',
        verdict: 'regression',
        by: 'alice',
        reason: 'bigger on purpose',
      }),
    ]);
  });

  it('passes once every regression is dismissed, or stays inconclusive when something is undecided', () => {
    const all = applyDismissals(analysis, [by('dismiss', 'all')]);
    expect(all.analysis.outcome).toBe('pass');
    expect(all.analysis.findings).toEqual([]);
    expect(all.dismissed).toHaveLength(3);
    const undecided = applyDismissals(
      { ...analysis, results: [lcp(), lcp({ metric: 'CLS', verdict: 'inconclusive' })] },
      [by('dismiss', 'all')],
    );
    expect(undecided.analysis.outcome).toBe('inconclusive');
  });

  it('lets the last command that names a problem decide', () => {
    const id = problemId(problems(analysis)[0] ?? { key: '', kind: '' });
    const back = applyDismissals(analysis, [by('dismiss', 'all'), by('undismiss', id, 'bob')]);
    expect(back.dismissed.map((d) => d.kind)).toEqual(['n-plus-one', 'new-error']);
    expect(back.analysis.results).toHaveLength(1);
    const again = applyDismissals(analysis, [by('undismiss', 'lcp'), by('dismiss', id, 'bob')]);
    expect(again.dismissed).toEqual([expect.objectContaining({ id, by: 'bob' })]);
  });

  it("never dismisses the PR's app failing", () => {
    const failed = analysisWith({
      outcome: 'regression',
      appFailure: { stage: 'build', message: 'tsc failed' },
    });
    const after = applyDismissals(failed, [by('dismiss', 'all')]);
    expect(after.dismissed).toEqual([]);
    expect(after.analysis.outcome).toBe('regression');
  });

  it('dismisses a failed flow and memory growth', () => {
    const more = analysisWith({
      flowIssues: [
        {
          kind: 'failed-in-pr',
          flow: 'login',
          verdict: 'warning',
          runs: { base: 20, pr: 20 },
          failures: { base: 0, pr: 20 },
        },
      ],
      memory: {
        flow: 'browse',
        verdict: 'warning',
        base: 0.1,
        pr: 2,
        shift: 1.9,
        interval: { low: 1.5, high: 2.3 },
        delta: 0.5,
      } as NonNullable<ComparisonAnalysis['memory']>,
    });
    const after = applyDismissals(more, [by('dismiss', 'flow-failed'), by('dismiss', 'memory')]);
    expect(after.analysis.flowIssues).toEqual([]);
    expect(after.analysis.memory).toBeUndefined();
    expect(problems(after.analysis)).toEqual([]);
  });
});

describe('server memory (§13 D4.3)', () => {
  const growth = {
    flow: 'notes',
    verdict: 'warning',
    pairs: 5,
    base: 0.1,
    pr: 2,
    shift: 1.9,
    interval: { low: 1.5, high: 2.3 },
    delta: 0.5,
    pWorse: 1 / 32,
  } as const;

  it('is its own problem, apart from the browser memory of the same flow', () => {
    const both = analysisWith({ memory: { ...growth }, serverMemory: { ...growth } });
    const list = problems(both);
    expect(list.map((p) => p.kind)).toEqual(['memory', 'server-memory']);
    expect(list[1]?.text).toBe('Server memory growth in "notes": +2.0 MB per loop (base +0.1 MB)');
    const [browser, server] = list.map(problemId);
    expect(server).toMatch(/^server-memory-[0-9a-f]{6}$/);
    expect(server).not.toBe(browser);
  });

  it('is dismissed on its own', () => {
    const both = analysisWith({ memory: { ...growth }, serverMemory: { ...growth } });
    const after = applyDismissals(both, [by('dismiss', 'server-memory')]);
    expect(after.analysis.serverMemory).toBeUndefined();
    expect(after.analysis.memory).toBeDefined();
    expect(problems(after.analysis).map((p) => p.kind)).toEqual(['memory']);
  });
});

describe('load warnings (§13 D5)', () => {
  const side = (p95: number, failed = 0) => ({
    p50: p95 / 2,
    p95,
    rps: 200,
    requests: 8000,
    failed,
    clientErrors: 0,
  });
  const load: LoadResult = {
    connections: 8,
    seconds: 5,
    endpoints: 4,
    flows: ['home'],
    pairs: 8,
    base: side(20),
    pr: side(60, 120),
    shift: Math.log(3),
    interval: { low: Math.log(2.5), high: Math.log(3.5) },
    delta: Math.log(1.3),
    pWorse: 0.004,
    verdict: 'warning',
    failures: 'warning',
    slower: [{ endpoint: 'GET /api/products?page', base: 10, pr: 31 }],
  };

  it('are two problems with their own ids, dismissed one at a time, the numbers kept', () => {
    const analysis = analysisWith({ load });
    const list = problems(analysis);
    expect(list.map((p) => [p.kind, p.text])).toEqual([
      ['load-latency', 'Slower under load (8 connections): p95 20 ms → 60 ms (+200%)'],
      [
        'load-errors',
        'More failed requests under load: 120 of 8,000 failed (base 0 of 8,000 failed)',
      ],
    ]);
    expect(list.map(problemId)).toEqual([
      expect.stringMatching(/^load-latency-[0-9a-f]{6}$/),
      expect.stringMatching(/^load-errors-[0-9a-f]{6}$/),
    ]);
    const after = applyDismissals(analysis, [by('dismiss', 'load-latency')]);
    expect(after.analysis.load?.dismissed).toEqual(['load-latency']);
    expect(problems(after.analysis).map((p) => p.kind)).toEqual(['load-errors']);
    expect(after.dismissed.map((d) => d.kind)).toEqual(['load-latency']);
    const text = formatComment(after.analysis, github);
    expect(text).not.toContain('| ⚠️ | API · 4 endpoints | Under load (8 connections) p95 |');
    expect(text).toContain(
      '| ⚠️ | API · 4 endpoints | Under load (8 connections) failed requests | 0 of 8,000 | 120 of 8,000 | 120 more | More failures under load (warns only) |',
    );
  });
});

describe('the comment with dismissals (G7b, G7c)', () => {
  const analysis = analysisWith({
    outcome: 'regression',
    results: [lcp()],
    findings: [nPlusOne, consoleError],
  });

  it('shows ids, the dismiss hint, the Dismissed section and the count in the headline', () => {
    const { analysis: after, dismissed } = applyDismissals(analysis, [
      by('dismiss', 'lcp', 'alice', 'bigger *on* purpose'),
    ]);
    const comment = formatComment(after, { ...github, dismissed });
    const lcpId = dismissed[0]?.id ?? '';
    expect(comment).toContain('## pairrun · ⛔ 1 regression · ⚠️ 1 warning · 🔕 1 dismissed');
    expect(comment).toContain('| Verdict | ID |');
    expect(comment).toMatch(/\| `n-plus-one-[0-9a-f]{6}` \|/);
    expect(comment).toContain('Not a real problem? Comment `/pairrun dismiss <id> <why>`');
    expect(comment).toContain('**Dismissed** (1):');
    expect(comment).toContain(
      `- ⛔ LCP regression in "checkout": +304 ms (+16%) · \`${lcpId}\` · dismissed by @alice: bigger \\*on\\* purpose`,
    );
  });

  it('has no id column outside GitHub, on the first PR, or with commands off', () => {
    const local = { ...github };
    delete (local as { github?: unknown }).github;
    for (const ctx of [
      local,
      { ...github, github: { blocking: false, firstPr: true, commands: 'write' as const } },
      { ...github, github: { blocking: false, commands: 'off' as const } },
    ]) {
      const comment = formatComment(analysis, ctx);
      expect(comment).not.toContain('| ID |');
      expect(comment).not.toContain('/pairrun dismiss');
    }
  });

  it('ends with a data line that cannot close its HTML comment', () => {
    const { analysis: after, dismissed } = applyDismissals(analysis, [
      by('dismiss', 'new-error', 'x--y'),
    ]);
    const comment = formatComment(after, { ...github, dismissed });
    const line = comment.split('\n').find((l) => l.startsWith(DATA_MARKER)) ?? '';
    const json = line.slice(DATA_MARKER.length, -' -->'.length);
    expect(json).not.toMatch(/[<>&]|--/);
    const data = JSON.parse(json) as {
      sha: string;
      problems: { kind: string }[];
      dismissed: { kind: string; by: string }[];
    };
    expect(data.sha).toBe('f6e5d4c3b2a1');
    expect(data.problems.map((p) => p.kind)).toEqual(['lcp', 'n-plus-one']);
    expect(data.dismissed).toEqual([
      expect.objectContaining({ kind: 'new-error', by: 'x--y', verdict: 'warning' }),
    ]);
  });
});
