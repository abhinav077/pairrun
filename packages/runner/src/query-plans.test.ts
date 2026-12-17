import type pg from 'pg';
import { describe, expect, it } from 'vitest';

import type { PostgresAccess, SqlClient } from './database.js';
import { analyzeDatabase, explainShapes } from './query-plans.js';

const ACCESS: PostgresAccess = {
  host: '127.0.0.1',
  port: 5432,
  user: 'shop',
  password: 'secret',
  database: 'shop',
};

const PLAN = [
  {
    Plan: {
      'Node Type': 'Seq Scan',
      'Relation Name': 'reviews',
      'Total Cost': 1800,
      Filter: '(product_id = $1)',
    },
  },
];

/** A fake pg client: records what it's sent, answers from `answer`. */
function fakeServer(
  answer: (sql: string) => Record<string, unknown>[] | Error,
  options: { readonly refuse?: boolean } = {},
): {
  readonly sent: string[];
  readonly configs: pg.ClientConfig[];
  readonly ended: () => number;
  readonly createClient: (config: pg.ClientConfig) => SqlClient;
} {
  const sent: string[] = [];
  const configs: pg.ClientConfig[] = [];
  let ended = 0;
  return {
    sent,
    configs,
    ended: () => ended,
    createClient: (config) => {
      configs.push(config);
      return {
        connect: () =>
          options.refuse === true ? Promise.reject(new Error('refused')) : Promise.resolve(),
        query: (text: string) => {
          sent.push(text);
          const rows = answer(text);
          return rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ rows });
        },
        end: () => {
          ended++;
          return Promise.resolve();
        },
        on: () => undefined,
      };
    },
  };
}

describe('analyzeDatabase (D3.4b)', () => {
  it("runs ANALYZE in the app's own database as pairrun, then disconnects", async () => {
    const server = fakeServer(() => []);
    expect(await analyzeDatabase(ACCESS, { createClient: server.createClient })).toBeUndefined();
    expect(server.configs[0]).toMatchObject({ database: 'shop', application_name: 'pairrun' });
    expect(server.sent).toEqual(["SET statement_timeout = '120s'", 'ANALYZE']);
    expect(server.ended()).toBe(1);
  });

  it('gives the reason when it fails, without throwing', async () => {
    const server = fakeServer((sql) => (sql === 'ANALYZE' ? new Error('permission denied') : []));
    expect(await analyzeDatabase(ACCESS, { createClient: server.createClient })).toBe(
      'permission denied',
    );
    expect(server.ended()).toBe(1);
  });
});

describe('explainShapes (D3.4)', () => {
  const samples = new Map([
    ['select * from reviews where product_id = ?', 'select * from reviews where product_id = $1'],
    ['select * from users where email = ?', "select * from users where email = 'a@b.c'"],
    ['create index i on t (a)', 'create index i on t (a)'],
    ['select broken', 'select broken'],
  ]);
  const sample = (shape: string): string | undefined => samples.get(shape);

  it('explains each shape from its latest text, generic plans on Postgres 16+, keeps summaries only', async () => {
    const server = fakeServer((sql) => {
      if (sql === 'SHOW server_version_num') return [{ server_version_num: '170004' }];
      if (sql.includes('broken')) return new Error('syntax error at or near "broken"');
      if (sql.startsWith('EXPLAIN')) return [{ 'QUERY PLAN': PLAN }];
      return [];
    });
    const result = await explainShapes(ACCESS, [...samples.keys(), 'never seen'], sample, {
      createClient: server.createClient,
    });
    expect(server.sent).toEqual([
      'SHOW server_version_num',
      "SET statement_timeout = '5s'",
      'EXPLAIN (FORMAT JSON, GENERIC_PLAN) select * from reviews where product_id = $1',
      "EXPLAIN (FORMAT JSON) select * from users where email = 'a@b.c'",
      'EXPLAIN (FORMAT JSON) select broken',
    ]);
    expect(Object.keys(result.plans)).toEqual([
      '\u0000select * from reviews where product_id = ?',
      '\u0000select * from users where email = ?',
    ]);
    expect(result.plans['\u0000select * from reviews where product_id = ?']).toEqual({
      scans: [{ relation: 'reviews', access: 'full' }],
      cost: 1800,
    });
    expect(result.notes).toEqual(["Postgres couldn't explain 1 query shape"]);
    // Neither the values nor the texts are kept anywhere.
    expect(JSON.stringify(result)).not.toContain('a@b.c');
    expect(server.ended()).toBe(1);
  });

  it('skips shapes with parameters on Postgres 15, with a note', async () => {
    const server = fakeServer((sql) => {
      if (sql === 'SHOW server_version_num') return [{ server_version_num: '150008' }];
      return [{ 'QUERY PLAN': PLAN }];
    });
    const result = await explainShapes(
      ACCESS,
      ['select * from reviews where product_id = ?'],
      sample,
      { createClient: server.createClient },
    );
    expect(result).toEqual({
      plans: {},
      notes: [
        '1 query shape has parameters, and planning it without values needs Postgres 16 or newer',
      ],
    });
  });

  it("notes a connection that fails, and doesn't connect for no shapes", async () => {
    const refused = fakeServer(() => [], { refuse: true });
    expect(
      await explainShapes(ACCESS, ['select ?'], () => 'select 1', {
        createClient: refused.createClient,
      }),
    ).toEqual({ plans: {}, notes: ["couldn't connect to read query plans: refused"] });
    const unused = fakeServer(() => []);
    await explainShapes(ACCESS, [], sample, { createClient: unused.createClient });
    expect(unused.configs).toEqual([]);
  });
});
