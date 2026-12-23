import { describe, expect, it } from 'vitest';

import { SPAN_KIND, type Span, type SpanValue } from './otlp.js';
import type { QueryMark, RunQueries } from './queries.js';
import {
  callKey,
  mergeRunQueries,
  PAIRRUN_SCOPE,
  queryShape,
  spanSystem,
  relativeSpanPath,
  spansToRun,
  type SpanRunOptions,
} from './spans.js';

let ids = 0;
function span(
  start: number,
  attributes: Record<string, SpanValue>,
  more: Partial<Span> = {},
): Span {
  ids++;
  return {
    traceId: 't1',
    spanId: `s${String(ids)}`,
    name: 'x',
    kind: SPAN_KIND.client,
    start,
    end: start + 2,
    attributes,
    error: false,
    scope: 'app-otel',
    ...more,
  };
}

const marks: QueryMark[] = [
  { index: 0, step: 'open list', sentAt: 1000 },
  { index: 1, step: '', sentAt: 2000 },
  { index: 2, step: 'open note', sentAt: 2100 },
  { index: 3, step: '', sentAt: 3000 },
];

const options: SpanRunOptions = {
  marks,
  logOn: true,
  ownHosts: ['127.0.0.1:3001', '127.0.0.1:40000'],
  roots: ['/home/me/app', '/app'],
  topFolders: ['src', 'store'],
};

const mysql = (start: number, sql: string, more: Partial<Span> = {}): Span =>
  span(start, { 'db.system': 'mysql', 'db.statement': sql }, more);

describe('spansToRun: queries', () => {
  it('files database spans under steps by start time, with D3 shapes', () => {
    const run = spansToRun(
      [
        mysql(900, 'select 1'), // before the run
        mysql(1100, 'select * from notes order by id'),
        ...[1, 2, 3, 4, 5].map((id) =>
          mysql(2200 + id, `select * from tags where note_id = ${String(id)}`),
        ),
        mysql(2050, 'select * from users where id = 1'), // between steps
        mysql(3001, 'select 2'), // after the run
        mysql(2300, 'BEGIN'),
        mysql(2400, 'select broken', { error: true }),
      ],
      options,
    );
    expect(run.spans).toBe(9);
    expect(run.systems).toEqual({ mysql: 'app' });
    expect(run.queries?.steps.map((s) => s.step)).toEqual(['open list', '', 'open note']);
    const note = run.queries?.steps[2];
    expect(note?.queries).toEqual([
      expect.objectContaining({
        sql: 'select * from tags where note_id = ?',
        count: 5,
        system: 'mysql',
      }),
    ]);
    expect(run.queries?.steps[0]?.queries[0]).toMatchObject({
      sql: 'select * from notes order by id',
      count: 1,
      ms: 2,
    });
  });

  it('leaves Postgres spans to the statement log when it is on', () => {
    const pg = span(1100, { 'db.system.name': 'postgresql', 'db.query.text': 'select 1' });
    expect(spansToRun([pg], options).queries).toBeUndefined();
    const off = spansToRun([pg], { ...options, logOn: false });
    expect(off.queries?.steps[0]?.queries[0]).toMatchObject({
      sql: 'select ?',
      system: 'postgresql',
    });
  });

  it("drops pairrun's spans of a system the app sends itself", () => {
    const run = spansToRun(
      [
        mysql(1100, 'select a from b'),
        mysql(1200, 'select a from b', { scope: PAIRRUN_SCOPE }),
        span(
          1300,
          { 'db.system.name': 'sqlite', 'db.query.text': 'select x from y' },
          { scope: PAIRRUN_SCOPE },
        ),
      ],
      options,
    );
    expect(run.systems).toEqual({ mysql: 'app', sqlite: 'pairrun' });
    const [step] = run.queries?.steps ?? [];
    expect(step?.queries.map((q) => [q.system, q.count])).toEqual([
      ['mysql', 1],
      ['sqlite', 1],
    ]);
  });

  it('names the route of the nearest SERVER ancestor, else the request in flight', () => {
    const server = span(
      1050,
      { 'http.route': '/api/notes/{id}', 'http.request.method': 'GET' },
      {
        kind: SPAN_KIND.server,
        spanId: 'root',
      },
    );
    const inner = span(1060, {}, { kind: SPAN_KIND.internal, spanId: 'mid', parentSpanId: 'root' });
    const query = mysql(1070, 'select 1 from t', { parentSpanId: 'mid' });
    const orphan = mysql(2200, 'select 2 from t');
    const run = spansToRun([server, inner, query, orphan], {
      ...options,
      requests: [{ key: 'GET /note/:id', started: 2150, ended: 2250 }],
    });
    expect(run.queries?.steps[0]?.queries[0]?.route).toBe('GET /api/notes/{id}');
    expect(run.queries?.steps[1]?.queries[0]?.route).toBe('GET /note/:id');
  });

  it("takes stacks from pairrun's tags and from the app's code attributes", () => {
    const run = spansToRun(
      [
        span(
          1100,
          {
            'db.system.name': 'sqlite',
            'db.query.text': 'select 1 from a',
            'pairrun.source': 'src/db.ts:12\nsrc/page.ts:3\n/etc/passwd:1',
            'pairrun.packages': 'better-sqlite3',
          },
          { scope: PAIRRUN_SCOPE },
        ),
        mysql(1200, 'select 1 from b', {
          attributes: {
            'db.system': 'mysql',
            'db.statement': 'select 1 from b',
            'code.filepath': '/app/store/db/memo.go',
            'code.lineno': 88,
          },
        }),
        mysql(1300, 'select 1 from c', {
          attributes: {
            'db.system': 'mysql',
            'db.statement': 'select 1 from c',
            'code.stacktrace':
              'Error\n    at q (/home/me/app/node_modules/mysql2/x.js:1:1)\n    at list (/home/me/app/src/notes.ts:40:7)\n    at file:///home/me/app/src/server.ts:9:3',
          },
        }),
      ],
      options,
    );
    const [a, b, c] = run.queries?.steps[0]?.queries ?? [];
    expect(a?.stack).toEqual([
      { file: 'src/db.ts', line: 12 },
      { file: 'src/page.ts', line: 3 },
    ]);
    expect(a?.packages).toEqual(['better-sqlite3']);
    expect(b?.stack).toEqual([{ file: 'store/db/memo.go', line: 88 }]);
    expect(c?.stack).toEqual([
      { file: 'src/notes.ts', line: 40 },
      { file: 'src/server.ts', line: 9 },
    ]);
  });

  it('is empty without marks', () => {
    expect(spansToRun([mysql(1, 'select 1')], { ...options, marks: [] })).toEqual({
      systems: {},
      spans: 0,
    });
  });
});

describe('spansToRun: request handlers (D6g)', () => {
  const request = (start: number, ms: number, attributes: Record<string, SpanValue>): Span =>
    span(
      start,
      { 'http.request.method': 'GET', ...attributes },
      { kind: SPAN_KIND.server, end: start + ms },
    );

  it("adds up each route's requests, with the handler's place", () => {
    const { handlers } = spansToRun(
      [
        request(900, 50, { 'http.route': '/notes/{id}' }), // before the run
        request(1100, 10, { 'http.route': '/notes/{id}' }),
        request(1200, 30, {
          'http.route': 'notes/{id}', // Django's, without the first slash
          'code.file.path': '/home/me/app/store/views.py',
          'code.line.number': 7,
          'code.function.name': 'note',
        }),
        // Django names no route for the home page.
        request(1300, 5, { 'http.url': 'http://localhost/?page=2' }),
        request(1400, 5, { 'url.path': '/files/123' }),
        request(1500, 5, {}),
        request(1600, 5, { 'http.route': '/mine' }),
        { ...request(1700, 5, { 'http.route': '/pairrun' }), scope: PAIRRUN_SCOPE },
        span(1800, { 'http.route': '/client' }),
      ],
      options,
    );
    expect(handlers).toEqual([
      { route: 'GET /', count: 1, ms: 5 },
      { route: 'GET /files/:id', count: 1, ms: 5 },
      { route: 'GET /mine', count: 1, ms: 5 },
      {
        route: 'GET /notes/{id}',
        count: 2,
        ms: 40,
        source: { file: 'store/views.py', line: 7 },
        fn: 'note',
      },
    ]);
    expect(spansToRun([], options)).not.toHaveProperty('handlers');
  });

  it('keeps regex routes apart, and drops only a query string', () => {
    const { handlers } = spansToRun(
      [
        request(1100, 5, { 'http.route': '^notes/(?P<pk>\\d+)/$' }),
        request(1200, 5, { 'http.route': '^notes/(?P<slug>[\\w-]+)/edit/$' }),
        request(1300, 5, { 'http.route': '/files/:id?' }),
        request(1400, 5, { 'http.route': '/search?q=shoes' }),
      ],
      options,
    );
    expect(handlers?.map((handler) => handler.route)).toEqual([
      'GET /^notes/(?P<pk>\\d+)/$',
      'GET /^notes/(?P<slug>[\\w-]+)/edit/$',
      'GET /files/:id?',
      'GET /search',
    ]);
  });
});

describe('spansToRun: calls', () => {
  const call = (start: number, url: string, more: Partial<Span> = {}): Span =>
    span(start, { 'http.request.method': 'GET', 'url.full': url }, more);

  it('counts outgoing calls by key, leaving out the app and the receiver', () => {
    const run = spansToRun(
      [
        ...[1, 2, 3, 4, 5].map((id) =>
          call(2200 + id, `https://api.example.com/users/${String(id)}?token=abc`),
        ),
        call(1100, 'http://localhost:3001/api/self'),
        call(1100, 'http://127.0.0.1:40000/v1/traces'),
        span(1150, {
          'http.method': 'POST',
          'server.address': 'pay.test',
          'server.port': 8443,
          'url.path': '/charge',
          'url.scheme': 'https',
        }),
        span(
          1160,
          { 'http.request.method': 'GET', 'url.full': 'http://x.test/' },
          { kind: SPAN_KIND.server },
        ),
      ],
      options,
    );
    expect(run.callsFrom).toBe('app');
    expect(run.calls?.steps.map((s) => [s.step, s.calls.map((c) => [c.key, c.count])])).toEqual([
      ['open list', [['POST pay.test:8443/charge', 1]]],
      ['open note', [['GET api.example.com/users/:id', 5]]],
    ]);
  });

  it("drops pairrun's calls when the app sends its own", () => {
    const run = spansToRun(
      [call(1100, 'https://a.test/x'), call(1200, 'https://a.test/x', { scope: PAIRRUN_SCOPE })],
      options,
    );
    expect(run.calls?.steps[0]?.calls[0]?.count).toBe(1);
  });
});

describe('queryShape', () => {
  it("reads Python drivers' placeholders as values", () => {
    const shape = (sql: string): string | undefined =>
      queryShape(span(1, { 'db.statement': sql }), 'postgresql');
    expect(shape('SELECT a FROM t WHERE b = %s AND c = %(who)s LIMIT 5')).toBe(
      shape('SELECT a FROM t WHERE b = $1 AND c = $2 LIMIT 5'),
    );
  });

  it('shapes SQL and other databases', () => {
    const s = (attributes: Record<string, SpanValue>): Span => span(1, attributes);
    expect(queryShape(s({ 'db.statement': "SELECT * FROM t WHERE a = 'x'" }), 'mysql')).toBe(
      'select * from t where a = ?',
    );
    expect(
      queryShape(s({ 'db.operation.name': 'find', 'db.collection.name': 'users' }), 'mongodb'),
    ).toBe('mongodb find users');
    expect(queryShape(s({ 'db.statement': 'GET session:abc123' }), 'redis')).toBe('redis get');
    expect(queryShape(s({}), 'mysql')).toBeUndefined();
    expect(queryShape(s({ 'db.statement': 'COMMIT' }), 'sqlite')).toBeUndefined();
  });

  it("knows SQL databases by OpenTelemetry's older and newer names", () => {
    // Under a name it doesn't know, all of a database's selects had one shape, and an N+1 hid in it.
    const names = [
      ...['h2database', 'h2', 'oracle.db', 'oracle', 'ibm.db2', 'db2', 'microsoft.sql_server'],
      ...['mssql', 'firebirdsql', 'firebird', 'gcp.spanner', 'spanner', 'aws.redshift'],
      ...['redshift', 'sap.hana', 'hanadb', 'sap.maxdb', 'ibm.informix', 'ibm.netezza'],
      ...['actian.ingres', 'teradata', 'hive', 'trino', 'derby', 'hsqldb', 'other_sql'],
    ];
    for (const name of names) {
      const query = span(1, {
        'db.system.name': name,
        'db.query.text': 'SELECT * FROM users WHERE id = 7',
      });
      const system = spanSystem(query);
      expect(system).toBeDefined();
      expect(queryShape(query, system ?? ''), name).toBe('select * from users where id = ?');
    }
  });
});

describe('callKey', () => {
  it('normalises like a request key, with no query string', () => {
    expect(callKey('get', 'https://api.test/orders/123?x=1')).toBe('GET api.test/orders/:id');
    // A service on this machine: its port differs between the sides, so it isn't kept.
    expect(callKey('GET', 'http://127.0.0.1:35331/ratings/7')).toBe('GET 127.0.0.1/ratings/:id');
    expect(callKey('GET', 'http://localhost:4000/a')).toBe('GET localhost/a');
    expect(callKey('GET', 'http://[::1]:4000/a')).toBe('GET [::1]/a');
    expect(callKey('GET', 'https://api.test:8443/a')).toBe('GET api.test:8443/a');
    expect(callKey('GET', 'ftp://a/b')).toBeUndefined();
    expect(callKey('GET', 'not a url')).toBeUndefined();
  });
});

describe('relativeSpanPath', () => {
  it('makes paths relative to the app, refusing the rest', () => {
    expect(relativeSpanPath('/app/server/x.go', ['/app'])).toBe('server/x.go');
    expect(relativeSpanPath('/go/src/github.com/me/memos/store/a.go', ['/app'], ['store'])).toBe(
      'store/a.go',
    );
    expect(relativeSpanPath('/elsewhere/a.go', ['/app'], ['store'])).toBeUndefined();
    expect(relativeSpanPath('./src/a.ts', [])).toBe('src/a.ts');
    expect(relativeSpanPath('/app/node_modules/x/a.js', ['/app'])).toBeUndefined();
    expect(relativeSpanPath('../a.ts', [])).toBeUndefined();
  });
});

describe('mergeRunQueries', () => {
  const log: RunQueries = {
    steps: [{ step: 'a', queries: [{ sql: 'select 2', count: 1, ms: 1 }], ms: 1 }],
  };
  const spans: RunQueries = {
    steps: [
      { step: 'a', queries: [{ sql: 'select 1', count: 2, ms: 3, system: 'sqlite' }], ms: 3 },
      { step: 'b', queries: [{ sql: 'select 3', count: 1, ms: 1, system: 'sqlite' }], ms: 1 },
    ],
  };
  it('joins step by step', () => {
    expect(mergeRunQueries(log, spans)).toEqual({
      steps: [
        {
          step: 'a',
          queries: [
            { sql: 'select 1', count: 2, ms: 3, system: 'sqlite' },
            { sql: 'select 2', count: 1, ms: 1 },
          ],
          ms: 4,
        },
        spans.steps[1],
      ],
    });
    expect(mergeRunQueries(undefined, spans)).toBe(spans);
    expect(mergeRunQueries(log, undefined)).toBe(log);
  });
  it('puts everything in the one entry of a per-flow run', () => {
    const merged = mergeRunQueries({ ...log, perFlow: true }, spans);
    expect(merged?.perFlow).toBe(true);
    expect(merged?.steps[0]?.queries).toHaveLength(3);
  });
});
