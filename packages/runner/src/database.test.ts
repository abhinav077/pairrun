/**
 * Tests for database.ts. Most use a fake client that records the SQL it gets and answers from
 * a script, so they need no database. The last group runs against a real Postgres when
 * PAIRRUN_TEST_POSTGRES_URL is set, in a database of its own (pairrun_test_<random>) that it
 * drops afterwards.
 */

import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DatabaseSnapshots,
  postgresSettings,
  postgresUrl,
  templateName,
  type PostgresAccess,
  type SqlClient,
} from './database.js';

const ACCESS: PostgresAccess = {
  host: '127.0.0.1',
  port: 55432,
  user: 'shop',
  password: 'secret',
  database: 'shop',
};

// The statements pairrun sends for the `shop` database.
const CLOSE_APP_CONNECTIONS =
  'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()';
const DROP_TEMPLATE = 'DROP DATABASE IF EXISTS "shop_pairrun_seed" WITH (FORCE)';
const COPY_TO_TEMPLATE = 'CREATE DATABASE "shop_pairrun_seed" TEMPLATE "shop" STRATEGY FILE_COPY';
const LOCK_TEMPLATE = 'ALTER DATABASE "shop_pairrun_seed" ALLOW_CONNECTIONS false';
const DROP_DATABASE = 'DROP DATABASE IF EXISTS "shop" WITH (FORCE)';
const COPY_FROM_TEMPLATE = 'CREATE DATABASE "shop" TEMPLATE "shop_pairrun_seed" STRATEGY FILE_COPY';

const SNAPSHOT = [CLOSE_APP_CONNECTIONS, DROP_TEMPLATE, COPY_TO_TEMPLATE, LOCK_TEMPLATE];
const RESET = [DROP_DATABASE, COPY_FROM_TEMPLATE];

/** An error like pg's: a message and a code (a SQLSTATE such as '55006', or a Node code). */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Postgres's answer when someone is connected to the database being copied. */
function inUse(): Error {
  return pgError('55006', 'source database "shop" is being accessed by other users');
}

/** What pg does when the connection drops during a query: it tells the 'error' listeners, and the query fails. */
function dropConnection(client: FakeClient): never {
  const error = new Error('Connection terminated unexpectedly');
  client.emitError(error);
  throw error;
}

interface Script {
  /** What SHOW server_version_num answers. Default '170004' (Postgres 17.4). */
  readonly version?: string;
  /** Runs before each statement is answered; throwing makes the statement fail. */
  readonly onQuery?: (text: string, client: FakeClient) => void;
  /** Runs at each connection attempt (the first is 1); throwing makes the attempt fail. */
  readonly onConnect?: (attempt: number) => void;
}

/** A pretend Postgres server: it hands out fake clients and records what they send. */
class FakeServer {
  /** Every statement sent, by every client, in order. */
  readonly statements: string[] = [];
  /** The parameters sent with each statement. */
  readonly values: (unknown[] | undefined)[] = [];
  readonly clients: FakeClient[] = [];
  /** Like a frozen (paused) server: statements get no answer until their client is ended. */
  frozen = false;
  /** end() never finishes. */
  endHangs = false;
  /** end() fails. */
  endFails = false;
  #attempts = 0;

  constructor(readonly script: Script = {}) {}

  /** For DatabaseSnapshots.connect's `createClient` option. */
  readonly createClient = (config: pg.ClientConfig): SqlClient => {
    const client = new FakeClient(this, config);
    this.clients.push(client);
    return client;
  };

  /** Counts a connection attempt and returns its number. */
  nextAttempt(): number {
    this.#attempts += 1;
    return this.#attempts;
  }

  /** The statements sent from position `from` on. */
  since(from: number): string[] {
    return this.statements.slice(from);
  }
}

/** A stand-in for pg.Client. */
class FakeClient implements SqlClient {
  /** The statements this client sent. */
  readonly statements: string[] = [];
  ended = false;
  /** Set once the client has reported an error: like pg's, it then refuses queries. */
  broken = false;
  readonly #errorListeners: ((error: Error) => void)[] = [];
  /** Run by end(): fail the statements still waiting for an answer. */
  readonly #onEnd: (() => void)[] = [];

  constructor(
    private readonly server: FakeServer,
    readonly config: pg.ClientConfig,
  ) {}

  async connect(): Promise<void> {
    await Promise.resolve(); // a server answers later, never at once
    this.server.script.onConnect?.(this.server.nextAttempt());
  }

  async query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.statements.push(text);
    this.server.statements.push(text);
    this.server.values.push(values);
    if (this.broken) {
      throw new Error('Client has encountered a connection error and is not queryable');
    }
    await (this.server.frozen ? this.#untilEnded() : Promise.resolve());
    this.server.script.onQuery?.(text, this);
    if (text !== 'SHOW server_version_num') return { rows: [] };
    return { rows: [{ server_version_num: this.server.script.version ?? '170004' }] };
  }

  end(): Promise<void> {
    this.ended = true;
    for (const fail of this.#onEnd.splice(0)) fail();
    if (this.server.endHangs) return new Promise<void>(() => undefined);
    if (this.server.endFails) return Promise.reject(new Error('the client is already closed'));
    return Promise.resolve();
  }

  on(_event: 'error', listener: (error: Error) => void): this {
    this.#errorListeners.push(listener);
    return this;
  }

  /**
   * What pg does when the connection breaks: it emits 'error'. Like any Node EventEmitter, it
   * throws the error when nobody listens, which would crash pairrun.
   */
  emitError(error: Error): void {
    this.broken = true;
    if (this.#errorListeners.length === 0) throw error;
    for (const listener of this.#errorListeners) listener(error);
  }

  /** Never answers; fails, as pg's queries do, once the client is ended. */
  #untilEnded(): Promise<never> {
    return new Promise((_resolve, reject) => {
      this.#onEnd.push(() => {
        reject(new Error('Connection terminated'));
      });
    });
  }
}

/** Connects through a fake server. The short timeout ends a test that keeps failing soon. */
async function connectFake(
  script: Script = {},
  access: PostgresAccess = ACCESS,
): Promise<{ server: FakeServer; snapshots: DatabaseSnapshots }> {
  const server = new FakeServer(script);
  const snapshots = await DatabaseSnapshots.connect(access, {
    createClient: server.createClient,
    timeoutMs: 1_000,
  });
  return { server, snapshots };
}

describe('postgresSettings', () => {
  it("uses the official image's defaults: user postgres, and a database named after the user", () => {
    expect(postgresSettings({ POSTGRES_PASSWORD: 'pw' })).toEqual({
      user: 'postgres',
      password: 'pw',
      database: 'postgres',
    });
    expect(postgresSettings({ POSTGRES_USER: 'shop', POSTGRES_PASSWORD: 'pw' })).toEqual({
      user: 'shop',
      password: 'pw',
      database: 'shop',
    });
    expect(
      postgresSettings({ POSTGRES_USER: 'shop', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: 'store' }),
    ).toEqual({ user: 'shop', password: 'pw', database: 'store' });
  });

  it('counts null, undefined and empty values as missing, as the image does', () => {
    const defaults = { user: 'postgres', password: 'pw', database: 'postgres' };
    expect(
      postgresSettings({ POSTGRES_USER: null, POSTGRES_PASSWORD: 'pw', POSTGRES_DB: null }),
    ).toEqual(defaults);
    expect(
      postgresSettings({
        POSTGRES_USER: undefined,
        POSTGRES_PASSWORD: 'pw',
        POSTGRES_DB: undefined,
      }),
    ).toEqual(defaults);
    expect(
      postgresSettings({ POSTGRES_USER: '', POSTGRES_PASSWORD: 'pw', POSTGRES_DB: '' }),
    ).toEqual(defaults);
  });

  it('throws a plain error when there is no password', () => {
    const environments: Readonly<Record<string, string | null>>[] = [
      {},
      { POSTGRES_PASSWORD: null },
      { POSTGRES_PASSWORD: '' },
      { POSTGRES_HOST_AUTH_METHOD: 'scram-sha-256' },
    ];
    for (const environment of environments) {
      expect(() => postgresSettings(environment)).toThrow(
        "The database service has no POSTGRES_PASSWORD, so pairrun can't log in to reset its database between runs. Set POSTGRES_PASSWORD in the service's environment.",
      );
    }
  });

  it("explains that a password kept in a file (POSTGRES_PASSWORD_FILE) can't be read", () => {
    expect(() => postgresSettings({ POSTGRES_PASSWORD_FILE: '/run/secrets/db_password' })).toThrow(
      /POSTGRES_PASSWORD_FILE.*Set POSTGRES_PASSWORD/,
    );
  });

  it('needs no password when the server trusts every login', () => {
    expect(postgresSettings({ POSTGRES_HOST_AUTH_METHOD: 'trust' })).toEqual({
      user: 'postgres',
      password: '',
      database: 'postgres',
    });
    expect(
      postgresSettings({ POSTGRES_HOST_AUTH_METHOD: 'trust', POSTGRES_PASSWORD: 'pw' }).password,
    ).toBe('pw');
  });
});

describe('postgresUrl', () => {
  it('builds the address the app gets', () => {
    expect(postgresUrl(ACCESS)).toBe('postgres://shop:secret@127.0.0.1:55432/shop');
  });

  it('URL-encodes the user, password and database, so pg reads back the same values', () => {
    const access = { ...ACCESS, user: 'me@corp', password: 'p@ss:w/rd', database: 'my db' };
    const url = postgresUrl(access);
    expect(url).toBe('postgres://me%40corp:p%40ss%3Aw%2Frd@127.0.0.1:55432/my%20db');
    // pg, which most Node apps use, reads the URL when the client is made; it connects nowhere.
    const client = new pg.Client({ connectionString: url });
    expect(client.user).toBe('me@corp');
    expect(client.password).toBe('p@ss:w/rd');
    expect(client.database).toBe('my db');
    expect(client.host).toBe('127.0.0.1');
    expect(client.port).toBe(55432);
  });

  it('leaves out the password when there is none', () => {
    expect(postgresUrl({ ...ACCESS, password: '' })).toBe('postgres://shop@127.0.0.1:55432/shop');
  });

  it('writes an IPv6 address in brackets', () => {
    expect(postgresUrl({ ...ACCESS, host: '::1' })).toBe('postgres://shop:secret@[::1]:55432/shop');
  });
});

describe('templateName', () => {
  it('adds _pairrun_seed to the database name', () => {
    expect(templateName('shop')).toBe('shop_pairrun_seed');
  });

  it('keeps a name that just fits in 63 bytes as it is', () => {
    const database = 'a'.repeat(50);
    expect(templateName(database)).toBe(`${database}_pairrun_seed`);
    expect(Buffer.byteLength(templateName(database))).toBe(63);
  });

  it('cuts a 70-character name to 63 bytes, ending it with a hash of the whole name', () => {
    const database = `${'a'.repeat(69)}x`;
    const name = templateName(database);
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
    expect(name).toMatch(/^a+_pairrun_seed_[0-9a-f]{8}$/);
    // The same name every time, and a different one for a name that only differs at the end.
    expect(templateName(database)).toBe(name);
    expect(templateName(`${'a'.repeat(69)}y`)).not.toBe(name);
  });

  it('never cuts a character in half', () => {
    for (const database of ['é'.repeat(40), '😀'.repeat(20)]) {
      const name = templateName(database);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
      // Half a character wouldn't survive the trip to UTF-8 and back.
      expect(Buffer.from(name, 'utf8').toString('utf8')).toBe(name);
    }
  });
});

describe('DatabaseSnapshots.connect', () => {
  it("connects to the server's postgres database as pairrun, and checks the version", async () => {
    const { server } = await connectFake();
    expect(server.clients).toHaveLength(1);
    expect(server.clients[0]?.config).toEqual({
      host: '127.0.0.1',
      port: 55432,
      user: 'shop',
      password: 'secret',
      database: 'postgres',
      application_name: 'pairrun',
      connectionTimeoutMillis: 5000,
      ssl: false,
    });
    expect(server.statements).toEqual(['SHOW server_version_num']);
  });

  it('refuses Postgres older than 15 with a clear error, and closes its connection', async () => {
    const server = new FakeServer({ version: '140009' });
    await expect(
      DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient }),
    ).rejects.toThrow('pairrun needs Postgres 15 or newer; this database is 14.9.');
    expect(server.clients[0]?.ended).toBe(true);
  });

  it('writes versions before 10 with three parts', async () => {
    const server = new FakeServer({ version: '90624' });
    await expect(
      DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient }),
    ).rejects.toThrow('this database is 9.6.24.');
  });

  it('keeps trying while the server starts', async () => {
    const server = new FakeServer({
      onConnect: (attempt) => {
        if (attempt <= 2) throw pgError('57P03', 'the database system is starting up');
      },
    });
    await DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient });
    // A pg client can't connect twice, so every attempt has a new one; the failed ones are ended.
    expect(server.clients.map((client) => client.ended)).toEqual([true, true, false]);
  });

  it('gives up after timeoutMs, saying where it tried and why it failed', async () => {
    const server = new FakeServer({
      onConnect: () => {
        throw pgError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:55432');
      },
    });
    await expect(
      DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient, timeoutMs: 300 }),
    ).rejects.toThrow(
      "pairrun couldn't connect to Postgres at 127.0.0.1:55432 within 0.3 s: connect ECONNREFUSED 127.0.0.1:55432.",
    );
    expect(server.clients.length).toBeGreaterThanOrEqual(2);
  });

  it('names the error code when the error has no message', async () => {
    // Node's error when it tried several addresses (localhost: ::1 and 127.0.0.1) can be like this.
    const server = new FakeServer({
      onConnect: () => {
        throw Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });
      },
    });
    await expect(
      DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient, timeoutMs: 1 }),
    ).rejects.toThrow('within 0.001 s: ECONNREFUSED.');
  });

  it('fails at once when the login is refused', async () => {
    const server = new FakeServer({
      onConnect: () => {
        throw pgError('28P01', 'password authentication failed for user "shop"');
      },
    });
    await expect(
      DatabaseSnapshots.connect(ACCESS, { createClient: server.createClient }),
    ).rejects.toThrow(
      `Postgres at 127.0.0.1:55432 refused pairrun's login as "shop": password authentication failed for user "shop". Check POSTGRES_USER and POSTGRES_PASSWORD`,
    );
    expect(server.clients).toHaveLength(1);
  });
});

describe('DatabaseSnapshots snapshot and reset', () => {
  it("snapshot closes the app's connections, then copies its database to a locked template", async () => {
    const { server, snapshots } = await connectFake();
    const from = server.statements.length;
    await snapshots.snapshot();
    expect(server.since(from)).toEqual(SNAPSHOT);
    // The database's name goes in as a parameter, never into the SQL text.
    expect(server.values[from]).toEqual(['shop']);
  });

  it('reset drops the database and copies it back from the template, and says how long it took', async () => {
    const { server, snapshots } = await connectFake();
    await snapshots.snapshot();
    const from = server.statements.length;
    const ms = await snapshots.reset();
    expect(server.since(from)).toEqual(RESET);
    expect(ms).toBeGreaterThanOrEqual(0);
  });

  it('quotes database names, doubling a " inside them', async () => {
    const { server, snapshots } = await connectFake({}, { ...ACCESS, database: 'my"db' });
    const from = server.statements.length;
    await snapshots.snapshot();
    await snapshots.reset();
    expect(server.since(from)).toEqual([
      CLOSE_APP_CONNECTIONS,
      'DROP DATABASE IF EXISTS "my""db_pairrun_seed" WITH (FORCE)',
      'CREATE DATABASE "my""db_pairrun_seed" TEMPLATE "my""db" STRATEGY FILE_COPY',
      'ALTER DATABASE "my""db_pairrun_seed" ALLOW_CONNECTIONS false',
      'DROP DATABASE IF EXISTS "my""db" WITH (FORCE)',
      'CREATE DATABASE "my""db" TEMPLATE "my""db_pairrun_seed" STRATEGY FILE_COPY',
    ]);
    expect(server.values[from]).toEqual(['my"db']);
  });

  it('reset throws before any snapshot', async () => {
    const { server, snapshots } = await connectFake();
    await expect(snapshots.reset()).rejects.toThrow(
      `pairrun: there's no template to reset the "shop" database from; snapshot() must run first.`,
    );
    expect(server.statements).toEqual(['SHOW server_version_num']);
  });

  it('closes the connections again and copies once more when one slipped in (55006)', async () => {
    let copies = 0;
    const { server, snapshots } = await connectFake({
      onQuery: (text) => {
        if (text !== COPY_TO_TEMPLATE) return;
        copies += 1;
        if (copies === 1) throw inUse();
      },
    });
    const from = server.statements.length;
    await snapshots.snapshot();
    expect(server.since(from)).toEqual([
      CLOSE_APP_CONNECTIONS,
      DROP_TEMPLATE,
      COPY_TO_TEMPLATE,
      CLOSE_APP_CONNECTIONS,
      COPY_TO_TEMPLATE,
      LOCK_TEMPLATE,
    ]);
    await expect(snapshots.reset()).resolves.toBeGreaterThanOrEqual(0);
  });

  it('says what to do when connections keep slipping in', async () => {
    const { server, snapshots } = await connectFake({
      onQuery: (text) => {
        if (text === COPY_TO_TEMPLATE) throw inUse();
      },
    });
    await expect(snapshots.snapshot()).rejects.toThrow(
      `pairrun couldn't save the "shop" database as a template: something kept connecting to it while Postgres copied it.`,
    );
    expect(server.statements.filter((text) => text === COPY_TO_TEMPLATE)).toHaveLength(2);
    expect(server.statements).not.toContain(LOCK_TEMPLATE);
    // There's no template, so there's nothing to reset from.
    await expect(snapshots.reset()).rejects.toThrow(/no template/);
  });

  it('reconnects and runs the whole reset again when the connection broke', async () => {
    let broke = false;
    const { server, snapshots } = await connectFake({
      onQuery: (text, client) => {
        if (text !== DROP_DATABASE || broke) return;
        broke = true;
        dropConnection(client);
      },
    });
    await snapshots.snapshot();
    await snapshots.reset();
    expect(server.clients).toHaveLength(2);
    expect(server.clients[0]?.ended).toBe(true);
    expect(server.clients[1]?.statements).toEqual(RESET);
    // The new connection is the one used from then on.
    await snapshots.reset();
    expect(server.clients[1]?.statements).toEqual([...RESET, ...RESET]);
  });

  it('reconnects when the server ends the session with a FATAL error (57P01)', async () => {
    let failed = false;
    const { server, snapshots } = await connectFake({
      onQuery: (text) => {
        if (text !== COPY_TO_TEMPLATE || failed) return;
        failed = true;
        // pg hands the server's FATAL to the query first; the socket closes a moment later.
        throw pgError('57P01', 'terminating connection due to administrator command');
      },
    });
    await snapshots.snapshot();
    expect(server.clients).toHaveLength(2);
    expect(server.clients[1]?.statements).toEqual(SNAPSHOT);
  });

  it('survives the server closing the connection between runs, and reconnects for the next reset', async () => {
    const { server, snapshots } = await connectFake();
    await snapshots.snapshot();
    // With no 'error' listener, this would throw (in pg: crash pairrun).
    server.clients[0]?.emitError(new Error('Connection terminated unexpectedly'));
    await snapshots.reset();
    expect(server.clients).toHaveLength(2);
    expect(server.clients[1]?.statements).toEqual(RESET);
  });

  it('does not reconnect when the SQL itself failed', async () => {
    const { server, snapshots } = await connectFake({
      onQuery: (text) => {
        if (text === COPY_FROM_TEMPLATE) {
          throw pgError('3D000', 'template database "shop_pairrun_seed" does not exist');
        }
      },
    });
    await snapshots.snapshot();
    await expect(snapshots.reset()).rejects.toThrow(
      `pairrun couldn't reset the "shop" database from its template: template database "shop_pairrun_seed" does not exist`,
    );
    expect(server.clients).toHaveLength(1);
  });

  it('reconnects only once per step', async () => {
    const { server, snapshots } = await connectFake({
      onQuery: (text, client) => {
        if (text === DROP_DATABASE) dropConnection(client);
      },
    });
    await snapshots.snapshot();
    await expect(snapshots.reset()).rejects.toThrow(/Connection terminated unexpectedly/);
    expect(server.clients).toHaveLength(2);
  });
});

describe('DatabaseSnapshots.close', () => {
  it('drops the template and ends the connection', async () => {
    const { server, snapshots } = await connectFake();
    await snapshots.snapshot();
    await snapshots.close();
    expect(server.statements.at(-1)).toBe(DROP_TEMPLATE);
    expect(server.clients[0]?.ended).toBe(true);
  });

  it('never throws, even when the drop and the end both fail', async () => {
    const { server, snapshots } = await connectFake({
      onQuery: (text) => {
        if (text === DROP_TEMPLATE) throw pgError('57P01', 'terminating connection');
      },
    });
    server.endFails = true;
    await expect(snapshots.close()).resolves.toBeUndefined();
    expect(server.clients[0]?.ended).toBe(true);
  });

  it('gives up within seconds on a server that never answers (a frozen container)', async () => {
    const { server, snapshots } = await connectFake();
    server.frozen = true;
    server.endHangs = true;
    vi.useFakeTimers();
    try {
      const closing = snapshots.close();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(closing).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    expect(server.statements.at(-1)).toBe(DROP_TEMPLATE);
    expect(server.clients[0]?.ended).toBe(true);
  });

  it('does its work only once when called again', async () => {
    const { server, snapshots } = await connectFake();
    await Promise.all([snapshots.close(), snapshots.close()]);
    await snapshots.close();
    expect(server.statements.filter((text) => text === DROP_TEMPLATE)).toHaveLength(1);
  });

  it('makes a later snapshot or reset fail with a clear error', async () => {
    const { server, snapshots } = await connectFake();
    await snapshots.snapshot();
    await snapshots.close();
    await expect(snapshots.reset()).rejects.toThrow(
      `pairrun couldn't reset the "shop" database from its template: the connection to Postgres is closed`,
    );
    await expect(snapshots.snapshot()).rejects.toThrow(/the connection to Postgres is closed/);
    expect(server.clients).toHaveLength(1);
  });

  it('stops a reconnect that is under way', async () => {
    const server = new FakeServer({
      // After the first connection the server is gone: every later attempt is refused.
      onConnect: (attempt) => {
        if (attempt > 1) throw pgError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:55432');
      },
      onQuery: (text, client) => {
        if (text === DROP_DATABASE) dropConnection(client);
      },
    });
    const snapshots = await DatabaseSnapshots.connect(ACCESS, {
      createClient: server.createClient,
      timeoutMs: 30_000,
    });
    await snapshots.snapshot();
    const resetting = snapshots.reset();
    resetting.catch(() => undefined); // checked below; this keeps Node from calling it unhandled meanwhile
    await vi.waitFor(() => {
      expect(server.clients.length).toBeGreaterThanOrEqual(2);
    });

    const started = performance.now();
    await snapshots.close();
    await expect(resetting).rejects.toThrow(/the connection to Postgres is closed/);
    // Far less than the 30 s the reconnect would otherwise keep trying for.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

/** A real server, e.g. postgres://shop:shop@127.0.0.1:32768/postgres. Its user must be a superuser. */
const realServer = process.env['PAIRRUN_TEST_POSTGRES_URL'];

describe.skipIf(realServer === undefined)(
  'DatabaseSnapshots on a real Postgres',
  { timeout: 30_000 },
  () => {
    // A database of this test's own: the server's other databases are never touched.
    const database = `pairrun_test_${randomBytes(4).toString('hex')}`;
    const url = new URL(realServer ?? 'postgres://unused');
    const access: PostgresAccess = {
      host: url.hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database,
    };
    let admin: pg.Client;

    /** Connects straight to the test database, the way the app does. */
    async function connectAsApp(): Promise<pg.Client> {
      const client = new pg.Client({
        host: access.host,
        port: access.port,
        user: access.user,
        password: access.password,
        database,
        application_name: 'pairrun-test-app',
      });
      // pairrun closes the app's connections on purpose; that mustn't crash the test.
      client.on('error', () => undefined);
      await client.connect();
      return client;
    }

    async function productNames(): Promise<string[]> {
      const client = await connectAsApp();
      try {
        const { rows } = await client.query<{ name: string }>(
          'SELECT name FROM products ORDER BY id',
        );
        return rows.map((row) => row.name);
      } finally {
        await client.end();
      }
    }

    /** The database's row in pg_database, or undefined when there's no such database. */
    async function findDatabase(name: string): Promise<{ datallowconn: boolean } | undefined> {
      const { rows } = await admin.query<{ datallowconn: boolean }>(
        'SELECT datallowconn FROM pg_database WHERE datname = $1',
        [name],
      );
      return rows[0];
    }

    beforeAll(async () => {
      admin = new pg.Client({ connectionString: realServer, application_name: 'pairrun-test' });
      admin.on('error', () => undefined);
      await admin.connect();
      await admin.query(`CREATE DATABASE "${database}"`);
      const app = await connectAsApp();
      try {
        await app.query('CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL)');
        await app.query("INSERT INTO products VALUES (1, 'tea'), (2, 'coffee')");
      } finally {
        await app.end();
      }
    });

    afterAll(async () => {
      // Drops what the test made, also when it failed halfway.
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS "${templateName(database)}" WITH (FORCE)`);
      await admin.end();
    });

    it('saves the database, puts it back before each run, and drops the template when closed', async () => {
      const opened: pg.Client[] = [];
      let snapshots: DatabaseSnapshots | undefined;
      try {
        // The app holds a connection open, as its pool would.
        const app = await connectAsApp();
        opened.push(app);
        snapshots = await DatabaseSnapshots.connect(access);

        await snapshots.snapshot();
        // The snapshot closed the app's connection, and made a template nothing can connect to.
        await expect(app.query('SELECT 1')).rejects.toThrow();
        expect(await findDatabase(templateName(database))).toEqual({ datallowconn: false });

        // A run changes the data, and leaves a connection open.
        const run = await connectAsApp();
        opened.push(run);
        await run.query("UPDATE products SET name = 'green tea' WHERE id = 1");
        await run.query('DELETE FROM products WHERE id = 2');
        await run.query("INSERT INTO products VALUES (3, 'cocoa')");

        expect(await snapshots.reset()).toBeLessThan(1_000);
        expect(await productNames()).toEqual(['tea', 'coffee']);
        // The reset closed the run's connection too (DROP DATABASE … WITH (FORCE)).
        await expect(run.query('SELECT 1')).rejects.toThrow();

        // Five more resets in a row, as between runs.
        for (let reset = 0; reset < 5; reset++) {
          expect(await snapshots.reset()).toBeLessThan(1_000);
        }
        expect(await productNames()).toEqual(['tea', 'coffee']);
        expect(await findDatabase(database)).toEqual({ datallowconn: true });
      } finally {
        await snapshots?.close();
        await Promise.all(opened.map((client) => client.end().catch(() => undefined)));
      }
      expect(await findDatabase(templateName(database))).toBeUndefined();
    });
  },
);
