import type { QueryCount, RunMetrics, StepQueries } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  commonLoadStep,
  crossProbeLink,
  queryFindings,
  totalQueries,
  type Finding,
  type SampleRun,
  type TimingResult,
} from './index.js';

type QuerySpec = string | (Partial<QueryCount> & { sql: string });

const query = (spec: QuerySpec): QueryCount =>
  typeof spec === 'string' ? { sql: spec, count: 1, ms: 0.2 } : { count: 1, ms: 0.2, ...spec };

/** A step's queries; it took as long as its queries together unless `ms` says otherwise. */
const step = (name: string, queries: readonly QuerySpec[], ms?: number): StepQueries => {
  const counted = queries.map(query);
  return { step: name, queries: counted, ms: ms ?? counted.reduce((sum, q) => sum + q.ms, 0) };
};

const run = (...steps: StepQueries[]): RunMetrics => ({
  cls: 0,
  requests: 0,
  queries: { steps },
});

/** The same run three times: what a deterministic app gives. */
const thrice = (...steps: StepQueries[]): RunMetrics[] => [
  run(...steps),
  run(...steps),
  run(...steps),
];

const PRODUCTS = 'SELECT * FROM products LIMIT ?';
const RATINGS = 'SELECT * FROM ratings WHERE product_id = ?';
const CART = 'SELECT * FROM carts WHERE user_id = ?';
const ROUTE = 'GET /products';

describe('queryFindings', () => {
  it('finds an N+1: a query run 24 times in a step where base ran it once (D3.2)', () => {
    const base = thrice(
      step('open shop', [PRODUCTS, { sql: RATINGS, ms: 0.6, route: ROUTE }]),
      step('open cart', [CART]),
    );
    const pr = thrice(
      step('open shop', [PRODUCTS, { sql: RATINGS, count: 24, ms: 14.2, route: ROUTE }]),
      step('open cart', [CART]),
    );
    expect(queryFindings('browse', base, pr)).toEqual({
      perFlow: false,
      findings: [
        {
          type: 'query-n-plus-one',
          flow: 'browse',
          step: 'open shop',
          verdict: 'regression',
          subject: RATINGS,
          base: '1×',
          pr: '24× · 14 ms',
          route: ROUTE,
          extraQueries: 23,
          extraMs: 13.6,
        },
      ],
    });
  });

  it("doesn't call a rewritten query an N+1: the step ran no more queries than before", () => {
    // Base already ran one query per product; the PR only added a column to it.
    const before = 'SELECT stars FROM ratings WHERE product_id = ?';
    const after = 'SELECT stars, votes FROM ratings WHERE product_id = ?';
    const base = thrice(step('open shop', [PRODUCTS, { sql: before, count: 24 }]));
    const pr = thrice(step('open shop', [PRODUCTS, { sql: after, count: 24 }]));
    expect(queryFindings('browse', base, pr).findings).toEqual([]);
    // Two more queries in all is still not the 4 that turning 1 query into 5 adds.
    const twoMore = thrice(
      step('open shop', [PRODUCTS, CART, CART + ' -- 2', { sql: after, count: 24 }]),
    );
    expect(queryFindings('browse', base, twoMore).findings).toEqual([]);
  });

  it('ignores one odd run on either side', () => {
    const quiet = step('open shop', [PRODUCTS, RATINGS]);
    const loop = step('open shop', [PRODUCTS, { sql: RATINGS, count: 24 }]);
    // One PR run without the loop: not in every PR run.
    expect(
      queryFindings('browse', thrice(quiet), [run(loop), run(quiet), run(loop)]).findings,
    ).toEqual([]);
    // One base run with the loop: base does it too, now and then.
    expect(
      queryFindings('browse', [run(quiet), run(loop), run(quiet)], thrice(loop)).findings,
    ).toEqual([]);
  });

  it('gives the range when the runs differ, and no route when they disagree', () => {
    const base = [run(step('', [])), run(step('', [RATINGS]))];
    const pr = [
      run(step('', [{ sql: RATINGS, count: 24, ms: 10, route: 'GET /a' }])),
      run(step('', [{ sql: RATINGS, count: 26, ms: 12, route: 'GET /b' }])),
    ];
    expect(queryFindings('browse', base, pr).findings).toEqual([
      {
        type: 'query-n-plus-one',
        flow: 'browse',
        step: '',
        verdict: 'regression',
        subject: RATINGS,
        base: '0–1×',
        pr: '24–26× · 11 ms',
        // Medians: 25 against 0.5 queries, 11 ms against 0.1 ms.
        extraQueries: 25,
        extraMs: 10.9,
      },
    ]);
  });

  it('warns about 5 more queries in a step (D3.1)', () => {
    const many = (count: number): QuerySpec[] =>
      Array.from({ length: count }, (_, i) => ({ sql: `SELECT ${String(i)}`, ms: 1 }));
    const base = thrice(step('open shop', many(40)));
    const pr = thrice(step('open shop', many(45)));
    expect(queryFindings('browse', base, pr).findings).toEqual([
      {
        type: 'more-queries',
        flow: 'browse',
        step: 'open shop',
        verdict: 'warning',
        subject: 'Database queries',
        base: '40× · 40 ms',
        pr: '45× · 45 ms',
        extraQueries: 5,
        extraMs: 5,
      },
    ]);
    // 4 more out of 40 is under both limits.
    expect(queryFindings('browse', base, thrice(step('open shop', many(44)))).findings).toEqual([]);
  });

  it('warns about 20% more queries in a step, and not about fewer', () => {
    const base = thrice(step('open cart', [{ sql: CART, count: 5, route: 'GET /cart' }]));
    const pr = thrice(step('open cart', [{ sql: CART, count: 6, route: 'GET /cart' }]));
    expect(queryFindings('cart', base, pr).findings).toEqual([
      {
        type: 'more-queries',
        flow: 'cart',
        step: 'open cart',
        verdict: 'warning',
        subject: 'Database queries',
        base: '5×',
        pr: '6×',
        route: 'GET /cart',
        extraQueries: 1,
        extraMs: 0,
      },
    ]);
    expect(queryFindings('cart', pr, base).findings).toEqual([]);
    // 1 more out of 6 is under 20%.
    const seven = thrice(step('open cart', [{ sql: CART, count: 7 }]));
    expect(queryFindings('cart', pr, seven).findings).toEqual([]);
  });

  it('needs the growth in every PR run against every base run', () => {
    const cart = (count: number): RunMetrics => run(step('open cart', [{ sql: CART, count }]));
    expect(queryFindings('cart', [cart(5), cart(6)], [cart(6), cart(7)]).findings).toEqual([]);
    expect(queryFindings('cart', [cart(5), cart(5)], [cart(7), cart(6)]).findings).toMatchObject([
      { type: 'more-queries', base: '5×', pr: '6–7×', extraQueries: 2 },
    ]);
  });

  it("leaves an N+1's queries out of the step's query count", () => {
    const base = thrice(step('open shop', [PRODUCTS, RATINGS], 2));
    const loop = { sql: RATINGS, count: 24, ms: 14 };
    // Only the loop is new: one finding, not two.
    const onlyLoop = queryFindings('browse', base, thrice(step('open shop', [PRODUCTS, loop], 15)));
    expect(onlyLoop.findings.map((f) => f.type)).toEqual(['query-n-plus-one']);
    // The loop, and a query of another kind: the second finding counts only that one.
    const both = queryFindings(
      'browse',
      base,
      thrice(step('open shop', [PRODUCTS, loop, { sql: CART, ms: 3 }], 18)),
    );
    expect(both.findings).toMatchObject([
      { type: 'query-n-plus-one', subject: RATINGS, extraQueries: 23 },
      {
        type: 'more-queries',
        // Base: 2 queries less the 1 the N+1 reports, 2 ms less its 0.2 ms.
        base: '1× · 2 ms',
        pr: '2× · 4 ms',
        extraQueries: 1,
        extraMs: 2.2,
      },
    ]);
  });

  it('compares the whole flow when a step marker was missing in any run', () => {
    const base = thrice(
      step('open shop', [PRODUCTS, { sql: RATINGS, route: ROUTE }]),
      step('open product', [PRODUCTS]),
    );
    const pr: RunMetrics[] = [
      run(
        step('open shop', [PRODUCTS, { sql: RATINGS, count: 12, ms: 6, route: ROUTE }]),
        step('open product', [{ sql: RATINGS, count: 12, ms: 6, route: 'GET /products/:id' }]),
      ),
      // This run lost a marker: the runner filed everything under ''.
      {
        cls: 0,
        requests: 0,
        queries: {
          steps: [step('', [PRODUCTS, { sql: RATINGS, count: 24, ms: 12, route: ROUTE }])],
          perFlow: true,
        },
      },
    ];
    const { findings, perFlow } = queryFindings('browse', base, pr);
    expect(perFlow).toBe(true);
    expect(findings).toEqual([
      {
        type: 'query-n-plus-one',
        flow: 'browse',
        step: '',
        verdict: 'regression',
        subject: RATINGS,
        // The first PR run's two steps ran it 12 times each: 24 in the whole flow, like the
        // second run. Those two steps name different requests, so the finding names none.
        base: '1×',
        pr: '24× · 12 ms',
        extraQueries: 23,
        extraMs: 11.8,
      },
    ]);
  });

  it('finds nothing without query data on both sides', () => {
    const loop = thrice(step('', [{ sql: RATINGS, count: 24 }]));
    const none: RunMetrics[] = [{ cls: 0, requests: 0 }];
    expect(queryFindings('browse', none, loop)).toEqual({ findings: [], perFlow: false });
    expect(queryFindings('browse', loop, none).findings).toEqual([]);
    expect(queryFindings('browse', [], loop).findings).toEqual([]);
    // One run without queries is enough: its counts can't be compared.
    expect(queryFindings('browse', thrice(step('', [])), [...loop, ...none]).findings).toEqual([]);
  });

  it('adds up a run', () => {
    expect(
      totalQueries({
        steps: [step('a', [PRODUCTS, { sql: RATINGS, count: 24 }]), step('b', [CART])],
      }),
    ).toBe(26);
  });
});

const lcp = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 400,
  pr: 420,
  shift: Math.log(1.05), // +20 ms
  interval: { low: Math.log(1.04), high: Math.log(1.06) },
  delta: Math.log(1.02),
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
  ...overrides,
});

const nPlusOne = (overrides: Partial<Finding> = {}): Finding => ({
  type: 'query-n-plus-one',
  flow: 'browse',
  step: 'open shop',
  verdict: 'regression',
  subject: RATINGS,
  base: '1×',
  pr: '24× · 14 ms',
  extraQueries: 23,
  extraMs: 13.6,
  ...overrides,
});

describe('crossProbeLink (F5)', () => {
  it('links a slower LCP to the extra queries of the step the page loaded in', () => {
    expect(crossProbeLink('browse', 'open shop', [lcp()], [nPlusOne()])).toEqual({
      flow: 'browse',
      step: 'open shop',
      metric: 'LCP',
      shiftMs: 20,
      extraQueries: 23,
      extraMs: 13.6,
    });
  });

  it("adds up the step's database findings", () => {
    const more = nPlusOne({
      type: 'more-queries',
      verdict: 'warning',
      extraQueries: 2,
      extraMs: 1,
    });
    expect(crossProbeLink('browse', 'open shop', [lcp()], [nPlusOne(), more])).toMatchObject({
      extraQueries: 25,
      extraMs: 14.6,
    });
  });

  it('makes no link when the queries took less than half of the slowdown', () => {
    const slow = lcp({ shift: Math.log(1.1) }); // +40 ms
    expect(crossProbeLink('browse', 'open shop', [slow], [nPlusOne()])).toBeUndefined();
    expect(
      crossProbeLink('browse', 'open shop', [slow], [nPlusOne({ extraMs: 21 })]),
    ).toBeDefined();
  });

  it('makes no link without a significantly slower page-speed metric', () => {
    for (const verdict of ['pass', 'inconclusive', 'improvement'] as const) {
      expect(
        crossProbeLink('browse', 'open shop', [lcp({ verdict })], [nPlusOne()]),
      ).toBeUndefined();
    }
    // Main-thread CPU isn't the page load's own time.
    const cpu = lcp({ metric: 'Main-thread CPU', verdict: 'warning' });
    expect(crossProbeLink('browse', 'open shop', [cpu], [nPlusOne()])).toBeUndefined();
    // Another flow's LCP doesn't count either.
    expect(
      crossProbeLink('browse', 'open shop', [lcp({ flow: 'cart' })], [nPlusOne()]),
    ).toBeUndefined();
  });

  it('prefers LCP, then FCP, then TTFB', () => {
    const ttfb = lcp({
      metric: 'TTFB',
      blocking: false,
      base: 100,
      shift: Math.log(1.15),
      verdict: 'warning',
    });
    const fcp = lcp({
      metric: 'FCP',
      blocking: false,
      base: 200,
      shift: Math.log(1.1),
      verdict: 'warning',
    });
    expect(crossProbeLink('browse', 'open shop', [ttfb, fcp], [nPlusOne()])).toMatchObject({
      metric: 'FCP',
      shiftMs: 20,
    });
    expect(
      crossProbeLink('browse', 'open shop', [lcp({ verdict: 'pass' }), ttfb], [nPlusOne()]),
    ).toMatchObject({ metric: 'TTFB', shiftMs: 15 });
  });

  it('makes no link when the finding is in another step, or the load step is unknown', () => {
    expect(crossProbeLink('browse', 'open product', [lcp()], [nPlusOne()])).toBeUndefined();
    expect(crossProbeLink('browse', undefined, [lcp()], [nPlusOne()])).toBeUndefined();
    // A network finding in the right step is not a database finding.
    const network = nPlusOne({ type: 'n-plus-one' });
    expect(crossProbeLink('browse', 'open shop', [lcp()], [network])).toBeUndefined();
  });

  it('takes the load step most runs agree on', () => {
    const at = (loadStep?: string): RunMetrics => ({
      cls: 0,
      requests: 0,
      ...(loadStep === undefined ? {} : { loadStep }),
    });
    expect(commonLoadStep([at('open shop'), at(''), at('open shop'), at()])).toBe('open shop');
    expect(commonLoadStep([at(''), at()])).toBe('');
    expect(commonLoadStep([at(), at()])).toBeUndefined();
  });
});

describe('analyzeComparison with database queries', () => {
  /** 12 pairs of "browse": the PR's "open shop" step runs the ratings query 24 times, and loads `slower` ms later. */
  const runs = (options: { slower: number; perFlow?: boolean; loadStep?: string }): SampleRun[] => {
    const metrics = (side: 'base' | 'pr', pair: number): RunMetrics => {
      const loop = side === 'pr';
      // A little spread, different on each side, so the paired test has something to rank.
      const wobble = 1 + (((loop ? 3 : 1) * pair) % 5) / 1000;
      const shop = step('open shop', [
        PRODUCTS,
        { sql: RATINGS, count: loop ? 24 : 1, ms: loop ? 14.2 : 0.6, route: ROUTE },
      ]);
      const cart = step('open cart', [CART]);
      return {
        // 200 ms, so the 20 ms the loop adds is 10%: clear of LCP's 5% floor.
        lcp: (200 + (loop ? options.slower : 0)) * wobble,
        cls: 0,
        fcp: 100 * wobble,
        ttfb: 20 * wobble,
        requests: 2,
        steps: [
          {
            step: 'open shop',
            requests: [{ key: 'GET /products', count: 1, same: 1, bytes: 100 }],
            errors: [],
          },
          {
            step: 'open cart',
            requests: [{ key: 'GET /cart', count: 1, same: 1, bytes: 100 }],
            errors: [],
          },
        ],
        loadStep: options.loadStep ?? 'open shop',
        queries:
          options.perFlow === true && side === 'pr' && pair === 0
            ? { steps: [step('', [...shop.queries, ...cart.queries])], perFlow: true }
            : { steps: [shop, cart] },
      };
    };
    return Array.from({ length: 12 }, (_, pair) =>
      (['base', 'pr'] as const).map((side): SampleRun => ({
        flow: 'browse',
        side,
        pair,
        metrics: metrics(side, pair),
      })),
    ).flat();
  };

  it('blocks on an N+1, counts the queries, and links it to the slower LCP', () => {
    const analysis = analyzeComparison(runs({ slower: 20 }), { seed: 'test' });
    expect(analysis.outcome).toBe('regression');
    expect(analysis.findings).toMatchObject([
      { type: 'query-n-plus-one', step: 'open shop', subject: RATINGS, route: ROUTE },
    ]);
    expect(analysis.results.filter((r) => r.kind === 'count')).toEqual([
      expect.objectContaining({ metric: 'Requests', base: 2, pr: 2, verdict: 'pass' }),
      {
        kind: 'count',
        flow: 'browse',
        metric: 'Queries',
        runs: 12,
        base: 3,
        pr: 26,
        baseRange: [3, 3],
        prRange: [26, 26],
        verdict: 'pass',
      },
    ]);
    expect(analysis.links).toEqual([
      {
        flow: 'browse',
        step: 'open shop',
        metric: 'LCP',
        shiftMs: expect.closeTo(20, 0) as number,
        extraQueries: 23,
        extraMs: 13.6,
      },
    ]);
    expect(analysis.notes).toEqual([]);
  });

  it('makes no link when the queries explain too little, or ran in another step', () => {
    expect(analyzeComparison(runs({ slower: 100 }), { seed: 'test' }).links).toEqual([]);
    expect(
      analyzeComparison(runs({ slower: 20, loadStep: 'open cart' }), { seed: 'test' }).links,
    ).toEqual([]);
  });

  it('reports the database findings in quick mode too, without links', () => {
    const analysis = analyzeComparison(runs({ slower: 20 }).slice(0, 6), {
      seed: 't',
      mode: 'quick',
    });
    expect(analysis.findings.map((f) => f.type)).toEqual(['query-n-plus-one']);
    expect(analysis.outcome).toBe('regression');
    expect(analysis.links).toEqual([]);
  });

  it('says when a missing step marker made it compare the whole flow', () => {
    const analysis = analyzeComparison(runs({ slower: 20, perFlow: true }), { seed: 'test' });
    expect(analysis.findings).toMatchObject([{ type: 'query-n-plus-one', step: '', base: '1×' }]);
    expect(analysis.notes).toEqual([
      '"browse": a step marker was missing from the database log in at least one run, so its queries were compared for the whole flow, not per step.',
    ]);
    // The finding is no longer in the step the page loaded in.
    expect(analysis.links).toEqual([]);
  });

  it('adds no Queries row for results saved before M7', () => {
    const old = runs({ slower: 0 }).map((r) => {
      const metrics: RunMetrics = { ...r.metrics };
      delete (metrics as { queries?: unknown }).queries;
      return { ...r, metrics };
    });
    const analysis = analyzeComparison(old, { seed: 'test' });
    expect(analysis.results.filter((r) => r.kind === 'count').map((r) => r.metric)).toEqual([
      'Requests',
    ]);
    expect(analysis.findings).toEqual([]);
  });
});
