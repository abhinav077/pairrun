/**
 * Reads Postgres's statement log (spec D3) and turns one run's part of it
 * into the queries each flow step ran.
 *
 * Postgres is started with flags that make it write one line per statement,
 * with how long it took. pairrun's own connection writes "marker" statements
 * into the same log at the start and end of every step, so the queries
 * between two markers are that step's queries. That uses the database's own
 * clock and the order of its log: pairrun's clock and the container's never
 * have to agree.
 *
 * Nothing here talks to Postgres or Docker: the runner hands over the log's
 * text, so all of this can be tested with a saved log.
 */

import { isSessionStatement, normalizeSql, sqlRoute } from './normalize-sql.js';
import type { QueryCount, QueryMark, RequestWindow, RunQueries, StepQueries } from './queries.js';

/**
 * What every log line starts with: `%n` the time in seconds since 1970 with
 * milliseconds (no time zone to parse), `%p` the id of the server process that
 * serves the connection, `%Q` the query id, `%a` the application's name.
 */
export const LOG_LINE_PREFIX = '%n [%p] %Q %a ';

/**
 * The flags pairrun adds to the database's command, as an argument list. They
 * turn the statement log on, send it where `docker logs` can read it, in
 * English, and keep query parameters (which can be user data) out of it.
 */
export const POSTGRES_LOG_FLAGS: readonly string[] = [
  '-c',
  'log_min_duration_statement=0',
  '-c',
  'compute_query_id=on',
  '-c',
  `log_line_prefix=${LOG_LINE_PREFIX}`,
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
];

/** The `application_name` of pairrun's own connection. Its statements are never counted. */
export const PAIRRUN_APPLICATION = 'pairrun';

/** The statement pairrun runs to leave marker number `index` of run `run` (a hex token) in the log. */
export function markerSql(run: string, index: number): string {
  return `SELECT 'pairrun:mark:${run}:${String(index)}'`;
}

/** One statement line of the log. */
export interface LogStatement {
  /** When the line was logged, which is when the statement ended, in ms since 1970. */
  readonly time: number;
  /** The server process: one per connection. */
  readonly pid: number;
  /** Postgres's own id for the query's shape; `'0'` if it has none. */
  readonly queryId: string;
  readonly application: string;
  /**
   * `statement` is a whole query sent as text. A query sent with separate
   * values is logged in three lines instead: `parse`, `bind` and `execute`.
   */
  readonly phase: 'statement' | 'parse' | 'bind' | 'execute';
  readonly durationMs: number;
  /** The query's text as logged; a query written over several lines keeps its line breaks. */
  readonly sql: string;
}

/** The severities Postgres writes after the line prefix. Only `LOG` lines carry statements. */
const SEVERITY =
  'DEBUG[1-5]?|INFO|NOTICE|WARNING|ERROR|LOG|FATAL|PANIC|DETAIL|HINT|QUERY|CONTEXT|STATEMENT|LOCATION';
/** `<seconds.ms> [<pid>] <query id> <application> <SEVERITY>:  <message>`. */
const LOG_LINE = new RegExp(
  `^(\\d+(?:\\.\\d+)?) \\[(\\d+)\\] (-?\\d+) (.*?) (${SEVERITY}): {2}(.*)$`,
);
/**
 * `duration: 0.183 ms  statement: select 1`, or with the prepared statement's
 * name: `duration: 0.004 ms  execute by-product: select …`.
 */
const DURATION_MESSAGE =
  /^duration: (\d+(?:\.\d+)?) ms {2}(statement|parse|bind|execute)(?: [^:]*)?: (.*)$/;

/**
 * The statements in a log's text, in log order. Lines that aren't statements
 * (errors, start-up messages, anything without the prefix) are skipped.
 *
 * The last line may be cut short (the log was read while Postgres was still
 * writing): it is read as far as it goes.
 */
export function parsePostgresLog(text: string): LogStatement[] {
  const statements: LogStatement[] = [];
  /** The statement the lines being read belong to; undefined after a line that isn't one. */
  let current: { readonly head: Omit<LogStatement, 'sql'>; readonly lines: string[] } | undefined;
  const finish = (): void => {
    if (current !== undefined) statements.push({ ...current.head, sql: current.lines.join('\n') });
    current = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    // A query written over several lines: Postgres starts each further line with a tab.
    if (line.startsWith('\t')) {
      current?.lines.push(line.slice(1));
      continue;
    }
    finish();
    const entry = LOG_LINE.exec(line);
    if (entry?.[5] !== 'LOG') continue;
    const message = DURATION_MESSAGE.exec(entry[6] ?? '');
    if (message === null) continue;
    current = {
      head: {
        time: Math.round(Number(entry[1]) * 1000),
        pid: Number(entry[2]),
        queryId: entry[3] ?? '0',
        application: entry[4] ?? '',
        phase: message[2] as LogStatement['phase'],
        durationMs: Number(message[1]),
      },
      lines: [message[3] ?? ''],
    };
  }
  finish();
  return statements;
}

/**
 * How far past its own end a query is still charged for the wait until the
 * next one starts (the "Took" rule). A longer gap is the app doing something
 * else, not the trip to the database.
 */
const TOOK_GAP_MS = 10;
/**
 * Log times are whole milliseconds, so a query that started right after a
 * marker can seem to have started just before it.
 */
const MARK_SLACK_MS = 1;
/** A query can reach the database a little before the browser reports its request as started. */
const REQUEST_LEAD_MS = 20;

/** One counted query of the run. */
interface Query {
  /** Its shape (normalize-sql.ts). */
  readonly sql: string;
  /** Start and end in ms since 1970, by the database's clock. */
  readonly start: number;
  readonly end: number;
  /** The request or sqlcommenter route it ran for, when that could be told. */
  readonly route?: string;
}

/** A marker that was found in the log. */
interface FoundMark {
  readonly mark: QueryMark;
  /** Its place in the log (the statement's position in the list). */
  readonly position: number;
  /** When the database logged it. */
  readonly time: number;
}

/**
 * The queries of run `run`, filed under its steps.
 *
 * `statements` is the parsed log (it may hold other runs too); `marks` are
 * the markers pairrun sent during this run; `requests` are the run's app
 * requests, for saying which request a query ran during (spec F1).
 *
 * Returns undefined when the run's first or last marker isn't in the log:
 * then nothing says where the run's queries start or end. When a marker in
 * the middle is missing, the queries can't be filed under steps, so they are
 * all returned under `''`, with `perFlow` set.
 */
export function runQueries(
  statements: readonly LogStatement[],
  options: {
    readonly run: string;
    readonly marks: readonly QueryMark[];
    readonly requests?: readonly RequestWindow[];
  },
): RunQueries | undefined {
  const marks = [...options.marks].sort((a, b) => a.index - b.index);
  const found = findMarks(statements, options.run, marks);
  const first = marks[0];
  const last = marks.at(-1);
  if (first === undefined || last === undefined) return undefined;
  if (!found.some((f) => f.mark === first) || !found.some((f) => f.mark === last)) return undefined;

  const offset = clockOffset(found);
  /** What ran since the marker of the same index in `found`. */
  const stretches = found.map((): Query[] => []);
  /** Per connection: the time its `parse` and `bind` lines took since its last query. */
  const preparing = new Map<number, number>();
  statements.forEach((statement, position) => {
    if (statement.application === PAIRRUN_APPLICATION) return;
    if (statement.phase === 'parse' || statement.phase === 'bind') {
      preparing.set(statement.pid, (preparing.get(statement.pid) ?? 0) + statement.durationMs);
      return;
    }
    const duration = statement.durationMs + (preparing.get(statement.pid) ?? 0);
    preparing.delete(statement.pid);
    const sql = normalizeSql(statement.sql);
    if (isSessionStatement(sql)) return;
    const start = statement.time - duration;
    // The latest marker written before this query's line, and before the query started: a
    // long query that was already running when a marker was written stays with the earlier one.
    const stretch = found.findLastIndex(
      (f) => f.position < position && f.time <= start + MARK_SLACK_MS,
    );
    const route =
      sqlRoute(statement.sql) ?? requestRoute(statement.time - offset, options.requests);
    stretches[stretch]?.push({
      sql,
      start,
      end: statement.time,
      ...(route === undefined ? {} : { route }),
    });
  });

  // The last marker only closes: what follows it isn't the run's.
  const open = found
    .map((f, index) => ({ step: f.mark.step, queries: stretches[index] ?? [], mark: f.mark }))
    .filter((stretch) => stretch.mark !== last);
  if (found.length < marks.length) {
    return {
      steps: [
        stepQueries(
          '',
          open.flatMap((stretch) => stretch.queries),
        ),
      ],
      perFlow: true,
    };
  }
  const names = [...new Set(open.map((stretch) => stretch.step))];
  const steps = names
    .map((name) =>
      stepQueries(
        name,
        open.filter((stretch) => stretch.step === name).flatMap((stretch) => stretch.queries),
      ),
    )
    // Nothing ran outside the steps: leave that entry out, as NetworkRecorder.result() does.
    .filter((step) => step.step !== '' || step.queries.length > 0 || names.length === 1);
  return { steps };
}

/** This run's markers that are in the log, in log order. */
function findMarks(
  statements: readonly LogStatement[],
  run: string,
  marks: readonly QueryMark[],
): FoundMark[] {
  const bySql = new Map(marks.map((mark) => [markerSql(run, mark.index), mark]));
  const found: FoundMark[] = [];
  statements.forEach((statement, position) => {
    if (statement.application !== PAIRRUN_APPLICATION) return;
    if (statement.phase !== 'statement' && statement.phase !== 'execute') return;
    const mark = bySql.get(statement.sql);
    if (mark === undefined || found.some((f) => f.mark === mark)) return;
    found.push({ mark, position, time: statement.time });
  });
  return found;
}

/**
 * How far the database's clock is ahead of pairrun's, in ms. Each marker gives
 * one reading: pairrun knows when it sent the marker and when the answer came
 * back, and the database logged it somewhere in between. The middle reading is
 * used, so one slow marker doesn't spoil it. 0 when there's nothing to go by.
 */
function clockOffset(found: readonly FoundMark[]): number {
  const readings = found
    .flatMap((f) =>
      f.mark.answeredAt === undefined ? [] : [f.time - (f.mark.sentAt + f.mark.answeredAt) / 2],
    )
    .sort((a, b) => a - b);
  const middle = Math.floor(readings.length / 2);
  const upper = readings[middle];
  if (upper === undefined) return 0;
  return readings.length % 2 === 1 ? upper : ((readings[middle - 1] ?? upper) + upper) / 2;
}

/** The request in flight at `time` (pairrun's clock), when exactly one was. */
function requestRoute(
  time: number,
  requests: readonly RequestWindow[] | undefined,
): string | undefined {
  if (requests === undefined) return undefined;
  const inFlight = requests.filter(
    (request) =>
      request.started - REQUEST_LEAD_MS <= time &&
      (request.ended === undefined || time <= request.ended),
  );
  return inFlight.length === 1 ? inFlight[0]?.key : undefined;
}

/** One step's queries, grouped by shape. */
function stepQueries(step: string, queries: readonly Query[]): StepQueries {
  const byShape = new Map<string, Query[]>();
  for (const query of queries) {
    const list = byShape.get(query.sql);
    if (list === undefined) byShape.set(query.sql, [query]);
    else list.push(query);
  }
  const counts = [...byShape.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([sql, list]): QueryCount => {
      const routes = new Set(
        list.flatMap((query) => (query.route === undefined ? [] : [query.route])),
      );
      const [route] = routes;
      return {
        sql,
        count: list.length,
        ms: took(list),
        // Only when every query that names a route names the same one.
        ...(route === undefined || routes.size > 1 ? {} : { route }),
      };
    });
  return { step, queries: counts, ms: took(queries) };
}

/**
 * The "Took" rule (spec D3): from each query's start to the next one's start,
 * but at most 10 ms past its own end; plus the last one's duration. For a
 * loop of small queries that is the loop's wall time, trips to the database
 * included, which is what the page waits for.
 */
function took(queries: readonly Query[]): number {
  const sorted = [...queries].sort((a, b) => a.start - b.start);
  let total = 0;
  sorted.forEach((query, index) => {
    const next = sorted[index + 1];
    const until = next === undefined ? query.end : Math.min(next.start, query.end + TOOK_GAP_MS);
    total += Math.max(0, until - query.start);
  });
  return Math.round(total * 1000) / 1000;
}
