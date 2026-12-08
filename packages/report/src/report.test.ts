import type { ComparisonAnalysis, Finding, FlowIssue, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  COMMENT_MARKER,
  escape,
  formatChange,
  formatComment,
  formatValue,
  type CommentContext,
} from './index.js';

const lcp = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'home page',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 30,
  pr: 330,
  shift: Math.log(11),
  interval: { low: Math.log(10), high: Math.log(12) },
  delta: Math.log(1.05),
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
  ...overrides,
});

const context: CommentContext = {
  pairs: 20,
  browser: 'chrome 158',
  durationMs: 65_000,
  rawPath: '.pairrun/run/samples.json',
  compared: { kind: 'urls', baseUrl: 'http://localhost:3001', prUrl: 'http://localhost:3002' },
};

const commits: CommentContext = {
  ...context,
  compared: {
    kind: 'commits',
    base: { ref: 'main', sha: 'a1b2c3d4e5f6' },
    pr: { ref: 'slow-image', sha: 'f6e5d4c3b2a1' },
    startMode: 'compose',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
    medianResetMs: 151.6,
  },
  blockedHosts: ['cdn.chat-widget.example', 'fonts.example.com'],
};

/** An analysis with only these parts set. */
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

describe('formatComment', () => {
  it('puts a regression in the visible table, with the marker and headline', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      results: [
        lcp(),
        {
          kind: 'count',
          flow: 'home page',
          metric: 'Requests',
          runs: 20,
          base: 2,
          pr: 2,
          baseRange: [2, 2],
          prRange: [2, 2],
          verdict: 'pass',
        },
      ],
    });
    const text = formatComment(analysis, context);
    expect(text.startsWith(`${COMMENT_MARKER}\n## pairrun · ⛔ 1 regression · ✅ 1 passed`)).toBe(
      true,
    );
    expect(text).toContain(
      '| ⛔ | home page | LCP | 30 ms | 330 ms | +1,000% (+300 ms) (+900% … +1,100%) | Regression |',
    );
    expect(text).toContain('1 passed · smallest change this run could catch');
    expect(text).toContain('Took 1 min 5 s');
  });

  it('folds passes away with the smallest catchable change', () => {
    const analysis = analysisWith({
      results: [
        lcp({ verdict: 'pass', shift: 0.01, interval: { low: -0.02, high: 0.03 }, pr: 30 }),
      ],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ✅ 1 passed');
    expect(text).not.toContain('| | Flow · step | Metric | Base |');
    expect(text).toContain('| ✅ | home page | LCP | +1% (±0 ms) (−2% … +3%) | 5.0% |');
  });

  it('shows a changed request count and skipped metrics', () => {
    const analysis = analysisWith({
      outcome: 'inconclusive',
      skipped: ['home page · LCP: 0 usable pairs'],
      results: [
        {
          kind: 'count',
          flow: 'home page',
          metric: 'Requests',
          runs: 20,
          base: 2,
          pr: 3,
          baseRange: [2, 2],
          prRange: [3, 3],
          verdict: 'warning',
        },
      ],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('⚠️ 1 warning · ❔ 1 inconclusive');
    expect(text).toContain(
      '| ⚠️ | home page | Requests | 2 | 3 | +1 (every run) | Requests changed |',
    );
    expect(text).toContain('❔ Not measured: home page · LCP: 0 usable pairs');
  });

  it('shows flows that failed in the PR or are flaky, and the ones not compared (spec B)', () => {
    const issue = (parts: Partial<FlowIssue>): FlowIssue => ({
      kind: 'failed-in-pr',
      flow: 'checkout',
      verdict: 'warning',
      runs: { base: 20, pr: 20 },
      failures: { base: 0, pr: 3 },
      ...parts,
    });
    const analysis = analysisWith({
      outcome: 'inconclusive',
      flowIssues: [
        issue({ failure: { message: 'Timeout 30000ms exceeded', screenshot: 'f/c-pr-9.png' } }),
        issue({
          kind: 'flaky',
          flow: 'cart',
          verdict: 'inconclusive',
          runs: { base: 6, pr: 5 },
          failures: { base: 0, pr: 3 },
        }),
        issue({ kind: 'new-ui', flow: 'wishlist', verdict: 'skipped', runs: { base: 0, pr: 0 } }),
        issue({
          kind: 'broken',
          flow: 'search',
          verdict: 'skipped',
          failure: { message: 'no <input>' },
        }),
      ],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ⚠️ 1 warning · ❔ nothing measured\n');
    expect(text).toContain(
      '| ⚠️ | checkout | Flow | passes | fails: `Timeout 30000ms exceeded` | 3 of 20 runs<br>screenshot: `f/c-pr-9.png` | Failed in the PR |',
    );
    expect(text).toContain(
      '| ❔ | cart | Flow | 0 of 6 runs failed | 3 of 5 runs failed | — | Flaky flow |',
    );
    expect(text).toContain(`⏭️ New UI: "wishlist" doesn't run on base, so it wasn't compared.`);
    expect(text).toContain(
      '⏭️ Skipped: "search" fails on both sides (flow broken). Error: `no &lt;input&gt;`',
    );
  });

  it('says what was compared for two commits, and the notes', () => {
    const analysis = analysisWith({
      results: [lcp({ verdict: 'pass' })],
      notes: ['1 pair left out'],
    });
    const text = formatComment(analysis, commits);
    expect(text).toContain('ℹ️ 1 pair left out');
    expect(text).toContain('on one machine (GitHub-hosted, 4 vCPUs, AMD EPYC 7763)');
    expect(text).toContain(
      'Base: `main` at merge base `a1b2c3d`; PR: `slow-image` at `f6e5d4c`. Started with Docker Compose; the side not being measured was paused. Before each run the database was reset from its seeded copy (median 152 ms).',
    );
    expect(text).toContain(
      'Third parties blocked on both sides: 2 domains (`cdn.chat-widget.example`, `fonts.example.com`).',
    );
  });

  it('explains a PR app that failed, without its logs', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      appFailure: { stage: 'build', message: '"npm run build" failed: it exited with code 1' },
    });
    const text = formatComment(analysis, commits);
    expect(
      text.startsWith(`${COMMENT_MARKER}\n## pairrun · ⛔ the PR's app failed to build\n`),
    ).toBe(true);
    expect(text).toContain(
      "**The PR's app failed to build**, so nothing was measured. Base (`main`) did fine, so it's the PR.",
    );
    expect(text).toContain('> "npm run build" failed: it exited with code 1');
    expect(text).not.toContain('pairs, alternating');
    expect(text).not.toContain('Third parties blocked');
  });

  it("says plainly when nothing was measured, without '✅ 0 passed'", () => {
    const analysis = analysisWith({
      outcome: 'inconclusive',
      skipped: ['checkout · every metric: 0 usable pairs'],
    });
    const text = formatComment(analysis, commits);
    expect(text).toContain('## pairrun · ❔ nothing measured\n');
    expect(text).not.toContain('passed');
    expect(text).toContain('❔ No flow could be compared on both sides, so nothing was measured.');
    expect(text).toContain('❔ Not measured: checkout · every metric: 0 usable pairs');
    expect(text).toContain(
      'Planned: 20 pairs, alternating (base, PR, PR, base…) on one machine (GitHub-hosted, 4 vCPUs, AMD EPYC 7763), but no flow could be compared on both sides.',
    );
    expect(text).not.toContain('one warm-up per side thrown away');
    expect(text).not.toContain('Paired Wilcoxon');
  });
});

describe('formatting helpers', () => {
  it('formats CLS changes on the absolute scale', () => {
    const cls = lcp({
      metric: 'CLS',
      unit: 'score',
      scale: 'diff',
      shift: 0.05,
      interval: { low: 0.03, high: 0.07 },
    });
    expect(formatChange(cls)).toBe('+0.050 (+0.030 … +0.070)');
    expect(formatValue(0.1, 'score')).toBe('0.100');
    expect(formatValue(1910.4, 'ms')).toBe('1,910 ms');
  });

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

  it('shows network and error findings: blocking first, then warnings, then what was removed', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      findings: [
        finding({ type: 'removed-request', verdict: 'info', subject: 'GET /api/old', pr: '0×' }),
        finding({}),
        finding({
          type: 'new-error',
          verdict: 'regression',
          step: 'open product',
          subject: 'TypeError: a|b <img> is undefined',
          base: 'never',
          pr: 'in 3 of 3 runs',
          errorKind: 'exception',
        }),
        finding({
          type: 'n-plus-one',
          verdict: 'regression',
          subject: 'GET /api/ratings/:id',
          pr: '24×',
        }),
        finding({
          type: 'transfer-size',
          step: '',
          subject: 'Bytes downloaded',
          base: '100 KB',
          pr: '1.7 MB',
        }),
        finding({
          type: 'new-domain',
          subject: 'cdn.chat-widget.example',
          base: 'never',
          pr: 'in 3 of 3 runs',
        }),
        finding({
          type: 'lost-caching',
          header: 'ETag',
          subject: 'GET /api/list',
          base: 'has ETag',
          pr: 'no ETag',
        }),
      ],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ⛔ 2 regressions · ⚠️ 4 warnings · ✅ 0 passed');
    const rows = text.split('\n').filter((line) => /^\| (⛔|⚠️|ℹ️) /.test(line));
    expect(rows).toEqual([
      '| ⛔ | browse · open product | Errors | never | in 3 of 3 runs | `TypeError: a\\|b &lt;img&gt; is undefined` | New uncaught exception |',
      '| ⛔ | browse · open shop | API calls | 1× | 24× | `GET /api/ratings/:id` | N+1 API calls |',
      '| ⚠️ | browse · open shop | Requests | 1× | 2× | `GET /api/cart` | Duplicate request |',
      '| ⚠️ | browse | Transfer size | 100 KB | 1.7 MB | — | Larger download |',
      '| ⚠️ | browse · open shop | Third parties | never | in 3 of 3 runs | `cdn.chat-widget.example` | New third-party domain |',
      '| ⚠️ | browse · open shop | Caching | has ETag | no ETag | `GET /api/list` | Lost caching header |',
      '| ℹ️ | browse · open shop | Requests | 1× | 0× | `GET /api/old` | Removed request |',
    ]);
    expect(text).toContain('A finding is reported only if it shows in every PR run');
  });

  it('shows the database findings, the cross-probe sentence and the query count (D3, F5)', () => {
    const ratings = 'SELECT * FROM ratings WHERE product_id = ?';
    const analysis = analysisWith({
      outcome: 'regression',
      results: [
        lcp({ flow: 'browse', base: 200, pr: 220, shift: Math.log(1.1) }),
        {
          kind: 'count',
          flow: 'browse',
          metric: 'Requests',
          runs: 20,
          base: 40,
          pr: 40,
          baseRange: [40, 40],
          prRange: [40, 40],
          verdict: 'pass',
        },
        {
          kind: 'count',
          flow: 'browse',
          metric: 'Queries',
          runs: 20,
          base: 3,
          pr: 28,
          baseRange: [3, 3],
          prRange: [28, 28],
          verdict: 'pass',
        },
      ],
      findings: [
        finding({
          type: 'query-n-plus-one',
          verdict: 'regression',
          subject: ratings,
          base: '1×',
          pr: '24× · 14 ms',
          route: 'GET /products',
          extraQueries: 23,
          extraMs: 13.6,
        }),
        finding({
          type: 'more-queries',
          step: 'open cart',
          subject: 'Database queries',
          base: '5×',
          pr: '7× · 2 ms',
          extraQueries: 2,
          extraMs: 1.2,
        }),
        finding({
          type: 'more-queries',
          step: '',
          subject: 'Database queries',
          base: '5×',
          pr: '6×',
          route: 'GET /a|b`<i>',
          extraQueries: 1,
          extraMs: 0,
        }),
      ],
      links: [
        {
          flow: 'browse',
          step: 'open shop',
          metric: 'LCP',
          shiftMs: 20,
          extraQueries: 23,
          extraMs: 13.6,
        },
        { flow: 'a|b', step: '', metric: 'TTFB', shiftMs: 1.4, extraQueries: 1, extraMs: 1 },
      ],
      notes: ['a note'],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ⛔ 2 regressions · ⚠️ 2 warnings · ✅ 2 passed');
    const rows = text.split('\n').filter((line) => /^\| (⛔|⚠️) .*\| Database \|/.test(line));
    expect(rows).toEqual([
      `| ⛔ | browse · open shop | Database | 1× | 24× · 14 ms | \`${ratings}\` · during \`GET /products\` | N+1 queries |`,
      '| ⚠️ | browse · open cart | Database | 5× | 7× · 2 ms | +2 queries | More queries |',
      "| ⚠️ | browse | Database | 5× | 6× | +1 query · during `GET /a\\|b'&lt;i&gt;` | More queries |",
    ]);
    // The sentences come right after the table, before the other remarks.
    expect(text).toContain(
      [
        '| More queries |',
        '',
        '🔗 **browse · open shop:** LCP +20 ms; 23 extra queries in this step took 14 ms.',
        '',
        '🔗 **a\\|b:** TTFB +1 ms; 1 extra query in this step took 1 ms.',
        '',
        'ℹ️ a note',
      ].join('\n'),
    );
    expect(text).toContain('| ✅ | browse | Requests in all | 40, unchanged (every run) |');
    expect(text).toContain(
      '| ✅ | browse | Queries in all | 3 → 28 (see the table above) | any change in every run |',
    );
    expect(text).toContain(
      'Database queries are counted per flow step from Postgres\'s statement log; a query\'s shape is its text with the values stripped. "Took" is the time from the first of them to the last, trips to the database included.',
    );
    // Without query data, the comment says nothing about the database.
    const without = formatComment(analysisWith({ results: [lcp({ verdict: 'pass' })] }), context);
    expect(without).not.toContain('Database queries');
    expect(without).not.toContain('🔗');
    // Quick mode says the queries were counted too.
    expect(formatComment({ ...analysis, mode: 'quick', links: [] }, context)).toContain(
      'Requests, errors and database queries were counted',
    );
  });

  it('says plainly that quick mode measured no timing (J6)', () => {
    const count = (base: number, pr: number, range?: readonly [number, number]) =>
      ({
        kind: 'count',
        flow: 'browse',
        metric: 'Requests',
        runs: 3,
        ...(range === undefined ? { base, pr } : {}),
        baseRange: range ?? [base, base],
        prRange: range ?? [pr, pr],
        verdict: 'pass',
      }) as const;
    const text = formatComment(
      analysisWith({ mode: 'quick', results: [count(40, 40)], findings: [finding({})] }),
      { ...context, pairs: 3 },
    );
    expect(text).toContain('## pairrun (quick) · ⚠️ 1 warning · ✅ 1 passed');
    expect(text).toContain('**Quick mode: counts only, timing not measured.**');
    expect(text).toContain('3 runs per side, alternating');
    expect(text).not.toContain('Wilcoxon');
    expect(text).toContain(
      '| ✅ | browse | Requests in all | 40, unchanged (every run) | any change in every run |',
    );
    // A count the findings explain, and one that differs from run to run.
    const others = formatComment(
      analysisWith({ mode: 'quick', results: [count(40, 41), count(0, 0, [39, 41])] }),
      context,
    );
    expect(others).toContain('| Requests in all | 40 → 41 (see the table above) |');
    expect(others).toContain('| Requests in all | 39–41 → 39–41, varies between runs |');
  });

  it('escapes text that could break the table or forge HTML', () => {
    expect(escape('a|b <!-- pairrun --> `x`')).toBe("a\\|b &lt;!-- pairrun --&gt; 'x'");
    expect(escape('a\r\r## b\nc')).toBe('a ## b c');
  });
});
