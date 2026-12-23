/**
 * From spans to what pairrun compares (spec §13 D6d, D6e): database spans
 * become queries, grouped per step like the Postgres log's (D3), and outgoing
 * HTTP spans become the server's calls. Nothing of a span is kept but its
 * shape or key, its times, its route and its stack: a span's text can hold
 * user data.
 */

import {
  isSessionStatement,
  normalizeSql,
  type SqlSource,
  sourceFromTags,
} from './normalize-sql.js';
import { normalizeUrl } from './normalize-url.js';
import { SPAN_KIND, type Span, type SpanValue } from './otlp.js';
import { type Query, requestRoute, stepQueries } from './postgres-log.js';
import type {
  CallCount,
  QueryFrame,
  QueryMark,
  RequestWindow,
  RunQueries,
  RunServerCalls,
  StepCalls,
} from './queries.js';

/** The scope name of the spans pairrun's own preload makes (D6c). */
export const PAIRRUN_SCOPE = 'pairrun';

/** Databases whose spans carry SQL, so their text gets normalizeSql. */
const SQL_SYSTEMS = new Set([
  'postgresql',
  'mysql',
  'mariadb',
  'sqlite',
  'mssql',
  'oracle',
  'db2',
  'cockroachdb',
  'clickhouse',
  'h2',
  'hsqldb',
  'derby',
  'firebird',
  'spanner',
  'trino',
  'redshift',
  'informix',
  'netezza',
  'ingres',
  'hana',
  'maxdb',
  'teradata',
  'hive',
  'other_sql',
]);

/** OpenTelemetry's older and newer system names, each database under one name. */
const SYSTEM_ALIASES: Readonly<Record<string, string>> = {
  'microsoft.sql_server': 'mssql',
  mssqlcompact: 'mssql',
  oracle_db: 'oracle',
  'oracle.db': 'oracle',
  ibm_db2: 'db2',
  'ibm.db2': 'db2',
  'ibm.informix': 'informix',
  'ibm.netezza': 'netezza',
  h2database: 'h2',
  firebirdsql: 'firebird',
  'gcp.spanner': 'spanner',
  'aws.redshift': 'redshift',
  'actian.ingres': 'ingres',
  'sap.hana': 'hana',
  hanadb: 'hana',
  'sap.maxdb': 'maxdb',
};

export interface SpanRunOptions {
  /** The run's step marks (D3), by pairrun's clock. The last one only closes. */
  readonly marks: readonly QueryMark[];
  /** The run's app requests, for the route when no SERVER span names one. */
  readonly requests?: readonly RequestWindow[];
  /** The side's Postgres statement log is on: its `postgresql` spans are left out. */
  readonly logOn: boolean;
  /** `host:port` of the app and of the receiver: calls to them aren't the server's outgoing calls. */
  readonly ownHosts: readonly string[];
  /**
   * Absolute folders the app's files live under (on this machine, and inside its container):
   * a span's `code.file.path` under one of them is made relative to it.
   */
  readonly roots: readonly string[];
  /** The repository's top-level folders (`src`, `app`…), for a path under an unknown root. */
  readonly topFolders?: readonly string[];
}

/** Where a kind of spans came from. */
export type SpanSource = 'app' | 'pairrun';

/** One route's requests in a run, from the app's SERVER spans (spec §13 D6g). */
export interface HandlerTime {
  /** `GET /projects/{id}`. */
  readonly route: string;
  readonly count: number;
  /** All its requests' time together, ms. */
  readonly ms: number;
  /** The handler's first line, when the span's code attributes name it. */
  readonly source?: { readonly file: string; readonly line: number };
  readonly fn?: string;
}

/**
 * A SERVER span's method and path with the ids taken out, for one that names no route: Django
 * leaves out the home page's, whose route is an empty string.
 */
function requestPath(span: Span): string | undefined {
  const method = first(span.attributes, 'http.request.method', 'http.method') ?? 'GET';
  const target =
    first(span.attributes, 'url.path', 'http.target') ??
    URL.parse(first(span.attributes, 'url.full', 'http.url') ?? '')?.pathname;
  const key = target?.startsWith('/') === true ? callKey(method, `http://app${target}`) : undefined;
  return key?.replace(' app/', ' /').slice(0, 200);
}

/** At most this many routes are kept per run: a route is a template, so an app has few. */
const MAX_HANDLERS = 200;

function handlersOf(spans: readonly Span[], options: SpanRunOptions): HandlerTime[] {
  const byRoute = new Map<string, HandlerTime>();
  for (const span of spans) {
    if (span.scope === PAIRRUN_SCOPE || span.kind !== SPAN_KIND.server) continue;
    const route = serverRoute(span, new Map()) ?? requestPath(span);
    if (route === undefined) continue;
    const sofar = byRoute.get(route);
    if (sofar === undefined && byRoute.size >= MAX_HANDLERS) continue;
    const source = sofar?.source ?? spanSource(span, options)?.frames[0];
    const fn = sofar?.fn ?? first(span.attributes, 'code.function.name', 'code.function');
    byRoute.set(route, {
      route,
      count: (sofar?.count ?? 0) + 1,
      ms: (sofar?.ms ?? 0) + Math.max(0, span.end - span.start),
      ...(source === undefined ? {} : { source: { file: source.file, line: source.line } }),
      ...(fn === undefined ? {} : { fn: fn.slice(0, 200) }),
    });
  }
  return [...byRoute.values()].sort((a, b) => (a.route < b.route ? -1 : 1));
}

export interface SpanRun {
  /** The queries from spans, per step; undefined when no database span was in the run. */
  readonly queries?: RunQueries;
  /** The outgoing calls, per step; undefined when no call span was in the run. */
  readonly calls?: RunServerCalls;
  /** Each database system seen, and whose spans were kept for it. */
  readonly systems: Readonly<Record<string, SpanSource>>;
  /** Whose call spans were kept, when there were any. */
  readonly callsFrom?: SpanSource;
  /** The app's own request handlers (§13 D6g), when it sent spans for its requests. */
  readonly handlers?: readonly HandlerTime[];
  /** How many spans were in the run's window. */
  readonly spans: number;
}

function text(value: SpanValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function first(
  attributes: Readonly<Record<string, SpanValue>>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = attributes[key];
    if (typeof value === 'string' && value !== '') return value;
    if (typeof value === 'number') return String(value);
  }
  return undefined;
}

/** The span's database system, lower case, aliases resolved; undefined when it isn't a query. */
export function spanSystem(span: Span): string | undefined {
  const raw = text(span.attributes['db.system.name']) ?? text(span.attributes['db.system']);
  if (raw === undefined) return undefined;
  const system = raw.toLowerCase();
  return SYSTEM_ALIASES[system] ?? system;
}

/** Values out of a name that isn't SQL (an operation, a collection). */
function cleanWord(word: string): string {
  return normalizeSql(word).replace(/\s+/g, ' ').slice(0, 120);
}

/** A database span's shape, or undefined when it has nothing to go by or only manages the session. */
export function queryShape(span: Span, system: string): string | undefined {
  const raw = first(span.attributes, 'db.query.text', 'db.statement');
  if (raw !== undefined && SQL_SYSTEMS.has(system)) {
    // Python drivers' placeholders (`%s`, `%(id)s`) are values, like `?` and `$1`.
    const sql = normalizeSql(raw.replace(/(?<=[\s(,=<>])%(?:\(\w+\))?s\b/g, '?'));
    return sql === '' || isSessionStatement(sql) ? undefined : sql;
  }
  const operation = first(span.attributes, 'db.operation.name', 'db.operation');
  const collection = first(
    span.attributes,
    'db.collection.name',
    'db.mongodb.collection',
    'db.sql.table',
    'db.cassandra.table',
  );
  const parts = [operation, collection].flatMap((part) =>
    part === undefined ? [] : [cleanWord(part)],
  );
  if (parts.length === 0) {
    // A non-SQL text (a Redis command line): its first word is the operation.
    const word = raw?.trim().split(/\s+/)[0];
    if (word === undefined || SQL_SYSTEMS.has(system)) return undefined;
    parts.push(cleanWord(word));
  }
  return [system, ...parts].join(' ');
}

/** An outgoing HTTP span's method and URL, or undefined when it isn't one. */
function callOf(span: Span): { method: string; url: string } | undefined {
  if (span.kind !== SPAN_KIND.client) return undefined;
  const method = first(span.attributes, 'http.request.method', 'http.method');
  if (method === undefined) return undefined;
  const full = first(span.attributes, 'url.full', 'http.url');
  if (full !== undefined) return { method, url: full };
  const host = first(span.attributes, 'server.address', 'net.peer.name');
  if (host === undefined) return undefined;
  const port = first(span.attributes, 'server.port', 'net.peer.port');
  const path = first(span.attributes, 'url.path', 'http.target') ?? '/';
  const scheme = first(span.attributes, 'url.scheme', 'http.scheme') ?? 'http';
  return { method, url: `${scheme}://${host}${port === undefined ? '' : `:${port}`}${path}` };
}

/** `GET api.example.com/users/:id`, or undefined for a URL that isn't one. */
/** This machine's own addresses. */
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|host\.docker\.internal)$/;

export function callKey(method: string, url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  // A service on this machine gets a port of its own on each side (pairrun's, or a random
  // one), so its port isn't part of the key: the same call would differ between the sides.
  if (LOOPBACK.test(parsed.hostname)) parsed.port = '';
  // No query string at all: names can be values too on a server's own calls.
  const normalized = normalizeUrl(`${parsed.origin}${parsed.pathname}`);
  return `${method.toUpperCase()} ${normalized}`;
}

function hostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const port = parsed.port === '' ? (parsed.protocol === 'https:' ? '443' : '80') : parsed.port;
    return `${parsed.hostname}:${port}`;
  } catch {
    return undefined;
  }
}

/** `localhost:3000`, `127.0.0.1:3000` and `[::1]:3000` are one place. */
function sameHost(a: string, b: string): boolean {
  const local = (host: string): string =>
    host.replace(
      /^(localhost|127\.0\.0\.1|\[::1\]|::1|0\.0\.0\.0|host\.docker\.internal):/,
      'local:',
    );
  return local(a) === local(b);
}

/** The route of the nearest SERVER ancestor (`GET /products/[slug]`), when one names it. */
function serverRoute(span: Span, byId: ReadonlyMap<string, Span>): string | undefined {
  let current: Span | undefined = span;
  for (let hops = 0; current !== undefined && hops < 64; hops++) {
    if (current.kind === SPAN_KIND.server) {
      const route = first(current.attributes, 'http.route');
      if (route === undefined) return undefined;
      const method = first(current.attributes, 'http.request.method', 'http.method');
      // A route is a template already (`/notes/{id}`, `/notes/:id`): only a query string goes,
      // and the `?` of a regex route (`^notes/(?P<pk>\d+)/$`) or of `/:id?` isn't one. Django's
      // routes have no first slash (`projects/<int:id>`).
      const template = route.replace(/(?<!\()\?[\w.~%[\]-]+=.*$/s, '');
      const path = `/${template.replace(/^\//, '')}`.slice(0, 200);
      return method === undefined ? path : `${method.toUpperCase()} ${path}`;
    }
    current = current.parentSpanId === undefined ? undefined : byId.get(current.parentSpanId);
  }
  return undefined;
}

/** A path from an app's own span, relative to the app's folder; undefined when it can't be. */
export function relativeSpanPath(
  path: string,
  roots: readonly string[],
  topFolders: readonly string[] = [],
): string | undefined {
  let file = path.replaceAll('\\', '/');
  if (file.startsWith('file://')) {
    try {
      file = decodeURIComponent(new URL(file).pathname);
    } catch {
      return undefined;
    }
  }
  if (file.split('/').includes('node_modules')) return undefined;
  if (/^(?:\/|[a-z]:\/)/i.test(file)) {
    const root = roots
      .map((r) => r.replaceAll('\\', '/').replace(/\/+$/, ''))
      .filter((r) => r !== '' && file.startsWith(`${r}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (root !== undefined) file = file.slice(root.length + 1);
    else {
      const parts = file.split('/');
      const at = parts.findIndex((part) => topFolders.includes(part));
      if (at < 0) return undefined;
      file = parts.slice(at).join('/');
    }
  }
  file = file.replace(/^\.\//, '');
  if (file === '' || file.split('/').includes('..')) return undefined;
  return file;
}

/** Frames of a `code.stacktrace` (V8 or Python or Go style lines) that resolve to the app's files. */
function stackTraceFrames(
  trace: string,
  roots: readonly string[],
  topFolders: readonly string[],
): QueryFrame[] {
  const frames: QueryFrame[] = [];
  for (const line of trace.split('\n')) {
    const match =
      /\(?((?:file:\/\/)?[^\s()]+?):(\d+)(?::\d+)?\)?\s*$/.exec(line.trim()) ??
      /File "([^"]+)", line (\d+)/.exec(line);
    if (match === null) continue;
    const file = relativeSpanPath(match[1] ?? '', roots, topFolders);
    const lineNumber = Number(match[2]);
    if (file !== undefined && lineNumber > 0) frames.push({ file, line: lineNumber });
    if (frames.length >= 8) break;
  }
  return frames;
}

/** Where a span came from: pairrun's tags, or the app's code attributes. */
function spanSource(span: Span, options: SpanRunOptions): SqlSource | undefined {
  const { attributes } = span;
  if (span.scope === PAIRRUN_SCOPE) {
    const frames = text(attributes['pairrun.source']);
    const packages = text(attributes['pairrun.packages']);
    return frames === undefined && packages === undefined
      ? undefined
      : sourceFromTags(frames, packages);
  }
  const topFolders = options.topFolders ?? [];
  const trace = text(attributes['code.stacktrace']);
  if (trace !== undefined) {
    const frames = stackTraceFrames(trace, options.roots, topFolders);
    if (frames.length > 0) return { frames, packages: [] };
  }
  const path = first(attributes, 'code.file.path', 'code.filepath');
  const line = Number(first(attributes, 'code.line.number', 'code.lineno'));
  if (path === undefined || !(line > 0)) return undefined;
  const file = relativeSpanPath(path, options.roots, topFolders);
  return file === undefined ? undefined : { frames: [{ file, line }], packages: [] };
}

/** The spans of one run, made into queries and calls. */
export function spansToRun(spans: readonly Span[], options: SpanRunOptions): SpanRun {
  const marks = [...options.marks].sort((a, b) => a.index - b.index);
  const opening = marks[0];
  const closing = marks.at(-1);
  if (opening === undefined || closing === undefined || marks.length < 2) {
    return { systems: {}, spans: 0 };
  }
  const inRun = spans.filter((span) => span.start >= opening.sentAt && span.start < closing.sentAt);
  const byId = new Map(inRun.map((span) => [span.spanId, span]));

  // Which spans win (D6c): the app's own, for each kind it sent.
  const appSystems = new Set<string>();
  let appCalls = false;
  for (const span of inRun) {
    if (span.scope === PAIRRUN_SCOPE) continue;
    const system = spanSystem(span);
    if (system !== undefined) appSystems.add(system);
    else if (callOf(span) !== undefined) appCalls = true;
  }

  const stepOf = (time: number): number =>
    marks.findLastIndex((mark, index) => index < marks.length - 1 && mark.sentAt <= time);

  const queriesPerMark = marks.map((): Query[] => []);
  const callsPerMark = marks.map((): Query[] => []);
  const systems: Record<string, SpanSource> = {};
  let callsFrom: SpanSource | undefined;
  for (const span of inRun) {
    const mine = span.scope === PAIRRUN_SCOPE;
    const system = spanSystem(span);
    if (system !== undefined) {
      if (system === 'postgresql' && options.logOn) continue;
      if (mine && appSystems.has(system)) continue;
      systems[system] ??= mine ? 'pairrun' : 'app';
      if (span.error) continue;
      const shape = queryShape(span, system);
      if (shape === undefined) continue;
      const route = serverRoute(span, byId) ?? requestRoute(span.start, options.requests);
      const source = spanSource(span, options);
      queriesPerMark[stepOf(span.start)]?.push({
        sql: shape,
        system,
        start: span.start,
        end: span.end,
        ...(route === undefined ? {} : { route }),
        ...(source === undefined ? {} : { source }),
      });
      continue;
    }
    const call = callOf(span);
    if (call === undefined) continue;
    if (mine && appCalls) continue;
    const host = hostOf(call.url);
    if (host === undefined || options.ownHosts.some((own) => sameHost(own, host))) continue;
    const key = callKey(call.method, call.url);
    if (key === undefined) continue;
    callsFrom ??= mine ? 'pairrun' : 'app';
    const route = serverRoute(span, byId) ?? requestRoute(span.start, options.requests);
    const source = spanSource(span, options);
    callsPerMark[stepOf(span.start)]?.push({
      sql: key,
      start: span.start,
      end: span.end,
      ...(route === undefined ? {} : { route }),
      ...(source === undefined ? {} : { source }),
    });
  }

  const open = marks.slice(0, -1);
  const names = [...new Set(open.map((mark) => mark.step))];
  const perStep = (lists: Query[][]): { step: string; list: Query[] }[] =>
    names
      .map((step) => ({
        step,
        list: open.flatMap((mark, index) => (mark.step === step ? (lists[index] ?? []) : [])),
      }))
      .filter((entry) => entry.step !== '' || entry.list.length > 0 || names.length === 1);

  const hasQueries =
    queriesPerMark.some((list) => list.length > 0) || Object.keys(systems).length > 0;
  const handlers = handlersOf(inRun, options);
  const hasCalls = callsFrom !== undefined;
  const queries: RunQueries | undefined = hasQueries
    ? { steps: perStep(queriesPerMark).map(({ step, list }) => stepQueries(step, list)) }
    : undefined;
  const calls: RunServerCalls | undefined = hasCalls
    ? {
        steps: perStep(callsPerMark).map(({ step, list }): StepCalls => {
          const grouped = stepQueries(step, list);
          return {
            step,
            calls: grouped.queries.map(
              ({ sql, count, ms, route, stack, otherStacks, packages }): CallCount => ({
                key: sql,
                count,
                ms,
                ...(route === undefined ? {} : { route }),
                ...(stack === undefined ? {} : { stack }),
                ...(otherStacks === undefined ? {} : { otherStacks }),
                ...(packages === undefined ? {} : { packages }),
              }),
            ),
            ms: grouped.ms,
          };
        }),
      }
    : undefined;
  return {
    ...(queries === undefined ? {} : { queries }),
    ...(calls === undefined ? {} : { calls }),
    systems,
    ...(handlers.length === 0 ? {} : { handlers }),
    ...(callsFrom === undefined ? {} : { callsFrom }),
    spans: inRun.length,
  };
}

/**
 * The Postgres log's queries and the spans' together, step by step (D6d). Steps keep the
 * log's order, then any step only the spans had. When the log's run is per flow (a marker
 * was missing), the spans' queries join its one entry.
 */
export function mergeRunQueries(
  log: RunQueries | undefined,
  spans: RunQueries | undefined,
): RunQueries | undefined {
  if (log === undefined) return spans;
  if (spans === undefined) return log;
  if (log.perFlow === true) {
    const all = spans.steps.flatMap((step) => step.queries);
    const [only] = log.steps;
    return {
      steps: [
        {
          step: '',
          queries: [...(only?.queries ?? []), ...all].sort(byShape),
          ms: (only?.ms ?? 0) + spans.steps.reduce((sum, step) => sum + step.ms, 0),
        },
      ],
      perFlow: true,
    };
  }
  const steps = log.steps.map((step) => {
    const extra = spans.steps.find((s) => s.step === step.step);
    return extra === undefined
      ? step
      : {
          step: step.step,
          queries: [...step.queries, ...extra.queries].sort(byShape),
          ms: step.ms + extra.ms,
        };
  });
  for (const step of spans.steps) {
    if (!log.steps.some((s) => s.step === step.step)) steps.push(step);
  }
  return { steps };
}

function byShape(a: { sql: string; system?: string }, b: { sql: string; system?: string }): number {
  if (a.sql !== b.sql) return a.sql < b.sql ? -1 : 1;
  const x = a.system ?? '';
  const y = b.system ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}
