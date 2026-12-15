import type { ErrorCount, RequestCount, RunMetrics, StepNetwork } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  formatBytes,
  networkFindings,
  unsettledSteps,
  type SampleRun,
} from './index.js';
import { renamedFiles, withRenamedFiles } from './renamed-files.js';

type RequestSpec = string | (Partial<RequestCount> & { key: string });

const req = (spec: RequestSpec): RequestCount =>
  typeof spec === 'string'
    ? { key: spec, count: 1, same: 1, bytes: 1000 }
    : { count: 1, same: 1, bytes: 1000, ...spec };

const step = (
  name: string,
  requests: readonly RequestSpec[],
  errors: readonly ErrorCount[] = [],
): StepNetwork => ({ step: name, requests: requests.map(req), errors });

const run = (...steps: StepNetwork[]): RunMetrics => ({
  cls: 0,
  requests: steps.reduce((sum, s) => sum + s.requests.reduce((n, r) => n + r.count, 0), 0),
  steps,
});

/** The same run three times: what a deterministic app gives. */
const thrice = (...steps: StepNetwork[]): RunMetrics[] => [
  run(...steps),
  run(...steps),
  run(...steps),
];

const HOME = ['GET /', 'GET /api/cart'];

describe('networkFindings', () => {
  describe('build files renamed with a hash that looks like a name (1.1.3)', () => {
    it('counts them as one file, not a new and a removed one', () => {
      const base = thrice(
        step('open home', [
          'GET /',
          { key: 'GET /assets/UserAvatar-CdetdTyj.js', uncompressed: true },
          'GET /assets/map-pin-cnnmmabi.js',
          'GET /assets/mention-view-BRG_Y-83.js',
          'GET /static/js/columns.BlkWkIxG.chunk.js',
        ]),
      );
      const pr = thrice(
        step('open home', [
          'GET /',
          { key: 'GET /assets/UserAvatar-BbogTimy.js', uncompressed: true },
          'GET /assets/map-pin-i_wbyicx.js',
          'GET /assets/mention-view-RaynaAmq.js',
          'GET /static/js/columns.CpKHLUDj.chunk.js',
        ]),
      );
      expect(networkFindings('home', base, pr)).toEqual([]);
    });

    it('pairs a word-like hash with one the probe already collapsed', () => {
      const base = thrice(step('open home', ['GET /assets/:hash.js']));
      const pr = thrice(step('open home', ['GET /assets/AudioAttachmentItem-DpLQqCkU.js']));
      expect(networkFindings('home', base, pr)).toEqual([]);
    });

    it('still reports a new file with no renamed partner, under its own name', () => {
      const base = thrice(step('open home', ['GET /', 'GET /assets/UserAvatar-CdetdTyj.js']));
      const pr = thrice(
        step('open home', [
          'GET /',
          'GET /assets/UserAvatar-BbogTimy.js',
          'GET /fonts/Inter-SemiBold.woff2',
        ]),
      );
      expect(networkFindings('home', base, pr).map((f) => `${f.type} ${f.subject}`)).toEqual([
        'new-request GET /fonts/Inter-SemiBold.woff2',
      ]);
    });

    it('counts an extra renamed chunk as one more hashed file, as the probe does', () => {
      const base = thrice(step('open home', ['GET /assets/:hash.js']));
      const pr = thrice(
        step('open home', ['GET /assets/:hash.js', 'GET /assets/EditSession-FunEhwsq.js']),
      );
      expect(networkFindings('home', base, pr).map((f) => `${f.type} ${f.subject}`)).toEqual([
        'more-requests GET /assets/:hash.js',
      ]);
    });

    it('keeps names that are in both builds, and a real name with no partner', () => {
      const base = thrice(step('open home', ['GET /assets/vendor-ReactDom.js']));
      const pr = thrice(
        step('open home', ['GET /assets/vendor-ReactDom.js', 'GET /fonts/Inter-SemiBold.woff2']),
      );
      expect(networkFindings('home', base, pr).map((f) => `${f.type} ${f.subject}`)).toEqual([
        'new-request GET /fonts/Inter-SemiBold.woff2',
      ]);
    });

    it('reports a renamed file that lost its compression under the shared name', () => {
      const base = thrice(step('open home', ['GET /assets/UserAvatar-CdetdTyj.js']));
      const pr = thrice(
        step('open home', [{ key: 'GET /assets/UserAvatar-BbogTimy.js', uncompressed: true }]),
      );
      expect(networkFindings('home', base, pr).map((f) => `${f.type} ${f.subject}`)).toEqual([
        'uncompressed GET /assets/:hash.js',
      ]);
    });

    it('adds up a file split in two under the shared name', () => {
      const base = thrice(step('open home', ['GET /assets/index-CdetdTyj.js']));
      const pr = thrice(
        step('open home', ['GET /assets/index-BbogTimy.js', 'GET /assets/index-RaynaAmq.js']),
      );
      expect(
        networkFindings('home', base, pr).map((f) => `${f.type} ${f.subject} ${f.pr}`),
      ).toEqual(['more-requests GET /assets/:hash.js 2×']);
    });

    it('keeps render-blocking bytes when renamed files merge under the shared name', () => {
      const base = thrice(step('open home', ['GET /assets/index-CdetdTyj.css']));
      const pr = thrice(
        step('open home', [
          { key: 'GET /assets/index-BbogTimy.css', blockingBytes: 40_000 },
          { key: 'GET /assets/index-RaynaAmq.css', blockingBytes: 30_000 },
        ]),
      );
      const merged = withRenamedFiles(pr, renamedFiles(base, pr))[0]?.steps?.[0]?.requests;
      expect(merged).toEqual([
        expect.objectContaining({ key: 'GET /assets/:hash.css', count: 2, blockingBytes: 70_000 }),
      ]);
    });
  });

  it('finds nothing when both sides do the same (A/A)', () => {
    const runs = thrice(step('open shop', HOME), step('open product', ['GET /products/:id']));
    expect(networkFindings('browse', runs, runs)).toEqual([]);
  });

  it('reports a new and a removed request in the step they belong to (D2.1)', () => {
    const base = thrice(
      step('open shop', [...HOME, 'GET /api/old']),
      step('open cart', ['GET /cart']),
    );
    const pr = thrice(step('open shop', HOME), step('open cart', ['GET /cart', 'GET /api/promo']));
    expect(networkFindings('browse', base, pr)).toEqual([
      {
        type: 'removed-request',
        flow: 'browse',
        step: 'open shop',
        verdict: 'info',
        subject: 'GET /api/old',
        base: '1×',
        pr: '0×',
      },
      {
        type: 'new-request',
        flow: 'browse',
        step: 'open cart',
        verdict: 'warning',
        subject: 'GET /api/promo',
        base: '0×',
        pr: '1×',
      },
    ]);
  });

  it('needs every PR run and no base run: one odd run on either side is no finding', () => {
    const plain = run(step('open shop', HOME));
    const extra = run(step('open shop', [...HOME, 'GET /api/prefetch']));
    // Only some PR runs make it.
    expect(networkFindings('f', [plain, plain, plain], [extra, plain, extra])).toEqual([]);
    // Every PR run makes it, but so did one base run.
    expect(networkFindings('f', [plain, extra, plain], [extra, extra, extra])).toEqual([]);
    // A request that lands in a different step from run to run.
    const late = run(step('open shop', HOME), step('next', ['GET /api/prefetch']));
    expect(networkFindings('f', [extra, late, extra], [late, extra, late])).toEqual([]);
  });

  it('reports the very same request repeated as a duplicate (D2.2)', () => {
    const base = thrice(step('open shop', HOME));
    const pr = thrice(step('open shop', ['GET /', { key: 'GET /api/cart', count: 2, same: 2 }]));
    expect(networkFindings('browse', base, pr)).toMatchObject([
      {
        type: 'duplicate-request',
        verdict: 'warning',
        subject: 'GET /api/cart',
        base: '1×',
        pr: '2×',
      },
    ]);
  });

  it('calls more requests that only share a key "more requests", not a duplicate', () => {
    const base = thrice(step('s', [{ key: 'GET /api/products/:id', count: 2, same: 1 }]));
    const pr = thrice(step('s', [{ key: 'GET /api/products/:id', count: 3, same: 1 }]));
    expect(networkFindings('f', base, pr)).toMatchObject([
      { type: 'more-requests', verdict: 'warning', base: '2×', pr: '3×' },
    ]);
    expect(networkFindings('f', pr, base)).toMatchObject([
      { type: 'fewer-requests', verdict: 'info', base: '3×', pr: '2×' },
    ]);
  });

  it('blocks on N+1 API calls: 5 or more where base made at most 1 (D2.3)', () => {
    const many = (count: number): StepNetwork =>
      step('open shop', ['GET /', { key: 'GET /api/ratings/:id', count, same: 1, api: true }]);
    const base = thrice(many(1));
    expect(networkFindings('browse', base, thrice(many(24)))).toMatchObject([
      {
        type: 'n-plus-one',
        verdict: 'regression',
        step: 'open shop',
        subject: 'GET /api/ratings/:id',
        base: '1×',
        pr: '24×',
      },
    ]);
    // Right at the rule: 5 is an N+1, 4 is only more requests.
    expect(networkFindings('browse', base, thrice(many(5)))[0]?.type).toBe('n-plus-one');
    expect(networkFindings('browse', base, thrice(many(4)))[0]?.type).toBe('more-requests');
    // Base already made 2: not an N+1.
    expect(networkFindings('browse', thrice(many(2)), thrice(many(24)))[0]?.type).toBe(
      'more-requests',
    );
    // The count differs between PR runs: the cell shows the range.
    expect(networkFindings('browse', base, [run(many(5)), run(many(7)), run(many(6))])[0]?.pr).toBe(
      '5–7×',
    );
  });

  it('warns about a large render-blocking file: new, or grown in every run (D2.6)', () => {
    const KEY = 'GET /_next/static/chunks/:hash.css';
    // Bytes kept the same so only the render-blocking rule speaks.
    const page = (blockingBytes?: number): StepNetwork =>
      step('home', [
        { key: KEY, bytes: 200_000, ...(blockingBytes === undefined ? {} : { blockingBytes }) },
      ]);
    const blocking = (base: RunMetrics[], pr: RunMetrics[]) =>
      networkFindings('browse', base, pr).filter((f) => f.type === 'render-blocking');

    // New: base had none blocking.
    expect(blocking(thrice(page()), thrice(page(150_000)))).toEqual([
      {
        type: 'render-blocking',
        flow: 'browse',
        step: 'home',
        verdict: 'warning',
        subject: KEY,
        base: '—',
        pr: '150 KB, blocks first paint',
      },
    ]);
    // Grew by 10% and 10 KB over every base run.
    expect(
      blocking([run(page(60_000)), run(page(61_000)), run(page(59_000))], thrice(page(96_000)))[0],
    ).toMatchObject({ base: '60 KB', pr: '96 KB, blocks first paint' });
    // Small: under 50 KB in a PR run.
    expect(blocking(thrice(page()), thrice(page(40_000)))).toEqual([]);
    // Not blocking at all.
    expect(blocking(thrice(page()), thrice(page()))).toEqual([]);
    // Grew too little: under 10%, or under 10 KB.
    expect(blocking(thrice(page(200_000)), thrice(page(215_000)))).toEqual([]);
    expect(blocking(thrice(page(52_000)), thrice(page(60_000)))).toEqual([]);
    // A flaky side: one PR run under the line, or one base run as big.
    expect(
      blocking(thrice(page()), [run(page(150_000)), run(page(150_000)), run(page(20_000))]),
    ).toEqual([]);
    expect(blocking([run(page()), run(page()), run(page(150_000))], thrice(page(150_000)))).toEqual(
      [],
    );
  });

  it('warns when a step downloads clearly more in every run (D2.4)', () => {
    const page = (bytes: number): StepNetwork =>
      step('open shop', [{ key: 'GET /hero.png', bytes }]);
    const base = [run(page(100_000)), run(page(101_000)), run(page(99_000))];
    expect(
      networkFindings('browse', base, [
        run(page(1_700_000)),
        run(page(1_700_500)),
        run(page(1_699_000)),
      ]),
    ).toEqual([
      {
        type: 'transfer-size',
        flow: 'browse',
        step: 'open shop',
        verdict: 'warning',
        subject: 'Bytes downloaded',
        base: '100 KB',
        pr: '1.7 MB',
      },
    ]);
    // Under 50 KB more, or under 10% more, or not above every base run: nothing.
    expect(networkFindings('f', base, thrice(page(140_000)))).toEqual([]);
    const big = thrice(page(2_000_000));
    expect(networkFindings('f', big, thrice(page(2_100_000)))).toEqual([]);
    expect(
      networkFindings('f', [run(page(100_000)), run(page(900_000))], thrice(page(800_000))),
    ).toEqual([]);
  });

  it('warns about lost compression and lost caching headers (D2.4)', () => {
    const base = thrice(
      step('s', [{ key: 'GET /api/list', cacheable: true, cacheControl: true, etag: true }]),
    );
    const pr = thrice(
      step('s', [{ key: 'GET /api/list', cacheable: true, uncompressed: true, etag: true }]),
    );
    expect(networkFindings('f', base, pr)).toMatchObject([
      { type: 'uncompressed', subject: 'GET /api/list', base: 'compressed', pr: 'not compressed' },
      {
        type: 'lost-caching',
        header: 'Cache-Control',
        base: 'has Cache-Control',
        pr: 'no Cache-Control',
      },
    ]);
  });

  it("doesn't call more script files an N+1, or a failed response a lost header", () => {
    const chunks = (count: number): StepNetwork =>
      step('open shop', [{ key: 'GET /_next/static/chunks/:hash.js', count }]);
    expect(networkFindings('f', thrice(chunks(1)), thrice(chunks(6)))).toMatchObject([
      { type: 'more-requests', verdict: 'warning' },
    ]);
    const base = thrice(step('s', [{ key: 'GET /api/list', cacheable: true, etag: true }]));
    const failing = thrice(
      step(
        's',
        [{ key: 'GET /api/list' }],
        [{ kind: 'http', message: '500 GET /api/list', count: 1 }],
      ),
    );
    expect(networkFindings('f', base, failing).map((f) => f.type)).toEqual(['new-error']);
  });

  it('needs an error in 2 runs when there are 2 or more, so one odd run never blocks', () => {
    const page = (message: string): RunMetrics =>
      run(step('s', ['GET /'], [{ kind: 'exception', message, count: 1 }]));
    const base = [page('took 12ms'), page('took 12ms')];
    expect(networkFindings('f', base, [page('took 12ms'), page('took 13ms')])).toEqual([]);
    expect(networkFindings('f', base, [page('took 13ms'), page('took 13ms')])).toHaveLength(1);
    // With one run per side there is nothing else to go on.
    expect(networkFindings('f', [page('a')], [page('b')])).toHaveLength(1);
  });

  it('reports a new third-party domain once, not also as a new request (D2.5)', () => {
    const base = thrice(step('open shop', HOME));
    const widget = {
      key: 'GET cdn.chat-widget.example/widget.js',
      host: 'cdn.chat-widget.example',
    };
    const pr = thrice(step('open shop', [...HOME, widget]), step('open cart', [widget]));
    expect(networkFindings('browse', base, pr)).toEqual([
      {
        type: 'new-domain',
        flow: 'browse',
        step: 'open shop',
        verdict: 'warning',
        subject: 'cdn.chat-widget.example',
        base: 'never',
        pr: 'in 3 of 3 runs',
      },
    ]);
  });

  it('reports new errors seen in at least half of the PR runs and no base run (D2.7)', () => {
    const exception: ErrorCount = {
      kind: 'exception',
      message: 'TypeError: x is undefined',
      count: 1,
    };
    const logged: ErrorCount = { kind: 'console', message: 'Could not save', count: 2 };
    const old: ErrorCount = { kind: 'console', message: 'Deprecated API', count: 1 };
    const rare: ErrorCount = { kind: 'http', message: '500 GET /api/flaky', count: 1 };
    const clean = step('open product', ['GET /p'], [old]);
    const base = thrice(clean);
    const pr = [
      run(step('open product', ['GET /p'], [old, exception, logged, rare])),
      run(step('open product', ['GET /p'], [old, exception])),
      run(step('open product', ['GET /p'], [old, exception, logged])),
      run(clean),
    ];
    expect(networkFindings('browse', base, pr)).toEqual([
      {
        type: 'new-error',
        flow: 'browse',
        step: 'open product',
        verdict: 'warning',
        subject: 'Could not save',
        base: 'never',
        pr: 'in 2 of 4 runs',
        errorKind: 'console',
      },
      {
        type: 'new-error',
        flow: 'browse',
        step: 'open product',
        verdict: 'regression',
        subject: 'TypeError: x is undefined',
        base: 'never',
        pr: 'in 3 of 4 runs',
        errorKind: 'exception',
      },
    ]);
  });

  it("doesn't call an error new when base raised it in another step", () => {
    const error: ErrorCount = { kind: 'console', message: 'Late warning', count: 1 };
    const base = thrice(step('a', ['GET /'], [error]), step('b', ['GET /b']));
    const pr = thrice(step('a', ['GET /']), step('b', ['GET /b'], [error]));
    expect(networkFindings('f', base, pr)).toEqual([]);
  });

  it('compares nothing for results saved before steps were recorded', () => {
    const old: RunMetrics = { cls: 0, requests: 3 };
    expect(networkFindings('f', [old], thrice(step('s', HOME)))).toEqual([]);
  });

  it('lists the steps whose settle wait gave up', () => {
    const stuck: StepNetwork = { ...step('live prices', HOME), unsettled: true };
    expect(unsettledSteps([run(stuck), run(step('live prices', HOME)), run(stuck)])).toEqual([
      { step: 'live prices', runs: 2 },
    ]);
  });

  it('formats sizes', () => {
    expect([formatBytes(850), formatBytes(120_400), formatBytes(1_650_000)]).toEqual([
      '850 B',
      '120 KB',
      '1.6 MB',
    ]);
  });
});

describe('analyzeComparison in quick mode (J6)', () => {
  const samples = (base: RunMetrics, pr: RunMetrics, runs = 3): SampleRun[] =>
    Array.from({ length: runs }, (_, pair) => [
      { flow: 'browse', side: 'base' as const, pair, metrics: base },
      { flow: 'browse', side: 'pr' as const, pair, metrics: pr },
    ]).flat();
  const clean = run(step('open shop', HOME));

  it('passes an A/A with counts only: no timing results', () => {
    const analysis = analyzeComparison(samples(clean, clean), { seed: 's', mode: 'quick' });
    expect(analysis).toMatchObject({ mode: 'quick', outcome: 'pass', findings: [], skipped: [] });
    expect(analysis.results).toEqual([
      {
        kind: 'count',
        flow: 'browse',
        metric: 'Requests',
        runs: 3,
        base: 2,
        pr: 2,
        baseRange: [2, 2],
        prRange: [2, 2],
        verdict: 'pass',
      },
    ]);
  });

  it('works with a single run per side', () => {
    const pr = run(step('open shop', [...HOME, 'GET /api/extra']));
    const analysis = analyzeComparison(samples(clean, pr, 1), { seed: 's', mode: 'quick' });
    expect(analysis.outcome).toBe('pass');
    expect(analysis.findings.map((f) => f.type)).toEqual(['new-request']);
  });

  it('blocks on an N+1 or a new uncaught exception, and puts blocking findings first', () => {
    const pr = run(
      step('open shop', [
        ...HOME,
        'GET /api/extra',
        { key: 'GET /api/ratings/:id', count: 9, api: true },
      ]),
      step('open product', ['GET /p'], [{ kind: 'exception', message: 'boom', count: 1 }]),
    );
    const base = run(step('open shop', HOME), step('open product', ['GET /p']));
    const analysis = analyzeComparison(samples(base, pr), { seed: 's', mode: 'quick' });
    expect(analysis.outcome).toBe('regression');
    expect(analysis.findings.map((f) => [f.verdict, f.type])).toEqual([
      ['regression', 'n-plus-one'],
      ['regression', 'new-error'],
      ['warning', 'new-request'],
    ]);
  });

  it('is inconclusive when no flow finished on both sides', () => {
    const onlyBase: SampleRun[] = [{ flow: 'browse', side: 'base', pair: 0, metrics: clean }];
    const analysis = analyzeComparison(onlyBase, { seed: 's', mode: 'quick' });
    expect(analysis.outcome).toBe('inconclusive');
    expect(analysis.skipped).toEqual(['browse · every count: no run finished on both sides']);
  });

  it('notes a step that never went quiet', () => {
    const stuck = run({ ...step('live prices', HOME), unsettled: true });
    const analysis = analyzeComparison(samples(stuck, stuck), { seed: 's', mode: 'quick' });
    expect(analysis.notes).toEqual([
      '"browse" · live prices kept sending requests: it didn\'t go quiet within 5 s in 6 runs, so its counts may differ from run to run.',
    ]);
  });
});

describe('analyzeComparison in a full run', () => {
  it('blocks on a finding even when every timing metric passes', () => {
    const metrics = (lcp: number, extra: readonly RequestSpec[]): RunMetrics => ({
      ...run(step('', ['GET /', ...extra])),
      lcp,
      fcp: 100,
      ttfb: 20,
    });
    const runs: SampleRun[] = [];
    for (let pair = 0; pair < 20; pair++) {
      const lcp = 400 + (pair % 5);
      runs.push({ flow: 'home', side: 'base', pair, metrics: metrics(lcp, []) });
      runs.push({
        flow: 'home',
        side: 'pr',
        pair,
        metrics: metrics(lcp + (pair % 2), [{ key: 'GET /api/item/:id', count: 6, api: true }]),
      });
    }
    const analysis = analyzeComparison(runs, { seed: 's' });
    expect(analysis.mode).toBe('full');
    expect(analysis.findings).toMatchObject([{ type: 'n-plus-one', verdict: 'regression' }]);
    expect(analysis.outcome).toBe('regression');
  });
});

describe('asHashed', () => {
  it('gives the key the probe gives a file whose hash it recognises', async () => {
    const { asHashed } = await import('./renamed-files.js');
    expect(asHashed('GET /assets/UserAvatar-CdetdTyj.js')).toBe('GET /assets/:hash.js');
    expect(asHashed('GET /assets/mention-view-BRG_Y-83.js')).toBe('GET /assets/:hash.js');
    expect(asHashed('GET /assets/MemoViewContext-i_wbyicx.js')).toBe('GET /assets/:hash.js');
    expect(asHashed('GET /static/js/columns.BlkWkIxG.chunk.js')).toBe(
      'GET /static/js/columns.:hash.chunk.js',
    );
    expect(asHashed('GET /assets/index-CdetdTyj.js.map')).toBe('GET /assets/:hash.js.map');
    expect(asHashed('GET /api/cart')).toBeUndefined();
    expect(asHashed('GET /assets/logo.svg')).toBeUndefined();
  });
});
