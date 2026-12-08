/**
 * Saves the app's seeded database and puts it back before every run (spec A4, C5).
 *
 * - snapshot(): once per side, after `app.seed` and the saved login (auth.setup), the app's
 *   database is copied to a template database, `<database>_pairrun_seed` (A4). Login sessions
 *   stored in the database are part of the copy, so they stay valid in every run.
 * - reset(): before every run, the app's database is dropped and created again from the
 *   template, so every run starts from the same data (C5). On the example shop (8 MB) this
 *   takes about 150 ms. The app keeps running; the caller freezes it meanwhile.
 * - close(): at the end, the template is dropped and the connection closed.
 *
 * Postgres can't drop or copy the database a session is connected to, so pairrun opens its
 * own connection to the server's `postgres` database, the maintenance database every server
 * has. It's named `pairrun` (application_name), so it's easy to spot in pg_stat_activity.
 *
 * Copies use `STRATEGY FILE_COPY` (C5): it copies the database's files as they are, instead
 * of also writing every block to the write-ahead log (WAL_LOG, the default). A comparison
 * resets the database before every run, and FILE_COPY keeps that log small. The STRATEGY
 * option needs Postgres 15 or newer.
 */

import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import pg from 'pg';

/** Where the app's Postgres server is, and the login pairrun uses there. */
export interface PostgresAccess {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** The app's database, e.g. 'shop'. */
  readonly database: string;
}

/**
 * The parts of a pg `Client` this module uses. They're described here rather than taken from
 * pg, so tests can pass a fake client that records the SQL it gets.
 */
export interface SqlClient {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<unknown>;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** Makes a client from pg's connection settings. */
type ClientFactory = (config: pg.ClientConfig) => SqlClient;

/** The template's name is the app database's name plus this. */
const TEMPLATE_SUFFIX = '_pairrun_seed';
/** The longest name Postgres keeps, in bytes. It cuts longer names without an error. */
const MAX_NAME_BYTES = 63;
/** How many hex digits of a hash end a template name that had to be cut. */
const HASH_DIGITS = 8;

/** server_version_num of Postgres 15.0, the first version with CREATE DATABASE … STRATEGY. */
const MIN_SERVER_VERSION = 150_000;
/** How long connect() keeps trying while the server starts, unless told otherwise. */
const CONNECT_TIMEOUT_MS = 30_000;
/** How long one connection attempt may take. */
const ATTEMPT_TIMEOUT_MS = 5_000;
/** The pause between connection attempts. */
const RETRY_INTERVAL_MS = 250;
/**
 * How long close() waits for the server, at each of its two steps. After the last run the
 * database container is usually frozen (C10), and a frozen server never answers.
 */
const CLOSE_TIMEOUT_MS = 2_000;

/** SQLSTATE 55006: "source database is being accessed by other users". */
const IN_USE = '55006';

/**
 * The login the official Postgres image creates, read from the database service's
 * `environment` in the Compose file: POSTGRES_USER (default 'postgres'), POSTGRES_PASSWORD,
 * and POSTGRES_DB (default: the user's name). As in the image, an empty value counts as
 * missing, and so do null and undefined. Throws when there's no password, unless
 * POSTGRES_HOST_AUTH_METHOD is 'trust': the server then lets anyone in, and the password is ''.
 */
export function postgresSettings(
  environment: Readonly<Record<string, string | null | undefined>>,
): { readonly user: string; readonly password: string; readonly database: string } {
  const user = setting(environment, 'POSTGRES_USER') ?? 'postgres';
  const database = setting(environment, 'POSTGRES_DB') ?? user;
  const password = setting(environment, 'POSTGRES_PASSWORD');
  if (password !== undefined) return { user, password, database };
  if (setting(environment, 'POSTGRES_HOST_AUTH_METHOD') === 'trust') {
    return { user, password: '', database };
  }
  if (setting(environment, 'POSTGRES_PASSWORD_FILE') !== undefined) {
    throw new Error(
      "The database service reads its password from a file (POSTGRES_PASSWORD_FILE), which pairrun can't read. Set POSTGRES_PASSWORD in the service's environment instead.",
    );
  }
  throw new Error(
    "The database service has no POSTGRES_PASSWORD, so pairrun can't log in to reset its database between runs. Set POSTGRES_PASSWORD in the service's environment.",
  );
}

/** One variable from a Compose environment. Empty, null and undefined all mean "not set". */
function setting(
  environment: Readonly<Record<string, string | null | undefined>>,
  name: string,
): string | undefined {
  const value = environment[name];
  return value === null || value === undefined || value === '' ? undefined : value;
}

/**
 * The address the app gets (in `url_env`): postgres://user:password@host:port/database. The
 * user, password and database are URL-encoded, so a character such as `@`, `:` or `/` in a
 * password can't break the address.
 */
export function postgresUrl(access: PostgresAccess): string {
  const user = encodeURIComponent(access.user);
  // No password (POSTGRES_HOST_AUTH_METHOD: trust): leave out the ':' as well.
  const login = access.password === '' ? user : `${user}:${encodeURIComponent(access.password)}`;
  // An IPv6 address such as ::1 has to be written in brackets in a URL.
  const host =
    access.host.includes(':') && !access.host.startsWith('[') ? `[${access.host}]` : access.host;
  return `postgres://${login}@${host}:${String(access.port)}/${encodeURIComponent(access.database)}`;
}

/**
 * The template's name: `<database>_pairrun_seed`. Postgres names are at most 63 bytes, and
 * Postgres would cut a longer one without saying so. A name that doesn't fit is cut here
 * instead, and ends with a short hash of the whole database name, so two long names that start
 * the same still get different templates.
 */
export function templateName(database: string): string {
  const name = `${database}${TEMPLATE_SUFFIX}`;
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  const hash = createHash('sha256').update(database).digest('hex').slice(0, HASH_DIGITS);
  const ending = `${TEMPLATE_SUFFIX}_${hash}`;
  return `${cutToBytes(database, MAX_NAME_BYTES - ending.length)}${ending}`;
}

/** The longest start of `text` that fits in `maxBytes` bytes of UTF-8, never cutting a character in half. */
function cutToBytes(text: string, maxBytes: number): string {
  let cut = '';
  let bytes = 0;
  // for…of walks whole characters, also those JavaScript stores as two halves, such as emoji.
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    cut += character;
  }
  return cut;
}

/**
 * pairrun's own connection to the app's Postgres server, to save the seeded database
 * (snapshot) and to put it back before every run (reset).
 */
export class DatabaseSnapshots {
  /** The app's database as a plain name, for messages and as a query parameter. */
  readonly #name: string;
  /** The app's database and its template, quoted for SQL. */
  readonly #database: string;
  readonly #template: string;
  /** Opens a new connection, waiting while the server starts. Used to reconnect. */
  readonly #open: (signal?: AbortSignal) => Promise<Connection>;
  /** Aborted by close(): a reconnect under way stops, and later steps fail at once. */
  readonly #closing = new AbortController();
  #connection: Connection;
  /** True once snapshot() has made the template, so reset() has something to copy. */
  #hasTemplate = false;
  /** What close() does, kept so that a second call waits for the same work. */
  #closed: Promise<void> | undefined;

  private constructor(
    database: string,
    connection: Connection,
    open: (signal?: AbortSignal) => Promise<Connection>,
  ) {
    this.#name = database;
    this.#database = quoteName(database);
    this.#template = quoteName(templateName(database));
    this.#connection = connection;
    this.#open = open;
  }

  /**
   * Connects to the server's `postgres` database as `access.user`, trying again for up to
   * `timeoutMs` (default 30 s) while the server starts. Then checks that it's Postgres 15 or
   * newer, which `STRATEGY FILE_COPY` needs.
   */
  static async connect(
    access: PostgresAccess,
    options: {
      /** How long to keep trying while the server starts, in ms. Default 30 s. */
      readonly timeoutMs?: number;
      /** Makes the client. Default: a real pg.Client; tests pass a fake. */
      readonly createClient?: (config: pg.ClientConfig) => SqlClient;
    } = {},
  ): Promise<DatabaseSnapshots> {
    const createClient: ClientFactory = options.createClient ?? ((config) => new pg.Client(config));
    const timeoutMs = options.timeoutMs ?? CONNECT_TIMEOUT_MS;
    const open = (signal?: AbortSignal): Promise<Connection> =>
      openConnection(access, createClient, timeoutMs, signal);

    const connection = await open();
    try {
      await checkVersion(connection.client);
    } catch (error) {
      endQuietly(connection.client);
      throw error;
    }
    return new DatabaseSnapshots(access.database, connection, open);
  }

  /**
   * Copies the app's database to the template (A4), replacing an older template. Postgres
   * can't copy a database while others are connected to it, so this first closes the app's
   * connections (pg_terminate_backend); the caller freezes the app beforehand, so it can't
   * reconnect. If a connection slips in anyway, this closes them and copies again, once. The
   * template is then locked (ALLOW_CONNECTIONS false), because a connection to it would block
   * every later reset.
   */
  async snapshot(): Promise<void> {
    this.#hasTemplate = false;
    try {
      await this.#step((client) => this.#copyToTemplate(client));
    } catch (error) {
      throw new Error(
        `pairrun couldn't save the "${this.#name}" database as a template: ${reasonOf(error)}`,
        { cause: error },
      );
    }
    this.#hasTemplate = true;
  }

  /**
   * Puts the app's database back as it was at the snapshot (C5): drops it, which also closes
   * the app's connections to it (WITH (FORCE)), and creates it again as a copy of the
   * template. Resolves with how long that took, in ms. Throws if snapshot() hasn't run.
   */
  async reset(): Promise<number> {
    if (!this.#hasTemplate) {
      throw new Error(
        `pairrun: there's no template to reset the "${this.#name}" database from; snapshot() must run first.`,
      );
    }
    const started = performance.now();
    try {
      await this.#step(async (client) => {
        // IF EXISTS: when the connection breaks just after the drop, the step runs again.
        await client.query(`DROP DATABASE IF EXISTS ${this.#database} WITH (FORCE)`);
        await client.query(
          `CREATE DATABASE ${this.#database} TEMPLATE ${this.#template} STRATEGY FILE_COPY`,
        );
      });
    } catch (error) {
      throw new Error(
        `pairrun couldn't reset the "${this.#name}" database from its template: ${reasonOf(error)}`,
        { cause: error },
      );
    }
    return performance.now() - started;
  }

  /**
   * Drops the template (best effort) and closes the connection. Never throws, and gives up
   * after a few seconds: after the last run the database is usually frozen, and a frozen
   * server doesn't answer.
   */
  close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  async #close(): Promise<void> {
    this.#closing.abort(closedError());
    const { client } = this.#connection;
    // When end() is called while a query still waits, pg closes the socket at once rather
    // than waiting for the server to say goodbye. So if the drop gets no answer, the end is quick.
    await bestEffort(
      () => client.query(`DROP DATABASE IF EXISTS ${this.#template} WITH (FORCE)`),
      CLOSE_TIMEOUT_MS,
    );
    await bestEffort(() => client.end(), CLOSE_TIMEOUT_MS);
  }

  /** The SQL of snapshot(), in order. Safe to run twice, so it can run again after a reconnect. */
  async #copyToTemplate(client: SqlClient): Promise<void> {
    await this.#closeAppConnections(client);
    await client.query(`DROP DATABASE IF EXISTS ${this.#template} WITH (FORCE)`);
    let copied = await this.#tryCopy(client);
    if (!copied) {
      // A connection slipped in between closing them and the copy: close them again, once.
      await this.#closeAppConnections(client);
      copied = await this.#tryCopy(client);
    }
    if (!copied) {
      throw new Error(
        'something kept connecting to it while Postgres copied it. Stop anything else that uses this database (a background worker, for example) while pairrun runs.',
      );
    }
    await client.query(`ALTER DATABASE ${this.#template} ALLOW_CONNECTIONS false`);
  }

  /** Closes every session connected to the app's database, except pairrun's own. */
  async #closeAppConnections(client: SqlClient): Promise<void> {
    await client.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [this.#name],
    );
  }

  /** Copies the app's database to the template. False when someone is connected to it (55006). */
  async #tryCopy(client: SqlClient): Promise<boolean> {
    try {
      await client.query(
        `CREATE DATABASE ${this.#template} TEMPLATE ${this.#database} STRATEGY FILE_COPY`,
      );
      return true;
    } catch (error) {
      if (errorCode(error) === IN_USE) return false;
      throw error;
    }
  }

  /**
   * Runs one step (a few statements) on the connection. If the connection broke, it opens a
   * new one and runs the whole step once more, so every step must be safe to run twice.
   */
  async #step(run: (client: SqlClient) => Promise<void>): Promise<void> {
    this.#closing.signal.throwIfAborted();
    const connection = this.#connection;
    try {
      await run(connection.client);
    } catch (error) {
      if (this.#closing.signal.aborted || !connectionLost(connection, error)) throw error;
      await this.#reconnect();
      await run(this.#connection.client);
    }
  }

  /** Replaces the broken connection with a new one, waiting for the server as connect() does. */
  async #reconnect(): Promise<void> {
    endQuietly(this.#connection.client);
    const connection = await this.#open(this.#closing.signal);
    if (this.#closing.signal.aborted) {
      // close() was called while this connected, so nothing will use the new connection.
      endQuietly(connection.client);
      throw closedError();
    }
    this.#connection = connection;
  }
}

/**
 * One client, and whether it has reported that its connection broke. A pg client can't
 * connect again once its connection is gone, so a broken one is replaced by a new one.
 */
class Connection {
  #broken = false;

  constructor(readonly client: SqlClient) {
    // pg reports a lost connection (the server stopping, the network dropping) as an 'error'
    // event. Without a listener, Node would treat that as unhandled and crash pairrun. With
    // one, the next query fails instead, and the step that sent it reconnects.
    client.on('error', () => {
      this.#broken = true;
    });
  }

  /** True once the client has reported an error: it can't run queries any more. */
  get broken(): boolean {
    return this.#broken;
  }
}

/**
 * pairrun's connection settings. `ssl: false` because the server is a local container: without
 * it, a PGSSLMODE in the user's environment would make pg ask that container for TLS, which the
 * official image doesn't offer.
 */
function clientConfig(access: PostgresAccess): pg.ClientConfig {
  return {
    host: access.host,
    port: access.port,
    user: access.user,
    password: access.password,
    database: 'postgres',
    application_name: 'pairrun',
    connectionTimeoutMillis: ATTEMPT_TIMEOUT_MS,
    ssl: false,
  };
}

/**
 * Opens a connection, trying again every 250 ms while the server isn't ready (still starting,
 * or not listening yet), for up to `timeoutMs`. A refused login fails at once, since trying
 * again won't fix a wrong password. An aborted `signal` (close()) stops the waiting early.
 */
async function openConnection(
  access: PostgresAccess,
  createClient: ClientFactory,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Connection> {
  const config = clientConfig(access);
  const started = performance.now();
  for (;;) {
    signal?.throwIfAborted();
    const connection = new Connection(createClient(config));
    try {
      await connection.client.connect();
      return connection;
    } catch (error) {
      endQuietly(connection.client);
      if (isLoginRefused(error)) throw loginRefusedError(access, error);
      if (performance.now() - started + RETRY_INTERVAL_MS > timeoutMs) {
        throw unreachableError(access, timeoutMs, error);
      }
    }
    await sleep(RETRY_INTERVAL_MS, signal);
  }
}

function loginRefusedError(access: PostgresAccess, error: unknown): Error {
  return new Error(
    `Postgres at ${address(access)} refused pairrun's login as "${access.user}": ${reasonOf(error)}. Check POSTGRES_USER and POSTGRES_PASSWORD in the database service's environment.`,
    { cause: error },
  );
}

function unreachableError(access: PostgresAccess, timeoutMs: number, error: unknown): Error {
  return new Error(
    `pairrun couldn't connect to Postgres at ${address(access)} within ${String(timeoutMs / 1000)} s: ${reasonOf(error)}. Check that the database service in the Compose file starts and stays up.`,
    { cause: error },
  );
}

/** The reason close() gives to steps that come after it. */
function closedError(): Error {
  return new Error('the connection to Postgres is closed');
}

function address(access: PostgresAccess): string {
  return `${access.host}:${String(access.port)}`;
}

/** Throws unless the server is Postgres 15 or newer, which CREATE DATABASE … STRATEGY needs. */
async function checkVersion(client: SqlClient): Promise<void> {
  const { rows } = await client.query('SHOW server_version_num');
  const value = rows[0]?.['server_version_num'];
  const version = typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isInteger(version)) {
    throw new Error(
      "pairrun couldn't read the database server's version. pairrun needs Postgres 15 or newer.",
    );
  }
  if (version < MIN_SERVER_VERSION) {
    throw new Error(
      `pairrun needs Postgres 15 or newer; this database is ${versionText(version)}. Use a newer image for the database service, such as postgres:17.`,
    );
  }
}

/**
 * server_version_num as people write versions: 140009 → '14.9', 170012 → '17.12'. Before
 * version 10, versions had three parts: 90624 → '9.6.24'.
 */
function versionText(version: number): string {
  const major = Math.floor(version / 10_000);
  if (major >= 10) return `${String(major)}.${String(version % 10_000)}`;
  const minor = Math.floor(version / 100) % 100;
  return `${String(major)}.${String(minor)}.${String(version % 100)}`;
}

/**
 * Whether a failed query failed because the connection is gone, not because of the SQL: the
 * client reported an 'error' (pg does when the socket closes or breaks), or the server ended
 * the session. Those codes are SQLSTATE class 08 (connection exception) and 57P01–57P05 (the
 * server is shutting down, crashed, is starting up, or the session sat idle too long).
 */
function connectionLost(connection: Connection, error: unknown): boolean {
  if (connection.broken) return true;
  const code = errorCode(error);
  return code !== undefined && (code.startsWith('08') || code.startsWith('57P0'));
}

/** SQLSTATE class 28, invalid authorization: a wrong password, an unknown user, or no pg_hba.conf entry. */
function isLoginRefused(error: unknown): boolean {
  return errorCode(error)?.startsWith('28') ?? false;
}

/** The `code` an error carries: a SQLSTATE from Postgres such as '55006', or a Node code such as 'ECONNREFUSED'. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/**
 * An error's message, to put inside another message. Node's error for a refused connection
 * can have an empty message when it tried several addresses, but it still has a code.
 */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.message !== '') return error.message;
  return errorCode(error) ?? error.name;
}

/** A database name written safely into SQL: in double quotes, with any `"` inside doubled. */
function quoteName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Ends a client that nothing will use again, without waiting: it may be broken already. */
function endQuietly(client: SqlClient): void {
  client.end().catch(() => undefined);
}

/**
 * Runs `action` and waits for it, but for at most `ms`. Never throws: close() goes on whatever
 * the server does, since it may be frozen or gone already.
 */
async function bestEffort(action: () => Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([action(), timeUp]);
  } catch {
    // The query failed or the connection is gone: there's nothing more to clean up.
  } finally {
    clearTimeout(timer);
  }
}

/** Waits `ms`. When `signal` is aborted meanwhile, stops at once and throws the abort's reason. */
async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  // An aborted wait rejects with a plain AbortError; the reason close() gave says more.
  await delay(ms, undefined, { signal }).catch(() => undefined);
  signal?.throwIfAborted();
}
