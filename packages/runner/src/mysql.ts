/**
 * Saves a seeded MySQL or MariaDB database and puts it back before every run (spec §13 M39, C5).
 *
 * MySQL can't copy a database as Postgres does (database.ts), and loading a dump before every run
 * would be slow. So snapshot() copies each table once, to `<database>_pairrun_seed`, and reset()
 * puts back only the tables the last run changed. `CHECKSUM TABLE` tells which: it reads every row,
 * about 0.4 ms per 1,000. A table that is put back is checked again.
 *
 * pairrun logs in as root over the port it published on 127.0.0.1. The app is frozen meanwhile.
 */

import { setTimeout as delay } from 'node:timers/promises';

import { templateName } from './database.js';

/** Where the app's MySQL server is, and the logins of pairrun (root) and of the app. */
export interface MysqlAccess {
  readonly host: string;
  readonly port: number;
  readonly rootPassword: string;
  /** The app's login: MYSQL_USER, or root when the service has none. */
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

type Row = Readonly<Record<string, unknown>>;

/** The part of a mysql2 connection this module uses, so tests can pass a fake. */
export interface MysqlClient {
  query(sql: string): Promise<readonly Row[]>;
  close(): void;
}

type Connect = (login: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
}) => Promise<MysqlClient>;

type Environment = Readonly<Record<string, string | null | undefined>>;

/** How long connect() keeps trying: a new MySQL first makes its own tables, then starts again. */
const CONNECT_TIMEOUT_MS = 90_000;
const ATTEMPT_TIMEOUT_MS = 5_000;
const RETRY_INTERVAL_MS = 250;
/** How long a statement of the reset waits for a lock before it fails, in seconds. */
const LOCK_WAIT_SEC = 10;
const DEFAULT_PORT = 3306;

/** Images of MySQL and what is built from it, by the last part of their name. */
export const MYSQL_IMAGE = /(^|\/)(mysql|mysql-server|mariadb|percona|percona-server)(?=[:@]|$)/;

/** Whether a database service runs MySQL or MariaDB: by its image, or else by its variables. */
export function isMysqlService(image: string | undefined, environment: Environment): boolean {
  if (image !== undefined && MYSQL_IMAGE.test(image)) return true;
  const names = Object.keys(environment);
  return (
    names.some((name) => /^(MYSQL|MARIADB)_/.test(name)) &&
    !names.some((name) => name.startsWith('POSTGRES_'))
  );
}

/**
 * The logins and the database that the official images make, from the service's `environment`.
 * MariaDB's image reads the MYSQL_ names too. As in the images, an empty value counts as missing.
 */
export function mysqlSettings(environment: Environment): Omit<MysqlAccess, 'host' | 'port'> {
  const setting = (name: string): string | undefined =>
    [environment[`MARIADB_${name}`], environment[`MYSQL_${name}`]].find(isSet) ?? undefined;
  const database = setting('DATABASE');
  if (database === undefined) {
    throw new Error(
      "The database service has no MYSQL_DATABASE (or MARIADB_DATABASE), so pairrun can't tell which database is the app's. Set it in the service's environment.",
    );
  }
  const empty = setting('ALLOW_EMPTY_PASSWORD') ?? setting('ALLOW_EMPTY_ROOT_PASSWORD');
  const rootPassword = setting('ROOT_PASSWORD') ?? (empty === undefined ? undefined : '');
  if (rootPassword === undefined) {
    throw new Error(
      "The database service has no MYSQL_ROOT_PASSWORD (or MARIADB_ROOT_PASSWORD), so pairrun can't log in to reset its database between runs. Set it in the service's environment.",
    );
  }
  const user = setting('USER');
  return {
    rootPassword,
    database,
    ...(user === undefined
      ? { user: 'root', password: rootPassword }
      : { user, password: setting('PASSWORD') ?? '' }),
  };
}

const isSet = (value: string | null | undefined): boolean => value != null && value !== '';

/** The server's port in its container: MYSQL_TCP_PORT if the service sets it, else 3306. */
export function mysqlPort(environment: Environment): number {
  const port = Number(
    isSet(environment['MYSQL_TCP_PORT']) ? environment['MYSQL_TCP_PORT'] : DEFAULT_PORT,
  );
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}

/** The address the app gets (in `url_env`). */
export function mysqlUrl({ host, port, user, password, database }: MysqlAccess): string {
  const login =
    password === ''
      ? encodeURIComponent(user)
      : `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  return `mysql://${login}@${host}:${String(port)}/${encodeURIComponent(database)}`;
}

/** One of the app's tables, as it was at the snapshot. */
interface Table {
  readonly name: string;
  /** Its columns without the generated ones, which can't be written. Quoted, with commas. */
  readonly columns: string;
  readonly checksum: string;
  /** The next AUTO_INCREMENT; 1 for a table without one. */
  readonly nextId: string;
}

/** pairrun's own connection to the app's MySQL server. */
export class MysqlSnapshots {
  readonly #client: MysqlClient;
  readonly #database: string;
  /** The database with the copies. */
  readonly #copies: string;
  #tables: readonly Table[] | undefined;

  private constructor(client: MysqlClient, database: string) {
    this.#client = client;
    this.#database = database;
    this.#copies = templateName(database);
  }

  /**
   * Logs in as root, trying again while the server starts. Then once as the app's user: MySQL 8
   * asks a new user's driver for a TLS connection or a key, which some drivers refuse, and lets it
   * in without either once somebody has logged in with that name.
   */
  static async connect(
    access: MysqlAccess,
    options: {
      readonly timeoutMs?: number;
      readonly connect?: Connect;
      /** Stops the tries at once when aborted (Ctrl-C). */
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<MysqlSnapshots> {
    const connect = options.connect ?? connectWithMysql2;
    const { host, port } = access;
    const timeoutMs = options.timeoutMs ?? CONNECT_TIMEOUT_MS;
    const client = await untilReady(
      () => connect({ host, port, user: 'root', password: access.rootPassword }),
      timeoutMs,
      options.signal,
    );
    try {
      if (access.user !== 'root') {
        (await connect({ host, port, user: access.user, password: access.password })).close();
      }
      for (const setting of [
        // Rows with id 0 keep it, and dates like 0000-00-00 are copied as they are.
        "sql_mode = 'NO_AUTO_VALUE_ON_ZERO'",
        'foreign_key_checks = 0',
        'unique_checks = 0',
        `lock_wait_timeout = ${String(LOCK_WAIT_SEC)}`,
        `innodb_lock_wait_timeout = ${String(LOCK_WAIT_SEC)}`,
        // The connection waits while the other side runs.
        'wait_timeout = 28800',
        'sql_log_bin = 0',
      ]) {
        await client.query(`SET SESSION ${setting}`);
      }
      // MySQL 8 answers with numbers up to a day old otherwise. MariaDB doesn't have this one.
      await client.query('SET SESSION information_schema_stats_expiry = 0').catch(() => undefined);
    } catch (error) {
      client.close();
      throw error;
    }
    return new MysqlSnapshots(client, access.database);
  }

  /** Copies every table (A4). The caller has frozen the app. */
  async snapshot(): Promise<void> {
    this.#tables = undefined;
    try {
      await this.#closeOpenTransactions();
      await this.#client.query(`DROP DATABASE IF EXISTS ${quoted(this.#copies)}`);
      await this.#client.query(`CREATE DATABASE ${quoted(this.#copies)}`);
      const nextIds = await this.#nextIds();
      const checksums = await this.#checksums([...nextIds.keys()]);
      const columns = await this.#columns();
      const tables = [...nextIds].map(([name, nextId]) => ({
        name,
        nextId,
        columns: columns.get(name) ?? '',
        checksum: checksums.get(name) ?? '',
      }));
      for (const table of tables) {
        await this.#client.query(`CREATE TABLE ${this.#copy(table)} LIKE ${this.#own(table)}`);
        await this.#fill(this.#copy(table), this.#own(table), table);
      }
      this.#tables = tables;
    } catch (error) {
      throw new Error(`pairrun couldn't save the "${this.#database}" database: ${reason(error)}`, {
        cause: error,
      });
    }
  }

  /** Puts back what the last run changed (C5). Resolves with how long that took, in ms. */
  async reset(): Promise<number> {
    const tables = this.#tables;
    if (tables === undefined) {
      throw new Error(
        `pairrun: there's no copy to reset the "${this.#database}" database from; snapshot() must run first.`,
      );
    }
    const started = performance.now();
    try {
      await this.#closeOpenTransactions();
      const found = await this.#nextIds();
      const known = new Set(tables.map(({ name }) => name));
      for (const name of found.keys()) {
        if (!known.has(name)) await this.#client.query(`DROP TABLE ${this.#own({ name })}`);
      }
      const gone = tables.find(({ name }) => !found.has(name));
      if (gone !== undefined) throw new Error(`a run removed the table "${gone.name}"`);

      const changed = await this.#changed(tables);
      for (const table of changed) await this.#putBack(table);
      const wrong = changed.length === 0 ? [] : await this.#changed(changed);
      if (wrong[0] !== undefined) {
        throw new Error(`the table "${wrong[0].name}" isn't the same after it was put back`);
      }
      for (const table of tables) {
        if (!changed.includes(table) && found.get(table.name) !== table.nextId) {
          await this.#setNextId(table);
        }
      }
    } catch (error) {
      throw new Error(`pairrun couldn't reset the "${this.#database}" database: ${reason(error)}`, {
        cause: error,
      });
    }
    return performance.now() - started;
  }

  /** Closes the connection. The copies go with the container. */
  close(): Promise<void> {
    this.#client.close();
    return Promise.resolve();
  }

  async #changed(tables: readonly Table[]): Promise<Table[]> {
    const now = await this.#checksums(tables.map(({ name }) => name));
    return tables.filter(({ name, checksum }) => now.get(name) !== checksum);
  }

  /** Empties a table and fills it from its copy. Its triggers would fire on that, so they're off. */
  async #putBack(table: Table): Promise<void> {
    const triggers = await this.#takeTriggersOff(table);
    await this.#client.query(`TRUNCATE TABLE ${this.#own(table)}`);
    await this.#fill(this.#own(table), this.#copy(table), table);
    await this.#setNextId(table);
    for (const { sql, mode } of triggers) {
      // A trigger keeps the mode it was made with.
      await this.#client.query(`SET SESSION sql_mode = ${text(mode)}`);
      await this.#client.query(sql);
    }
    if (triggers.length > 0) {
      await this.#client.query("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'");
    }
    // Fresh numbers for the query planner now, not in the background during the run.
    await this.#client.query(`ANALYZE NO_WRITE_TO_BINLOG TABLE ${this.#own(table)}`);
  }

  /** Drops the triggers that fire when rows are added, and gives what makes them again, in order. */
  async #takeTriggersOff(
    table: Table,
  ): Promise<readonly { readonly sql: string; readonly mode: string }[]> {
    const rows = await this.#client.query(
      `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ${text(this.#database)} AND EVENT_OBJECT_TABLE = ${text(table.name)} AND EVENT_MANIPULATION = 'INSERT' ORDER BY ACTION_TIMING, ACTION_ORDER`,
    );
    const triggers: { sql: string; mode: string }[] = [];
    await this.#client.query(`USE ${quoted(this.#database)}`);
    for (const row of rows) {
      const name = quoted(string(row['name']));
      const [made] = await this.#client.query(`SHOW CREATE TRIGGER ${name}`);
      triggers.push({
        sql: string(made?.['SQL Original Statement']),
        mode: string(made?.['sql_mode']),
      });
    }
    // All are read before the first one goes.
    for (const row of rows) await this.#client.query(`DROP TRIGGER ${quoted(string(row['name']))}`);
    return triggers;
  }

  async #fill(target: string, source: string, { columns }: Table): Promise<void> {
    if (columns === '') return;
    await this.#client.query(`INSERT INTO ${target} (${columns}) SELECT ${columns} FROM ${source}`);
  }

  async #setNextId(table: Table): Promise<void> {
    if (table.nextId === '1') return;
    await this.#client.query(`ALTER TABLE ${this.#own(table)} AUTO_INCREMENT = ${table.nextId}`);
  }

  /** A frozen app's open transaction keeps its locks, and the reset would wait for them. */
  async #closeOpenTransactions(): Promise<void> {
    const rows = await this.#client.query(
      'SELECT trx_mysql_thread_id AS id FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id NOT IN (0, CONNECTION_ID())',
    );
    for (const row of rows) {
      // It may have ended by itself.
      await this.#client.query(`KILL ${number(row['id'])}`).catch(() => undefined);
    }
  }

  /** The app's tables, without its views, each with its next AUTO_INCREMENT. */
  async #nextIds(): Promise<Map<string, string>> {
    const rows = await this.#client.query(
      `SELECT TABLE_NAME AS name, AUTO_INCREMENT AS next_id FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${text(this.#database)} AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
    );
    return new Map(rows.map((row) => [string(row['name']), number(row['next_id'] ?? 1)]));
  }

  async #columns(): Promise<Map<string, string>> {
    // A column that isn't generated has '' here in MySQL, and NULL in MariaDB.
    const rows = await this.#client.query(
      `SELECT TABLE_NAME AS name, COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${text(this.#database)} AND COALESCE(GENERATION_EXPRESSION, '') = '' ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    );
    const columns = new Map<string, string>();
    for (const row of rows) {
      const name = string(row['name']);
      const before = columns.get(name);
      const column = quoted(string(row['col']));
      columns.set(name, before === undefined ? column : `${before}, ${column}`);
    }
    return columns;
  }

  async #checksums(names: readonly string[]): Promise<Map<string, string>> {
    if (names.length === 0) return new Map();
    const rows = await this.#client.query(
      `CHECKSUM TABLE ${names.map((name) => this.#own({ name })).join(', ')}`,
    );
    // One row per table, in the order asked.
    return new Map(
      names.map((name, index) => {
        const checksum = rows[index]?.['Checksum'];
        if (checksum === null || checksum === undefined) {
          throw new Error(`the table "${name}" can't be read`);
        }
        return [name, number(checksum)];
      }),
    );
  }

  #own({ name }: Pick<Table, 'name'>): string {
    return `${quoted(this.#database)}.${quoted(name)}`;
  }

  #copy({ name }: Pick<Table, 'name'>): string {
    return `${quoted(this.#copies)}.${quoted(name)}`;
  }
}

async function connectWithMysql2(login: Parameters<Connect>[0]): Promise<MysqlClient> {
  const { createConnection } = await import('mysql2/promise');
  const connection = await createConnection({
    ...login,
    connectTimeout: ATTEMPT_TIMEOUT_MS,
    // The server is a container on this machine: nobody is in between to swap its key.
    allowPublicKeyRetrieval: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  // Without a listener, a connection that breaks between two statements would end pairrun.
  connection.on('error', () => undefined);
  return {
    query: async (sql) => {
      const [rows] = await connection.query(sql);
      return Array.isArray(rows) ? (rows as Row[]) : [];
    },
    close: () => {
      connection.destroy();
    },
  };
}

async function untilReady(
  connect: () => Promise<MysqlClient>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<MysqlClient> {
  const started = performance.now();
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await connect();
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_HOST_NOT_PRIVILEGED') {
        throw new Error(
          `MySQL refused pairrun's login as root: ${reason(error)}. Check MYSQL_ROOT_PASSWORD in the database service's environment, and take MYSQL_ROOT_HOST out.`,
          { cause: error },
        );
      }
      if (performance.now() - started + RETRY_INTERVAL_MS > timeoutMs) {
        throw new Error(
          `pairrun couldn't connect to MySQL within ${String(timeoutMs / 1000)} s: ${reason(error)}. Check that the database service in the Compose file starts and stays up.`,
          { cause: error },
        );
      }
    }
    await delay(RETRY_INTERVAL_MS, undefined, signal === undefined ? {} : { signal });
  }
}

function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message === '' && 'code' in error ? String(error.code) : error.message;
}

/** A name written safely into SQL. */
function quoted(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``;
}

/** Text written safely into SQL, whatever the mode says about backslashes. */
function text(value: string): string {
  return value === '' ? "''" : `X'${Buffer.from(value).toString('hex')}'`;
}

function string(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new Error('MySQL gave an answer pairrun can’t read');
}

/** A whole number as text: it may be bigger than JavaScript's numbers go. */
function number(value: unknown): string {
  const digits = String(value);
  if (/^\d+$/.test(digits)) return digits;
  throw new Error('MySQL gave an answer pairrun can’t read');
}
