import { describe, expect, it } from 'vitest';

import {
  LOG_LINE_PREFIX,
  markerSql,
  PAIRRUN_APPLICATION,
  parsePostgresLog,
  POSTGRES_LOG_FLAGS,
  runQueries,
  type LogStatement,
  type QueryMark,
} from './index.js';

/**
 * A real Postgres 17 log, captured with POSTGRES_LOG_FLAGS: pairrun's two markers around what
 * an app (`application_name=shop app`) did. `\t` starts each further line of a query written
 * over several lines.
 */
const SAMPLE = [
  'PostgreSQL Database directory appears to contain a database; Skipping initialization',
  '',
  "1796746240.719 [61] 2483375831401007333 pairrun LOG:  duration: 0.183 ms  statement: SELECT 'pairrun:mark:abc123:0'",
  '1796746240.734 [62] -2944001949307956397 shop app LOG:  duration: 4.852 ms  statement: CREATE TABLE IF NOT EXISTS reviews (id serial primary key, product_id int, rating int, body text)',
  "1796746240.735 [62] 5632917820884685879 shop app LOG:  duration: 0.692 ms  statement: INSERT INTO reviews (product_id, rating, body) VALUES (1, 5, 'it''s great'), (2, 3, 'ok')",
  '1796746240.736 [62] -2346924650476044007 shop app LOG:  duration: 0.518 ms  statement: SELECT avg(rating), count(*)',
  '\t  FROM reviews',
  "\t  WHERE product_id = 1 AND body <> 'secret value'",
  '1796746240.737 [62] -5725148210770811650 shop app LOG:  duration: 0.057 ms  parse <unnamed>: select avg("rating"), count(*) from "reviews" where "reviews"."product_id" = $1',
  '1796746240.737 [62] -5725148210770811650 shop app LOG:  duration: 0.042 ms  bind <unnamed>: select avg("rating"), count(*) from "reviews" where "reviews"."product_id" = $1',
  '1796746240.737 [62] -5725148210770811650 shop app LOG:  duration: 0.008 ms  execute <unnamed>: select avg("rating"), count(*) from "reviews" where "reviews"."product_id" = $1',
  '1796746240.738 [62] -2025712881023834738 shop app LOG:  duration: 0.040 ms  parse <unnamed>: select * from reviews where product_id in ($1, $2, $3)',
  '1796746240.738 [62] -2025712881023834738 shop app LOG:  duration: 0.107 ms  bind <unnamed>: select * from reviews where product_id in ($1, $2, $3)',
  '1796746240.738 [62] -2025712881023834738 shop app LOG:  duration: 0.006 ms  execute <unnamed>: select * from reviews where product_id in ($1, $2, $3)',
  '1796746240.738 [62] 354033335639048201 shop app LOG:  duration: 0.040 ms  parse by-product: select * from reviews where product_id = $1',
  '1796746240.738 [62] 354033335639048201 shop app LOG:  duration: 0.019 ms  bind by-product: select * from reviews where product_id = $1',
  '1796746240.738 [62] 354033335639048201 shop app LOG:  duration: 0.004 ms  execute by-product: select * from reviews where product_id = $1',
  '1796746240.738 [62] 354033335639048201 shop app LOG:  duration: 0.037 ms  bind by-product: select * from reviews where product_id = $1',
  '1796746240.738 [62] 354033335639048201 shop app LOG:  duration: 0.004 ms  execute by-product: select * from reviews where product_id = $1',
  '1796746240.739 [62] 11701968915743190 shop app LOG:  duration: 0.008 ms  statement: BEGIN',
  '1796746240.739 [62] -2552681984388178049 shop app LOG:  duration: 0.017 ms  statement: SET LOCAL statement_timeout = 5000',
  '1796746240.739 [62] 1565128195940494702 shop app LOG:  duration: 0.025 ms  parse <unnamed>: update reviews set rating = $1 where id = $2',
  '1796746240.739 [62] 1565128195940494702 shop app LOG:  duration: 0.061 ms  bind <unnamed>: update reviews set rating = $1 where id = $2',
  '1796746240.739 [62] 1565128195940494702 shop app LOG:  duration: 0.092 ms  execute <unnamed>: update reviews set rating = $1 where id = $2',
  '1796746240.739 [62] -2835399305386018931 shop app LOG:  duration: 0.304 ms  statement: COMMIT',
  '1796746240.740 [62] 0 shop app ERROR:  column "nope" does not exist at character 8',
  '1796746240.740 [62] 0 shop app STATEMENT:  select nope from reviews',
  "1796746240.745 [63] 2800308901962295548 shop app LOG:  duration: 0.192 ms  statement: select 1 /*route='%2Fproducts%2F%3Aslug',controller='products'*/",
  "1796746240.746 [61] 2483375831401007333 pairrun LOG:  duration: 0.043 ms  statement: SELECT 'pairrun:mark:abc123:1'",
  '',
].join('\n');

describe('the flags and the marker', () => {
  it('passes the line prefix the parser reads, as one argument', () => {
    expect(LOG_LINE_PREFIX).toBe('%n [%p] %Q %a ');
    expect(POSTGRES_LOG_FLAGS).toEqual([
      '-c',
      'log_min_duration_statement=0',
      '-c',
      'compute_query_id=on',
      '-c',
      'log_line_prefix=%n [%p] %Q %a ',
      '-c',
      'log_parameter_max_length=0',
      '-c',
      'log_statement=none',
      '-c',
      'log_duration=off',
      '-c',
      'logging_collector=off',
      '-c',
      'log_destination=stderr',
      '-c',
      'lc_messages=C',
    ]);
  });

  it('writes a marker statement', () => {
    expect(markerSql('abc123', 0)).toBe("SELECT 'pairrun:mark:abc123:0'");
    expect(markerSql('ff00', 12)).toBe("SELECT 'pairrun:mark:ff00:12'");
    expect(PAIRRUN_APPLICATION).toBe('pairrun');
  });
});

describe('parsePostgresLog', () => {
  it('reads every statement line of a real log, in order', () => {
    const statements = parsePostgresLog(SAMPLE);
    expect(statements).toHaveLength(23);
    expect(statements[0]).toEqual({
      time: 1796746240719,
      pid: 61,
      queryId: '2483375831401007333',
      application: 'pairrun',
      phase: 'statement',
      durationMs: 0.183,
      sql: "SELECT 'pairrun:mark:abc123:0'",
    });
    expect(statements.map((s) => s.phase).slice(3, 10)).toEqual([
      'statement',
      'parse',
      'bind',
      'execute',
      'parse',
      'bind',
      'execute',
    ]);
    expect(statements[1]).toMatchObject({
      pid: 62,
      queryId: '-2944001949307956397',
      application: 'shop app',
      durationMs: 4.852,
    });
    expect(statements[12]).toMatchObject({
      phase: 'execute',
      durationMs: 0.004,
      sql: 'select * from reviews where product_id = $1',
    });
    expect(statements.at(-1)?.sql).toBe(markerSql('abc123', 1));
  });

  it('joins the lines of a query written over several lines', () => {
    expect(parsePostgresLog(SAMPLE)[3]?.sql).toBe(
      "SELECT avg(rating), count(*)\n  FROM reviews\n  WHERE product_id = 1 AND body <> 'secret value'",
    );
  });

  it('skips errors and their statements, and lines without the prefix', () => {
    const sqls = parsePostgresLog(SAMPLE).map((s) => s.sql);
    expect(sqls).not.toContain('select nope from reviews');
    expect(sqls.some((sql) => sql.includes('nope') || sql.includes('PostgreSQL'))).toBe(false);
  });

  it('does not glue the further lines of a skipped entry to the statement before it', () => {
    const log = [
      '1.000 [7] 1 app LOG:  duration: 1.000 ms  statement: select 1',
      '1.001 [7] 0 app ERROR:  syntax error at or near "frm" at character 10',
      '1.001 [7] 0 app STATEMENT:  select a',
      '\tfrm t',
      '1.002 [7] 0 app LOG:  duration: 2.500 ms',
      '\tnot a statement either',
      'docker: some error',
      '\tindented chatter',
      '1.003 [7] 2 app LOG:  duration: 3.000 ms  statement: select 2',
      '\t+ 2',
    ].join('\n');
    expect(parsePostgresLog(log).map((s) => s.sql)).toEqual(['select 1', 'select 2\n+ 2']);
  });

  it('copes with Windows line endings, an empty or spaced application name, and odd names', () => {
    const log = [
      '2.500 [8] 5  LOG:  duration: 0.100 ms  statement: select 1',
      '2.501 [8] 5 my little app LOG:  duration: 0.200 ms  statement: select',
      '\t2',
      '2.502 [8] 5 app LOG:  duration: 0.300 ms  parse S_1: select $1',
      '2.502 [8] 5 app LOG:  duration: 0.400 ms  bind S_1/C_2: select $1',
      '2.502 [8] 5 app LOG:  duration: 0.500 ms  execute S_1/C_2: select $1',
      '2.503 [8] 5 app LOG:  duration: 0.600 ms  execute fetch from S_1/C_2: select $1',
      "2.504 [8] 5 LOG app LOG:  duration: 0.700 ms  statement: select ' ERROR:  x'",
      '',
    ].join('\r\n');
    expect(parsePostgresLog(log)).toEqual([
      { ...at(2500, 8, ''), queryId: '5', durationMs: 0.1, sql: 'select 1' },
      { ...at(2501, 8, 'my little app'), queryId: '5', durationMs: 0.2, sql: 'select\n2' },
      { ...at(2502, 8), queryId: '5', phase: 'parse', durationMs: 0.3, sql: 'select $1' },
      { ...at(2502, 8), queryId: '5', phase: 'bind', durationMs: 0.4, sql: 'select $1' },
      { ...at(2502, 8), queryId: '5', phase: 'execute', durationMs: 0.5, sql: 'select $1' },
      // A further batch of rows of the query above: marked, so it isn't counted as a query.
      {
        ...at(2503, 8),
        queryId: '5',
        phase: 'execute',
        durationMs: 0.6,
        sql: 'select $1',
        fetch: true,
      },
      { ...at(2504, 8, 'LOG app'), queryId: '5', durationMs: 0.7, sql: "select ' ERROR:  x'" },
    ]);
  });

  it('reads a statement whose name has colons or a space', () => {
    const line = (message: string): string =>
      `1.000 [7] 0 app LOG:  duration: 0.100 ms  ${message}`;
    const read = (message: string): unknown =>
      parsePostgresLog(line(message)).map((s) => [s.phase, s.sql, s.fetch]);
    expect(read('execute user:by-id: select 1')).toEqual([['execute', 'select 1', undefined]]);
    expect(read('parse a:b:c: select $1')).toEqual([['parse', 'select $1', undefined]]);
    expect(read('execute fetch from a:b/C_1: select 1')).toEqual([['execute', 'select 1', true]]);
    // The name ends at the first `: ` that leaves a name: colons in the query are the query's.
    expect(read("execute <unnamed>: select a::int, 'x: y'")).toEqual([
      ['execute', "select a::int, 'x: y'", undefined],
    ]);
    expect(read("execute s1/C_1: select 'k: v'")).toEqual([
      ['execute', "select 'k: v'", undefined],
    ]);
    expect(read("statement: select 'x: y'")).toEqual([['statement', "select 'x: y'", undefined]]);
    expect(read('execute my stmt: select 1')).toEqual([['execute', 'select 1', undefined]]);
  });

  it('reads a query whose text holds a lone carriage return or a Unicode line separator', () => {
    const line = (sql: string): string =>
      `1.000 [7] 0 app LOG:  duration: 0.100 ms  statement: ${sql}`;
    for (const sql of ['select 1\rfrom t', "select 'a\u2028b'", "select 'a\u2029b'"]) {
      expect(
        parsePostgresLog(`${line(sql)}\n${line('select 2')}`).map((s) => s.sql),
        JSON.stringify(sql),
      ).toEqual([sql, 'select 2']);
    }
    // In the application's name too.
    expect(
      parsePostgresLog('1.000 [7] 0 my\u2028app LOG:  duration: 0.100 ms  statement: select 1'),
    ).toHaveLength(1);
  });

  it('reads a last line that was cut short as far as it goes', () => {
    expect(parsePostgresLog('')).toEqual([]);
    expect(parsePostgresLog('1.000 [7] 1 app LOG:  dura')).toEqual([]);
    expect(
      parsePostgresLog(
        '1.000 [7] 1 app LOG:  duration: 1.000 ms  statement: select 1\n1.001 [7] 1 app LOG:  duration: 2.000 ms  statement: select * fr',
      ).map((s) => s.sql),
    ).toEqual(['select 1', 'select * fr']);
  });
});

const RUN = 'abc123';

/** The parts of a log statement the tests rarely care about. */
function at(
  time: number,
  pid: number,
  application = 'app',
): Omit<LogStatement, 'durationMs' | 'sql'> {
  return { time, pid, queryId: '0', application, phase: 'statement' };
}

/** An app query that ended at `end` (so it started at `end - durationMs`). */
function query(end: number, durationMs: number, sql: string, pid = 20): LogStatement {
  return { ...at(end, pid), durationMs, sql };
}

/** pairrun's marker `index`, logged at `time`. */
function marker(time: number, index: number, run = RUN): LogStatement {
  return { ...at(time, 10, PAIRRUN_APPLICATION), durationMs: 0.05, sql: markerSql(run, index) };
}

/** Marks for these steps, plus the closing one. Their clock readings are unused unless given. */
function marksFor(...steps: string[]): QueryMark[] {
  return [...steps, ''].map((step, index) => ({ index, step, sentAt: 0 }));
}

describe('runQueries', () => {
  it('keeps the most common stack of a shape, the others, and every package on its stacks (F1c)', () => {
    const tag = (frames: string, packages: string): string =>
      `/*pairrun_source='${encodeURIComponent(frames)}',pairrun_packages='${encodeURIComponent(packages)}'*/ `;
    const loop = tag('src/lib/catalog.ts:12\nsrc/app/page.tsx:30', 'drizzle-orm,pg');
    const other = tag('src/lib/other.ts:5', 'pg,pg-pool');
    const result = runQueries(
      [
        marker(1000, 0),
        query(1001, 0.1, `${loop}select * from reviews where product_id = 1`),
        query(1002, 0.1, `${other}select * from reviews where product_id = 2`),
        query(1003, 0.1, `${loop}select * from reviews where product_id = 3`),
        query(1004, 0.1, 'select 1'),
        marker(1010, 1),
      ],
      { run: RUN, marks: marksFor('load') },
    );
    const queries = result?.steps[0]?.queries ?? [];
    const reviews = queries.find((q) => q.sql.includes('reviews'));
    expect(reviews?.count).toBe(3);
    expect(reviews?.stack).toEqual([
      { file: 'src/lib/catalog.ts', line: 12 },
      { file: 'src/app/page.tsx', line: 30 },
    ]);
    expect(reviews?.otherStacks).toEqual([[{ file: 'src/lib/other.ts', line: 5 }]]);
    expect(reviews?.packages).toEqual(['drizzle-orm', 'pg', 'pg-pool']);
    const plain = queries.find((q) => q.sql === 'select ?');
    expect(plain?.stack).toBeUndefined();
    expect(plain?.packages).toBeUndefined();
  });

  it('files the queries of a real log under the one step, grouped by shape', () => {
    const result = runQueries(parsePostgresLog(SAMPLE), { run: RUN, marks: marksFor('load') });
    expect(result?.perFlow).toBeUndefined();
    expect(result?.steps).toHaveLength(1);
    const [step] = result?.steps ?? [];
    expect(step?.step).toBe('load');
    expect(step?.queries.map((q) => [q.sql, q.count])).toEqual([
      [
        'create table if not exists reviews (id serial primary key, product_id int, rating int, body text)',
        1,
      ],
      ['insert into reviews (product_id, rating, body) values (…)', 1],
      ['select * from reviews where product_id = ?', 2],
      ['select * from reviews where product_id in (…)', 1],
      ['select ?', 1],
      ['select avg("rating"), count(*) from "reviews" where "reviews"."product_id" = ?', 1],
      ['select avg(rating), count(*) from reviews where product_id = ? and body <> ?', 1],
      ['update reviews set rating = ? where id = ?', 1],
    ]);
    const bySql = new Map(step?.queries.map((q) => [q.sql, q]));
    // An execute line's time includes its parse and bind lines.
    expect(bySql.get('select * from reviews where product_id in (…)')?.ms).toBe(0.153);
    expect(bySql.get('update reviews set rating = ? where id = ?')?.ms).toBe(0.178);
    expect(
      bySql.get(
        'create table if not exists reviews (id serial primary key, product_id int, rating int, body text)',
      )?.ms,
    ).toBe(4.852);
    // Only the query with a sqlcommenter comment names a route.
    expect(bySql.get('select ?')?.route).toBe('/products/:slug');
    expect(step?.queries.filter((q) => q.route !== undefined)).toHaveLength(1);
  });

  it('never counts session statements or pairrun’s own connection', () => {
    const statements = [
      marker(1000, 0),
      query(1010, 1, 'BEGIN'),
      query(1011, 1, 'SET search_path TO app'),
      query(1012, 1, 'select 1'),
      { ...query(1013, 1, 'select 2'), application: PAIRRUN_APPLICATION },
      query(1014, 1, 'COMMIT;'),
      query(1015, 1, 'show server_version'),
      marker(1020, 1),
    ];
    expect(runQueries(statements, { run: RUN, marks: marksFor('a') })).toEqual({
      steps: [{ step: 'a', queries: [{ sql: 'select ?', count: 1, ms: 1, execMs: 1 }], ms: 1 }],
    });
  });

  it('keeps the latest text of each shape the app sent, for EXPLAIN (D3.4), and none of the session’s or pairrun’s', () => {
    const statements = [
      marker(1000, 0),
      query(1010, 1, 'BEGIN'),
      query(1011, 1, 'select * from t where id = 1'),
      query(1012, 1, 'select * from t where id = 2'),
      { ...query(1013, 1, 'select * from u'), application: PAIRRUN_APPLICATION },
      query(1014, 1, 'select * from v where id = $1'),
      marker(1020, 1),
    ];
    const samples = new Map<string, string>();
    runQueries(statements, { run: RUN, marks: marksFor('a'), samples });
    expect([...samples]).toEqual([
      ['select * from t where id = ?', 'select * from t where id = 2'],
      ['select * from v where id = ?', 'select * from v where id = $1'],
    ]);
  });

  it('adds parse and bind time to the next query on the same connection only', () => {
    const statements: LogStatement[] = [
      marker(1000, 0),
      { ...at(1010, 20), phase: 'parse', durationMs: 2, sql: 'select a from t' },
      { ...at(1010, 21), phase: 'parse', durationMs: 50, sql: 'select b from t' },
      { ...at(1011, 20), phase: 'bind', durationMs: 3, sql: 'select a from t' },
      { ...at(1012, 20), phase: 'execute', durationMs: 1, sql: 'select a from t' },
      // The same prepared statement again: only a bind this time.
      { ...at(1020, 20), phase: 'bind', durationMs: 0.5, sql: 'select a from t' },
      { ...at(1021, 20), phase: 'execute', durationMs: 1, sql: 'select a from t' },
      // A BEGIN sent the long way: its parse and bind time isn't the next query's.
      { ...at(1100, 20), phase: 'parse', durationMs: 7, sql: 'BEGIN' },
      { ...at(1100, 20), phase: 'execute', durationMs: 1, sql: 'BEGIN' },
      query(1200, 1, 'select c from t', 20),
      marker(1300, 1),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('a') });
    expect(result?.steps[0]?.queries).toEqual([
      // 2 + 3 + 1 = 6 ms from 1006 to 1012: charged to the next start (1019.5), at most 10 ms
      // past its end: 13.5. Then the last one: 1.5.
      { sql: 'select a from t', count: 2, ms: 15, execMs: 7.5 },
      { sql: 'select c from t', count: 1, ms: 1, execMs: 1 },
    ]);
  });

  it('does not add a parse that was left behind to a later query, nor move that query', () => {
    const marks: QueryMark[] = [
      { index: 0, step: 'one', sentAt: 0 },
      { index: 1, step: '', sentAt: 0 },
      { index: 2, step: 'two', sentAt: 0 },
      { index: 3, step: '', sentAt: 0 },
    ];
    const statements: LogStatement[] = [
      marker(1100, 0),
      // Prepared during step one, and only run in step two.
      { ...at(1150, 7), phase: 'parse', durationMs: 8, sql: 'select * from s where id = $1' },
      marker(1200, 1),
      marker(1300, 2),
      { ...at(1303, 7), phase: 'bind', durationMs: 0.05, sql: 'select * from s where id = $1' },
      { ...at(1303, 7), phase: 'execute', durationMs: 0.2, sql: 'select * from s where id = $1' },
      marker(1400, 3),
    ];
    // With the old parse added, the query would seem to start at 1294.75, before step two.
    expect(runQueries(statements, { run: RUN, marks })).toEqual({
      steps: [
        { step: 'one', queries: [], ms: 0 },
        {
          step: 'two',
          queries: [{ sql: 'select * from s where id = ?', count: 1, ms: 0.25, execMs: 0.25 }],
          ms: 0.25,
        },
      ],
    });
  });

  it('never adds parse or bind time to a query sent as plain text, or to another query', () => {
    const statements: LogStatement[] = [
      marker(1001, 0),
      // This one failed after its parse (Postgres logs no duration for a failure).
      { ...at(1002, 7), phase: 'parse', durationMs: 3, sql: 'select 1 from a' },
      query(1003, 0.2, 'select 1 from b', 7),
      // Parsed and bound, failed when run, then bound and run again: one bind per query.
      { ...at(1010, 7), phase: 'parse', durationMs: 2, sql: 'select 1 from c' },
      { ...at(1010, 7), phase: 'bind', durationMs: 3, sql: 'select 1 from c' },
      { ...at(1012, 7), phase: 'bind', durationMs: 0.5, sql: 'select 1 from c' },
      { ...at(1013, 7), phase: 'execute', durationMs: 1, sql: 'select 1 from c' },
      // Another query's parse, right before.
      { ...at(1030, 7), phase: 'parse', durationMs: 4, sql: 'select 1 from d' },
      { ...at(1031, 7), phase: 'execute', durationMs: 1, sql: 'select 1 from e' },
      marker(1050, 1),
    ];
    // With the 3 ms added, the first would seem to start before the run's first marker.
    expect(runQueries(statements, { run: RUN, marks: marksFor('one') })?.steps[0]?.queries).toEqual(
      [
        { sql: 'select ? from b', count: 1, ms: 0.2, execMs: 0.2 },
        { sql: 'select ? from c', count: 1, ms: 1.5, execMs: 1.5 },
        { sql: 'select ? from e', count: 1, ms: 1, execMs: 1 },
      ],
    );
  });

  it('adds the further batches of a query to its time, in its step, without counting them', () => {
    const select = 'select * from products';
    const fetch = (end: number, pid: number): LogStatement => ({
      ...at(end, pid),
      phase: 'execute',
      durationMs: 1,
      sql: select,
      fetch: true,
    });
    const statements: LogStatement[] = [
      // A batch of a query that started before the run: not the run's.
      { ...at(990, 4), phase: 'execute', durationMs: 1, sql: select },
      marker(1000, 0),
      fetch(1005, 4),
      { ...at(1010, 2), phase: 'parse', durationMs: 0.1, sql: select },
      { ...at(1010, 2), phase: 'bind', durationMs: 0.1, sql: select },
      { ...at(1010, 2), phase: 'execute', durationMs: 2, sql: select },
      fetch(1020, 2),
      fetch(1040, 2),
      // A batch on a connection that never ran the query: nothing to add it to.
      fetch(1041, 3),
      marker(1100, 1),
      // Read during the next step, but it is still the first step's query.
      fetch(1110, 2),
      marker(1200, 2),
    ];
    expect(runQueries(statements, { run: RUN, marks: marksFor('list', 'next') })).toEqual({
      steps: [
        // 2.2, then for each batch the wait before it (9, 10 and at most 10 ms) and its 1 ms.
        { step: 'list', queries: [{ sql: select, count: 1, ms: 34.2, execMs: 5.2 }], ms: 34.2 },
        { step: 'next', queries: [], ms: 0 },
      ],
    });
  });

  it('returns nothing when the first or the last marker is not in the log', () => {
    const marks = marksFor('a', 'b');
    const all = [marker(1000, 0), query(1010, 1, 'select 1'), marker(1020, 1), marker(1040, 2)];
    expect(runQueries(all, { run: RUN, marks })).toBeDefined();
    expect(runQueries(all.slice(1), { run: RUN, marks })).toBeUndefined();
    expect(runQueries(all.slice(0, 3), { run: RUN, marks })).toBeUndefined();
    expect(runQueries([], { run: RUN, marks })).toBeUndefined();
    expect(runQueries(all, { run: RUN, marks: [] })).toBeUndefined();
    // Another run's markers are not this run's.
    expect(runQueries(all, { run: 'ffff', marks })).toBeUndefined();
    // A marker's text run by the app itself isn't a marker.
    const forged = [{ ...marker(1000, 0), application: 'app' }, ...all.slice(1)];
    expect(runQueries(forged, { run: RUN, marks })).toBeUndefined();
  });

  it('reports the whole flow when a marker in the middle is missing', () => {
    const statements = [
      query(990, 1, 'select before'),
      marker(1000, 0),
      query(1010, 1, 'select a'),
      // marker 1 never reached the log
      query(1030, 1, 'select b'),
      marker(1040, 2),
      query(1050, 1, 'select c'),
      marker(1060, 3),
      query(1070, 1, 'select after'),
    ];
    expect(runQueries(statements, { run: RUN, marks: marksFor('one', 'two', 'three') })).toEqual({
      steps: [
        {
          step: '',
          queries: [
            { sql: 'select a', count: 1, ms: 1, execMs: 1 },
            { sql: 'select b', count: 1, ms: 1, execMs: 1 },
            { sql: 'select c', count: 1, ms: 1, execMs: 1 },
          ],
          // Each waits for the next one's start, at most 10 ms past its own end: 11 + 11 + 1.
          ms: 23,
        },
      ],
      perFlow: true,
    });
  });

  it('drops what ran before the first marker and after the last', () => {
    const statements = [
      query(990, 1, 'select before'),
      marker(1000, 0),
      query(1010, 1, 'select during'),
      marker(1020, 1),
      query(1030, 1, 'select after'),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('a') });
    expect(result?.steps.flatMap((s) => s.queries.map((q) => q.sql))).toEqual(['select during']);
  });

  it('keeps a long query that was running when a marker was written in the earlier step', () => {
    const statements = [
      marker(1000, 0),
      // Started at 1005, still running when marker 1 was written, logged after it.
      marker(1050, 1),
      query(1060, 2, 'select quick', 21),
      query(1100, 95, 'select slow', 20),
      marker(1200, 2),
      // Started at 1150, before the last marker: still the second step's.
      query(1250, 100, 'select late', 20),
      // Started after it: not the run's.
      query(1260, 5, 'select next_run', 21),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('first', 'second') });
    expect(result?.steps.map((s) => [s.step, s.queries.map((q) => q.sql)])).toEqual([
      ['first', ['select slow']],
      ['second', ['select late', 'select quick']],
    ]);
  });

  it('files a query that started in the same millisecond as its marker under that marker', () => {
    const statements = [
      marker(1000, 0),
      marker(1050, 1),
      // Logged at 1050 like the marker, 0.4 ms long: by the clock alone it started before it.
      query(1050, 0.4, 'select 1'),
      marker(1100, 2),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('first', 'second') });
    expect(result?.steps.map((s) => [s.step, s.queries.length])).toEqual([
      ['first', 0],
      ['second', 1],
    ]);
  });

  it('merges stretches with the same step name and lists steps without queries', () => {
    const marks: QueryMark[] = [
      { index: 0, step: '', sentAt: 0 },
      { index: 1, step: 'add to cart', sentAt: 0 },
      { index: 2, step: '', sentAt: 0 },
      { index: 3, step: 'empty step', sentAt: 0 },
      { index: 4, step: 'add to cart', sentAt: 0 },
      { index: 5, step: '', sentAt: 0 },
    ];
    const statements = [
      marker(1000, 0),
      marker(1100, 1),
      query(1110, 1, 'select 1 from cart'),
      marker(1200, 2),
      marker(1300, 3),
      marker(1400, 4),
      query(1410, 2, 'select 2 from cart'),
      query(1420, 1, 'select * from stock'),
      marker(1500, 5),
    ];
    // Given out of order on purpose: the index decides.
    const result = runQueries(statements, { run: RUN, marks: [...marks].reverse() });
    expect(result).toEqual({
      steps: [
        {
          step: 'add to cart',
          queries: [
            { sql: 'select * from stock', count: 1, ms: 1, execMs: 1 },
            // 1109→1110, then the gap to the next is cut at 10 ms past its end: 11; plus 2.
            { sql: 'select ? from cart', count: 2, ms: 13, execMs: 3 },
          ],
          // 11, then 1408→1419 (the next start): 11, then 1.
          ms: 23,
        },
        { step: 'empty step', queries: [], ms: 0 },
      ],
    });
  });

  it('keeps the outside-steps entry when something ran there, or when it is the only one', () => {
    const outside = [marker(1000, 0), query(1010, 1, 'select 1'), marker(1100, 1), marker(1200, 2)];
    const marks: QueryMark[] = [
      { index: 0, step: '', sentAt: 0 },
      { index: 1, step: 'load', sentAt: 0 },
      { index: 2, step: '', sentAt: 0 },
    ];
    expect(runQueries(outside, { run: RUN, marks })?.steps.map((s) => s.step)).toEqual([
      '',
      'load',
    ]);
    const nothing = [marker(1000, 0), marker(1100, 1)];
    expect(runQueries(nothing, { run: RUN, marks: marks.slice(0, 2) })).toEqual({
      steps: [{ step: '', queries: [], ms: 0 }],
    });
  });

  it('measures "took" from each start to the next start, at most 10 ms past its own end', () => {
    const statements = [
      marker(1000, 0),
      query(1010, 5, 'select * from a where id = 1'), // 1005 → 1010
      query(1012, 1, 'select * from a where id = 2'), // 1011 → 1012
      query(1030, 4, 'select * from b'), // 1026 → 1030
      query(1050, 2, 'select * from a where id = 3'), // 1048 → 1050
      // On another connection at the same time as the first: overlaps cost nothing extra.
      query(1010.5, 5.25, 'select * from c', 21), // 1005.25 → 1010.5
      marker(1100, 1),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('a') });
    expect(result?.steps[0]).toEqual({
      step: 'a',
      queries: [
        // (1011 − 1005) + (1022 − 1011) + 2
        { sql: 'select * from a where id = ?', count: 3, ms: 19, execMs: 8 },
        { sql: 'select * from b', count: 1, ms: 4, execMs: 4 },
        { sql: 'select * from c', count: 1, ms: 5.25, execMs: 5.25 },
      ],
      // 0.25 + (1011 − 1005.25) + (1022 − 1011) + (1040 − 1026) + 2
      ms: 33,
    });
  });

  it('counts the time queries share once when they overlap', () => {
    const statements = [
      marker(1000, 0),
      query(1510, 500, 'select 1 from slow', 7), // 1010 → 1510
      query(1012, 1, 'select 1 from fast', 8), // 1011 → 1012, while the slow one runs
      // The same shape twice at once: 1600 → 1700 and 1620 → 1630.
      query(1700, 100, 'select 1 from twice', 7),
      query(1630, 10, 'select 1 from twice', 8),
      // Starts inside the one before and ends after it: 1690 → 1720.
      query(1720, 30, 'select 1 from tail', 8),
      marker(2000, 1),
    ];
    expect(runQueries(statements, { run: RUN, marks: marksFor('a') })?.steps[0]).toEqual({
      step: 'a',
      queries: [
        { sql: 'select ? from fast', count: 1, ms: 1, execMs: 1 },
        { sql: 'select ? from slow', count: 1, ms: 500, execMs: 500 },
        { sql: 'select ? from tail', count: 1, ms: 30, execMs: 30 },
        { sql: 'select ? from twice', count: 2, ms: 100, execMs: 110 },
      ],
      // 500, then the wait to 1600 (cut at 10), then 1600 → 1720.
      ms: 630,
    });
  });

  it('rounds times to 3 decimals', () => {
    const statements = [
      marker(1000, 0),
      query(1010, 0.1234, 'select 1'),
      query(1010, 0.2, 'select 1'),
      marker(1100, 1),
    ];
    // Starts 1009.8 and 1009.8766: 0.0766 to the next start, plus 0.1234.
    expect(runQueries(statements, { run: RUN, marks: marksFor('a') })?.steps[0]?.ms).toBe(0.2);
  });

  it('names the request a query ran during, after setting the two clocks against each other', () => {
    // The database's clock is 5000 ms ahead of pairrun's. One marker was slow to answer.
    const marks: QueryMark[] = [
      { index: 0, step: 'load', sentAt: 999, answeredAt: 1001 },
      { index: 1, step: 'more', sentAt: 1499, answeredAt: 1501 },
      { index: 2, step: '', sentAt: 1900, answeredAt: 2500 },
      { index: 3, step: '', sentAt: 2998 },
    ];
    const requests = [
      { key: 'GET /products/:id', started: 1100, ended: 1200 },
      { key: 'GET /api/cart', started: 1300, ended: 1400 },
      { key: 'GET /api/stock', started: 1390, ended: 1450 },
      { key: 'POST /api/slow', started: 1600 },
    ];
    const statements = [
      marker(6000, 0),
      query(6150, 1, 'select * from products where id = 1'),
      query(6085, 1, 'select * from sessions'), // up to 20 ms before the request is seen
      query(6250, 1, 'select * from between_requests'),
      query(6350, 1, 'select * from cart'),
      query(6395, 1, 'select * from two_requests'),
      marker(6500, 1),
      query(6700, 1, 'select * from unfinished'),
      marker(7000, 2),
      marker(8000, 3),
    ];
    const routes = (
      given: typeof requests | undefined,
    ): (readonly [string, string | undefined])[] =>
      (
        runQueries(statements, {
          run: RUN,
          marks,
          ...(given === undefined ? {} : { requests: given }),
        })?.steps ?? []
      ).flatMap((s) => s.queries.map((q) => [q.sql, q.route] as const));
    expect(routes(requests)).toEqual([
      ['select * from between_requests', undefined],
      ['select * from cart', 'GET /api/cart'],
      ['select * from products where id = ?', 'GET /products/:id'],
      ['select * from sessions', 'GET /products/:id'],
      ['select * from two_requests', undefined],
      ['select * from unfinished', 'POST /api/slow'],
    ]);
    expect(routes(undefined).every(([, route]) => route === undefined)).toBe(true);
  });

  it('lets a request that finished win over one that never did, and over the 20 ms lead', () => {
    const routes = (
      requests: { key: string; started: number; ended?: number }[],
      ...queries: LogStatement[]
    ): (readonly [string, string | undefined])[] =>
      (
        runQueries([marker(1000, 0), ...queries, marker(2000, 1)], {
          run: RUN,
          marks: marksFor('a'),
          requests,
        })?.steps ?? []
      ).flatMap((s) => s.queries.map((q) => [q.sql, q.route] as const));
    // A stream that stays open for the whole run doesn't hide the requests that come and go.
    expect(
      routes(
        [
          { key: 'GET /events', started: 1010 },
          { key: 'GET /a', started: 1040, ended: 1060 },
          { key: 'GET /b', started: 1290, ended: 1310 },
        ],
        query(1050, 1, 'select a'),
        query(1300, 1, 'select b'),
        query(1400, 1, 'select background'),
      ),
    ).toEqual([
      ['select a', 'GET /a'],
      ['select b', 'GET /b'],
      // Nothing else was in flight, so the open request is the best guess there is.
      ['select background', 'GET /events'],
    ]);
    // /b starts 10 ms later: its 20 ms lead doesn't make it count while /a is still running.
    const backToBack = [
      { key: 'GET /a', started: 1040, ended: 1055 },
      { key: 'GET /b', started: 1060, ended: 1080 },
    ];
    expect(routes(backToBack, query(1050, 1, 'select a'))).toEqual([['select a', 'GET /a']]);
    // Between the two, only the lead can say: /b's.
    expect(routes(backToBack, query(1058, 1, 'select b'))).toEqual([['select b', 'GET /b']]);
    // Two that never finished: no telling which.
    expect(
      routes(
        [
          { key: 'GET /s1', started: 1010 },
          { key: 'GET /s2', started: 1020 },
        ],
        query(1050, 1, 'select a'),
      ),
    ).toEqual([['select a', undefined]]);
  });

  it('reads the clocks as equal when no marker has an answer time', () => {
    const requests = [{ key: 'GET /', started: 1000, ended: 1100 }];
    const statements = [marker(1000, 0), query(1050, 1, 'select 1'), marker(1200, 1)];
    const result = runQueries(statements, { run: RUN, marks: marksFor('a'), requests });
    expect(result?.steps[0]?.queries[0]?.route).toBe('GET /');
  });

  it('names a route for a kind of query only when its occurrences agree', () => {
    const requests = [
      { key: 'GET /a', started: 1000, ended: 1100 },
      { key: 'GET /b', started: 1200, ended: 1300 },
    ];
    const statements = [
      marker(1000, 0),
      query(1050, 1, 'select * from agree where id = 1'),
      query(1060, 1, 'select * from agree where id = 2'),
      query(1150, 1, 'select * from agree where id = 3'), // no request then: doesn't disagree
      query(1070, 1, 'select * from differ'),
      query(1250, 1, 'select * from differ'),
      // What the query says about itself wins over the request in flight.
      query(1080, 1, "select * from tagged /*controller='carts',action='show'*/"),
      marker(1400, 1),
    ];
    const result = runQueries(statements, { run: RUN, marks: marksFor('a'), requests });
    expect(result?.steps[0]?.queries.map((q) => [q.sql, q.count, q.route])).toEqual([
      ['select * from agree where id = ?', 3, 'GET /a'],
      ['select * from differ', 2, undefined],
      ['select * from tagged', 1, 'carts#show'],
    ]);
  });
});
