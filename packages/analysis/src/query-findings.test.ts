import type { QueryCount, RunMetrics, StepQueries } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  commonLoadStep,
  crossProbeLink,
  callFindings,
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
      oneSided: [],
      // The shop step's queries took 14.4 ms where base's took 0.8 ms.
      stepExtraMs: new Map([
        ['open shop', 13.6],
        ['open cart', 0],
      ]),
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

  describe('a rewritten loop is not an N+1', () => {
    // Base already ran one query per product; the PR only added a column to it.
    const before = 'SELECT stars FROM ratings WHERE product_id = ?';
    const after = 'SELECT stars, votes FROM ratings WHERE product_id = ?';
    const STOCK = 'SELECT * FROM stock WHERE product_id = ?';
    const singles = (count: number, from = 0): QuerySpec[] =>
      Array.from({ length: count }, (_, i) => `SELECT ${String(from + i)}`);
    const types = (base: RunMetrics[], pr: RunMetrics[]): [string, string][] =>
      queryFindings('browse', base, pr).findings.map((f) => [f.type, f.subject]);

    it("doesn't report a query that only replaces a loop base already ran", () => {
      // 24 of the old shape gone, 24 of the new one: nothing was added.
      const base = thrice(step('open shop', [PRODUCTS, { sql: before, count: 24 }]));
      const pr = thrice(step('open shop', [PRODUCTS, { sql: after, count: 24 }]));
      expect(queryFindings('browse', base, pr).findings).toEqual([]);
    });

    it("doesn't let unrelated new queries turn the rewrite into an N+1", () => {
      const base = thrice(step('open shop', [PRODUCTS, { sql: before, count: 24 }]));
      // 4 more queries on 25 is under both of D3.1's limits: nothing at all.
      const fourMore = thrice(
        step('open shop', [PRODUCTS, ...singles(4), { sql: after, count: 24 }]),
      );
      expect(queryFindings('browse', base, fourMore).findings).toEqual([]);
      // On a smaller step the same 4 are 36% more: a warning for them, still no N+1.
      const small = thrice(step('open shop', [PRODUCTS, { sql: before, count: 10 }]));
      const smallPr = thrice(
        step('open shop', [PRODUCTS, ...singles(4), { sql: after, count: 10 }]),
      );
      expect(queryFindings('browse', small, smallPr).findings).toMatchObject([
        { type: 'more-queries', verdict: 'warning', base: '11×', extraQueries: 4 },
      ]);
    });

    it('still reports an N+1 when the PR removed single queries elsewhere in the step', () => {
      // 30 single queries; the PR drops 5 of them and adds a loop of 5. The step's total
      // didn't grow, but a single query that's gone was never the loop's older version.
      const base = thrice(step('open shop', singles(30)));
      const pr = thrice(step('open shop', [...singles(25), { sql: RATINGS, count: 5 }]));
      expect(types(base, pr)).toEqual([['query-n-plus-one', RATINGS]]);
      // The same with a long loop and most of the step's other queries removed.
      const long = thrice(step('open shop', [...singles(9), { sql: RATINGS, count: 24 }]));
      expect(types(base, long)).toEqual([['query-n-plus-one', RATINGS]]);
    });

    it('lets one lost loop excuse one new shape, not two', () => {
      const base = thrice(step('open shop', [PRODUCTS, { sql: before, count: 10 }]));
      // The rewrite, and a really new loop of the same length: one finding, not two. With
      // equal counts nothing tells the two apart, so the first by its text (the stock query) is taken as the rewrite.
      const same = thrice(
        step('open shop', [PRODUCTS, { sql: after, count: 10 }, { sql: STOCK, count: 10 }]),
      );
      expect(types(base, same)).toEqual([['query-n-plus-one', after]]);
      // A longer new loop is more than base lost, so it is the N+1, and the rewrite is excused.
      const longer = thrice(
        step('open shop', [PRODUCTS, { sql: after, count: 10 }, { sql: RATINGS, count: 24 }]),
      );
      expect(types(base, longer)).toEqual([['query-n-plus-one', RATINGS]]);
      expect(queryFindings('browse', base, longer).findings).toMatchObject([
        { base: '0×', pr: '24×', extraQueries: 24 },
      ]);
    });

    it('counts a loop as lost only by what the PR no longer runs', () => {
      // Base's loop of 10 is still there in the PR, so the new loop replaces nothing.
      const base = thrice(step('open shop', [{ sql: before, count: 10 }]));
      const pr = thrice(
        step('open shop', [
          { sql: before, count: 10 },
          { sql: RATINGS, count: 10 },
        ]),
      );
      expect(types(base, pr)).toEqual([['query-n-plus-one', RATINGS]]);
      // A loop of 4 rewritten into one of 5 added a single query: not an N+1.
      const four = thrice(step('open shop', [{ sql: before, count: 4 }]));
      const five = thrice(step('open shop', [{ sql: after, count: 5 }]));
      expect(types(four, five)).toEqual([['more-queries', 'Database queries']]);
    });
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

  it("doesn't take more than the step's time away when two N+1 loops take turns", () => {
    // Per product: a ratings query, then a stock query. Each shape's time runs from its first
    // query to its last, so each covers the other's queries: 47 ms each in a step of 49 ms.
    const STOCK = 'SELECT * FROM stock WHERE product_id = ?';
    const base = thrice(step('open shop', [{ sql: PRODUCTS, ms: 1 }], 1));
    const pr = thrice(
      step(
        'open shop',
        [
          { sql: PRODUCTS, ms: 1 },
          { sql: CART, ms: 1 },
          { sql: RATINGS, count: 24, ms: 47 },
          { sql: STOCK, count: 24, ms: 47 },
        ],
        50,
      ),
    );
    const { findings, stepExtraMs } = queryFindings('browse', base, pr);
    expect(findings).toMatchObject([
      { type: 'query-n-plus-one', subject: RATINGS, extraMs: 47 },
      { type: 'query-n-plus-one', subject: STOCK, extraMs: 47 },
      // 50 − 47 − 47 is below zero; the two queries left took 2 ms themselves.
      { type: 'more-queries', base: '1× · 1 ms', pr: '2× · 2 ms', extraMs: 1 },
    ]);
    // The step as a whole took 49 ms longer, not 47 + 47 + 1.
    expect(stepExtraMs.get('open shop')).toBe(49);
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
    const { findings, perFlow, stepExtraMs } = queryFindings('browse', base, pr);
    expect(perFlow).toBe(true);
    // The first PR run's two steps ran the ratings query 12 times each: 24 in the whole flow,
    // like the second run, against base's 1. In one step that would be an N+1; added up over
    // a flow it can't be told from a query added to each step, so it's only "more queries".
    expect(findings).toEqual([
      {
        type: 'more-queries',
        flow: 'browse',
        step: '',
        verdict: 'warning',
        subject: 'Database queries',
        base: '3×',
        pr: '25× · 12 ms',
        extraQueries: 22,
        extraMs: 11.6,
      },
    ]);
    expect(stepExtraMs).toEqual(new Map([['', 11.6]]));
  });

  it("doesn't call a query added once to each of 5 steps an N+1 when a marker was lost", () => {
    const NOTIFICATIONS = 'SELECT count(*) FROM notifications WHERE user_id = ?';
    const names = ['a', 'b', 'c', 'd', 'e'];
    const steps = (extra: boolean): StepQueries[] =>
      names.map((name) =>
        step(name, [{ sql: PRODUCTS, count: 3 }, ...(extra ? [NOTIFICATIONS] : [])]),
      );
    const pr = thrice(...steps(true));
    // Per step it's one more query on three: five warnings, nothing that blocks.
    const perStep = queryFindings('browse', thrice(...steps(false)), pr);
    expect(perStep.findings.map((f) => [f.type, f.step])).toEqual(
      names.map((name) => ['more-queries', name]),
    );
    // One base run lost a marker: the flow is added up, where the query runs 5 times.
    const lost: RunMetrics = {
      cls: 0,
      requests: 0,
      queries: { steps: [step('', [{ sql: PRODUCTS, count: 15 }])], perFlow: true },
    };
    const merged = queryFindings('browse', [...thrice(...steps(false)), lost], pr);
    expect(merged.perFlow).toBe(true);
    expect(merged.findings).toMatchObject([
      { type: 'more-queries', verdict: 'warning', step: '', base: '15× · 1 ms', pr: '20× · 2 ms' },
    ]);
  });

  it('finds nothing without query data on both sides', () => {
    const loop = thrice(step('', [{ sql: RATINGS, count: 24 }]));
    const none: RunMetrics[] = [{ cls: 0, requests: 0 }];
    expect(queryFindings('browse', none, loop)).toEqual({
      findings: [],
      perFlow: false,
      oneSided: [],
      stepExtraMs: new Map(),
    });
    expect(queryFindings('browse', loop, none).findings).toEqual([]);
    expect(queryFindings('browse', [], loop).findings).toEqual([]);
  });

  it("leaves out a run without query data: it doesn't switch the check off", () => {
    const loop = thrice(step('', [{ sql: RATINGS, count: 24 }]));
    const none: RunMetrics = { cls: 0, requests: 0 };
    expect(queryFindings('browse', thrice(step('', [])), [...loop, none]).findings).toMatchObject([
      { type: 'query-n-plus-one', base: '0×', pr: '24×' },
    ]);
    expect(queryFindings('browse', [none, ...thrice(step('', []))], loop).findings).toMatchObject([
      { type: 'query-n-plus-one' },
    ]);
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

  it("never counts more time than the step's own queries took longer", () => {
    // Two loops that take turns: each finding's 47 ms covers the other's queries.
    const turns = [
      nPlusOne({ extraQueries: 24, extraMs: 47 }),
      nPlusOne({ subject: CART, extraQueries: 24, extraMs: 47 }),
    ];
    const slow = (ms: number): TimingResult => lcp({ base: 1000, shift: Math.log(1 + ms / 1000) });
    // Added up they'd be 94 ms, over half of +150 ms. The step took 49 ms longer: no link.
    expect(crossProbeLink('browse', 'open shop', [slow(150)], turns)).toMatchObject({
      extraMs: 94,
    });
    expect(crossProbeLink('browse', 'open shop', [slow(150)], turns, 49)).toBeUndefined();
    expect(crossProbeLink('browse', 'open shop', [slow(80)], turns, 49)).toMatchObject({
      extraQueries: 48,
      extraMs: 49,
    });
    // The step's growth is only a cap: it never raises the findings' own time.
    expect(crossProbeLink('browse', 'open shop', [lcp()], [nPlusOne()], 500)).toMatchObject({
      extraMs: 13.6,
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
  const STOCK = 'SELECT * FROM stock WHERE product_id = ?';
  /** The same runs, with the queries taken out of those `drop` picks: a log that couldn't be read. */
  const withoutQueries = (all: SampleRun[], drop: (run: SampleRun) => boolean): SampleRun[] =>
    all.map((r) => {
      if (!drop(r)) return r;
      const metrics: RunMetrics = { ...r.metrics };
      delete (metrics as { queries?: unknown }).queries;
      return { ...r, metrics };
    });

  /** 12 pairs of "browse": the PR's "open shop" step runs the ratings query 24 times, and loads `slower` ms later. */
  const runs = (options: {
    slower: number;
    perFlow?: boolean;
    loadStep?: string;
    /** A second loop in the shop step that takes turns with the first (see `turns`). */
    turns?: boolean;
  }): SampleRun[] => {
    const metrics = (side: 'base' | 'pr', pair: number): RunMetrics => {
      const loop = side === 'pr';
      // A little spread, different on each side, so the paired test has something to rank.
      const wobble = 1 + (((loop ? 3 : 1) * pair) % 5) / 1000;
      const shop =
        options.turns === true
          ? // Each loop's 47 ms covers the other's queries; the step itself took 49 ms.
            step(
              'open shop',
              loop
                ? [
                    { sql: PRODUCTS, ms: 1 },
                    { sql: RATINGS, count: 24, ms: 47 },
                    { sql: STOCK, count: 24, ms: 47 },
                  ]
                : [{ sql: PRODUCTS, ms: 1 }],
              loop ? 50 : 1,
            )
          : step('open shop', [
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

  it("caps the link's time at the step's own, when two loops take turns", () => {
    // 94 ms added up, but the step's queries took 49 ms longer: under half of +150 ms.
    const far = analyzeComparison(runs({ slower: 150, turns: true }), { seed: 'test' });
    expect(far.findings.map((f) => f.type)).toEqual(['query-n-plus-one', 'query-n-plus-one']);
    expect(far.links).toEqual([]);
    const near = analyzeComparison(runs({ slower: 80, turns: true }), { seed: 'test' });
    expect(near.links).toMatchObject([{ step: 'open shop', extraQueries: 48, extraMs: 49 }]);
  });

  it('says when a missing step marker made it compare the whole flow, and blocks on no N+1', () => {
    const analysis = analyzeComparison(runs({ slower: 0, perFlow: true }), { seed: 'test' });
    expect(analysis.findings).toMatchObject([
      { type: 'more-queries', verdict: 'warning', step: '', base: '3× · 1 ms', pr: '26× · 15 ms' },
    ]);
    expect(analysis.outcome).toBe('pass');
    expect(analysis.notes).toEqual([
      '"browse": a step marker was missing from the database log in at least one run, so its queries were compared for the whole flow, not per step. N+1 queries can\'t be judged that way; extra queries show as a warning.',
    ]);
    // The finding is no longer in the step the page loaded in.
    expect(analyzeComparison(runs({ slower: 20, perFlow: true }), { seed: 'test' }).links).toEqual(
      [],
    );
  });

  it('still finds the N+1 when one run has no query data, and says that run was left out', () => {
    const all = withoutQueries(runs({ slower: 0 }), (r) => r.side === 'pr' && r.pair === 7);
    const analysis = analyzeComparison(all, { seed: 'test' });
    expect(analysis.outcome).toBe('regression');
    expect(analysis.findings).toMatchObject([{ type: 'query-n-plus-one', verdict: 'regression' }]);
    // The Queries row is over the 11 pairs that were compared.
    expect(analysis.results.filter((r) => r.kind === 'count' && r.metric === 'Queries')).toEqual([
      expect.objectContaining({ runs: 11, base: 3, pr: 26 }),
    ]);
    expect(analysis.notes).toEqual([
      '"browse": the database log couldn\'t be read in 1 of 24 runs. That run was left out, so its database queries were compared over 11 of 12 pairs.',
    ]);
    // Two runs, of different pairs: both pairs go.
    const two = withoutQueries(
      runs({ slower: 0 }),
      (r) => (r.side === 'pr' && r.pair === 7) || (r.side === 'base' && r.pair === 2),
    );
    expect(analyzeComparison(two, { seed: 'test' }).notes).toEqual([
      '"browse": the database log couldn\'t be read in 2 of 24 runs. Those runs were left out, so its database queries were compared over 10 of 12 pairs.',
    ]);
  });

  it('says so when no pair has the queries of both sides', () => {
    const all = withoutQueries(runs({ slower: 0 }), (r) => r.side === 'pr');
    const analysis = analyzeComparison(all, { seed: 'test' });
    expect(analysis.findings).toEqual([]);
    expect(analysis.results.filter((r) => r.kind === 'count').map((r) => r.metric)).toEqual([
      'Requests',
    ]);
    expect(analysis.notes).toEqual([
      "\"browse\": the database log couldn't be read in 12 of 24 runs. No pair had both sides' queries, so its database queries weren't compared.",
    ]);
  });

  it("says so when one flow lost every run's queries while another flow has them", () => {
    const browse = withoutQueries(runs({ slower: 0 }), () => true);
    const other = runs({ slower: 0 }).map((run) => ({ ...run, flow: 'checkout' }));
    const analysis = analyzeComparison([...browse, ...other], { seed: 'test' });
    expect(analysis.notes).toContain(
      "\"browse\": the database log couldn't be read in 24 of 24 runs. No pair had both sides' queries, so its database queries weren't compared.",
    );
  });

  it("doesn't block on a database finding seen in only one run per side", () => {
    // Quick mode with one run: "in every PR run and no base run" is then just one difference,
    // which a background job could make.
    const one = analyzeComparison(runs({ slower: 0 }).slice(0, 2), { seed: 't', mode: 'quick' });
    expect(one.findings).toMatchObject([{ type: 'query-n-plus-one', verdict: 'warning' }]);
    expect(one.outcome).toBe('pass');
    expect(one.notes).toEqual([
      '"browse": its database queries could be compared on only 1 run per side, which can\'t be checked against a second run, so its database findings are warnings and don\'t block.',
    ]);
    // Two runs per side are enough to block.
    const two = analyzeComparison(runs({ slower: 0 }).slice(0, 4), { seed: 't', mode: 'quick' });
    expect(two.findings).toMatchObject([{ type: 'query-n-plus-one', verdict: 'regression' }]);
    expect(two.outcome).toBe('regression');
    expect(two.notes).toEqual([]);
    // A full run where only one pair has query data left: the same.
    const left = withoutQueries(runs({ slower: 0 }), (r) => r.side === 'pr' && r.pair > 0);
    const full = analyzeComparison(left, { seed: 'test' });
    expect(full.findings).toMatchObject([{ type: 'query-n-plus-one', verdict: 'warning' }]);
    expect(full.outcome).toBe('pass');
    expect(full.notes).toHaveLength(2);
  });

  it('adds no Queries row for results saved before M7', () => {
    const old = withoutQueries(runs({ slower: 0 }), () => true);
    const analysis = analyzeComparison(old, { seed: 'test' });
    expect(analysis.results.filter((r) => r.kind === 'count').map((r) => r.metric)).toEqual([
      'Requests',
    ]);
    expect(analysis.findings).toEqual([]);
    // Nothing went wrong there, so there's nothing to say.
    expect(analysis.notes).toEqual([]);
  });
});

describe('queries from spans (spec §13 D6d)', () => {
  const mysql = (sql: string, count: number): QuerySpec => ({ sql, count, system: 'mysql' });
  const withSpans = (systems: string[], ...steps: StepQueries[]): RunMetrics => ({
    ...run(...steps),
    spans: { count: 1, systems: Object.fromEntries(systems.map((s) => [s, 'pairrun' as const])) },
  });

  it('finds an N+1 in another database and names it', () => {
    const base = [1, 2, 3].map(() =>
      withSpans(['mysql'], step('open', [mysql('select * from tags where id = ?', 1)])),
    );
    const pr = [1, 2, 3].map(() =>
      withSpans(['mysql'], step('open', [mysql('select * from tags where id = ?', 9)])),
    );
    const [finding, ...rest] = queryFindings('notes', base, pr).findings;
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      type: 'query-n-plus-one',
      system: 'mysql',
      subject: 'select * from tags where id = ?',
    });
  });

  it('keeps the same text in two databases apart', () => {
    const shape = 'select * from t where id = ?';
    const base = thrice(
      step('s', [
        { sql: shape, count: 6 },
        { sql: shape, count: 1, system: 'sqlite' },
      ]),
    );
    const pr = thrice(
      step('s', [
        { sql: shape, count: 6 },
        { sql: shape, count: 6, system: 'sqlite' },
      ]),
    );
    expect(queryFindings('f', base, pr).findings.map((f) => [f.type, f.system])).toEqual([
      ['query-n-plus-one', 'sqlite'],
    ]);
  });

  it("doesn't compare a database only one side's spans saw", () => {
    const base = [1, 2].map(() => withSpans([], step('s', ['select 1'])));
    const pr = [1, 2].map(() =>
      withSpans(['mysql'], step('s', ['select 1', mysql('select * from x where id = ?', 9)])),
    );
    const result = queryFindings('f', base, pr);
    expect(result.oneSided).toEqual(['mysql']);
    expect(result.findings).toEqual([]);
  });
});

describe('callFindings (spec §13 D6e)', () => {
  const calls = (count: number, extra = 0): RunMetrics => ({
    cls: 0,
    requests: 0,
    spans: { count: 1, systems: {}, calls: 'pairrun' },
    serverCalls: {
      steps: [
        {
          step: 'open',
          calls: [
            { key: 'GET api.test/users/:id', count, ms: count },
            // Each extra call to its own address: more calls, but no loop.
            ...Array.from({ length: extra }, (_, i) => ({
              key: `GET api.test/other/${String(i)}`,
              count: 1,
              ms: 1,
            })),
          ],
          ms: count,
        },
      ],
    },
  });
  it('finds N+1 server calls and more calls', () => {
    const nPlusOne = callFindings('f', [calls(1), calls(1)], [calls(8), calls(8)]);
    expect(nPlusOne.findings).toMatchObject([
      {
        type: 'server-n-plus-one',
        verdict: 'regression',
        subject: 'GET api.test/users/:id',
        base: '1× · 1 ms',
        pr: '8× · 8 ms',
      },
    ]);
    const more = callFindings('f', [calls(2), calls(2)], [calls(2, 6), calls(2, 6)]);
    expect(more.findings).toMatchObject([
      { type: 'more-server-calls', verdict: 'warning', subject: 'Server calls', extraQueries: 6 },
    ]);
  });
  it('compares nothing when only one side had call spans', () => {
    const none: RunMetrics = { cls: 0, requests: 0, spans: { count: 0, systems: {} } };
    expect(callFindings('f', [none, none], [calls(8), calls(8)])).toEqual({
      findings: [],
      oneSided: true,
    });
    expect(callFindings('f', [none], [none])).toEqual({ findings: [], oneSided: false });
  });
  it('blocks only with 2 pairs, and counts calls, in the analysis', () => {
    const sample = (side: 'base' | 'pr', pair: number, metrics: RunMetrics): SampleRun => ({
      flow: 'f',
      side,
      pair,
      metrics,
    });
    const analysis = analyzeComparison(
      [
        sample('base', 0, calls(1)),
        sample('pr', 0, calls(8)),
        sample('base', 1, calls(1)),
        sample('pr', 1, calls(8)),
      ],
      { mode: 'quick', seed: 'test' },
    );
    expect(analysis.findings.find((f) => f.type === 'server-n-plus-one')?.verdict).toBe(
      'regression',
    );
    expect(
      analysis.results.find((r) => r.kind === 'count' && r.metric === 'Server calls'),
    ).toMatchObject({
      base: 1,
      pr: 8,
    });
  });
});
