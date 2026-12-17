import type { QueryCount, QueryPlans, RunMetrics } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import { analyzeComparison, attachCauses, type SampleRun } from './index.js';
import { parseDiff } from './diff.js';
import { eachText, slowQueryFindings } from './slow-queries.js';

const RATINGS = 'select avg("rating") from "reviews" where "product_id" in (…)';
const PRODUCTS = 'select * from "products" limit ?';
const KEY = `\u0000${RATINGS}`;

/** One run: ratings ran `count` times taking `each` ms each; products always 0.3 ms. */
function run(each: number, count = 1, extra: Partial<QueryCount> = {}): RunMetrics {
  const ratings: QueryCount = {
    sql: RATINGS,
    count,
    ms: each * count,
    execMs: each * count,
    stack: [{ file: 'src/lib/catalog.ts', line: 126 }],
    ...extra,
  };
  const products: QueryCount = { sql: PRODUCTS, count: 1, ms: 0.3, execMs: 0.3 };
  return {
    cls: 0,
    requests: 0,
    queries: { steps: [{ step: 'open shop', queries: [products, ratings], ms: each + 0.3 }] },
  };
}

/** n runs whose times wobble a little around `each`. */
function runs(each: number, n: number, count = 1): RunMetrics[] {
  return Array.from({ length: n }, (_, i) => run(each * (1 + ((i % 3) - 1) * 0.05), count));
}

const PLANS: QueryPlans = {
  base: {
    [KEY]: { scans: [{ relation: 'reviews', access: 'index', index: 'reviews_product_id_idx' }] },
  },
  pr: { [KEY]: { scans: [{ relation: 'reviews', access: 'full' }] } },
};

describe('slowQueryFindings (D3.3)', () => {
  it('warns when a shape is clearly slower per execution and costs ms more', () => {
    const findings = slowQueryFindings('browse', runs(0.4, 8), runs(16, 8), { seed: 'abc' });
    expect(findings).toEqual([
      {
        type: 'slow-query',
        flow: 'browse',
        step: 'open shop',
        verdict: 'warning',
        subject: RATINGS,
        base: '0.4 ms each',
        pr: '16 ms each',
        slower: 40,
        extraQueries: 0,
        extraMs: 15.6,
      },
    ]);
  });

  it('blocks when the plan shows a new full scan, and names the plan change', () => {
    const [finding] = slowQueryFindings('browse', runs(0.4, 8), runs(16, 8), {
      seed: 'abc',
      plans: PLANS,
    });
    expect(finding).toMatchObject({
      verdict: 'regression',
      plan: {
        newFullScans: [{ relation: 'reviews', was: 'index `reviews_product_id_idx`' }],
        text: 'full scan on `reviews` (was index `reviews_product_id_idx`)',
      },
    });
  });

  it('keeps a plan change that is not a new full scan as a warning', () => {
    const [finding] = slowQueryFindings('browse', runs(0.4, 8), runs(16, 8), {
      seed: 'abc',
      plans: {
        base: PLANS.base,
        pr: { [KEY]: { scans: [{ relation: 'reviews', access: 'index', index: 'other_idx' }] } },
      },
    });
    expect(finding).toMatchObject({
      verdict: 'warning',
      plan: {
        newFullScans: [],
        text: 'index `reviews_product_id_idx` → index `other_idx` on `reviews`',
      },
    });
  });

  it('needs 5 pairs, 2 ms more per run, and 50% slower at the lower end of the interval', () => {
    expect(slowQueryFindings('browse', runs(0.4, 4), runs(16, 4), { seed: 'abc' })).toEqual([]);
    // 0.05 ms → 0.5 ms: 10× slower, but under 2 ms more.
    expect(slowQueryFindings('browse', runs(0.05, 8), runs(0.5, 8), { seed: 'abc' })).toEqual([]);
    // 20 → 26 ms: 6 ms more, but only 30% slower.
    expect(slowQueryFindings('browse', runs(20, 8), runs(26, 8), { seed: 'abc' })).toEqual([]);
    // Noisy: half the pairs slower, half not.
    const noisy = Array.from({ length: 8 }, (_, i) => run(i % 2 === 0 ? 16 : 0.4));
    expect(slowQueryFindings('browse', runs(0.4, 8), noisy, { seed: 'abc' })).toEqual([]);
  });

  it('compares time per execution, so more executions of a fast query are not slower', () => {
    expect(slowQueryFindings('browse', runs(0.4, 8, 1), runs(0.4, 8, 24), { seed: 'a' })).toEqual(
      [],
    );
  });

  it('leaves out shapes another finding reports, runs without per-execution times, and per-flow runs', () => {
    expect(
      slowQueryFindings('browse', runs(0.4, 8), runs(16, 8), {
        seed: 'abc',
        skip: new Set([`open shop\u0000${KEY}`]),
      }),
    ).toEqual([]);
    // Saved before M21: no execMs.
    const old = runs(16, 8).map((r) => ({
      ...r,
      queries: {
        steps: (r.queries?.steps ?? []).map((st) => ({
          ...st,
          queries: st.queries.map((q): QueryCount => ({ sql: q.sql, count: q.count, ms: q.ms })),
        })),
      },
    }));
    expect(slowQueryFindings('browse', runs(0.4, 8), old, { seed: 'abc' })).toEqual([]);
    const perFlow = runs(16, 8).map((r) => ({
      ...r,
      queries: { ...(r.queries ?? { steps: [] }), perFlow: true as const },
    }));
    expect(slowQueryFindings('browse', runs(0.4, 8), perFlow, { seed: 'abc' })).toEqual([]);
  });

  it('writes times per execution readably', () => {
    expect(eachText(0.043)).toBe('0.04 ms');
    expect(eachText(0.34)).toBe('0.3 ms');
    expect(eachText(16.4)).toBe('16 ms');
    expect(eachText(1250)).toBe('1,250 ms');
  });
});

describe('slow queries in analyzeComparison and causes (D3.3, D3.4)', () => {
  const samples = (side: 'base' | 'pr', each: number, n: number): SampleRun[] =>
    runs(each, n).map((metrics, pair) => ({ flow: 'browse', side, pair, sequence: pair, metrics }));

  it('reports a blocking slower query in full mode, none in quick mode', () => {
    const all = [...samples('base', 0.4, 8), ...samples('pr', 16, 8)];
    const full = analyzeComparison(all, { seed: 'abc', queryPlans: PLANS });
    expect(full.findings.filter((f) => f.type === 'slow-query')).toHaveLength(1);
    expect(full.outcome).toBe('regression');
    const quick = analyzeComparison(all, { seed: 'abc', queryPlans: PLANS, mode: 'quick' });
    expect(quick.findings.filter((f) => f.type === 'slow-query')).toEqual([]);
  });

  it('names the line that dropped the index, then the query’s own line', () => {
    const analysis = analyzeComparison([...samples('base', 0.4, 8), ...samples('pr', 16, 8)], {
      seed: 'abc',
      queryPlans: PLANS,
    });
    const migration = parseDiff(`diff --git a/drizzle/0001_drop.sql b/drizzle/0001_drop.sql
new file mode 100644
--- /dev/null
+++ b/drizzle/0001_drop.sql
@@ -0,0 +1,2 @@
+-- tidy up
+DROP INDEX IF EXISTS "reviews_product_id_idx";
`);
    const evidence = [
      {
        flow: 'browse',
        base: [],
        pr: [],
        queries: {
          base: [],
          pr: runs(16, 2).flatMap((m) => (m.queries === undefined ? [] : [m.queries])),
        },
      },
    ];
    const withCause = attachCauses(analysis, { diff: migration, appDir: '', evidence });
    expect(withCause.findings.find((f) => f.type === 'slow-query')?.cause).toEqual({
      file: 'drizzle/0001_drop.sql',
      line: 2,
      label: 'in-diff',
      how: 'index',
    });
    const catalog = parseDiff(`diff --git a/src/lib/catalog.ts b/src/lib/catalog.ts
--- a/src/lib/catalog.ts
+++ b/src/lib/catalog.ts
@@ -126,1 +126,1 @@
-  const rows = await db.select().from(reviews).where(inArray(reviews.productId, ids));
+  const rows = await db.select().from(reviews).where(sql\`product_id = any(\${ids})\`);
`);
    const fromStack = attachCauses(analysis, { diff: catalog, appDir: '', evidence });
    expect(fromStack.findings.find((f) => f.type === 'slow-query')?.cause).toMatchObject({
      file: 'src/lib/catalog.ts',
      line: 126,
      label: 'in-diff',
      how: 'stack',
    });
  });
});
