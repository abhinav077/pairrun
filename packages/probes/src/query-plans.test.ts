import { describe, expect, it } from 'vitest';

import {
  comparePlans,
  explainStatement,
  hasParameters,
  planCandidates,
  planKey,
  planSummary,
  type PlanSummary,
} from './query-plans.js';

describe('explainStatement', () => {
  it('explains a plain query as it is, and one with parameters as a generic plan', () => {
    expect(explainStatement('select * from t where id = 4;', { genericPlans: true })).toEqual({
      sql: 'EXPLAIN (FORMAT JSON) select * from t where id = 4',
    });
    expect(explainStatement('select * from t where id = $1', { genericPlans: true })).toEqual({
      sql: 'EXPLAIN (FORMAT JSON, GENERIC_PLAN) select * from t where id = $1',
    });
    expect(explainStatement('select * from t where id = $1', { genericPlans: false })).toEqual({
      skip: 'needs-postgres-16',
    });
  });

  it('reads the first word after comments, and explains only queries', () => {
    const tagged = "/*pairrun_source='a'*/ -- note\n (select 1)";
    expect(explainStatement(tagged, { genericPlans: true })).toEqual({
      sql: `EXPLAIN (FORMAT JSON) ${tagged}`,
    });
    for (const text of [
      'with a as (select 1) select * from a',
      'update t set a = 1',
      'delete from t',
      'insert into t values (1)',
    ]) {
      expect(explainStatement(text, { genericPlans: true })).toHaveProperty('sql');
    }
    for (const text of ['create index i on t (a)', 'drop table t', 'vacuum', 'begin', '/* open']) {
      expect(explainStatement(text, { genericPlans: true })).toEqual({ skip: 'not-a-query' });
    }
  });
});

describe('hasParameters', () => {
  it('finds $n outside quotes, comments, names and dollar quotes', () => {
    expect(hasParameters('select $1')).toBe(true);
    expect(hasParameters('select * from t where a in ($1,$2)')).toBe(true);
    expect(hasParameters("select '$1'")).toBe(false);
    expect(hasParameters('select "a$1" from t')).toBe(false);
    expect(hasParameters('select a$1 from t')).toBe(false);
    expect(hasParameters('select 1 -- $1')).toBe(false);
    expect(hasParameters('select /* $1 */ 1')).toBe(false);
    expect(hasParameters('select $$ $1 $$')).toBe(false);
    expect(hasParameters('select $x$ $1 $x$, $2')).toBe(true);
  });
});

const plan = (root: unknown): unknown => [{ Plan: root }];

describe('planSummary', () => {
  it('keeps each table and how it is read, nothing else', () => {
    const summary = planSummary(
      plan({
        'Node Type': 'Nested Loop',
        'Total Cost': 120.5,
        Filter: "(email = 'a@b.c')",
        Plans: [
          { 'Node Type': 'Seq Scan', 'Relation Name': 'reviews', Schema: 'public', Filter: 'x' },
          {
            'Node Type': 'Index Scan',
            'Relation Name': 'products',
            'Index Name': 'products_pkey',
            'Index Cond': '(id = 4)',
          },
          {
            'Node Type': 'Index Only Scan',
            'Relation Name': 'products',
            'Index Name': 'products_pkey',
          },
          { 'Node Type': 'Seq Scan', 'Relation Name': 'events', Schema: 'audit' },
        ],
      }),
    );
    expect(summary).toEqual({
      scans: [
        { relation: 'audit.events', access: 'full' },
        { relation: 'products', access: 'index', index: 'products_pkey' },
        { relation: 'reviews', access: 'full' },
      ],
      cost: 120.5,
    });
    expect(JSON.stringify(summary)).not.toContain('a@b.c');
  });

  it('names the indexes under a bitmap scan, through BitmapAnd and BitmapOr', () => {
    expect(
      planSummary(
        JSON.stringify(
          plan({
            'Node Type': 'Bitmap Heap Scan',
            'Relation Name': 'reviews',
            Plans: [
              {
                'Node Type': 'BitmapOr',
                Plans: [
                  { 'Node Type': 'Bitmap Index Scan', 'Index Name': 'reviews_product_id_idx' },
                  { 'Node Type': 'Bitmap Index Scan', 'Index Name': 'reviews_author_idx' },
                ],
              },
            ],
          }),
        ),
      ),
    ).toEqual({
      scans: [
        { relation: 'reviews', access: 'index', index: 'reviews_author_idx' },
        { relation: 'reviews', access: 'index', index: 'reviews_product_id_idx' },
      ],
    });
  });

  it('gives undefined for anything that is not a plan', () => {
    expect(planSummary('not json')).toBeUndefined();
    expect(planSummary([{}])).toBeUndefined();
    expect(planSummary(undefined)).toBeUndefined();
  });
});

describe('comparePlans', () => {
  const index = (relation: string, name: string): PlanSummary['scans'][number] => ({
    relation,
    access: 'index',
    index: name,
  });
  it('finds a table that the PR reads in full where base used an index', () => {
    expect(
      comparePlans(
        { scans: [index('products', 'products_pkey'), index('reviews', 'reviews_product_id_idx')] },
        { scans: [index('products', 'products_pkey'), { relation: 'reviews', access: 'full' }] },
      ),
    ).toEqual({
      newFullScans: [{ relation: 'reviews', was: 'index `reviews_product_id_idx`' }],
      other: [],
    });
  });

  it('calls every other difference a plan change, and the same plan none', () => {
    expect(
      comparePlans(
        { scans: [index('a', 'a_x'), { relation: 'b', access: 'full' }, index('c', 'c_pkey')] },
        { scans: [index('a', 'a_y'), { relation: 'b', access: 'full' }, index('d', 'd_pkey')] },
      ),
    ).toEqual({
      newFullScans: [],
      other: [
        'index `a_x` → index `a_y` on `a`',
        '`c` no longer read (was index `c_pkey`)',
        "`d` read by index `d_pkey` (base didn't read it)",
      ],
    });
    const same = { scans: [index('a', 'a_x')] };
    expect(comparePlans(same, same)).toEqual({ newFullScans: [], other: [] });
    // Already a full scan on base: not new.
    expect(
      comparePlans(
        { scans: [{ relation: 'b', access: 'full' }] },
        { scans: [{ relation: 'b', access: 'full' }, index('b', 'b_pkey')] },
      ).newFullScans,
    ).toEqual([]);
  });

  it('keys shapes like the analysis', () => {
    expect(planKey('select ?')).toBe('\u0000select ?');
    expect(planKey('select ?', 'mysql')).toBe('mysql\u0000select ?');
  });
});

describe('planCandidates', () => {
  const run = (step: string, sql: string, count: number, execMs: number, system?: string) => ({
    steps: [
      {
        step,
        queries: [{ sql, count, ms: execMs, execMs, ...(system === undefined ? {} : { system }) }],
        ms: execMs,
      },
    ],
  });
  it('picks shapes that got 1.5× slower per execution and cost 1 ms more, most extra first', () => {
    const flows = [
      {
        base: [run('a', 'slow', 2, 1), run('a', 'slow', 2, 1.2), undefined],
        pr: [run('a', 'slow', 2, 20), run('a', 'slow', 2, 22)],
      },
      {
        // 2× slower per execution but under 1 ms more; 20% slower; only in the PR; from spans.
        base: [run('b', 'tiny', 1, 0.1), run('b', 'mild', 1, 10), run('b', 'span', 1, 1, 'mysql')],
        pr: [
          run('b', 'tiny', 1, 0.2),
          run('b', 'mild', 1, 12),
          run('b', 'new', 1, 50),
          run('b', 'span', 1, 30, 'mysql'),
        ],
      },
      { base: [run('c', 'more', 1, 1)], pr: [run('c', 'more', 1, 3)] },
    ];
    expect(planCandidates(flows)).toEqual(['slow', 'more']);
    expect(planCandidates(flows, 1)).toEqual(['slow']);
  });

  it('compares time per execution, not more executions', () => {
    expect(
      planCandidates([{ base: [run('a', 'loop', 1, 1)], pr: [run('a', 'loop', 10, 10)] }]),
    ).toEqual([]);
  });
});
