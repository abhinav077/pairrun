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

import {
  isSessionStatement,
  normalizeSql,
  sqlRoute,
  sqlSource,
  type SqlSource,
} from './normalize-sql.js';
import type {
  QueryCount,
  QueryFrame,
  QueryMark,
  RequestWindow,
  RunQueries,
  StepQueries,
} from './queries.js';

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
  /**
   * Set on an `execute fetch from …` line: the app is reading a further batch of rows of a
   * query that already has its own `execute` line. It is more time for that query, not a new
   * query.
   */
  readonly fetch?: true;
}

/** The severities Postgres writes after the line prefix. Only `LOG` lines carry statements. */
const SEVERITY =
  'DEBUG[1-5]?|INFO|NOTICE|WARNING|ERROR|LOG|FATAL|PANIC|DETAIL|HINT|QUERY|CONTEXT|STATEMENT|LOCATION';
/**
 * `<seconds.ms> [<pid>] <query id> <application> <SEVERITY>:  <message>`.
 *
 * The `s` flag lets `.` match every character. Without it `.` stops at a lone
 * carriage return and at the two Unicode line separators (U+2028, U+2029), so a
 * query whose text holds one of them would not match and would be lost. The
 * text is split into lines before this is used, so `.` still can't run past a
 * real line break.
 */
const LOG_LINE = new RegExp(
  `^(\\d+(?:\\.\\d+)?) \\[(\\d+)\\] (-?\\d+) (.*?) (${SEVERITY}): {2}(.*)$`,
  's',
);
/**
 * `duration: 0.183 ms  statement: select 1`, or with the prepared statement's
 * name: `duration: 0.004 ms  execute by-product: select …`, or for a further
 * batch of rows: `duration: 0.004 ms  execute fetch from by-product: select …`.
 *
 * The name is read as a run of characters without a space, so it may hold
 * colons (`user:by-id`); the regex steps back to the last `: ` that still
 * leaves a name. A name with a space in it (rare: it has to be quoted) is
 * read the older way, up to the first colon.
 */
const DURATION_MESSAGE =
  /^duration: (\d+(?:\.\d+)?) ms {2}(statement|parse|bind|execute)( fetch from)?(?: (?:\S+|[^:]*))?: (.*)$/s;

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
        ...(message[3] === undefined ? {} : { fetch: true as const }),
      },
      lines: [message[4] ?? ''],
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
 * How long before a `bind` or `execute` line started the line before it (its
 * `parse` or `bind`) may have been logged and still be part of the same query.
 * A driver sends the three one after the other, at most one trip to the
 * database apart. Anything older was left behind by a query that never ran
 * (it failed, or the app only prepared it for later).
 */
const PREPARE_GAP_MS = 5;
/**
 * Log times are whole milliseconds, so a query that started right after a
 * marker can seem to have started just before it.
 */
const MARK_SLACK_MS = 1;
/** A query can reach the database a little before the browser reports its request as started. */
const REQUEST_LEAD_MS = 20;

/** One counted query of the run. */
export interface Query {
  /** Its shape (normalize-sql.ts). */
  readonly sql: string;
  /** The database, for queries from spans (spec §13 D6d). */
  readonly system?: string;
  /** Start and end in ms since 1970, by the database's clock. */
  readonly start: number;
  readonly end: number;
  /** The request or sqlcommenter route it ran for, when that could be told. */
  readonly route?: string;
  /** Where it came from (F1b), when the query-source preload tagged it. */
  readonly source?: SqlSource;
  /**
   * Set on a further batch of rows (`execute fetch from`) of a query that is already in the
   * list: its time counts, but it is not one more query.
   */
  readonly fetch?: true;
}

/** The `parse` and `bind` lines a connection has logged for the query it is about to run. */
interface Preparing {
  /** The query's text as logged: a query's `parse`, `bind` and `execute` lines all carry it. */
  readonly sql: string;
  /** Their durations, added up. */
  readonly ms: number;
  /** When the latest of them was logged. */
  readonly time: number;
  /** True once a `bind` line was seen. A query has only one. */
  readonly bound: boolean;
}

/**
 * True when `pending` is the preparation of the query `statement` belongs to:
 * the same text, logged no earlier than just before `statement` started.
 */
function prepares(pending: Preparing | undefined, statement: LogStatement): pending is Preparing {
  return (
    pending?.sql === statement.sql &&
    pending.time >= statement.time - statement.durationMs - PREPARE_GAP_MS
  );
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
    /**
     * Filled with the latest text the app sent for each shape (spec §13 D3.4), for `EXPLAIN`.
     * Kept in memory by the caller and never saved: a text can hold values.
     */
    readonly samples?: Map<string, string>;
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
  /**
   * Per connection: the `parse` and `bind` lines of the query it is about to run. Their time
   * is added to the `execute` line that follows right after, and to nothing else: a `parse`
   * left over from a query that failed or was only prepared must not make a later query look
   * longer, because a query's start (its log time minus its duration) decides its step.
   */
  const preparing = new Map<number, Preparing>();
  /** Per connection and shape: the latest query and where it was filed, for its `fetch` lines. */
  const latest = new Map<string, { readonly stretch: number; readonly query: Query }>();
  statements.forEach((statement, position) => {
    if (statement.application === PAIRRUN_APPLICATION) return;
    const { pid, time, durationMs } = statement;
    if (statement.phase === 'parse') {
      // A parse begins a new query: whatever was pending belonged to one that never ran.
      preparing.set(pid, { sql: statement.sql, ms: durationMs, time, bound: false });
      return;
    }
    if (statement.phase === 'bind') {
      const pending = preparing.get(pid);
      const parsed = prepares(pending, statement) && !pending.bound ? pending.ms : 0;
      preparing.set(pid, { sql: statement.sql, ms: parsed + durationMs, time, bound: true });
      return;
    }
    const sql = normalizeSql(statement.sql);
    const connectionAndShape = `${String(pid)} ${sql}`;
    if (statement.fetch === true) {
      // A further batch of rows: more time for the query that opened it, in that query's step
      // (not the step the batch happened to be read in), and not one more query.
      const first = latest.get(connectionAndShape);
      if (first === undefined) return;
      stretches[first.stretch]?.push({
        ...first.query,
        start: time - durationMs,
        end: time,
        fetch: true,
      });
      return;
    }
    const pending = preparing.get(pid);
    preparing.delete(pid);
    // A query sent as plain text (`statement`) has no parse or bind lines of its own.
    const prepared = statement.phase === 'execute' && prepares(pending, statement) ? pending.ms : 0;
    if (isSessionStatement(sql)) return;
    options.samples?.set(sql, statement.sql);
    const start = time - durationMs - prepared;
    // The latest marker written before this query's line, and before the query started: a
    // long query that was already running when a marker was written stays with the earlier one.
    const stretch = found.findLastIndex(
      (f) => f.position < position && f.time <= start + MARK_SLACK_MS,
    );
    const route = sqlRoute(statement.sql) ?? requestRoute(time - offset, options.requests);
    const source = sqlSource(statement.sql);
    const query: Query = {
      sql,
      start,
      end: time,
      ...(route === undefined ? {} : { route }),
      ...(source === undefined ? {} : { source }),
    };
    // Remembered even when it is outside the run (stretch -1): its batches are outside it too.
    latest.set(connectionAndShape, { stretch, query });
    stretches[stretch]?.push(query);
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

/**
 * The request in flight at `time` (pairrun's clock), when exactly one was.
 *
 * Three tries, and the first that finds any request decides:
 * 1. finished requests that had started and not yet ended at `time`;
 * 2. finished requests that started up to 20 ms after `time` (a query can reach
 *    the database a little before the browser reports its request);
 * 3. requests that never finished.
 *
 * In that order, so that a request that stays open for the whole run (a stream,
 * a long poll) doesn't take the route away from the short requests that run
 * while it is open, and the 20 ms don't make the next request count as in
 * flight while the one before it is still running.
 */
export function requestRoute(
  time: number,
  requests: readonly RequestWindow[] | undefined,
): string | undefined {
  if (requests === undefined) return undefined;
  const finished = requests.filter(
    (request) => request.ended !== undefined && time <= request.ended,
  );
  const tries = [
    finished.filter((request) => request.started <= time),
    finished.filter((request) => request.started - REQUEST_LEAD_MS <= time),
    requests.filter(
      (request) => request.ended === undefined && request.started - REQUEST_LEAD_MS <= time,
    ),
  ];
  const inFlight = tries.find((list) => list.length > 0);
  return inFlight?.length === 1 ? inFlight[0]?.key : undefined;
}

/** One step's queries, grouped by shape (and database, for queries from spans). */
export function stepQueries(step: string, queries: readonly Query[]): StepQueries {
  const byShape = new Map<string, Query[]>();
  for (const query of queries) {
    const key = `${query.system ?? ''}\u0000${query.sql}`;
    const list = byShape.get(key);
    if (list === undefined) byShape.set(key, [query]);
    else list.push(query);
  }
  const counts = [...byShape.entries()]
    .sort(([a], [b]) => {
      const [, sqlA = ''] = a.split('\u0000');
      const [, sqlB = ''] = b.split('\u0000');
      return sqlA < sqlB ? -1 : sqlA > sqlB ? 1 : a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([, list]): QueryCount => {
      const first = list[0];
      const sql = first?.sql ?? '';
      const system = first?.system;
      const routes = new Set(
        list.flatMap((query) => (query.route === undefined ? [] : [query.route])),
      );
      const [route] = routes;
      const { stack, otherStacks, packages } = sourceOf(list);
      return {
        sql,
        // A further batch of rows is time for a query already counted, not one more query.
        count: list.filter((query) => query.fetch !== true).length,
        ms: took(list),
        execMs: executionTime(list),
        // Only when every query that names a route names the same one.
        ...(route === undefined || routes.size > 1 ? {} : { route }),
        ...(stack.length === 0 ? {} : { stack }),
        ...(otherStacks.length === 0 ? {} : { otherStacks }),
        ...(packages.length === 0 ? {} : { packages }),
        ...(system === undefined ? {} : { system }),
      };
    });
  return { step, queries: counts, ms: took(queries) };
}

/** The queries' own durations added up (D3.3), rounded to the microsecond like took(). */
function executionTime(queries: readonly Query[]): number {
  const total = queries.reduce((sum, query) => sum + (query.end - query.start), 0);
  return Math.round(total * 1000) / 1000;
}

/** How many stacks besides the most common one a query shape keeps. */
const MAX_OTHER_STACKS = 3;

/**
 * Where one shape's queries came from (F1c): the stack seen most often among them (a tie
 * goes to the one seen first), up to MAX_OTHER_STACKS others, most often first, and every
 * package on any of them, at most 8.
 */
function sourceOf(queries: readonly Query[]): {
  stack: readonly QueryFrame[];
  otherStacks: readonly (readonly QueryFrame[])[];
  packages: readonly string[];
} {
  const stacks = new Map<string, { frames: readonly QueryFrame[]; seen: number }>();
  const packages: string[] = [];
  for (const query of queries) {
    if (query.source === undefined || query.fetch === true) continue;
    const { frames } = query.source;
    if (frames.length > 0) {
      const key = frames.map((f) => `${f.file}:${String(f.line)}`).join('\n');
      const known = stacks.get(key);
      if (known === undefined) stacks.set(key, { frames, seen: 1 });
      else known.seen++;
    }
    for (const name of query.source.packages) {
      if (packages.length < 8 && !packages.includes(name)) packages.push(name);
    }
  }
  // Most often first; a tie keeps the order first seen (sort is stable).
  const ranked = [...stacks.values()].sort((a, b) => b.seen - a.seen);
  return {
    stack: ranked[0]?.frames ?? [],
    otherStacks: ranked.slice(1, 1 + MAX_OTHER_STACKS).map((s) => s.frames),
    packages,
  };
}

/**
 * The "Took" rule (spec D3): the time the database was busy with these queries,
 * plus the wait between one query's end and the next one's start, at most
 * 10 ms each time. For a loop of small queries that is the loop's wall time,
 * trips to the database included, which is what the page waits for.
 *
 * Queries that overlap (an app that runs several at once, on several
 * connections) are counted once for the time they share: a long query doesn't
 * lose its time because a short one started while it ran.
 */
function took(queries: readonly Query[]): number {
  const sorted = [...queries].sort((a, b) => a.start - b.start);
  let total = 0;
  /** The database is known to be busy up to here; undefined before the first query. */
  let busyUntil: number | undefined;
  for (const query of sorted) {
    if (busyUntil === undefined) {
      total += query.end - query.start;
      busyUntil = query.end;
    } else if (query.start > busyUntil) {
      // Nothing was running in between: the trip to the database, at most 10 ms of it.
      total += Math.min(query.start - busyUntil, TOOK_GAP_MS) + (query.end - query.start);
      busyUntil = query.end;
    } else if (query.end > busyUntil) {
      // Started while another was running: only the part past that one's end is new.
      total += query.end - busyUntil;
      busyUntil = query.end;
    }
  }
  return Math.round(total * 1000) / 1000;
}
