import type {
  ComparisonAnalysis,
  Finding,
  FlowIssue,
  MemoryResult,
  TimingResult,
} from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  COMMENT_MARKER,
  escape,
  formatChange,
  formatComment,
  formatValue,
  problems,
  stopWords,
  type CommentContext,
} from './index.js';
import { formatDelta } from './comment.js';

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

  it('shows memory growth as a warning, and folds it away otherwise (D4.1)', () => {
    const memory: MemoryResult = {
      flow: 'browse',
      pairs: 5,
      base: 0.02,
      pr: 1.04,
      shift: 1.01,
      interval: { low: 0.95, high: 1.08 },
      delta: 0.5,
      pWorse: 1 / 32,
      verdict: 'warning',
    };
    const warned = formatComment(
      analysisWith({ results: [lcp({ verdict: 'pass' })], memory }),
      commits,
    );
    expect(warned).toContain('## pairrun · ⚠️ 1 warning · ✅ 1 passed');
    expect(warned).toContain(
      '| ⚠️ | browse | Memory growth | ±0.0 MB/loop | +1.0 MB/loop | +1.0 MB/loop (+0.9 … +1.1) | Memory growth (warns only) |',
    );
    expect(warned).toContain('Memory: "browse" looped 6 times in one page');

    const quiet = formatComment(
      analysisWith({
        results: [lcp({ verdict: 'pass' })],
        memory: {
          ...memory,
          pr: 0.03,
          shift: 0.01,
          interval: { low: -0.04, high: 0.05 },
          verdict: 'pass',
        },
      }),
      commits,
    );
    expect(quiet).toContain('## pairrun · ✅ 2 passed');
    expect(quiet).toContain(
      '| ✅ | browse | Memory growth | ±0.0 MB/loop (±0.0 … +0.1); base ±0.0 MB/loop, PR ±0.0 MB/loop | 0.5 MB/loop |',
    );

    const unclear = formatComment(
      analysisWith({
        results: [lcp({ verdict: 'pass' })],
        memory: { ...memory, verdict: 'inconclusive' },
      }),
      commits,
    );
    // Warn-only: an unclear memory check isn't counted as inconclusive.
    expect(unclear).toContain('## pairrun · ✅ 1 passed');
    expect(unclear).toContain('| ❔ | browse | Memory growth |');
    expect(unclear).toContain('unclear (warns only, so it never blocks)');
  });

  it('shows server memory, what stayed and the slower functions (§13 M24a)', () => {
    const memory: MemoryResult = {
      flow: 'browse',
      pairs: 5,
      base: 0.02,
      pr: 1.04,
      shift: 1.01,
      interval: { low: 0.95, high: 1.08 },
      delta: 0.5,
      pWorse: 1 / 32,
      verdict: 'warning',
      leak: {
        sites: [
          {
            file: 'src/components/ProductGallery.tsx',
            line: 14,
            fn: 'buildZoomTiles',
            base: 0,
            pr: 2.4 * 1024 * 1024,
            stack: [],
          },
        ],
        kept: [
          {
            name: 'Object',
            base: { count: 0, bytes: 0 },
            pr: { count: 2400, bytes: 0.9 * 1024 * 1024 },
            path: [
              { name: 'Window', kind: 'native' },
              { name: '(event listener)', kind: 'native' },
              {
                name: 'onResize',
                kind: 'closure',
                source: { file: 'src/components/ProductGallery.tsx', line: 36 },
              },
              { name: '…', kind: 'gap' },
              { via: 'tiles', name: 'Array', kind: 'object' },
            ],
          },
          {
            name: 'ZoomTile',
            base: { count: 0, bytes: 0 },
            pr: { count: 40, bytes: 100 * 1024 },
          },
          { name: 'string', base: { count: 0, bytes: 0 }, pr: { count: 9, bytes: 80 * 1024 } },
        ],
        notes: ['no heap snapshots on base: its heap was over 256 MB'],
      },
    };
    const cpu = lcp({
      metric: 'Main-thread CPU',
      verdict: 'warning',
      blocking: false,
      profile: {
        where: 'browser',
        runs: { base: 2, pr: 2 },
        slower: [
          {
            file: 'src/lib/catalog.ts',
            line: 12,
            fn: 'sortProducts',
            base: 3,
            pr: 84,
            callers: [],
          },
        ],
      },
    });
    const text = formatComment(
      analysisWith({
        outcome: 'pass',
        results: [cpu],
        memory,
        serverMemory: { ...memory, flow: 'notes', leak: { sites: [], kept: [], notes: [] } },
      }),
      commits,
    );
    expect(text).toContain('⚠️ 3 warnings');
    expect(text).toContain('| ⚠️ | notes | Server memory growth | ±0.0 MB/loop | +1.0 MB/loop |');
    expect(text).toContain(
      '🧠 **browse** · Memory growth: allocated at `buildZoomTiles` (`src/components/ProductGallery.tsx:14`), +2.4 MB kept',
    );
    expect(text).toContain(
      '🧠 **browse** · Memory growth: kept 2,400 × `Object` (+0.9 MB), held by `Window` → `(event listener)` → `onResize` (ProductGallery.tsx:36) → … → `Array`',
    );
    expect(text).toContain('🧠 **browse** · Memory growth: kept 40 × `ZoomTile` (+100 KB)');
    // At most 3 lines of what stayed per warning.
    expect(text).not.toContain('`string`');
    expect(text).toContain('ℹ️ no heap snapshots on base: its heap was over 256 MB');
    expect(text).toContain(
      '🐢 **home page** · Main-thread CPU: slower: `sortProducts` (`src/lib/catalog.ts:12`) 3 ms → 84 ms',
    );
    expect(text).toContain('Server memory: after each of those loops');
    const serverOnly = formatComment(
      analysisWith({ results: [lcp({ verdict: 'pass' })], serverMemory: memory }),
      commits,
    );
    expect(serverOnly).toContain('Server memory: "browse" looped 6 times');
    expect(text).toContain('an evidence run, not used for the verdict');
    expect(text).toContain('two heap snapshots');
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
      '⏭️ Skipped: "search" fails on both sides (flow broken). Error: `no <input>`',
    );
  });

  it('says where the server spans came from (spec §13 D6f)', () => {
    const analysis = analysisWith({ results: [lcp({ verdict: 'pass' })] });
    const side = { spans: 10, systems: ['sqlite'], calls: true, from: 'pairrun' } as const;
    expect(formatComment(analysis, { ...commits, otel: { base: side, pr: side } })).toContain(
      "Server spans: SQLite queries and outgoing calls from OpenTelemetry (pairrun's Node preload).",
    );
    const app = { spans: 3, systems: ['mysql'], calls: false, from: 'app' } as const;
    expect(formatComment(analysis, { ...commits, otel: { base: app, pr: side } })).toContain(
      "Server spans: MySQL, SQLite queries and outgoing calls from OpenTelemetry (the app's own OpenTelemetry and pairrun's Node preload).",
    );
    const none = { spans: 0, systems: [], calls: false } as const;
    expect(formatComment(analysis, { ...commits, otel: { base: none, pr: none } })).not.toContain(
      'Server spans',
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

  it('shows the load run: a warning row with its endpoints, or a folded row (§13 D5)', () => {
    const side = (p95: number) => ({
      p50: p95 / 2,
      p95,
      rps: 200,
      requests: 8000,
      failed: 0,
      clientErrors: 0,
    });
    const load = {
      connections: 8,
      seconds: 5,
      endpoints: 4,
      pairs: 8,
      base: side(20),
      pr: side(60),
      shift: Math.log(3),
      interval: { low: Math.log(2.5), high: Math.log(3.5) },
      delta: Math.log(1.3),
      pWorse: 0.004,
      verdict: 'warning' as const,
      failures: 'pass' as const,
      slower: [{ endpoint: 'GET /api/products?page', base: 10, pr: 31 }],
      cause: { file: 'src/db.ts', line: 4, label: 'likely' as const, how: 'ran' as const },
    };
    const text = formatComment(
      analysisWith({ results: [lcp({ verdict: 'pass' })], load }),
      commits,
    );
    expect(text).toContain(
      '| ⚠️ | API · 4 endpoints | Under load (8 connections) p95 | 20 ms | 60 ms | +200% (+150% … +250%) | Slower under load (warns only) |',
    );
    expect(text).toContain('🏋️ **Under load:** `GET /api/products?page` 10 ms → 31 ms (×3.1)');
    expect(text).toContain('src/db.ts');
    expect(text).toContain('Under load: 4 API endpoints (the calls both sides');
    expect(text).not.toContain('More failures under load');
    const quiet = formatComment(
      analysisWith({
        results: [lcp({ verdict: 'pass' })],
        load: { ...load, verdict: 'pass', pr: side(21), shift: Math.log(1.05), slower: [] },
      }),
      commits,
    );
    expect(quiet).toContain('| ✅ | API · 4 endpoints | Under load (8 connections) p95 |');
    expect(quiet).not.toContain('🏋️');
  });

  it('says which other sites were replayed and which were not recorded (§13 C7)', () => {
    const analysis = analysisWith({ results: [lcp({ verdict: 'pass' })] });
    const replay = {
      hosts: [
        { host: 'cdn.example', recorded: 2, replayed: 40, missed: 0 },
        { host: 'ads.example', recorded: 0, replayed: 0, missed: 3 },
        { host: 'stats.example', recorded: 1, replayed: 1, missed: 1 },
      ],
    };
    expect(formatComment(analysis, { ...commits, replay })).toContain(
      'Other sites replayed: 2 hosts, 41 requests (recorded once in the warm-up runs; the same answers to both sides). Not recorded, so they failed on both sides: `ads.example` (3 requests), `stats.example` (1 request).',
    );
    expect(formatComment(analysis, { ...commits, replay: { hosts: [] } })).toContain(
      'Other sites were to be replayed, but no page asked for one that had been recorded.',
    );
    expect(formatComment(analysis, commits)).not.toContain('replayed');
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

describe('calibration note (G6)', () => {
  it("says when Δ came from the repo's calibration", () => {
    const calibrated = lcp({ deltaFrom: 'calibration' });
    expect(formatComment(analysisWith({ results: [calibrated] }), context)).toContain(
      "comes from this repo's calibration (`noise` in pairrun.yml) for every timing result.",
    );
    expect(
      formatComment(analysisWith({ results: [calibrated, lcp({ flow: 'cart' })] }), context),
    ).toContain('for 1 of 2 timing results.');
    expect(formatComment(analysisWith({ results: [lcp()] }), context)).not.toContain('calibration');
  });

  it('shows the margin a pass was judged by, and Δ on a regression (E11l)', () => {
    const wide = { delta: Math.log(1.06), passDelta: Math.log(1.08) } as const;
    const comment = (result: TimingResult): string =>
      formatComment(analysisWith({ results: [result] }), context);
    const passed = comment(lcp({ ...wide, verdict: 'pass', deltaFrom: 'calibration' }));
    expect(passed).toContain('8.0%');
    expect(passed).not.toContain('6.0%');
    // The margin is the run's own noise, so it doesn't come from the calibration.
    expect(passed).not.toContain('calibration');
    expect(formatDelta(lcp({ ...wide, verdict: 'inconclusive' }))).toBe('8.0%');
    expect(formatDelta(lcp({ ...wide, verdict: 'regression' }))).toBe('6.0%');
  });

  it('shows the 8 ms a fast page passed on, and names its flow (E4b)', () => {
    const fast = { base: 50, delta: Math.log(1.06), smallDelta: Math.log(58 / 50) } as const;
    const comment = (result: TimingResult): string =>
      formatComment(analysisWith({ results: [result] }), context);
    const passed = comment(lcp({ ...fast, verdict: 'pass', smallUsed: true }));
    expect(passed).toContain('16.0% (8 ms)');
    expect(passed).toContain(
      'LCP in "home page" passed because, even at worst, it got less than 8 ms',
    );
    // Behind the short answer, with how it was measured.
    expect(passed.indexOf('LCP in "home page"')).toBeGreaterThan(
      passed.indexOf('How this was measured'),
    );
    // Not needed for the pass, or not what kept it open: Δ, and no line.
    expect(comment(lcp({ ...fast, verdict: 'pass' }))).not.toContain('8 ms');
    expect(formatDelta(lcp({ ...fast, verdict: 'inconclusive' }))).toBe('6.0%');
    expect(formatDelta(lcp({ ...fast, verdict: 'regression' }))).toBe('6.0%');
  });

  it('says when the calibration is old or the setup changed after it (G6c)', () => {
    const calibrated = analysisWith({ results: [lcp({ deltaFrom: 'calibration' })] });
    const withStatus = (ageDays: number, setupChanged: boolean): string =>
      formatComment(calibrated, {
        ...context,
        calibration: { date: '2026-11-01', ageDays, setupChanged },
      });
    expect(withStatus(30, false)).not.toContain('⚠️ This repo');
    expect(withStatus(30, false)).not.toContain('⚠️ The flows');
    expect(withStatus(31, false)).toContain(
      "⚠️ This repo's calibration is 31 days old (2026-11-01), so the app or GitHub's machines may have changed since: run the calibration workflow again",
    );
    expect(withStatus(3, true)).toContain(
      "⚠️ The flows or the app setup changed after this repo's calibration (2026-11-01), so it may no longer fit: run the calibration workflow again",
    );
    // Even when no result used it (the flows were renamed, say), the note shows.
    expect(
      formatComment(analysisWith({ results: [lcp()] }), {
        ...context,
        calibration: { date: '2026-11-01', ageDays: 3, setupChanged: true },
      }),
    ).toContain('⚠️ The flows or the app setup changed');
  });
});

describe('flow selection (B6)', () => {
  const pass = analysisWith({ results: [lcp({ verdict: 'pass', shift: 0 })] });

  it('says which flows ran and which were left out, with the coverage commit', () => {
    const body = formatComment(pass, {
      ...commits,
      selection: {
        reason: 'selected',
        coverageFrom: '0123456789abcdef',
        ran: ['login'],
        notRun: ['browse', 'checkout', 'account'],
      },
    });
    expect(body).toContain(
      "Ran 1 of 4 flows (login): the others (browse, checkout, account) don't load anything this PR changed (browser coverage (from `0123456`)).",
    );
  });

  it('says why every flow ran', () => {
    const body = formatComment(pass, {
      ...commits,
      selection: {
        reason: 'all-unknown',
        coverageFrom: '0123456789abcdef',
        ran: ['login', 'browse'],
        notRun: [],
        unknown: {
          path: 'src/lib/money.ts',
          why: 'server-importer',
          via: 'src/app/page.tsx',
          count: 3,
        },
      },
    });
    expect(body).toContain(
      'All flows ran: `src/lib/money.ts` is also imported by server code (`src/app/page.tsx`) (and 2 more), so any flow could be affected.',
    );
    expect(
      formatComment(pass, {
        ...commits,
        selection: { reason: 'no-coverage', ran: ['login'], notRun: [] },
      }),
    ).toContain("All flows ran: there's no flow coverage for this merge base yet");
    // B6h: a server line, named with its line number.
    expect(
      formatComment(pass, {
        ...commits,
        selection: {
          reason: 'all-unknown',
          ran: ['login'],
          notRun: [],
          server: true,
          unknown: { path: 'src/lib/money.ts', why: 'server-module-level', line: 2, count: 1 },
        },
      }),
    ).toContain(
      'All flows ran: `src/lib/money.ts:2` runs when the module loads, or ran in no flow, so any flow could be affected.',
    );
    expect(
      formatComment(pass, {
        ...commits,
        selection: { reason: 'selected', ran: ['browse'], notRun: ['login'], server: true },
      }),
    ).toContain(
      "Ran 1 of 2 flows (browse): the others (login) don't run anything this PR changed (browser and server coverage).",
    );
    // Selection off (A/A, two URLs): nothing to say.
    expect(formatComment(pass, commits)).not.toContain('flows ran');
  });

  it('shows "not covered" and "skipped" without tables or run details', () => {
    const notCovered = formatComment(
      analysisWith({ notRun: { reason: 'not-covered', files: ['src/components/SortMenu.tsx'] } }),
      {
        ...commits,
        pairs: 0,
        browser: '',
        selection: {
          reason: 'not-covered',
          coverageFrom: 'abcdef0123',
          ran: [],
          notRun: ['login'],
        },
      },
    );
    expect(notCovered).toContain('## pairrun · ➖ not covered');
    expect(notCovered).toContain(
      "➖ **Not covered:** no flow loads the files this PR changed: `src/components/SortMenu.tsx`. pairrun didn't measure it; add a flow that visits the page that uses it.",
    );
    expect(notCovered).toContain(
      'Nothing was built or run: the browser coverage (from `abcdef0`) shows no flow loading any changed file',
    );
    expect(notCovered).not.toContain('alternating');
    expect(notCovered).not.toContain('paused');
    expect(notCovered).not.toContain('Wilcoxon');
    expect(notCovered).not.toContain('Third parties');
    expect(notCovered).not.toContain('| Flow');

    const many = Array.from({ length: 12 }, (_, i) => `docs/${String(i)}.md`);
    const skipped = formatComment(analysisWith({ notRun: { reason: 'ignored', files: many } }), {
      ...commits,
      pairs: 0,
    });
    expect(skipped).toContain('## pairrun · ➖ skipped: only ignored files changed');
    expect(skipped).toContain('`docs/9.md`, and 2 more), so nothing was built or measured.');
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
        finding({
          type: 'render-blocking',
          subject: 'GET /_next/static/chunks/:hash.css',
          base: '—',
          pr: '150 KB, blocks first paint',
        }),
      ],
    });
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ⛔ 2 regressions · ⚠️ 5 warnings · ✅ 0 passed');
    const rows = text.split('\n').filter((line) => /^\| (⛔|⚠️|ℹ️) /.test(line));
    expect(rows).toEqual([
      '| ⛔ | browse · open product | Errors | never | in 3 of 3 runs | `TypeError: a\\|b <img> is undefined` | New uncaught exception |',
      '| ⛔ | browse · open shop | API calls | 1× | 24× | `GET /api/ratings/:id` | N+1 API calls |',
      '| ⚠️ | browse · open shop | Requests | 1× | 2× | `GET /api/cart` | Duplicate request |',
      '| ⚠️ | browse | Transfer size | 100 KB | 1.7 MB | — | Larger download |',
      '| ⚠️ | browse · open shop | Third parties | never | in 3 of 3 runs | `cdn.chat-widget.example` | New third-party domain |',
      '| ⚠️ | browse · open shop | Caching | has ETag | no ETag | `GET /api/list` | Lost caching header |',
      '| ⚠️ | browse · open shop | First paint | — | 150 KB, blocks first paint | `GET /_next/static/chunks/:hash.css` | Large render-blocking file |',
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
      "| ⚠️ | browse | Database | 5× | 6× | +1 query · during `GET /a\\|b'<i>` | More queries |",
    ]);
    // The sentences come right after the table, before the other remarks.
    expect(text).toContain(
      [
        '| More queries |',
        '',
        "🔗 **browse · open shop:** LCP +20 ms; this step's database queries took 14 ms longer (23 more queries).",
        '',
        "🔗 **a\\|b:** TTFB +1 ms; this step's database queries took 1 ms longer (1 more query).",
        '',
        'ℹ️ a note',
      ].join('\n'),
    );
    expect(text).toContain('| ✅ | browse | Requests in all | 40, unchanged (every run) |');
    expect(text).toContain(
      '| ✅ | browse | Queries in all | 3 → 28 (see the table above) | +5 queries or +20% in a step, in every run |',
    );
    expect(text).toContain(
      "Database queries are counted per flow step from Postgres's statement log; a query's shape is its text with the values stripped. The time after a count (`24× · 14 ms`) is how long those queries kept the page waiting: each query's own time plus the wait until the next one, up to 10 ms.",
    );
    // Queries from spans (D6): SQLite only, then Postgres spans (the log was off).
    const side = (systems: string[]) => ({ spans: 9, systems, calls: false, from: 'app' }) as const;
    expect(
      formatComment(analysis, {
        ...context,
        otel: { base: side(['sqlite']), pr: side(['sqlite']) },
      }),
    ).toContain(
      "counted per flow step from the server spans above (and from Postgres's statement log for a Postgres database);",
    );
    expect(
      formatComment(analysis, {
        ...context,
        otel: { base: side(['postgresql']), pr: side(['postgresql']) },
      }),
    ).toContain('counted per flow step from the server spans above;');
    // Without query data, the comment says nothing about the database.
    const without = formatComment(analysisWith({ results: [lcp({ verdict: 'pass' })] }), context);
    expect(without).not.toContain('Database queries');
    expect(without).not.toContain('🔗');
    // Quick mode says the queries were counted too.
    expect(formatComment({ ...analysis, mode: 'quick', links: [] }, context)).toContain(
      'Requests, errors and database queries were counted',
    );
  });

  it("doesn't point at a table row that isn't there for a changed query count", () => {
    const queries = (base: number, pr: number, flow = 'browse') =>
      ({
        kind: 'count',
        flow,
        metric: 'Queries',
        runs: 20,
        base,
        pr,
        baseRange: [base, base],
        prRange: [pr, pr],
        verdict: 'pass',
      }) as const;
    const rule = '+5 queries or +20% in a step, in every run';
    // 2 more on 12 is under both limits: no finding, so no row above to see.
    const text = formatComment(
      analysisWith({
        results: [queries(12, 14), queries(14, 12, 'cart'), queries(1500, 13845, 'search')],
        // Another flow's finding doesn't explain this flow's count.
        findings: [finding({ type: 'more-queries', flow: 'search', extraQueries: 12345 })],
      }),
      context,
    );
    expect(text).toContain(`| ✅ | browse | Queries in all | 12 → 14, below the limit | ${rule} |`);
    expect(text).toContain(`| ✅ | cart | Queries in all | 14 → 12, fewer (every run) | ${rule} |`);
    expect(text).toContain(
      `| ✅ | search | Queries in all | 1,500 → 13,845 (see the table above) | ${rule} |`,
    );
  });

  it("names another database's queries and the server's outgoing calls (spec §13 D3.5, D6e)", () => {
    const text = formatComment(
      analysisWith({
        outcome: 'regression',
        findings: [
          finding({
            type: 'query-n-plus-one',
            verdict: 'regression',
            subject: 'select * from tags where memo_id = ?',
            system: 'sqlite',
            pr: '12×',
          }),
          finding({
            type: 'server-n-plus-one',
            verdict: 'regression',
            subject: 'GET api.github.com/users/:id',
            pr: '8×',
          }),
          finding({
            type: 'more-server-calls',
            subject: 'Server calls',
            base: '2×',
            pr: '9×',
            extraQueries: 7,
          }),
        ],
      }),
      context,
    );
    expect(text).toContain('| N+1 queries (SQLite) |');
    expect(text).toMatch(
      /\| Server calls \| 1× \| 8× \| `GET api\.github\.com\/users\/:id` \| N\+1 server calls \|/,
    );
    expect(text).toMatch(/\| \+7 calls \| More server calls \|/);
  });

  it('shows a slower query with its time per execution, how many times slower and its plan (spec §13 D3.3, D3.4)', () => {
    const subject = 'select avg("rating") from "reviews" where "product_id" in (…)';
    const slow = finding({
      type: 'slow-query',
      verdict: 'regression',
      subject,
      base: '0.4 ms each',
      pr: '16 ms each',
      slower: 40,
      extraQueries: 0,
      extraMs: 15.6,
      plan: {
        newFullScans: [{ relation: 'reviews', was: 'index `reviews_product_id_idx`' }],
        text: 'full scan on `reviews` (was index `reviews_product_id_idx`)',
      },
      cause: { file: 'drizzle/0001_drop.sql', line: 2, label: 'in-diff', how: 'index' },
    });
    const analysis = analysisWith({
      outcome: 'regression',
      findings: [slow],
      results: [
        {
          kind: 'count',
          flow: 'browse',
          metric: 'Queries',
          runs: 8,
          base: 30,
          pr: 30,
          baseRange: [30, 30],
          prRange: [30, 30],
          verdict: 'pass',
        },
      ],
    });
    const text = formatComment(
      {
        ...analysis,
        links: [
          {
            flow: 'browse',
            step: 'open shop',
            metric: 'TTFB',
            shiftMs: 6.2,
            extraQueries: 0,
            extraMs: 6,
          },
        ],
      },
      { ...context, queryPlans: { shapes: 3 } },
    );
    expect(text).toContain(
      "🔗 **browse · open shop:** TTFB +6 ms; this step's database queries took 6 ms longer (the same queries, slower).",
    );
    expect(text).toContain(
      '| ⛔ | browse · open shop | Database | 0.4 ms each | 16 ms each (40×) | `select avg("rating") from "reviews" where "product_id" in (…)` · full scan on `reviews` (was index `reviews_product_id_idx`) | Slower query |',
    );
    expect(text).toContain(
      '📍 **browse · open shop** · Slower query `select avg("rating") from "reviews" where "product_id" in (…)` → `drizzle/0001_drop.sql:2` *(in your diff)*',
    );
    expect(text).toContain(
      "Query plans from Postgres's `EXPLAIN` (never run) for 3 query shapes; only table, index and scan names are kept.",
    );
    expect(problems(analysis).map((p) => p.text)).toEqual([
      `Slower query in "browse · open shop": ${subject} (0.4 ms each → 16 ms each; full scan on \`reviews\` (was index \`reviews_product_id_idx\`))`,
    ]);
  });

  it('shows a query as it is written: operators kept, a long one cut in the middle', () => {
    const operators =
      'select * from orders where total >= ? and created_at < now() and tags && ? and meta->>? <> ? or a | b = `c`';
    // Two ORM selects that differ only after their long column lists.
    const columns = Array.from({ length: 30 }, (_, i) => `"orders"."column_${String(i)}"`).join(
      ', ',
    );
    const byUser = `select ${columns} from "orders" where "orders"."user_id" = ?`;
    const byProduct = `select ${columns} from "orders" where "orders"."product_id" = ?`;
    const text = formatComment(
      analysisWith({
        outcome: 'regression',
        findings: [operators, byUser, byProduct, ''].map((subject) =>
          finding({ type: 'query-n-plus-one', verdict: 'regression', subject, pr: '24×' }),
        ),
      }),
      context,
    );
    const cells = text
      .split('\n')
      .filter((line) => line.includes('| N+1 queries |'))
      .map((line) => line.split(' | ').at(-2));
    expect(cells[0]).toBe(
      "`select * from orders where total >= ? and created_at < now() and tags && ? and meta->>? <> ? or a \\| b = 'c'`",
    );
    // The WHERE part, which is what tells the two apart, is kept.
    expect(cells[1]).toMatch(
      /^`select "orders"\."column_0", .* … .*where "orders"\."user_id" = \?`$/,
    );
    expect(cells[2]).toMatch(/ … .*where "orders"\."product_id" = \?`$/);
    expect(cells[1]).not.toBe(cells[2]);
    expect(cells[1]).toHaveLength(162);
    // A statement that is only a comment has no text left to show.
    expect(cells[3]).toBe('`(empty statement)`');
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
    // A flow named like Markdown stays plain text (M10).
    expect(escape('**cart** [x](https://e.vil) ~~old~~ snake_case \\')).toBe(
      '\\*\\*cart\\*\\* \\[x\\](https:\u200b//e.vil) \\~\\~old\\~\\~ snake\\_case \\\\',
    );
  });

  it('pings nobody, links nothing and drops invisible characters (M11)', () => {
    const z = '\u200b';
    expect(escape('ask @octocat or @org/team, see #12 and GH-3')).toBe(
      `ask @${z}octocat or @${z}org/team, see #${z}12 and GH-${z}3`,
    );
    expect(escape('see www.e.vil or http://e.vil')).toBe(`see www${z}.e.vil or http:${z}//e.vil`);
    expect(escape('mail a@b.c # 1 C#')).toBe(`mail a@${z}b.c # 1 C#`);
    // Bidirectional overrides and control characters go; a line separator becomes a space.
    expect(escape('admin\u202e\u0007x\u2028## y')).toBe('adminx ## y');
    // In a code span the marker is shown as typed, never on a line of its own; the report
    // only takes a comment that starts with it (and is its own).
    const comment = formatComment(
      analysisWith({
        findings: [
          {
            type: 'new-error',
            flow: 'f',
            step: '',
            verdict: 'warning',
            subject: '`\n<!-- pairrun -->\u2029| x |',
            base: '—',
            pr: '1×',
            errorKind: 'console',
          },
        ],
      }),
      context,
    );
    expect(comment.split('\n').filter((line) => line.startsWith('<!--'))).toEqual([
      '<!-- pairrun -->',
    ]);
    expect(comment).toContain("`' <!-- pairrun --> \\| x \\|`");
  });
});

describe('causes and diagnostics (M9)', () => {
  const duplicate: Finding = {
    type: 'duplicate-request',
    flow: 'browse',
    step: 'home',
    verdict: 'warning',
    subject: 'GET /api/cart',
    base: '1×',
    pr: '2×',
    cause: {
      file: 'examples/shop/src/components/CartLink.tsx',
      line: 12,
      label: 'likely',
      how: 'stack',
      seen: { file: 'examples/shop/src/components/CartLink.tsx', line: 41 },
    },
  };

  it('says where each regression and warning came from, regressions first', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      findings: [duplicate],
      results: [
        lcp({
          flow: 'browse',
          cause: { file: 'examples/shop/src/app/page.tsx', line: 11, label: 'in-diff', how: 'url' },
        }),
      ],
    });
    const lines = formatComment(analysis, commits)
      .split('\n')
      .filter((line) => line.startsWith('📍'));
    expect(lines).toEqual([
      '📍 **browse** · LCP +1,000% (+300 ms) (+900% … +1,100%) → `examples/shop/src/app/page.tsx:11` *(in your diff)*',
      '📍 **browse · home** · Duplicate request `GET /api/cart` → `examples/shop/src/components/CartLink.tsx:12` *(likely)*, seen at line 41',
    ]);
  });

  it('gives times with the same cause one line, and names the slower handler (D6g)', () => {
    const cause = {
      file: 'tasks/views.py',
      line: 25,
      label: 'likely',
      how: 'handler',
      seen: { file: 'tasks/views.py', line: 7 },
    } as const;
    const handlers = [
      {
        route: 'GET /',
        fn: 'project_list',
        file: 'tasks/views.py',
        line: 7,
        base: 9.2,
        pr: 74.4,
      },
      { route: 'GET /projects/{id}', base: 5, pr: 20 },
    ];
    const text = formatComment(
      analysisWith({
        outcome: 'regression',
        results: [
          lcp({ flow: 'list', cause, handlers }),
          lcp({ flow: 'list', metric: 'TTFB', verdict: 'warning', cause, handlers }),
          lcp({ flow: 'account', metric: 'TTFB', verdict: 'warning', cause }),
        ],
      }),
      commits,
    ).split('\n');
    expect(text.filter((line) => line.startsWith('📍'))).toEqual([
      '📍 **list** · LCP +1,000% (+300 ms) (+900% … +1,100%), TTFB → `tasks/views.py:25` *(likely)*, near line 7',
      expect.stringContaining('📍 **account** · TTFB'),
    ]);
    expect(text.filter((line) => line.startsWith('🐢'))).toEqual([
      '🐢 **list** · slower on the server: `GET /` (`project_list`, `tasks/views.py:7`) 9 ms → 74 ms',
      '🐢 **list** · slower on the server: `GET /projects/{id}` 5 ms → 20 ms',
    ]);
  });

  it('names the package bump a cause stands for (F10)', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      results: [
        lcp({
          flow: 'browse',
          cause: {
            file: 'package.json',
            line: 14,
            label: 'likely',
            how: 'package',
            package: { name: 'chart.js', from: ['4.4.1'], to: ['4.5.0'], others: 2 },
          },
        }),
      ],
    });
    const lines = formatComment(analysis, commits)
      .split('\n')
      .filter((line) => line.startsWith('📍'));
    expect(lines).toEqual([
      '📍 **browse** · LCP +1,000% (+300 ms) (+900% … +1,100%) → `package.json:14` *(likely)*: **chart.js 4.4.1 → 4.5.0 and 2 other packages**',
    ]);
  });

  it("shows the slower flow's LCP element, its screenshots and the files no flow loaded", () => {
    const analysis = analysisWith({
      outcome: 'regression',
      results: [lcp({ flow: 'browse' })],
      diagnostics: [
        {
          flow: 'browse',
          lcp: {
            base: { selector: 'section.hero > img', url: 'http://localhost:3001/images/hero.png' },
            pr: {
              selector: 'section.hero > img',
              url: 'http://localhost:3002/images/hero-original.png',
            },
          },
          screenshots: [
            { step: 'home', base: 'd/browse-base-1.step-1.png', pr: 'd/browse-pr-2.step-1.png' },
          ],
        },
        {
          flow: 'other',
          lcp: { pr: { selector: 'h1' } },
          screenshots: [{ step: 'x', pr: 'other-flow.png' }],
        },
      ],
      notCovered: ['src/components/ExportButton.tsx'],
    });
    const text = formatComment(analysis, commits);
    expect(text).toContain(
      '🖼️ **browse:** LCP element `section.hero > img` · `/images/hero-original.png` (base: `section.hero > img` · `/images/hero.png`)',
    );
    expect(text).toContain(
      '- browse · home: base `d/browse-base-1.step-1.png`, PR `d/browse-pr-2.step-1.png`',
    );
    expect(text).not.toContain('other-flow.png');
    expect(text).toContain('Changed files no flow loaded</summary>');
    expect(text).toContain('no flow loaded: `src/components/ExportButton.tsx`');
  });

  it('adds nothing when there are no causes or diagnostics', () => {
    const withoutCause: Finding = { ...duplicate };
    delete (withoutCause as { cause?: unknown }).cause;
    const text = formatComment(analysisWith({ findings: [withoutCause] }), commits);
    expect(text).not.toContain('📍');
    expect(text).not.toContain('🖼️');
    expect(text).not.toContain('Screenshots');
  });
});

describe('how many pairs ran, and why (G2b)', () => {
  const stop = (
    reason: NonNullable<CommentContext['stop']>['reason'],
    checkedAt: number[],
  ): NonNullable<CommentContext['stop']> => ({
    reason,
    checkedAt,
    checkpoints: [20, 30, 40],
    undecided: [],
  });

  it('says where a run with checkpoints stopped and why', () => {
    expect(stopWords(stop('all-decided', [20]), 0)).toBe(
      ' (checked at 20: every blocking metric decided)',
    );
    expect(stopWords(stop('last-checkpoint', [20, 30, 40]), 0)).toBe(
      ' (checked at 20, 30 and 40: still unclear at 20 and 30)',
    );
    expect(stopWords(stop('regression-found', [20]), 0)).toBe(
      ' (checked at 20: a blocking regression found, so more pairs could only add detail)',
    );
    expect(stopWords(stop('noise-too-high', [20]), 0)).toBe(
      " (checked at 20: too noisy today, more pairs wouldn't decide)",
    );
    expect(stopWords(stop('time-cap', [20, 30]), 1_920_000)).toBe(
      ' (checked at 20 and 30: stopped there to stay within the time budget (this run took 32 min))',
    );
    expect(stopWords(stop('nothing-to-decide', [20]), 0)).toBe(
      ' (checked at 20: no blocking metric to decide)',
    );
    expect(stopWords(undefined, 0)).toBe('');
  });

  it('puts it in "How this was measured"', () => {
    const analysis = analysisWith({ results: [lcp({ verdict: 'pass' })], outcome: 'pass' });
    const comment = formatComment(analysis, {
      ...context,
      pairs: 30,
      stop: stop('all-decided', [20, 30]),
    });
    expect(comment).toContain(
      '30 pairs (checked at 20 and 30: every blocking metric decided), alternating (base, PR, PR, base…)',
    );
    // Results without a stop (saved before M15) say only the number.
    expect(formatComment(analysis, context)).toContain('20 pairs, alternating');
    // A fixed count says so.
    expect(formatComment(analysis, { ...context, pairs: 25, pairsFixed: true })).toContain(
      '25 pairs (fixed with --pairs), alternating',
    );
    // A run that stopped for --time-budget names the budget.
    expect(
      formatComment(analysis, {
        ...context,
        pairs: 30,
        stop: stop('time-cap', [20, 30]),
        timeBudgetMinutes: 40,
      }),
    ).toContain(
      '30 pairs (checked at 20 and 30: stopped to stay within the 40-minute time budget), alternating',
    );
  });
});
