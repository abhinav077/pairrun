import {
  analyzeComparison,
  notRunAnalysis,
  type ComparisonAnalysis,
  type Finding,
  type TimingResult,
} from '@pairrun/analysis';
import { formatComment } from '@pairrun/report';
import { DEFAULT_STUDY, type RunRecord } from '@pairrun/runner';
import { describe, expect, it } from 'vitest';

import {
  analysisJson,
  checkpointPlan,
  commentSelection,
  decideAt,
  evidenceByFlow,
  otelContext,
  stoppedEarly,
  withOtelNote,
  withProbeNote,
} from './compare-command.js';
import { ConfigError, EXIT, exitCodeFor, main, parseCompareArgs, summaryLine } from './index.js';

const required = ['--base-url', 'http://localhost:3001', '--pr-url', 'http://localhost:3002'];

describe('parseCompareArgs', () => {
  it('reads the options, with .pairrun by default and the pairs left to the mode', () => {
    expect(parseCompareArgs([...required, '--flow', 'flow.ts'])).toEqual({
      mode: 'urls',
      baseUrl: 'http://localhost:3001/',
      prUrl: 'http://localhost:3002/',
      flowFile: 'flow.ts',
      allow: [],
      json: false,
      outDir: '.pairrun',
      privateRepo: false,
      memory: true,
      github: false,
    });
    expect(
      parseCompareArgs([...required, '--flow', 'f.ts', '--pairs', '30', '--json', '--out', 'x']),
    ).toMatchObject({ pairs: 30, json: true, outDir: 'x' });
    expect(parseCompareArgs([...required, '--flow', 'f.ts', '--no-memory'])).toMatchObject({
      memory: false,
    });
    expect(parseCompareArgs(['--base', 'main', '--no-memory'])).toMatchObject({ memory: false });
    expect(parseCompareArgs(['--base', 'main', '--github'])).toMatchObject({ github: true });
  });

  it('reads --quick and --full, and checks --pairs against the mode (J6)', () => {
    const urls = [...required, '--flow', 'f.ts'];
    expect(parseCompareArgs([...urls, '--quick'])).toMatchObject({ runMode: 'quick' });
    expect(parseCompareArgs([...urls, '--quick', '--pairs', '1'])).toMatchObject({
      runMode: 'quick',
      pairs: 1,
    });
    expect(parseCompareArgs(['--base', 'main', '--full'])).toMatchObject({ runMode: 'full' });
    // Neither flag: left to pairrun.yml's run.mode, so 1 pair may still be right.
    const plain = parseCompareArgs(['--base', 'main', '--pairs', '1']);
    expect(plain).toMatchObject({ pairs: 1 });
    expect(plain).not.toHaveProperty('runMode');
    expect(() => parseCompareArgs([...urls, '--quick', '--pairs', '4'])).toThrow(
      /runs per side: a whole number from 1 to 3/,
    );
    expect(() => parseCompareArgs(['--base', 'main', '--full', '--pairs', '1'])).toThrow(
      /from 2 to 1000/,
    );
    expect(() => parseCompareArgs([...urls, '--quick', '--full'])).toThrow(/not both/);
  });

  it('rejects missing, unknown and bad options', () => {
    expect(() => parseCompareArgs(required)).toThrow(/Missing --flow/);
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--pairs', '1'])).toThrow(
      ConfigError,
    );
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--pairs', '2.5'])).toThrow(
      /whole number/,
    );
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--nope'])).toThrow(ConfigError);
    expect(() =>
      parseCompareArgs(['--base-url', 'ftp://x', '--pr-url', 'http://y', '--flow', 'f']),
    ).toThrow(/http or https/);
  });

  it('reads --time-budget and --private (E7d, E7e)', () => {
    const args = parseCompareArgs(['--base', 'main', '--time-budget', '35', '--private']);
    expect(args).toMatchObject({ timeBudgetMinutes: 35, privateRepo: true });
    for (const bad of ['0', '-0.5', 'soon', '2000']) {
      expect(() => parseCompareArgs(['--base', 'main', `--time-budget=${bad}`])).toThrow(
        /--time-budget is in minutes/,
      );
    }
  });

  it('reads --allow, repeated, as lowercase hosts (C12)', () => {
    expect(
      parseCompareArgs([
        ...required,
        '--flow',
        'f.ts',
        '--allow',
        'Fonts.GoogleApis.com',
        '--allow',
        '*.example.com',
      ]),
    ).toMatchObject({ allow: ['fonts.googleapis.com', '*.example.com'] });
  });

  it('refuses an --allow that is not a host name, or used with --base', () => {
    for (const bad of ['https://example.com', 'example.com:443', 'example.com/x', '']) {
      expect(() => parseCompareArgs([...required, '--flow', 'f', '--allow', bad])).toThrow(
        /--allow takes a host name/,
      );
    }
    expect(() => parseCompareArgs(['--base', 'main', '--allow', 'example.com'])).toThrow(
      /network\.allow in pairrun\.yml/,
    );
  });

  it('asks for help', () => {
    expect(parseCompareArgs(['--help'])).toBe('help');
  });

  it('reads two refs, with HEAD and pairrun.yml by default (J1)', () => {
    expect(parseCompareArgs(['--base', 'main'])).toEqual({
      mode: 'refs',
      base: 'main',
      pr: 'HEAD',
      configFile: 'pairrun.yml',
      keep: false,
      study: DEFAULT_STUDY,
      allFlows: false,
      configFrom: 'base',
      json: false,
      outDir: '.pairrun',
      privateRepo: false,
      memory: true,
      github: false,
    });
    expect(
      parseCompareArgs([
        '--base',
        'main',
        '--pr',
        'slow-image',
        '--config',
        'pairrun.compose.yml',
        '--keep',
        '--pairs',
        '8',
      ]),
    ).toMatchObject({ pr: 'slow-image', configFile: 'pairrun.compose.yml', keep: true, pairs: 8 });
  });

  it('reads --all-flows and --coverage-cache, which only two commits have (B6g)', () => {
    expect(
      parseCompareArgs(['--base', 'main', '--all-flows', '--coverage-cache', '/tmp/cov']),
    ).toMatchObject({ allFlows: true, coverageCache: '/tmp/cov' });
    expect(parseCompareArgs(['--base', 'v1.0.0', '--config-from', 'pr'])).toMatchObject({
      configFrom: 'pr',
    });
    expect(() => parseCompareArgs(['--base', 'main', '--config-from', 'main'])).toThrow(
      '--config-from must be base or pr',
    );
    expect(() =>
      parseCompareArgs([
        '--base-url',
        'http://a',
        '--pr-url',
        'http://b',
        '--flow',
        'f.ts',
        '--config-from',
        'pr',
      ]),
    ).toThrow('not both');
    expect(() =>
      parseCompareArgs([
        '--base-url',
        'http://a',
        '--pr-url',
        'http://b',
        '--flow',
        'f.ts',
        '--all-flows',
      ]),
    ).toThrow(/either --base/);
  });

  it('reads the noise study switches, and refuses unknown ones as a config error', () => {
    expect(
      parseCompareArgs(['--base', 'main', '--study', 'pause=off,block=dns,cpuset=on']),
    ).toMatchObject({ study: { ...DEFAULT_STUDY, pause: false, block: 'dns', cpuset: true } });
    expect(() => parseCompareArgs(['--base', 'main', '--study', 'turbo=off'])).toThrow(
      /"turbo=off" isn't a setting/,
    );
    expect(() => parseCompareArgs(['--base-url', 'http://a', '--study', 'pause=off'])).toThrow(
      /either --base/,
    );
  });

  it('asks for --base, and refuses a mix of the two ways', () => {
    expect(() => parseCompareArgs([])).toThrow(/Missing --base/);
    expect(() => parseCompareArgs(['--pr', 'x'])).toThrow(/Missing --base/);
    expect(() => parseCompareArgs(['--base', 'main', '--base-url', 'http://x'])).toThrow(
      /either --base \(two commits\) or --base-url/,
    );
  });
});

describe('main', () => {
  const capture = (): { out: string[]; err: string[]; io: Parameters<typeof main>[1] } => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) } };
  };

  it('returns the config exit code with usage for bad input', async () => {
    const c = capture();
    expect(await main(['compare', '--flow', 'f'], c.io)).toBe(EXIT.config);
    expect(c.err.join('')).toContain('Missing --base-url, --pr-url');
    expect(await main(['frobnicate'], c.io)).toBe(EXIT.config);
  });

  it('prints help', async () => {
    const c = capture();
    expect(await main(['compare', '--help'], c.io)).toBe(EXIT.pass);
    expect(c.out.join('')).toContain('Exit codes: 0 pass');
  });

  it('reports a missing flow file as a pairrun error', async () => {
    const c = capture();
    const code = await main([...['compare', ...required], '--flow', '/no/such/flow.ts'], c.io);
    expect(code).toBe(EXIT.error);
    expect(c.err.join('')).toContain('Flow file not found');
  });
});

describe('outcome and summary', () => {
  const lcp: TimingResult = {
    kind: 'timing',
    flow: 'home page',
    metric: 'LCP',
    unit: 'ms',
    scale: 'log',
    blocking: true,
    pairs: 20,
    base: 25,
    pr: 325,
    shift: Math.log(13),
    interval: { low: Math.log(12), high: Math.log(14) },
    delta: Math.log(1.05),
    verdict: 'regression',
    pWorse: 0,
    pBetter: 1,
  };

  it('maps outcomes to exit codes (J7)', () => {
    expect(exitCodeFor('pass')).toBe(0);
    expect(exitCodeFor('regression')).toBe(1);
    expect(exitCodeFor('inconclusive')).toBe(2);
  });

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

  it('names the regression and its size in ms', () => {
    const analysis = analysisWith({ outcome: 'regression', results: [lcp] });
    expect(summaryLine(analysis)).toBe('⛔ LCP regression in "home page": +300 ms (+1,200%)');
  });

  it('names a memory warning, which never changes the outcome (D4.1)', () => {
    const memory = {
      flow: 'browse',
      pairs: 5,
      base: 0.02,
      pr: 1.04,
      shift: 1.01,
      interval: { low: 0.95, high: 1.08 },
      delta: 0.5,
      pWorse: 1 / 32,
      verdict: 'warning',
    } as const;
    expect(summaryLine(analysisWith({ results: [{ ...lcp, verdict: 'pass' }], memory }))).toBe(
      '⚠️ Memory growth in "browse": +1.0 MB per loop (base ±0.0 MB)\n✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".',
    );
    expect(
      summaryLine(
        analysisWith({
          results: [{ ...lcp, verdict: 'pass' }],
          memory: { ...memory, verdict: 'pass' },
        }),
      ),
    ).toBe('✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".');
  });

  it('says what a pass could have caught', () => {
    const analysis = analysisWith({ results: [{ ...lcp, verdict: 'pass' }] });
    expect(summaryLine(analysis)).toBe(
      '✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".',
    );
  });

  it('names blocking findings and warnings, and says what quick mode leaves out', () => {
    const finding = (parts: Partial<Finding>): Finding => ({
      type: 'duplicate-request',
      flow: 'browse',
      step: 'open shop',
      verdict: 'warning',
      subject: 'GET /api/cart',
      base: '1×',
      pr: '2×',
      ...parts,
    });
    const warning = '⚠️ Duplicate request in "browse · open shop": GET /api/cart (1× → 2×)';
    expect(summaryLine(analysisWith({ mode: 'quick', findings: [finding({})] }))).toBe(
      `${warning}\n✅ Pass (warnings only). Quick mode: counts only, timing not measured.`,
    );
    expect(summaryLine(analysisWith({ mode: 'quick' }))).toBe(
      '✅ Pass. Quick mode: counts only, timing not measured.',
    );
    const blocking = [
      finding({
        type: 'n-plus-one',
        verdict: 'regression',
        subject: 'GET /api/ratings/:id',
        pr: '24×',
      }),
      finding({
        type: 'new-error',
        verdict: 'regression',
        step: '',
        subject: 'TypeError: x is undefined',
        base: 'never',
        pr: 'in 3 of 3 runs',
        errorKind: 'exception',
      }),
      finding({}),
      finding({ type: 'removed-request', verdict: 'info', subject: 'GET /api/old', pr: '0×' }),
    ];
    expect(
      summaryLine(analysisWith({ mode: 'quick', outcome: 'regression', findings: blocking })),
    ).toBe(
      [
        '⛔ N+1 API calls in "browse · open shop": GET /api/ratings/:id (1× → 24×)',
        '⛔ New uncaught exception in "browse": TypeError: x is undefined (in 3 of 3 runs)',
        warning,
      ].join('\n'),
    );
  });

  it('names the database findings', () => {
    const findings: Finding[] = [
      {
        type: 'query-n-plus-one',
        flow: 'browse',
        step: 'open shop',
        verdict: 'regression',
        subject: 'SELECT * FROM ratings WHERE product_id = ?',
        base: '1×',
        pr: '24× · 14 ms',
        route: 'GET /products',
        extraQueries: 23,
        extraMs: 13.6,
      },
      {
        type: 'more-queries',
        flow: 'browse',
        step: 'open cart',
        verdict: 'warning',
        subject: 'Database queries',
        base: '5×',
        pr: '7×',
        extraQueries: 2,
        extraMs: 0,
      },
    ];
    expect(summaryLine(analysisWith({ outcome: 'regression', findings }))).toBe(
      [
        '⛔ N+1 queries in "browse · open shop": SELECT * FROM ratings WHERE product_id = ? (1× → 24× · 14 ms)',
        '⚠️ More queries in "browse · open cart" (5× → 7×)',
      ].join('\n'),
    );
  });

  it('keeps the end of a long query, which tells it from another long one', () => {
    const columns = Array.from({ length: 30 }, (_, i) => `"orders"."column_${String(i)}"`).join(
      ', ',
    );
    const line = (where: string): string =>
      summaryLine(
        analysisWith({
          outcome: 'regression',
          findings: [
            {
              type: 'query-n-plus-one',
              flow: 'browse',
              step: '',
              verdict: 'regression',
              subject: `select ${columns} from "orders" where "orders"."${where}" = ?`,
              base: '0×',
              pr: '24×',
            },
          ],
        }),
      );
    expect(line('user_id')).toMatch(/ … .*where "orders"\."user_id" = \? \(0× → 24×\)$/);
    expect(line('user_id')).not.toBe(line('product_id'));
  });

  it("says in the comment and the JSON when the database's queries weren't counted (D3)", () => {
    const analysis = analysisWith({ results: [{ ...lcp, verdict: 'pass' }], notes: ['a note'] });
    const comment = (a: ComparisonAnalysis): string =>
      formatComment(a, {
        pairs: 20,
        browser: 'chrome 158',
        durationMs: 65_000,
        compared: { kind: 'urls', baseUrl: 'http://a.test', prUrl: 'http://b.test' },
      });
    // Off, with the reason the runner gave.
    const reason = "the db service's command isn't one pairrun can add flags to";
    const off = withProbeNote(analysis, { on: false, reason });
    const note = `Database queries weren't counted: ${reason}`;
    expect(off.notes).toEqual(['a note', note]);
    expect(comment(off)).toContain(`ℹ️ ${note}\n`);
    expect(analysisJson(off)['notes']).toEqual(['a note', note]);
    // Off, with no reason known: still said.
    const bare = withProbeNote(analysis, { on: false });
    expect(bare.notes).toEqual(['a note', "Database queries weren't counted."]);
    expect(comment(bare)).toContain("ℹ️ Database queries weren't counted.\n");
    expect(JSON.stringify(analysisJson(bare))).toContain("Database queries weren't counted.");
    // Off, but the spans counted them (D6d).
    expect(withProbeNote(analysis, { on: false, reason }, true).notes).toEqual([
      'a note',
      `The database's log wasn't read: ${reason}. Its queries were counted from OpenTelemetry spans.`,
    ]);
    // MySQL: spans are the only way, so there's something to say only when none came (§13 M39).
    const mysql = { on: false, reason: 'pairrun counts from spans', spansOnly: true } as const;
    expect(withProbeNote(analysis, mysql, true).notes).toEqual(['a note']);
    expect(withProbeNote(analysis, mysql).notes).toEqual([
      'a note',
      "Database queries weren't counted: pairrun counts from spans, and none arrived",
    ]);
    // On, or an app without a database: nothing to say.
    for (const probe of [{ on: true }, undefined]) {
      const same = withProbeNote(analysis, probe);
      expect(same.notes).toEqual(['a note']);
      expect(comment(same)).not.toContain("weren't counted");
      expect(JSON.stringify(analysisJson(same))).not.toContain("weren't counted");
    }
  });

  it('names a flow that failed in the PR, and a PR app that failed', () => {
    const analysis = analysisWith({
      results: [{ ...lcp, verdict: 'pass' }],
      flowIssues: [
        {
          kind: 'failed-in-pr',
          flow: 'checkout',
          verdict: 'warning',
          runs: { base: 20, pr: 20 },
          failures: { base: 0, pr: 2 },
          failure: { message: 'Timeout' },
        },
      ],
    });
    expect(summaryLine(analysis)).toBe(
      '⚠️ "checkout" failed in the PR: Timeout\n✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".',
    );
    expect(
      summaryLine(
        analysisWith({
          outcome: 'regression',
          appFailure: { stage: 'start', message: 'no answer' },
        }),
      ),
    ).toBe("⛔ The PR's app failed (start): no answer");
  });

  it('shows FCP and TTFB getting slower as a warning, not a blocking regression', () => {
    // A non-blocking metric that got slower has the verdict 'warning' (E4), never 'regression'.
    const ttfb: TimingResult = {
      ...lcp,
      metric: 'TTFB',
      blocking: false,
      base: 100,
      verdict: 'warning',
    };
    const pass = analysisWith({ results: [{ ...lcp, verdict: 'pass' }, ttfb] });
    expect(summaryLine(pass)).toBe(
      '⚠️ TTFB got slower in "home page": +1,200 ms (+1,200%)\n✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".',
    );
    const undecided = analysisWith({
      outcome: 'inconclusive',
      results: [{ ...lcp, verdict: 'inconclusive' }, ttfb],
    });
    expect(summaryLine(undecided)).toBe(
      '⚠️ TTFB got slower in "home page": +1,200 ms (+1,200%)\n❔ Inconclusive: not enough evidence either way (see the table above).',
    );
    const both = analysisWith({ outcome: 'regression', results: [lcp, ttfb] });
    expect(summaryLine(both)).toBe(
      '⛔ LCP regression in "home page": +300 ms (+1,200%)\n⚠️ TTFB got slower in "home page": +1,200 ms (+1,200%)',
    );
  });

  it('says why nothing was run, in the summary and the JSON (B6e)', () => {
    const analysis = notRunAnalysis({ reason: 'not-covered', files: ['src/Gift.tsx'] });
    expect(exitCodeFor(analysis.outcome)).toBe(0);
    expect(summaryLine(analysis)).toBe(
      '➖ Not covered: no flow loads the files this PR changed (src/Gift.tsx). Nothing was measured; add a flow that visits the page that uses them.',
    );
    expect(analysisJson(analysis)).toMatchObject({
      outcome: 'pass',
      notRun: { reason: 'not-covered', files: ['src/Gift.tsx'] },
    });
    expect(commentSelection({ reason: 'off', ran: ['a'], notRun: [] })).toBeUndefined();
    expect(
      commentSelection({ reason: 'selected', coverageFrom: 'abc', ran: ['a'], notRun: ['b'] }),
    ).toEqual({ reason: 'selected', coverageFrom: 'abc', ran: ['a'], notRun: ['b'] });
  });

  it('says no flow could be compared when nothing was measured', () => {
    expect(summaryLine(analysisWith({ outcome: 'inconclusive' }))).toBe(
      '❔ Inconclusive: no flow could be compared on both sides.',
    );
  });
});

describe('evidenceByFlow', () => {
  it("groups the runs' evidence by flow and side, leaving out runs without any", () => {
    const evidence = (step: string) => ({
      steps: [{ step, requests: [], errors: [], ran: {} }],
      loaded: [],
    });
    const run = (flow: string, side: 'base' | 'pr', step?: string): RunRecord => ({
      flow,
      side,
      kind: 'diagnostic',
      pair: 0,
      sequence: 0,
      steps: [],
      duration: 1,
      blockedHosts: [],
      ...(step === undefined ? {} : { evidence: evidence(step) }),
    });
    expect(
      evidenceByFlow([
        run('a', 'base', 'one'),
        run('a', 'pr', 'two'),
        run('a', 'pr'),
        run('b', 'pr', 'three'),
      ]),
    ).toEqual([
      { flow: 'a', base: [evidence('one')], pr: [evidence('two')] },
      { flow: 'b', base: [], pr: [evidence('three')] },
    ]);
  });

  it("hands the server's CPU profiles to the cause finder when both sides have one (F3)", () => {
    const profile = (ms: number) => ({
      durationMs: 100,
      samples: 10,
      busyMs: ms,
      functions: [],
      packages: {},
    });
    const run = (side: 'base' | 'pr', ms?: number): RunRecord => ({
      flow: 'a',
      side,
      kind: 'diagnostic',
      pair: 0,
      sequence: 0,
      steps: [],
      duration: 1,
      blockedHosts: [],
      ...(ms === undefined ? {} : { serverProfile: profile(ms) }),
    });
    expect(evidenceByFlow([run('base', 5), run('pr', 9)])[0]?.serverCpu).toEqual({
      base: [profile(5)],
      pr: [profile(9)],
    });
    expect(evidenceByFlow([run('base'), run('pr', 9)])[0]?.serverCpu).toBeUndefined();
  });
});

describe('server spans (spec §13 D6e, D6f)', () => {
  const record = (
    side: 'base' | 'pr',
    kind: 'timing' | 'diagnostic',
    spans?: NonNullable<RunRecord['metrics']>['spans'],
  ): RunRecord => ({
    flow: 'f',
    side,
    kind,
    pair: 0,
    sequence: 0,
    metrics: {
      cls: 0,
      requests: 1,
      steps: [],
      ...(spans === undefined ? {} : { spans }),
      serverCalls: {
        steps: [{ step: 'open', calls: [{ key: 'GET a.test/x', count: 3, ms: 2 }], ms: 2 }],
      },
    },
    steps: [],
    duration: 1,
    blockedHosts: [],
  });

  it("sums each side's spans over the measured runs, and says whose they were", () => {
    expect(otelContext([record('base', 'timing'), record('pr', 'timing')])).toBeUndefined();
    expect(
      otelContext([
        record('base', 'timing', { count: 4, systems: { sqlite: 'pairrun' } }),
        record('base', 'timing', { count: 6, systems: { sqlite: 'pairrun' }, calls: 'pairrun' }),
        record('pr', 'timing', { count: 5, systems: { mysql: 'app', sqlite: 'pairrun' } }),
        record('pr', 'diagnostic', { count: 99, systems: { redis: 'app' } }),
      ]),
    ).toEqual({
      base: { spans: 10, systems: ['sqlite'], calls: true, from: 'pairrun' },
      pr: { spans: 5, systems: ['mysql', 'sqlite'], calls: false, from: 'both' },
    });
  });

  it("hands the server's calls to the cause finder as queries", () => {
    const [flow] = evidenceByFlow([record('pr', 'diagnostic')]);
    expect(flow?.calls?.pr[0]?.steps[0]?.queries).toEqual([
      { sql: 'GET a.test/x', count: 3, ms: 2 },
    ]);
  });

  it('notes a receiver that could not start', () => {
    const analysis = analyzeComparison([], { seed: 's' });
    expect(withOtelNote(analysis, { on: false, reason: 'no free port' }).notes).toContain(
      "Server spans weren't collected: no free port",
    );
    expect(withOtelNote(analysis, { on: false }).notes).toEqual(analysis.notes);
    expect(withOtelNote(analysis, { on: true }).notes).toEqual(analysis.notes);
  });
});

describe('checkpoints (E7b, E8)', () => {
  it('plans 20, 30, 40 pairs on public repos and 16, 24 on private ones, unless --pairs fixes it', () => {
    expect(checkpointPlan({ privateRepo: false }, 0)).toEqual({ at: [20, 30, 40] });
    expect(checkpointPlan({ privateRepo: true }, 0)).toEqual({ at: [16, 24] });
    expect(checkpointPlan({ privateRepo: false, pairs: 25 }, 0)).toBeUndefined();
    expect(checkpointPlan({ privateRepo: false, timeBudgetMinutes: 40 }, 1_000)).toEqual({
      at: [20, 30, 40],
      deadline: 1_000 + 40 * 60_000,
    });
  });

  /** A comparison of one flow with `pairs` timing pairs, LCP `prLcp` on the PR side. */
  const soFar = (pairs: number, prLcp: (pair: number) => number) => {
    const runs: RunRecord[] = [];
    for (let pair = 0; pair < pairs; pair++) {
      const wobble = 1 + ((pair * 7) % 5) / 100;
      for (const side of ['base', 'pr'] as const) {
        runs.push({
          flow: 'home',
          side,
          kind: 'timing',
          pair,
          sequence: runs.length,
          metrics: {
            lcp: (side === 'base' ? 400 : prLcp(pair)) * wobble,
            cls: 0,
            requests: 1,
            steps: [],
          },
          steps: [],
          duration: 100,
          blockedHosts: [],
        });
      }
    }
    return {
      flows: [
        {
          name: 'home',
          status: 'measured' as const,
          runs: { base: pairs, pr: pairs },
          failures: { base: 0, pr: 0 },
          firstFailure: {},
          firstTimingFailure: {},
        },
      ],
      pairs,
      runs,
      speedChecks: Array.from({ length: pairs }, (_, pair) => ({ flow: 'home', pair, ms: 50 })),
      startTime: 0,
    };
  };

  it('stops when every blocking metric is decided, and goes on while one is open', () => {
    const how = { seed: 'a b', runMode: 'full' as const };
    // The same LCP on both sides: a clear pass at 20.
    expect(
      decideAt(
        soFar(20, () => 400),
        [20, 30, 40],
        how,
      ),
    ).toMatchObject({
      stop: true,
      reason: 'all-decided',
    });
    // About 4% slower, give or take 3%, against a 5% floor: not a pass, not a regression; with
    // more pairs it could still pass.
    const wavering = soFar(20, (pair) => (pair % 2 === 0 ? 404 : 428));
    expect(decideAt(wavering, [20, 30, 40], how)).toEqual({
      stop: false,
      undecided: ['home · LCP'],
    });
  });

  it('uses the normal rule at the last checkpoint, and names what is still open there', () => {
    const how = { seed: 'a b', runMode: 'full' as const };
    const wavering = soFar(20, (pair) => (pair % 2 === 0 ? 404 : 428));
    expect(decideAt(wavering, [10, 20], how)).toEqual({ stop: false, undecided: ['home · LCP'] });
  });

  it('knows a run stopped early from its stop reason', () => {
    const at = { checkedAt: [20], checkpoints: [20, 30, 40], undecided: [] };
    expect(stoppedEarly({ stop: { reason: 'all-decided', ...at } })).toBe(true);
    expect(stoppedEarly({ stop: { reason: 'time-cap', ...at } })).toBe(true);
    expect(stoppedEarly({ stop: { reason: 'last-checkpoint', ...at } })).toBe(false);
    expect(stoppedEarly({})).toBe(false);
  });
});
