/**
 * Reads and checks `pairrun.yml` (spec A2): how to start the app, with plain
 * commands (A9) or Docker Compose (A3), and which flows to run (B1, B4), plus
 * the smaller settings (B3 auth, C12 network, D1 thresholds, G6 blocking,
 * G13 comment, I4 artifacts, J6 quick mode).
 *
 * The file is read as YAML nodes, not just plain values, so every problem can
 * name its line and column. Problems are collected, not thrown one at a time,
 * so one run shows every mistake in the file. Settings this version reads but
 * doesn't act on yet come back as plain-English `notes`.
 */

import { posix } from 'node:path';

import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  visit,
  type Document,
  type ErrorCode,
  type YAMLError,
} from 'yaml';

/** The config file's name, at the root of the repo. */
export const CONFIG_FILE = 'pairrun.yml';

/** Everything `pairrun.yml` says, with every default filled in. Plain data, no YAML nodes. */
/** Merged PRs the comment's history reads back (spec §13 H2). */
export const DEFAULT_HISTORY = 20;

export interface PairrunConfig {
  readonly version: 1;
  readonly app: AppConfig;
  /** At least one. */
  readonly flows: readonly FlowEntry[];
  /** `setup` is a path relative to the folder of `pairrun.yml` (B3). */
  readonly auth?: { readonly setup: string };
  readonly network: {
    /** Third-party hosts that aren't blocked (C12), lowercased. Default none. */
    readonly allow: readonly string[];
    /**
     * From `third_party` (spec §13 C7): other sites blocked (C12) or recorded once in the
     * warm-ups and replayed to both sides. Default 'block'.
     */
    readonly thirdParty: 'block' | 'replay';
  };
  /**
   * From `load` (spec §13 D5): a load run on the API calls both sides' flows made, after the
   * memory runs, warn-only. Missing when off (the default).
   */
  readonly load?: LoadConfig;
  /** The user's floors (D1). A metric left out keeps its default floor. Default {}. */
  readonly thresholds: ThresholdFloors;
  /**
   * The repo's calibration (G6, E3): per flow and metric, how much the paired
   * differences spread in A/A runs, as `pairrun calibrate-report` prints it.
   * Default {}: Δ then comes from each run's own pairs.
   */
  readonly noise: NoiseLevels;
  /**
   * When and on what the `noise:` block was measured (E9), as `calibrate-report --write` writes
   * it. Missing for a hand calibration (or none).
   */
  readonly calibration?: CalibrationInfo;
  readonly run: {
    /** Default 'full'. */
    readonly mode: 'full' | 'quick';
    /** Measure draft PRs too. Default false. */
    readonly drafts: boolean;
    /** Default 'none'. */
    readonly profile: 'none' | 'mid-phone';
    /**
     * When to look for the commit behind a ⛔ (spec §13 F7a): `on-request` (`/pairrun bisect`)
     * or `auto`, after every ⛔ in the same job. Default 'on-request'.
     */
    readonly bisect: 'on-request' | 'auto';
  };
  /**
   * From `test_id_attribute` (B1b): the attribute `getByTestId` matches in flows, like the
   * app's own Playwright config sets it. Undefined: Playwright's default, `data-testid`.
   */
  readonly testIdAttribute?: string;
  /** When to post a PR comment (G13). Default 'changes'. */
  readonly comment: 'changes' | 'always' | 'never';
  /** `on`/`off` or true/false in the file (G6). Default false. */
  readonly blocking: boolean;
  /**
   * Who may use `/pairrun` commands in PR comments (spec §13 G8b): people with this access or
   * more, or `off`. Read from the default branch. Default 'write'.
   */
  readonly commands: 'write' | 'maintain' | 'admin' | 'off';
  /** From `review_comments` (G9): line comments on the changed lines a finding names. Default true. */
  readonly reviewComments: boolean;
  /**
   * From `history` (spec §13 H2): how many merged PRs' results the comment adds up as a second
   * signal, 0 to 50; 0 turns it off. Read from the default branch. Default 20.
   */
  readonly history: number;
  /** File patterns whose changes never need a run. Default: Markdown files, docs/, test files. */
  readonly ignore: readonly string[];
  /** From `retention_days`, a whole number from 1 to 90 (I4). */
  readonly artifacts: { readonly retentionDays?: number };
  /**
   * Plain-English notes about settings this version reads but doesn't act on
   * yet, like "run.profile is mid-phone, but that profile isn't built yet:
   * pairrun runs without a slowdown". One per setting.
   */
  readonly notes: readonly string[];
}

/** The load run's settings (spec §13 D5), with defaults filled in. */
export interface LoadConfig {
  /** Connections sending at once, 1–64. Default 8. */
  readonly connections: number;
  /** Seconds per burst, 2–30. Default 5. */
  readonly seconds: number;
  /** Pairs of bursts, 4–20. Default 8. */
  readonly pairs: number;
  /** Load POST, PUT, PATCH and DELETE calls too. Default false: GET and HEAD only. */
  readonly writes: boolean;
}

/** The load run's defaults (spec §13 D5). */
export const DEFAULT_LOAD: LoadConfig = { connections: 8, seconds: 5, pairs: 8, writes: false };

/** How pairrun starts each side's app: plain commands or a Compose service. */
export type AppConfig = CommandsApp | ComposeApp;

interface AppCommon {
  /** A path polled until it answers 200. Default '/'. Always starts with `/`. */
  readonly ready: string;
  /** A shell command that fills the database. */
  readonly seed?: string;
  /**
   * From `seed_scale` (spec §13 A5): a whole number from 1 to 10,000, passed to the seed as
   * `PAIRRUN_SEED_SCALE`, so it can make more rows and slow queries show. The seed decides
   * what it means. Missing when the file doesn't set it: the variable isn't set.
   */
  readonly seedScale?: number;
  readonly database?: {
    /** The Postgres, MySQL or MariaDB service in the Compose file(s). */
    readonly service: string;
    /** From `url_env`: the variable that holds the database's address. Default 'DATABASE_URL'. */
    readonly urlEnv: string;
    /**
     * Whether pairrun counts the database's queries (spec D3). For that it adds a few logging
     * flags to the database service's command. Set to false to leave the database command alone
     * and switch the query probe off. Default true. Postgres only: MySQL's are counted from spans.
     */
    readonly queries: boolean;
    /**
     * From `explain` (spec §13 D3.4c): whether pairrun runs `ANALYZE` before the snapshot and
     * asks Postgres for the plans of the queries that got slower. Default true.
     */
    readonly explain: boolean;
  };
  /** Names of environment variables the app needs (I5). Default none. */
  readonly secrets: readonly string[];
  /**
   * From `unset` (spec §13 M35): variables of the shell or workflow pairrun runs in that the app's
   * commands don't get: names, or their beginnings, like `SPRING*`. Left out when the file has none.
   */
  readonly unset?: readonly string[];
  /**
   * From `reset` (C5b): Compose service name → a shell command run in that service's
   * container before every run, right after the database reset (a Redis `FLUSHALL`, say).
   * Left out when the file has none: only the database is reset.
   */
  readonly reset?: Readonly<Record<string, string>>;
  /**
   * From `query_source` (F1b): whether pairrun loads its query-source preload into the app
   * (`NODE_OPTIONS`), so each node-postgres query names the lines that sent it. Set only when
   * the file turns it off; missing means on.
   */
  readonly querySource?: false;
  /**
   * From `otel` (spec §13 D6f): whether each side gets an OpenTelemetry receiver, the app the
   * `OTEL_*` variables that point at it, and pairrun's preload makes spans. Set only when the
   * file turns it off; missing means on.
   */
  readonly otel?: false;
}

/** Plain commands (spec A9): `app.start` is set. */
export interface CommandsApp extends AppCommon {
  readonly mode: 'commands';
  /** A shell command. */
  readonly build?: string;
  /** A shell command. The app must listen on the port in $PORT. */
  readonly start: string;
  /** A Compose file with backing services only (the database), relative path. */
  readonly services?: string;
  /**
   * From `sqlite` (spec §13 M39): the app's SQLite files, relative paths. Saved after the seed and
   * put back before every run. Left out when the file has none.
   */
  readonly sqlite?: readonly string[];
  /**
   * Accepted because the spec's example shows it, but not used: pairrun picks
   * the ports and sets $PORT.
   */
  readonly port?: number;
}

/** Docker Compose (spec A3): `app.compose` is set. */
export interface ComposeApp extends AppCommon {
  readonly mode: 'compose';
  /** The Compose file, relative path. */
  readonly compose: string;
  /** The app's service in it. */
  readonly service: string;
  /** The port the app listens on inside its container, 1 to 65535. */
  readonly port: number;
}

/** One flow to run: a Playwright test file (B1), or one page of the app (B4). */
export type FlowEntry =
  | { readonly kind: 'file'; readonly file: string; readonly memory: boolean }
  | { readonly kind: 'url'; readonly url: string; readonly memory: boolean };

/**
 * Floors per metric (spec D1). lcp, fcp, ttfb, inp: a percentage ("5%" or 5 → 5).
 * cls: absolute (0.02).
 */
export type ThresholdFloors = Readonly<
  Partial<Record<'lcp' | 'cls' | 'fcp' | 'ttfb' | 'inp', number>>
>;

/** The metrics a `noise:` block can name (lowercase, like `thresholds`). */
export type NoiseMetric = 'lcp' | 'cls' | 'fcp' | 'ttfb' | 'main_thread_cpu' | 'server_cpu';

/**
 * `noise:` (G6): flow name → metric → the spread of the paired differences, a
 * percentage for times ("6.1%" → 6.1) and an absolute value for CLS (0.004).
 */
export type NoiseLevels = Readonly<Record<string, Readonly<Partial<Record<NoiseMetric, number>>>>>;

/** `calibration:` (E9): the date, how many A/A comparisons, and the setup's fingerprint. */
export interface CalibrationInfo {
  /** YYYY-MM-DD. */
  readonly date: string;
  readonly comparisons: number;
  /** 16 lowercase hex characters, from `calibrationFingerprint`. */
  readonly fingerprint: string;
}

/** One mistake in the file. */
export interface ConfigProblem {
  /** Where in the settings, e.g. 'app.port' or 'flows[2].file'. Empty for the file as a whole. */
  readonly path: string;
  /** 1-based line. Missing when there's nothing to point at, like a top-level key left out. */
  readonly line?: number;
  /** 1-based column. */
  readonly column?: number;
  /** What's wrong, written to follow the path: 'must be a whole number from 1 to 65535'. */
  readonly message: string;
}

/**
 * Every problem found in the file, not just the first. The message has one
 * line per problem, sorted by line:
 * `pairrun.yml:12:3: app.port must be a whole number from 1 to 65535`.
 */
export class ConfigFileError extends Error {
  override name = 'ConfigFileError';
  readonly problems: readonly ConfigProblem[];

  constructor(
    problems: readonly ConfigProblem[],
    readonly fileName: string = CONFIG_FILE,
  ) {
    const sorted = problems.toSorted(byPlace);
    super(sorted.map((problem) => formatProblem(fileName, problem)).join('\n'));
    this.problems = sorted;
  }
}

/**
 * Parses and checks a `pairrun.yml`, and returns its settings with every
 * default filled in. `fileName` is only used in messages. Throws a
 * `ConfigFileError` that lists every problem in the file.
 */
export function parseConfig(text: string, fileName: string = CONFIG_FILE): PairrunConfig {
  const lines = new LineCounter();
  const doc = parseDocument(text, { prettyErrors: false, uniqueKeys: true, lineCounter: lines });
  const reader = new Reader(lines, doc);
  const config = readDocument(reader, doc);
  if (config === undefined || reader.problems.length > 0) {
    throw new ConfigFileError(reader.problems, fileName);
  }
  return config;
}

// ---------------------------------------------------------------------------
// Defaults and known keys
// ---------------------------------------------------------------------------

const DEFAULT_READY = '/';
const DEFAULT_URL_ENV = 'DATABASE_URL';
const DEFAULT_IGNORE = ['**/*.md', 'docs/**', '**/*.test.*'];

// The keys allowed at each level, in the order the spec lists them.
const TOP_KEYS = [
  'version',
  'app',
  'flows',
  'auth',
  'network',
  'thresholds',
  'noise',
  'calibration',
  'run',
  'comment',
  'blocking',
  'ignore',
  'artifacts',
  'test_id_attribute',
  'commands',
  'review_comments',
  'history',
  'load',
] as const;
const APP_KEYS = [
  'build',
  'start',
  'compose',
  'service',
  'port',
  'ready',
  'services',
  'seed',
  'seed_scale',
  'secrets',
  'unset',
  'database',
  'reset',
  'sqlite',
  'query_source',
  'otel',
] as const;
const DATABASE_KEYS = ['service', 'url_env', 'queries', 'explain'] as const;
const FLOW_KEYS = ['file', 'url', 'memory'] as const;
const AUTH_KEYS = ['setup'] as const;
const NETWORK_KEYS = ['allow', 'third_party'] as const;
const THIRD_PARTY_CHOICES = ['block', 'replay'] as const;
const LOAD_KEYS = ['connections', 'seconds', 'pairs', 'writes'] as const;
const METRICS: readonly (keyof ThresholdFloors)[] = ['lcp', 'cls', 'fcp', 'ttfb', 'inp'];
const NOISE_METRICS: readonly NoiseMetric[] = [
  'lcp',
  'cls',
  'fcp',
  'ttfb',
  'main_thread_cpu',
  'server_cpu',
];
const CALIBRATION_KEYS = ['date', 'comparisons', 'fingerprint'] as const;
const RUN_KEYS = ['mode', 'drafts', 'profile', 'bisect'] as const;
const ARTIFACTS_KEYS = ['retention_days'] as const;

/** Every key pairrun.yml allows, by section. The JSON Schema's test checks it lists the same ones. */
export const CONFIG_KEYS = {
  top: TOP_KEYS,
  app: APP_KEYS,
  database: DATABASE_KEYS,
  flow: FLOW_KEYS,
  auth: AUTH_KEYS,
  network: NETWORK_KEYS,
  load: LOAD_KEYS,
  thresholds: METRICS,
  noise: NOISE_METRICS,
  calibration: CALIBRATION_KEYS,
  run: RUN_KEYS,
  artifacts: ARTIFACTS_KEYS,
} as const;

const RUN_MODES = ['full', 'quick'] as const;
const RUN_PROFILES = ['none', 'mid-phone'] as const;
const RUN_BISECTS = ['on-request', 'auto'] as const;
const COMMENT_CHOICES = ['changes', 'always', 'never'] as const;

/** Plain-command keys that make no sense next to `app.compose`, and what to say about each. */
const COMMANDS_ONLY = [
  ['build', 'is for plain commands; with app.compose, the Compose file builds the app'],
  [
    'services',
    'is for plain commands; with app.compose, put the backing services (like the database) in that Compose file',
  ],
  ['sqlite', "is for plain commands; with app.compose, the file is inside the app's container"],
] as const;

/** A suggestion is offered for an unknown key at most this many edits from a known one. */
const MAX_TYPO_EDITS = 2;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** An HTML attribute name as people write them: data-test, data-qa, qa_id, x:id. */
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/;
const ATTRIBUTE = 'an HTML attribute name, like data-test (letters, digits, -, _, : and .)';
const HOST_PATTERN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;

// What each kind of value must be, as the start of "must be …" messages.
const A_MAPPING = 'a mapping (key: value lines)';
const RELATIVE_PATH = `a path relative to ${CONFIG_FILE}`;
const ENV_VAR_NAME =
  'an environment variable name, like DATABASE_URL (letters, digits and _, not starting with a digit)';
const HOST_NAME = 'a host name like example.com or *.example.com (no https://, port or path)';

/** Plainer words for common YAML mistakes. Other errors keep the yaml library's own wording. */
const PLAIN_YAML_ERRORS: Partial<Record<ErrorCode, string>> = {
  TAB_AS_INDENT: "Tabs can't be used to indent; use spaces",
  MULTILINE_IMPLICIT_KEY: 'A key must be followed by a colon on the same line, like "app:"',
  BLOCK_AS_IMPLICIT_KEY: 'A value that contains ": " must be in quotes',
  BAD_SCALAR_START: 'A value that starts with @ or ` must be in quotes',
  MULTIPLE_DOCS: 'The file holds more than one YAML document (split by ---); keep just one',
};

// ---------------------------------------------------------------------------
// The reader: walks YAML nodes and collects problems
// ---------------------------------------------------------------------------

/** One value in the file, with where it sits. */
interface Entry {
  /** Where it sits in the settings, like 'app.port' or 'flows[2]'. Empty for the whole file. */
  readonly path: string;
  /**
   * What a problem about the entry as a whole points at: its key, or the list
   * item itself. Undefined for the whole file, which has no single place.
   */
  readonly at: unknown;
  /** The YAML node. Null (or a null scalar) when the key has nothing after it. */
  readonly value: unknown;
}

/**
 * Collects problems while the settings are read. Each read method checks one
 * kind of value. A wrong value is recorded as a problem and read as undefined,
 * so reading carries on and every problem in the file is found.
 */
class Reader {
  readonly problems: ConfigProblem[] = [];
  readonly #lines: LineCounter;
  readonly #doc: Document.Parsed;

  constructor(lines: LineCounter, doc: Document.Parsed) {
    this.#lines = lines;
    this.#doc = doc;
  }

  /** Records a problem, pointing at `node` when it has a place in the file. */
  report(path: string, message: string, node?: unknown): void {
    const offset = isNode(node) ? node.range?.[0] : undefined;
    this.#add(path, message, offset);
  }

  /** Records a YAML syntax error at the place the yaml library found it. */
  yamlError(doc: Document.Parsed, error: YAMLError): void {
    this.#add('', `YAML syntax error: ${plainYamlMessage(doc, error)}`, error.pos[0]);
  }

  /** Records that a value isn't what its setting needs, and shows what was found. */
  wrongValue(entry: Entry, expected: string): void {
    const value = entry.value;
    if (isAlias(value) && value.resolve(this.#doc) !== undefined) {
      // A real alias to an anchor (&name) set earlier in the file: meant, but
      // not supported, because every value must be readable where it stands.
      this.report(
        entry.path,
        `is a YAML alias (*${value.source}); aliases aren't supported in ${CONFIG_FILE}: write the value out`,
        value,
      );
    } else if (isAlias(value)) {
      // An unquoted value that starts with * (like *.example.com or **/*.md) with
      // no anchor of that name is a slip: it was meant as text.
      const quoted = JSON.stringify(`*${value.source}`);
      this.report(
        entry.path,
        `starts with *, so YAML reads it as an alias: put it in quotes, like ${quoted}`,
        value,
      );
    } else if (isEmpty(value)) {
      this.report(entry.path, `must be ${expected}, but it's empty`, entry.at);
    } else {
      this.report(entry.path, `must be ${expected}, not ${describe(value)}`, value);
    }
  }

  /**
   * Reads a mapping and returns its entries by key. Keys it doesn't know are
   * reported, with the nearest known key as a suggestion.
   */
  mapping<K extends string>(
    entry: Entry | undefined,
    known: readonly K[],
    expected = A_MAPPING,
  ): ReadonlyMap<K, Entry> | undefined {
    if (entry === undefined) return undefined;
    const node = entry.value;
    if (!isMap(node)) {
      this.wrongValue(entry, expected);
      return undefined;
    }
    const fields = new Map<K, Entry>();
    for (const pair of node.items) {
      const name = keyName(pair.key);
      const path = joinPath(entry.path, name);
      if (isOneOf(name, known)) {
        fields.set(name, { path, at: pair.key, value: pair.value });
      } else {
        this.report(path, unknownKeyMessage(entry.path, name, known), pair.key);
      }
    }
    return fields;
  }

  /** The entry for a key that must be there. A missing key is reported at its parent's key. */
  required<K extends string>(
    fields: ReadonlyMap<K, Entry>,
    parent: Entry,
    key: K,
    message: string,
  ): Entry | undefined {
    const entry = fields.get(key);
    if (entry === undefined) this.report(joinPath(parent.path, key), message, parent.at);
    return entry;
  }

  /** Reads a list. Each item gets an entry with its own path, like 'flows[2]'. */
  list(entry: Entry | undefined, expected: string): Entry[] | undefined {
    if (entry === undefined) return undefined;
    const node = entry.value;
    if (!isSeq(node)) {
      this.wrongValue(entry, expected);
      return undefined;
    }
    return node.items.map((item, index) => ({
      path: `${entry.path}[${String(index)}]`,
      at: item,
      value: item,
    }));
  }

  /** Reads text with something in it, like a shell command or a service name. */
  text(entry: Entry | undefined, expected: string): string | undefined {
    if (entry === undefined) return undefined;
    const value = scalarValue(entry.value);
    if (typeof value === 'string' && value.trim() !== '') return value;
    this.wrongValue(entry, expected);
    return undefined;
  }

  /** Reads a whole number from `min` to `max`. */
  wholeNumber(entry: Entry | undefined, min: number, max: number): number | undefined {
    if (entry === undefined) return undefined;
    const value = scalarValue(entry.value);
    if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) {
      return value;
    }
    this.wrongValue(entry, `a whole number from ${String(min)} to ${String(max)}`);
    return undefined;
  }

  /** Reads true or false. (YAML reads `yes`, `no`, `on` and `off` as text.) */
  flag(entry: Entry | undefined): boolean | undefined {
    if (entry === undefined) return undefined;
    const value = scalarValue(entry.value);
    if (typeof value === 'boolean') return value;
    this.wrongValue(entry, 'true or false');
    return undefined;
  }

  /** Reads one of a few fixed words, like `full` or `quick`. */
  choice<T extends string>(entry: Entry | undefined, choices: readonly T[]): T | undefined {
    if (entry === undefined) return undefined;
    const value = scalarValue(entry.value);
    if (isOneOf(value, choices)) return value;
    this.wrongValue(entry, joinOr(choices));
    return undefined;
  }

  #add(path: string, message: string, offset: number | undefined): void {
    if (offset === undefined) {
      this.problems.push({ path, message });
      return;
    }
    const { line, col } = this.#lines.linePos(offset);
    this.problems.push({ path, line, column: col, message });
  }
}

// ---------------------------------------------------------------------------
// The settings, section by section
// ---------------------------------------------------------------------------

/** Checks the document as a whole, then reads the settings in it. */
function readDocument(r: Reader, doc: Document.Parsed): PairrunConfig | undefined {
  // A file YAML can't read gives only its syntax errors: checking the settings
  // of a half-read file would pile confusing problems on top.
  if (doc.errors.length > 0) {
    for (const error of doc.errors) r.yamlError(doc, error);
    return undefined;
  }
  const root = doc.contents;
  if (isEmpty(root)) {
    r.report('', 'the file is empty: it needs at least version, app and flows');
    return undefined;
  }
  if (!isMap(root)) {
    const found = describe(root);
    r.report('', `the file must hold settings as key: value lines, not ${found}`, root);
    return undefined;
  }
  return readSettings(r, { path: '', at: undefined, value: root });
}

function readSettings(r: Reader, root: Entry): PairrunConfig | undefined {
  const top = r.mapping(root, TOP_KEYS);
  if (top === undefined) return undefined;

  const versionEntry = r.required(top, root, 'version', 'is required: add version: 1');
  const appEntry = r.required(
    top,
    root,
    'app',
    'is required: it says how to start the app, with start (plain commands) or compose (Docker Compose)',
  );
  const flowsEntry = r.required(
    top,
    root,
    'flows',
    'is required: list the flows to run, like [perf/home.spec.ts]',
  );

  // Read every section before giving up on any, so all problems are found.
  const version = readVersion(r, versionEntry);
  const app = readApp(r, appEntry);
  const flows = readFlows(r, flowsEntry);
  const auth = readAuth(r, top.get('auth'));
  const network = readNetwork(r, top.get('network'));
  const load = readLoad(r, top.get('load'));
  const thresholds = readThresholds(r, top.get('thresholds'));
  const noise = readNoise(r, top.get('noise'));
  const calibration = readCalibration(r, top.get('calibration'));
  const run = readRun(r, top.get('run'));
  const comment = r.choice(top.get('comment'), COMMENT_CHOICES) ?? 'changes';
  const blocking = readBlocking(r, top.get('blocking')) ?? false;
  const commands = readCommands(r, top.get('commands')) ?? 'write';
  const reviewComments = readBlocking(r, top.get('review_comments')) ?? true;
  const history = r.wholeNumber(top.get('history'), 0, 50) ?? DEFAULT_HISTORY;
  const ignore = readIgnore(r, top.get('ignore')) ?? [...DEFAULT_IGNORE];
  const artifacts = readArtifacts(r, top.get('artifacts'));
  const testIdAttribute = readAttributeName(r, top.get('test_id_attribute'));

  if (version === undefined || app === undefined || flows === undefined) return undefined;
  return {
    version,
    app,
    flows,
    ...(auth === undefined ? {} : { auth }),
    network,
    ...(load === undefined ? {} : { load }),
    thresholds,
    noise,
    ...(calibration === undefined ? {} : { calibration }),
    run,
    comment,
    blocking,
    commands,
    reviewComments,
    history,
    ignore,
    artifacts,
    ...(testIdAttribute === undefined ? {} : { testIdAttribute }),
    notes: notesFor(run),
  };
}

function readVersion(r: Reader, entry: Entry | undefined): 1 | undefined {
  if (entry === undefined) return undefined;
  if (scalarValue(entry.value) === 1) return 1;
  r.wrongValue(entry, '1 (the only version so far)');
  return undefined;
}

type AppFields = ReadonlyMap<(typeof APP_KEYS)[number], Entry>;

/** `app.start` means plain commands and `app.compose` means Docker Compose: exactly one is set. */
function readApp(r: Reader, entry: Entry | undefined): AppConfig | undefined {
  if (entry === undefined) return undefined;
  const app = r.mapping(entry, APP_KEYS);
  if (app === undefined) return undefined;

  const common = readAppCommon(r, app);
  const start = app.get('start');
  const compose = app.get('compose');
  if (start !== undefined && compose !== undefined) {
    r.report(
      entry.path,
      'needs either start (plain commands) or compose (Docker Compose), not both',
      entry.at,
    );
    return undefined;
  }
  if (start !== undefined) return readCommandsApp(r, app, start, common);
  if (compose !== undefined) return readComposeApp(r, entry, app, compose, common);
  r.report(entry.path, 'needs either start (plain commands) or compose (Docker Compose)', entry.at);
  return undefined;
}

/** The app settings both start modes share. */
function readAppCommon(r: Reader, app: AppFields): AppCommon {
  const seed = r.text(app.get('seed'), 'a shell command, like npm run seed');
  const seedScale = r.wholeNumber(app.get('seed_scale'), 1, 10_000);
  const database = readDatabase(r, app.get('database'));
  const reset = readReset(r, app.get('reset'), database?.service);
  const unset = readUnset(r, app.get('unset'));
  return {
    ready: readAppPath(r, app.get('ready'), '/healthz') ?? DEFAULT_READY,
    ...(seed === undefined ? {} : { seed }),
    ...(seedScale === undefined ? {} : { seedScale }),
    ...(database === undefined ? {} : { database }),
    secrets: readEnvNames(r, app.get('secrets')) ?? [],
    ...(unset === undefined || unset.length === 0 ? {} : { unset }),
    ...(hasKeys(reset) ? { reset } : {}),
    ...(readBlocking(r, app.get('query_source')) === false ? { querySource: false as const } : {}),
    ...(readBlocking(r, app.get('otel')) === false ? { otel: false as const } : {}),
  };
}

/**
 * `app.reset` (C5b): service name → shell command. Whether the service exists is checked
 * when the Compose file is read; here only what the file alone can tell.
 */
function readReset(
  r: Reader,
  entry: Entry | undefined,
  databaseService: string | undefined,
): Record<string, string> {
  if (entry === undefined || isEmpty(entry.value)) return {};
  const node = entry.value;
  const expected = 'a mapping of Compose service names to commands, like redis: redis-cli FLUSHALL';
  if (!isMap(node)) {
    r.wrongValue(entry, expected);
    return {};
  }
  const reset: Record<string, string> = {};
  for (const pair of node.items) {
    const service = keyName(pair.key);
    const item: Entry = { path: joinPath(entry.path, service), at: pair.key, value: pair.value };
    const command = r.text(item, 'a shell command, like redis-cli FLUSHALL');
    if (command === undefined) continue;
    if (service === databaseService) {
      r.report(
        item.path,
        'names the database service, which pairrun already resets before every run: leave it out',
        pair.key,
      );
      continue;
    }
    reset[service] = command;
  }
  return reset;
}

function readCommandsApp(
  r: Reader,
  app: AppFields,
  startEntry: Entry,
  common: AppCommon,
): CommandsApp | undefined {
  const service = app.get('service');
  if (service !== undefined) {
    r.report(
      service.path,
      "names the app's service in app.compose; for plain commands, leave it out",
      service.at,
    );
  }
  const start = r.text(startEntry, 'a shell command, like npm start');
  const build = r.text(app.get('build'), 'a shell command, like npm run build');
  const servicesEntry = app.get('services');
  const services = readRelativePath(r, servicesEntry);
  const database = app.get('database');
  if (database !== undefined && servicesEntry === undefined) {
    // In commands mode the database runs from app.services; without it there's
    // nothing to start, and the run would fail only after both builds.
    r.report(
      database.path,
      'needs app.services: the Compose file that runs the database, like services: docker-compose.db.yml',
      database.at,
    );
  }
  const resetEntry = app.get('reset');
  if (resetEntry !== undefined && servicesEntry === undefined && common.reset !== undefined) {
    // With plain commands, the services to reset run from app.services.
    r.report(
      resetEntry.path,
      'needs app.services: the Compose file that runs the services to reset, like services: docker-compose.services.yml',
      resetEntry.at,
    );
  }
  // Read only so a wrong value is still caught: pairrun picks the ports itself.
  const port = r.wholeNumber(app.get('port'), 1, 65_535);
  const sqlite = readSqlite(r, app.get('sqlite'));
  if (start === undefined) return undefined;
  return {
    mode: 'commands',
    ...common,
    ...(build === undefined ? {} : { build }),
    start,
    ...(services === undefined ? {} : { services }),
    ...(sqlite === undefined || sqlite.length === 0 ? {} : { sqlite }),
    ...(port === undefined ? {} : { port }),
  };
}

function readComposeApp(
  r: Reader,
  appEntry: Entry,
  app: AppFields,
  composeEntry: Entry,
  common: AppCommon,
): ComposeApp | undefined {
  for (const [key, message] of COMMANDS_ONLY) {
    const entry = app.get(key);
    if (entry !== undefined) r.report(entry.path, message, entry.at);
  }
  const compose = readRelativePath(r, composeEntry);
  const serviceEntry = r.required(
    app,
    appEntry,
    'service',
    "is required with app.compose: name the app's service in the Compose file, like service: web",
  );
  const service = r.text(serviceEntry, 'the name of a service in the Compose file, like web');
  const portEntry = r.required(
    app,
    appEntry,
    'port',
    'is required with app.compose: give the port the app listens on inside its container, like port: 3000',
  );
  const port = r.wholeNumber(portEntry, 1, 65_535);
  const resetEntry = app.get('reset');
  if (service !== undefined && common.reset?.[service] !== undefined && resetEntry !== undefined) {
    r.report(
      joinPath(resetEntry.path, service),
      "names the app's own service: pairrun keeps the app running between runs, so reset its backing services instead",
      resetEntry.at,
    );
  }
  if (compose === undefined || service === undefined || port === undefined) return undefined;
  return { mode: 'compose', ...common, compose, service, port };
}

/** `app.sqlite`: one file, or a list of them. */
function readSqlite(r: Reader, entry: Entry | undefined): string[] | undefined {
  if (entry === undefined) return undefined;
  const items = isSeq(entry.value) ? r.list(entry, RELATIVE_PATH) : [entry];
  return items?.map((item) => readRelativePath(r, item)).filter(isDefined);
}

function readDatabase(r: Reader, entry: Entry | undefined): AppCommon['database'] {
  if (entry === undefined) return undefined;
  const database = r.mapping(entry, DATABASE_KEYS);
  if (database === undefined) return undefined;
  const serviceEntry = r.required(
    database,
    entry,
    'service',
    'is required: name the database service in the Compose file, like service: db',
  );
  const service = r.text(serviceEntry, 'the name of a service in the Compose file, like db');
  const urlEnv = readEnvName(r, database.get('url_env')) ?? DEFAULT_URL_ENV;
  const queries = r.flag(database.get('queries')) ?? true;
  const explain = r.flag(database.get('explain')) ?? true;
  return service === undefined ? undefined : { service, urlEnv, queries, explain };
}

function readAttributeName(r: Reader, entry: Entry | undefined): string | undefined {
  if (entry === undefined) return undefined;
  const text = r.text(entry, ATTRIBUTE);
  if (text === undefined) return undefined;
  if (ATTRIBUTE_NAME.test(text)) return text;
  r.wrongValue(entry, ATTRIBUTE);
  return undefined;
}

function readUnset(r: Reader, entry: Entry | undefined): string[] | undefined {
  const expected = 'a list of variable names, or their beginnings with a *, like [SPRING*]';
  return r
    .list(entry, expected)
    ?.map((item) => {
      const text = r.text(item, expected);
      if (text === undefined || /^[A-Za-z_][A-Za-z0-9_]*\*?$/.test(text)) return text;
      r.wrongValue(item, expected);
      return undefined;
    })
    .filter(isDefined);
}

function readEnvNames(r: Reader, entry: Entry | undefined): string[] | undefined {
  const items = r.list(entry, 'a list of environment variable names, like [STRIPE_TEST_KEY]');
  return items?.map((item) => readEnvName(r, item)).filter(isDefined);
}

function readEnvName(r: Reader, entry: Entry | undefined): string | undefined {
  if (entry === undefined) return undefined;
  const text = r.text(entry, ENV_VAR_NAME);
  if (text === undefined) return undefined;
  if (ENV_NAME.test(text)) return text;
  r.wrongValue(entry, ENV_VAR_NAME);
  return undefined;
}

function readFlows(r: Reader, entry: Entry | undefined): FlowEntry[] | undefined {
  if (entry === undefined) return undefined;
  const items = r.list(entry, 'a list of flows, like [perf/home.spec.ts]');
  if (items === undefined) return undefined;
  if (items.length === 0) {
    r.report(entry.path, 'must list at least one flow, like [perf/home.spec.ts]', entry.value);
    return undefined;
  }
  const flows: FlowEntry[] = [];
  const seen = new Map<string, Entry>();
  let memoryFlow: Entry | undefined;
  for (const item of items) {
    const flow = readFlow(r, item);
    if (flow === undefined) continue;
    // One memory flow (D4.1): the check runs a single flow, so a second mark would be ignored.
    if (flow.memory) {
      if (memoryFlow !== undefined) {
        r.report(
          item.path,
          `has memory: true, like ${memoryFlow.path}: mark one flow only`,
          item.value,
        );
        continue;
      }
      memoryFlow = item;
    }
    // Compare file paths as the runner would open them, so ./a.spec.ts is a.spec.ts.
    const key = flow.kind === 'file' ? `file ${posix.normalize(flow.file)}` : `url ${flow.url}`;
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, item);
      flows.push(flow);
    } else {
      r.report(item.path, `repeats ${first.path}: list each flow once`, item.value);
    }
  }
  return flows;
}

/**
 * A flow file: a relative path to one file. Globs and URLs are caught here, so
 * a flow that could never load fails now and not after both builds.
 */
function readFlowFile(r: Reader, entry: Entry): string | undefined {
  const file = readRelativePath(r, entry);
  if (file === undefined) return undefined;
  if (/^[a-z][a-z\d+.-]+:/i.test(file)) {
    r.report(
      entry.path,
      `is a URL (${describe(entry.value)}), not a file: for a page, use url: with its path, like - url: /products`,
      entry.value,
    );
    return undefined;
  }
  if (/[*?[]/.test(file)) {
    r.report(
      entry.path,
      `has a wildcard (*, ? or [) in ${describe(entry.value)}: list each flow file by name, like perf/home.spec.ts`,
      entry.value,
    );
    return undefined;
  }
  return file;
}

/** A flow is a file path, or a mapping with a `file` or a `url` and an optional `memory`. */
function readFlow(r: Reader, item: Entry): FlowEntry | undefined {
  if (typeof scalarValue(item.value) === 'string') {
    const file = readFlowFile(r, item);
    return file === undefined ? undefined : { kind: 'file', file, memory: false };
  }
  const flow = r.mapping(item, FLOW_KEYS, 'a flow file, or a mapping with file or url');
  if (flow === undefined) return undefined;

  const memory = r.flag(flow.get('memory')) ?? false;
  const fileEntry = flow.get('file');
  const urlEntry = flow.get('url');
  if (fileEntry !== undefined && urlEntry !== undefined) {
    r.report(item.path, 'has both file and url: give one per flow', item.at);
    return undefined;
  }
  if (fileEntry !== undefined) {
    const file = readFlowFile(r, fileEntry);
    return file === undefined ? undefined : { kind: 'file', file, memory };
  }
  if (urlEntry !== undefined) {
    const url = readAppPath(r, urlEntry, '/products');
    // A url flow only loads one page: it has no links of its own to loop through (D4.1).
    const memoryEntry = flow.get('memory');
    if (memory && memoryEntry !== undefined) {
      r.report(
        memoryEntry.path,
        "can't be true on a url flow: the memory check loops a flow through the app's own links, so mark a flow file",
        memoryEntry.value,
      );
      return undefined;
    }
    return url === undefined ? undefined : { kind: 'url', url, memory: false };
  }
  r.report(
    item.path,
    'needs a file (a Playwright test file) or a url (a page path, like /products)',
    item.at,
  );
  return undefined;
}

function readAuth(r: Reader, entry: Entry | undefined): PairrunConfig['auth'] {
  if (entry === undefined) return undefined;
  const auth = r.mapping(entry, AUTH_KEYS);
  if (auth === undefined) return undefined;
  const setupEntry = r.required(
    auth,
    entry,
    'setup',
    'is required: the file that logs in, like setup: perf/login.setup.ts',
  );
  const setup = readRelativePath(r, setupEntry);
  return setup === undefined ? undefined : { setup };
}

/** `network:`: the hosts in `allow`, lowercased (host names ignore case), and `third_party`. */
function readNetwork(r: Reader, entry: Entry | undefined): PairrunConfig['network'] {
  const network = r.mapping(entry, NETWORK_KEYS);
  const items = r.list(network?.get('allow'), 'a list of host names, like [fonts.googleapis.com]');
  return {
    allow: (items ?? []).map((item) => readHost(r, item)).filter(isDefined),
    thirdParty: r.choice(network?.get('third_party'), THIRD_PARTY_CHOICES) ?? 'block',
  };
}

/**
 * `load:` (spec §13 D5): `on`/`off` (true/false), or a mapping of its settings, which turns it
 * on. Undefined when it's off.
 */
function readLoad(r: Reader, entry: Entry | undefined): LoadConfig | undefined {
  if (entry === undefined) return undefined;
  if (!isMap(entry.value)) {
    const value = scalarValue(entry.value);
    if (value === true || value === 'on' || value === 'true') return DEFAULT_LOAD;
    if (value === false || value === 'off' || value === 'false') return undefined;
    r.wrongValue(entry, 'on, off, or settings like connections: 8');
    return undefined;
  }
  const load = r.mapping(entry, LOAD_KEYS);
  return {
    connections: r.wholeNumber(load?.get('connections'), 1, 64) ?? DEFAULT_LOAD.connections,
    seconds: r.wholeNumber(load?.get('seconds'), 2, 30) ?? DEFAULT_LOAD.seconds,
    pairs: r.wholeNumber(load?.get('pairs'), 4, 20) ?? DEFAULT_LOAD.pairs,
    writes: r.flag(load?.get('writes')) ?? DEFAULT_LOAD.writes,
  };
}

function readHost(r: Reader, entry: Entry): string | undefined {
  const text = r.text(entry, HOST_NAME);
  if (text === undefined) return undefined;
  const host = text.toLowerCase();
  if (HOST_PATTERN.test(host)) return host;
  r.wrongValue(entry, HOST_NAME);
  return undefined;
}

function readThresholds(r: Reader, entry: Entry | undefined): ThresholdFloors {
  const metrics = r.mapping(entry, METRICS);
  const floors: Partial<Record<keyof ThresholdFloors, number>> = {};
  for (const [metric, metricEntry] of metrics ?? []) {
    const floor = readFloor(r, metric, metricEntry);
    if (floor !== undefined) floors[metric] = floor;
  }
  return floors;
}

/** `noise:` (G6): a mapping of flow names, each a mapping of metrics to spreads. */
function readNoise(r: Reader, entry: Entry | undefined): NoiseLevels {
  if (entry === undefined || isEmpty(entry.value)) return {};
  const node = entry.value;
  if (!isMap(node)) {
    r.wrongValue(entry, 'a mapping of flow names, like checkout: { lcp: "6%" }');
    return {};
  }
  const levels: Record<string, Partial<Record<NoiseMetric, number>>> = {};
  for (const pair of node.items) {
    const flow = keyName(pair.key);
    const flowEntry: Entry = { path: joinPath(entry.path, flow), at: pair.key, value: pair.value };
    const metrics = r.mapping(flowEntry, NOISE_METRICS, 'a mapping of metrics, like { lcp: "6%" }');
    const spreads: Partial<Record<NoiseMetric, number>> = {};
    for (const [metric, metricEntry] of metrics ?? []) {
      const spread =
        metric === 'cls' ? readClsFloor(r, metricEntry) : readPercentFloor(r, metricEntry);
      if (spread !== undefined) spreads[metric] = spread;
    }
    levels[flow] = spreads;
  }
  return levels;
}

/** `calibration:` (E9): written by `calibrate-report --write`; every field is required. */
function readCalibration(r: Reader, entry: Entry | undefined): CalibrationInfo | undefined {
  if (entry === undefined || isEmpty(entry.value)) return undefined;
  const example = 'a mapping like { date: "2026-12-15", comparisons: 20, fingerprint: "…" }';
  const fields = r.mapping(entry, CALIBRATION_KEYS, example);
  if (fields === undefined) return undefined;
  const need = (key: (typeof CALIBRATION_KEYS)[number]): Entry | undefined =>
    r.required(fields, entry, key, 'is required (calibrate-report --write writes it)');
  const dateEntry = need('date');
  const comparisonsEntry = need('comparisons');
  const fingerprintEntry = need('fingerprint');
  let date: string | undefined;
  if (dateEntry !== undefined) {
    const value = scalarValue(dateEntry.value);
    if (typeof value === 'string' && isCalendarDate(value)) date = value;
    else r.wrongValue(dateEntry, 'a date like "2026-12-15"');
  }
  const comparisons = r.wholeNumber(comparisonsEntry, 1, 100_000);
  let fingerprint: string | undefined;
  if (fingerprintEntry !== undefined) {
    const value = scalarValue(fingerprintEntry.value);
    if (typeof value === 'string' && /^[0-9a-f]{16}$/.test(value)) fingerprint = value;
    else r.wrongValue(fingerprintEntry, '16 hex characters, as calibrate-report --write writes it');
  }
  if (date === undefined || comparisons === undefined || fingerprint === undefined) {
    return undefined;
  }
  return { date, comparisons, fingerprint };
}

/** YYYY-MM-DD naming a real day. */
function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}

/** One metric's `{ floor: … }`. */
function readFloor(r: Reader, metric: keyof ThresholdFloors, entry: Entry): number | undefined {
  const example = metric === 'cls' ? '{ floor: 0.02 }' : '{ floor: "5%" }';
  const fields = r.mapping(entry, ['floor'], `a mapping like ${example}`);
  if (fields === undefined) return undefined;
  const floorEntry = r.required(fields, entry, 'floor', `is required, like ${metric}: ${example}`);
  if (floorEntry === undefined) return undefined;
  return metric === 'cls' ? readClsFloor(r, floorEntry) : readPercentFloor(r, floorEntry);
}

/** A timing floor: "5%" or "7.5%", or a plain number meaning percent. More than 0, at most 100. */
function readPercentFloor(r: Reader, entry: Entry): number | undefined {
  const value = scalarValue(entry.value);
  let percent: number | undefined;
  if (typeof value === 'number') percent = value;
  if (typeof value === 'string') percent = parsePercent(value);
  if (percent !== undefined && percent > 0 && percent <= 100) return percent;
  r.wrongValue(entry, 'a percentage more than 0 and at most 100, like "5%"');
  return undefined;
}

/** "7.5%" → 7.5; anything else → undefined. */
function parsePercent(text: string): number | undefined {
  const digits = /^(\d+(?:\.\d+)?)%$/.exec(text)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

/** CLS is a score, not a time, so its floor is an absolute change from 0 to 1, not a percentage. */
function readClsFloor(r: Reader, entry: Entry): number | undefined {
  const value = scalarValue(entry.value);
  if (typeof value === 'string' && value.endsWith('%')) {
    const found = describe(entry.value);
    r.report(
      entry.path,
      `is an absolute score, like 0.02, not a percentage (${found})`,
      entry.value,
    );
    return undefined;
  }
  if (typeof value === 'number' && value >= 0 && value <= 1) return value;
  r.wrongValue(entry, 'a number from 0 to 1, like 0.02');
  return undefined;
}

function readRun(r: Reader, entry: Entry | undefined): PairrunConfig['run'] {
  const run = r.mapping(entry, RUN_KEYS);
  return {
    mode: r.choice(run?.get('mode'), RUN_MODES) ?? 'full',
    drafts: r.flag(run?.get('drafts')) ?? false,
    profile: r.choice(run?.get('profile'), RUN_PROFILES) ?? 'none',
    bisect: r.choice(run?.get('bisect'), RUN_BISECTS) ?? 'on-request',
  };
}

/** `on`/`off` as in the spec's example, or true/false. YAML reads `on` and `off` as text. */
/** `on`/`off` or true/false (`blocking`, `app.query_source`, `app.otel`). */
function readBlocking(r: Reader, entry: Entry | undefined): boolean | undefined {
  if (entry === undefined) return undefined;
  const value = scalarValue(entry.value);
  if (value === true || value === 'on' || value === 'true') return true;
  if (value === false || value === 'off' || value === 'false') return false;
  r.wrongValue(entry, 'on or off');
  return undefined;
}

function readCommands(r: Reader, entry: Entry | undefined): PairrunConfig['commands'] | undefined {
  if (entry === undefined) return undefined;
  const value = scalarValue(entry.value);
  if (value === false || value === 'off') return 'off';
  if (value === 'write' || value === 'maintain' || value === 'admin') return value;
  r.wrongValue(entry, 'write, maintain, admin or off');
  return undefined;
}

function readIgnore(r: Reader, entry: Entry | undefined): string[] | undefined {
  const items = r.list(entry, 'a list of file patterns, like ["**/*.md", "docs/**"]');
  return items?.map((item) => r.text(item, 'a file pattern, like "docs/**"')).filter(isDefined);
}

function readArtifacts(r: Reader, entry: Entry | undefined): PairrunConfig['artifacts'] {
  const artifacts = r.mapping(entry, ARTIFACTS_KEYS);
  const retentionDays = r.wholeNumber(artifacts?.get('retention_days'), 1, 90);
  return retentionDays === undefined ? {} : { retentionDays };
}

/**
 * A path inside the repo. Absolute paths would point outside the checkout,
 * and the base and PR checkouts sit in different folders. `..` is fine.
 */
function readRelativePath(r: Reader, entry: Entry | undefined): string | undefined {
  if (entry === undefined) return undefined;
  const text = r.text(entry, RELATIVE_PATH);
  if (text === undefined) return undefined;
  if (!isAbsolutePath(text)) return text;
  const found = describe(entry.value);
  r.report(
    entry.path,
    `is an absolute path (${found}): use a path relative to ${CONFIG_FILE}`,
    entry.value,
  );
  return undefined;
}

/** Starts at the root (/ or \), a home folder (~) or a Windows drive (C:). */
function isAbsolutePath(path: string): boolean {
  return /^([/\\~]|[a-z]:)/i.test(path);
}

/**
 * A path on the app, like /healthz. Only the path: pairrun adds the address of
 * the app it starts, and a full URL would point somewhere else.
 */
function readAppPath(r: Reader, entry: Entry | undefined, example: string): string | undefined {
  if (entry === undefined) return undefined;
  const expected = `a path that starts with /, like ${example}`;
  const text = r.text(entry, expected);
  if (text === undefined) return undefined;
  // "http://…", "localhost:3000/…" and "//host/…" all name a host.
  if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(text)) {
    r.report(
      entry.path,
      `must be ${expected}, not a full URL: pairrun adds the address of the app it starts`,
      entry.value,
    );
    return undefined;
  }
  if (text.startsWith('/')) return text;
  r.wrongValue(entry, expected);
  return undefined;
}

/** Notes for settings that are read but not built yet (one per setting). */
function notesFor(run: PairrunConfig['run']): string[] {
  const notes: string[] = [];
  if (run.profile === 'mid-phone') {
    notes.push(
      "run.profile is mid-phone, but that profile isn't built yet: pairrun runs without a slowdown",
    );
  }
  return notes;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** The plain value of a scalar node (text, number, true/false or null); else undefined. */
function scalarValue(node: unknown): unknown {
  return isScalar(node) ? node.value : undefined;
}

/** A key with nothing after it (`seed:`), or written as null (`seed: ~`). */
function isEmpty(node: unknown): boolean {
  return node === null || node === undefined || (isScalar(node) && node.value === null);
}

/** A short picture of a value for messages: "3000x", 42, true, a list, a mapping. */
function describe(node: unknown): string {
  if (isSeq(node)) return 'a list';
  if (isMap(node)) return 'a mapping';
  if (isAlias(node)) return `*${node.source}`;
  const value = scalarValue(node);
  if (typeof value !== 'string') return String(value);
  const short = value.length > 40 ? `${value.slice(0, 40)}…` : value;
  return JSON.stringify(short);
}

/** A key's name as text. Keys are almost always plain words; anything else shows as YAML. */
function keyName(key: unknown): string {
  return isScalar(key) ? String(key.value) : String(key);
}

/** 'app' + 'port' → 'app.port'; at the top level just 'port'. */
function joinPath(parent: string, key: string): string {
  return parent === '' ? key : `${parent}.${key}`;
}

/** 'a', 'a or b', 'a, b or c'. */
function joinOr(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} or ${words.at(-1) ?? ''}`;
}

function isOneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return choices.some((choice) => choice === value);
}

function hasKeys(record: object): boolean {
  return Object.keys(record).length > 0;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/** Suggests the nearest known key for a likely typo; otherwise lists the keys allowed here. */
function unknownKeyMessage(parent: string, name: string, known: readonly string[]): string {
  const nearest = nearestKey(name, known);
  if (nearest === undefined) return `is an unknown key (known keys: ${known.join(', ')})`;
  return `is an unknown key (did you mean ${joinPath(parent, nearest)}?)`;
}

/** The known key closest to `name`, if it's close enough to be a likely typo. */
function nearestKey(name: string, known: readonly string[]): string | undefined {
  let nearest: string | undefined;
  let nearestEdits = MAX_TYPO_EDITS + 1;
  for (const key of known) {
    const edits = editDistance(name, key);
    if (edits < nearestEdits) {
      nearest = key;
      nearestEdits = edits;
    }
  }
  return nearest;
}

/** How many one-letter edits (add, remove or change) turn `a` into `b` (Levenshtein distance). */
function editDistance(a: string, b: string): number {
  // previous[j] is the distance from the letters of `a` done so far to the first j letters of `b`.
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const change = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const remove = (previous[j] ?? 0) + 1;
      const add = (current[j - 1] ?? 0) + 1;
      current.push(Math.min(change, remove, add));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** A plain message for a YAML syntax error. */
function plainYamlMessage(doc: Document.Parsed, error: YAMLError): string {
  if (error.code === 'DUPLICATE_KEY') {
    const key = keyAt(doc, error.pos[0]);
    const which = key === undefined ? 'This key' : `The key ${JSON.stringify(key)}`;
    return `${which} appears twice in the same mapping; keep one`;
  }
  return PLAIN_YAML_ERRORS[error.code] ?? error.message;
}

/** The name of the key that starts at `offset` in the file, if there is one. */
function keyAt(doc: Document.Parsed, offset: number): string | undefined {
  let name: string | undefined;
  visit(doc, {
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.range?.[0] === offset) name = String(pair.key.value);
    },
  });
  return name;
}

/** Problems in file order: by line, then column. Problems with no line come first. */
function byPlace(a: ConfigProblem, b: ConfigProblem): number {
  const byLine = (a.line ?? 0) - (b.line ?? 0);
  return byLine === 0 ? (a.column ?? 0) - (b.column ?? 0) : byLine;
}

/** 'pairrun.yml:12:3: app.port must be …': the place, then the path and the message. */
function formatProblem(fileName: string, problem: ConfigProblem): string {
  let place = fileName;
  if (problem.line !== undefined) place += `:${String(problem.line)}`;
  if (problem.column !== undefined) place += `:${String(problem.column)}`;
  const what = problem.path === '' ? problem.message : `${problem.path} ${problem.message}`;
  return `${place}: ${what}`;
}
