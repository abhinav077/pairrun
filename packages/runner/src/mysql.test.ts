/**
 * Tests for mysql.ts. The last group runs against real servers when PAIRRUN_TEST_MYSQL_URLS names
 * them (root logins, with commas between), each in a database of its own that it drops afterwards.
 */

import { randomBytes } from 'node:crypto';

import { createConnection, type Connection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  isMysqlService,
  mysqlPort,
  mysqlSettings,
  MysqlSnapshots,
  mysqlUrl,
  type MysqlClient,
} from './mysql.js';

const ACCESS = {
  host: '127.0.0.1',
  port: 3306,
  rootPassword: 'r',
  user: 'root',
  password: 'r',
  database: 'shop',
};

describe('isMysqlService', () => {
  it.each([
    ['mysql:8.4', true],
    ['mariadb', true],
    ['docker.io/library/mariadb:11.4', true],
    ['mysql/mysql-server:8.0', true],
    ['mysql@sha256:abc', true],
    ['percona:8', true],
    ['postgres:17', false],
    ['me/not-mysql-at-all:1', false],
  ])('%s: %s', (image, expected) => {
    expect(isMysqlService(image, {})).toBe(expected);
  });

  it('goes by the variables of an image of its own', () => {
    expect(isMysqlService(undefined, { MYSQL_DATABASE: 'shop' })).toBe(true);
    expect(isMysqlService('me/db', { MARIADB_ROOT_PASSWORD: 'x' })).toBe(true);
    expect(isMysqlService('me/db', { POSTGRES_DB: 'shop', MYSQL_X: '1' })).toBe(false);
    expect(isMysqlService('me/db', {})).toBe(false);
  });
});

describe('mysqlSettings', () => {
  it('gives the app its own user when there is one, else root', () => {
    const root = { MYSQL_DATABASE: 'shop', MYSQL_ROOT_PASSWORD: 'secret' };
    expect(mysqlSettings(root)).toEqual({
      database: 'shop',
      rootPassword: 'secret',
      user: 'root',
      password: 'secret',
    });
    expect(mysqlSettings({ ...root, MYSQL_USER: 'app', MYSQL_PASSWORD: 'pw' })).toMatchObject({
      user: 'app',
      password: 'pw',
      rootPassword: 'secret',
    });
  });

  it("reads MariaDB's names, and an allowed empty password", () => {
    expect(
      mysqlSettings({ MARIADB_DATABASE: 'shop', MARIADB_ALLOW_EMPTY_ROOT_PASSWORD: '1' }),
    ).toMatchObject({ database: 'shop', rootPassword: '' });
    expect(
      mysqlSettings({ MYSQL_DATABASE: 'shop', MYSQL_ALLOW_EMPTY_PASSWORD: 'yes' }),
    ).toMatchObject({ rootPassword: '' });
  });

  it('says what is missing', () => {
    expect(() => mysqlSettings({ MYSQL_ROOT_PASSWORD: 'x' })).toThrow('MYSQL_DATABASE');
    expect(() => mysqlSettings({ MYSQL_DATABASE: 'shop', MYSQL_ROOT_PASSWORD: '' })).toThrow(
      'MYSQL_ROOT_PASSWORD',
    );
  });
});

it('writes the address, with special characters encoded', () => {
  expect(mysqlUrl(ACCESS)).toBe('mysql://root:r@127.0.0.1:3306/shop');
  expect(mysqlUrl({ ...ACCESS, user: 'a@b', password: 'p:/w' })).toBe(
    'mysql://a%40b:p%3A%2Fw@127.0.0.1:3306/shop',
  );
  expect(mysqlUrl({ ...ACCESS, password: '' })).toBe('mysql://root@127.0.0.1:3306/shop');
  expect(mysqlPort({})).toBe(3306);
  expect(mysqlPort({ MYSQL_TCP_PORT: '3307' })).toBe(3307);
});

describe('connect', () => {
  const quiet: MysqlClient = { query: () => Promise.resolve([]), close: () => undefined };
  const refused = (code: string): Error => Object.assign(new Error(code), { code });

  it('waits for the server, then logs in once as the app', async () => {
    const users: string[] = [];
    let starting = 2;
    await MysqlSnapshots.connect(
      { ...ACCESS, user: 'app', password: 'pw' },
      {
        connect: ({ user }) => {
          if (starting-- > 0) return Promise.reject(refused('ECONNREFUSED'));
          users.push(user);
          return Promise.resolve(quiet);
        },
      },
    );
    expect(users).toEqual(['root', 'app']);
  });

  it('stops at once when the login is refused, and after the time limit', async () => {
    let tries = 0;
    const connect = (code: string) => () => {
      tries++;
      return Promise.reject(refused(code));
    };
    await expect(
      MysqlSnapshots.connect(ACCESS, { connect: connect('ER_ACCESS_DENIED_ERROR') }),
    ).rejects.toThrow('MYSQL_ROOT_PASSWORD');
    expect(tries).toBe(1);
    await expect(
      MysqlSnapshots.connect(ACCESS, { connect: connect('ECONNREFUSED'), timeoutMs: 300 }),
    ).rejects.toThrow("couldn't connect to MySQL within 0.3 s");
  });
});

const SERVERS = (process.env['PAIRRUN_TEST_MYSQL_URLS'] ?? '').split(',').filter(Boolean);

describe.skipIf(SERVERS.length === 0).each(SERVERS.length === 0 ? ['none'] : SERVERS)(
  'a real server: %s',
  (server) => {
    const database = `pairrun_test_${randomBytes(4).toString('hex')}`;
    let app: Connection;
    let snapshots: MysqlSnapshots;
    const open = (): Promise<Connection> =>
      createConnection({ uri: server, allowPublicKeyRetrieval: true, multipleStatements: true });
    const rows = async (sql: string): Promise<unknown> => (await app.query(sql))[0];

    beforeAll(async () => {
      app = await open();
      await app.query(`CREATE DATABASE ${database}; USE ${database}`);
      await app.query(`
        SET sql_mode = 'NO_AUTO_VALUE_ON_ZERO';
        CREATE TABLE authors (id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50), born DATE);
        CREATE TABLE \`odd \`\` name\` (id INT PRIMARY KEY, \`select\` BLOB, n INT, twice INT GENERATED ALWAYS AS (n * 2) STORED);
        CREATE TABLE books (id BIGINT AUTO_INCREMENT PRIMARY KEY, author_id BIGINT, title VARCHAR(50),
          FOREIGN KEY (author_id) REFERENCES authors (id) ON DELETE CASCADE);
        CREATE TABLE log (line VARCHAR(80));
        CREATE VIEW titles AS SELECT title FROM books;
        INSERT INTO authors VALUES (0, 'zero', '0000-00-00'), (7, 'Ann', '1980-01-02');
        INSERT INTO \`odd \`\` name\` (id, \`select\`, n) VALUES (1, X'00FF', 21);
        INSERT INTO books (author_id, title) VALUES (7, 'first'), (7, 'second')`);
      await app.query(
        "CREATE TRIGGER one AFTER INSERT ON books FOR EACH ROW INSERT INTO log VALUES (CONCAT('one ', NEW.title))",
      );
      await app.query(
        "CREATE TRIGGER two AFTER INSERT ON books FOR EACH ROW FOLLOWS one BEGIN INSERT INTO log VALUES ('two;'); END",
      );
      const url = new URL(server);
      snapshots = await MysqlSnapshots.connect({
        host: url.hostname,
        port: Number(url.port),
        rootPassword: url.password,
        user: 'root',
        password: url.password,
        database,
      });
      await snapshots.snapshot();
    }, 60_000);

    afterAll(async () => {
      await snapshots.close();
      await app.query(
        `DROP DATABASE IF EXISTS ${database}; DROP DATABASE IF EXISTS ${database}_pairrun_seed`,
      );
      await app.end();
    });

    const everything = async (): Promise<unknown> => [
      await rows('SELECT * FROM authors ORDER BY id'),
      await rows('SELECT * FROM `odd `` name`'),
      await rows('SELECT * FROM books ORDER BY id'),
      await rows('SELECT * FROM log'),
      await rows('SELECT * FROM titles'),
      await rows('SHOW FULL TABLES'),
    ];

    it('puts back what a run changed, and keeps the app connected', async () => {
      const before = await everything();
      for (let run = 0; run < 2; run++) {
        await app.query(`
          DELETE FROM authors WHERE id = 7;
          UPDATE \`odd \`\` name\` SET n = 5;
          INSERT INTO authors (name) VALUES ('new');
          INSERT INTO books (author_id, title) VALUES (0, 'third');
          CREATE TABLE made_by_a_run (n INT)`);
        expect(await everything()).not.toEqual(before);
        await snapshots.reset();
        expect(await everything()).toEqual(before);
      }
      // The triggers are back, in their order, and ids go on where the seed stopped.
      await app.query("INSERT INTO books (author_id, title) VALUES (7, 'third')");
      expect(await rows('SELECT max(id) AS id FROM books')).toEqual([{ id: 3 }]);
      expect(await rows('SELECT line FROM log')).toEqual([{ line: 'one third' }, { line: 'two;' }]);
      await snapshots.reset();
      expect(await everything()).toEqual(before);
    });

    it('puts a moved id back when the rows are the same', async () => {
      await app.query(
        "INSERT INTO authors (name) VALUES ('gone'); DELETE FROM authors WHERE id > 7",
      );
      await snapshots.reset();
      await app.query("INSERT INTO authors (name) VALUES ('next')");
      expect(await rows('SELECT max(id) AS id FROM authors')).toEqual([{ id: 8 }]);
      await snapshots.reset();
    });

    it("isn't held up by a transaction the app left open", async () => {
      const other = await open();
      other.on('error', () => undefined);
      await other.query(`USE ${database}; START TRANSACTION; UPDATE authors SET name = 'held'`);
      expect(await snapshots.reset()).toBeLessThan(5000);
      expect(await rows("SELECT count(*) AS n FROM authors WHERE name = 'held'")).toEqual([
        { n: 0 },
      ]);
      other.destroy();
    });

    it('says when a run removed a table', async () => {
      await app.query('DROP TABLE log');
      await expect(snapshots.reset()).rejects.toThrow('a run removed the table "log"');
    });
  },
);
