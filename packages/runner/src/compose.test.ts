/**
 * Tests for compose.ts, in three parts:
 *
 * - isolateModel, on models like the ones `docker compose config --format json` prints
 *   (SHOP_MODEL is the example shop's real output);
 * - how docker is called and what pairrun says when it fails, with a stand-in `docker` (a small
 *   shell script), so no Docker is needed;
 * - where Docker Compose is installed: two copies of one small Compose file, side by side, on the
 *   local node:24-alpine image. Every project the tests start is taken down afterwards, with its
 *   containers, volumes and images, even when a test fails.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ComposeError,
  ComposeProject,
  composeVersion,
  hideStatements,
  imageCommand,
  imageEnvironment,
  isolateModel,
  loadComposeModel,
  parseImageCommand,
  pauseContainers,
  unpauseContainers,
  withBuildCache,
  withImageNodeOptions,
  withOtel,
  withQuerySource,
  type ComposeModel,
  type ComposeService,
} from './compose.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Models

/**
 * The example shop's database service, from the real output of
 * `docker compose -f docker-compose.yml config --format json` (Compose 2.40).
 */
const SHOP_DB: ComposeService = {
  command: null,
  entrypoint: null,
  environment: { POSTGRES_DB: 'shop', POSTGRES_PASSWORD: 'shop', POSTGRES_USER: 'shop' },
  healthcheck: {
    test: ['CMD-SHELL', 'pg_isready -U shop -d shop'],
    timeout: '5s',
    interval: '2s',
    retries: 30,
  },
  image: 'postgres:17-alpine',
  networks: { default: null },
  ports: [
    { mode: 'ingress', host_ip: '127.0.0.1', target: 5432, published: '5433', protocol: 'tcp' },
  ],
  volumes: [{ type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data', volume: {} }],
};

/** The shop's web service, from the same output (the build folder shortened to /repo/…). */
const SHOP_WEB: ComposeService = {
  build: { context: '/repo/examples/shop', dockerfile: 'Dockerfile' },
  command: null,
  depends_on: { db: { condition: 'service_healthy', required: true } },
  entrypoint: null,
  environment: { DATABASE_URL: 'postgres://shop:shop@db:5432/shop', LOG_QUERIES: '', PLANT: '' },
  healthcheck: {
    test: [
      'CMD',
      'node',
      '-e',
      "fetch('http://localhost:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))",
    ],
    timeout: '5s',
    interval: '2s',
    retries: 30,
  },
  networks: { default: null },
  ports: [
    { mode: 'ingress', host_ip: '127.0.0.1', target: 3000, published: '3000', protocol: 'tcp' },
  ],
};

/** The whole resolved model of the shop's docker-compose.yml. */
const SHOP_MODEL: ComposeModel = {
  name: 'pairrun-shop',
  networks: { default: { name: 'pairrun-shop_default', ipam: {} } },
  services: { db: SHOP_DB, web: SHOP_WEB },
  volumes: { 'db-data': { name: 'pairrun-shop_db-data' } },
};

/** The shop's docker-compose.db.yml (plain-commands mode) resolves to the same, without web. */
const DB_MODEL: ComposeModel = { ...SHOP_MODEL, services: { db: SHOP_DB } };

/** What a published `expose` port looks like: 127.0.0.1, and no host port (the OS picks one). */
function localPort(port: number): Record<string, unknown> {
  return { mode: 'ingress', host_ip: '127.0.0.1', target: port, protocol: 'tcp' };
}

/** A folder of this machine mounted into a container, as `docker compose config` writes it. */
function bindMount(source: string, target: string, readOnly = false): Record<string, unknown> {
  return {
    type: 'bind',
    source,
    target,
    ...(readOnly ? { read_only: true } : {}),
    bind: { create_host_path: true },
  };
}

/** A model whose only service, `db`, is a Postgres with these mounts and extra settings. */
function databaseModel(
  volumes: readonly unknown[],
  environment: Record<string, string> = {},
): ComposeModel {
  return {
    services: {
      db: {
        image: 'postgres:17-alpine',
        environment: { POSTGRES_PASSWORD: 'shop', ...environment },
        volumes,
      },
    },
  };
}

/** The service `name` of a model; fails the test when there's none. */
function serviceOf(model: ComposeModel, name: string): ComposeService {
  const service = model.services[name];
  if (service === undefined) throw new Error(`The model has no service "${name}".`);
  return service;
}

/** Freezes `value` and everything inside it, so that any change to it throws. */
function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const inner of Object.values(value)) deepFreeze(inner);
  Object.freeze(value);
}

/** The ComposeError a promise rejects with. Fails the test when it does anything else. */
async function composeError(promise: Promise<unknown>): Promise<ComposeError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ComposeError) return error;
    throw error;
  }
  throw new Error('Expected a ComposeError, but it succeeded.');
}

// ---------------------------------------------------------------------------
// isolateModel

describe('isolateModel', () => {
  it("rewrites the shop's model so a second copy can't collide with the first", () => {
    const { model, warnings } = isolateModel(SHOP_MODEL, {
      project: 'pairrun-1a2b3c4d-base',
      expose: [{ service: 'web', port: 3000 }],
      databaseService: 'db',
    });
    expect(warnings).toEqual([]);
    expect(model).not.toHaveProperty('name');
    // Without their generated names, Compose names them after the new project.
    expect(model.volumes).toEqual({ 'db-data': {} });
    expect(model.networks).toEqual({ default: { ipam: {} } });

    const web = serviceOf(model, 'web');
    expect(web.ports).toEqual([localPort(3000)]);
    expect(web.image).toBe('pairrun-1a2b3c4d-base-web');
    // Everything else stays as it was.
    expect(web.build).toEqual(SHOP_WEB.build);
    expect(web['healthcheck']).toEqual(SHOP_WEB['healthcheck']);
    expect(web['depends_on']).toEqual(SHOP_WEB['depends_on']);

    const db = serviceOf(model, 'db');
    expect(db).not.toHaveProperty('ports');
    expect(db.image).toBe('postgres:17-alpine');
    // A named volume is already the project's own once its generated name is gone.
    expect(db.volumes).toEqual(SHOP_DB.volumes);
  });

  it('publishes the database port in plain-commands mode, where only the database runs', () => {
    const { model } = isolateModel(DB_MODEL, {
      project: 'pairrun-1a2b3c4d-pr',
      expose: [{ service: 'db', port: 5432 }],
      databaseService: 'db',
    });
    expect(serviceOf(model, 'db').ports).toEqual([localPort(5432)]);
    expect(Object.keys(model.services)).toEqual(['db']);
  });

  it('drops container_name, and gives each service it builds an image of the project', () => {
    const { model } = isolateModel(
      {
        services: {
          app: { build: { context: '/repo' }, image: 'myapp:latest', container_name: 'myapp' },
          Worker: { build: { context: '/repo/worker' } },
          cache: { image: 'redis:8', container_name: 'cache' },
        },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [] },
    );
    // With `myapp:latest` kept, the second side's build would overwrite the first side's image.
    expect(serviceOf(model, 'app')).toEqual({
      build: { context: '/repo' },
      image: 'pairrun-1a2b3c4d-base-app',
    });
    // Image names must be lowercase.
    expect(serviceOf(model, 'Worker').image).toBe('pairrun-1a2b3c4d-base-worker');
    // A service that only runs an image keeps it: nothing is built, so nothing is overwritten.
    expect(serviceOf(model, 'cache')).toEqual({ image: 'redis:8' });
  });

  it('gives a service that runs the image another service builds that new image', () => {
    const { model } = isolateModel(
      {
        name: 'shop',
        services: {
          web: { build: { context: '/repo', tags: ['myapp:v1'] }, image: 'MyApp' },
          worker: { image: 'myapp:latest', command: ['node', 'worker.js'] },
          admin: { build: { context: '/repo/admin' } },
          // The name Compose gives the admin image when it has no `image`.
          'admin-jobs': { image: 'shop-admin' },
          cache: { image: 'redis:8' },
        },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [] },
    );
    // The extra tags would be shared by both sides too.
    expect(serviceOf(model, 'web').build).toEqual({ context: '/repo' });
    expect(serviceOf(model, 'worker')).toEqual({
      image: 'pairrun-1a2b3c4d-base-web',
      command: ['node', 'worker.js'],
    });
    expect(serviceOf(model, 'admin-jobs').image).toBe('pairrun-1a2b3c4d-base-admin');
    expect(serviceOf(model, 'cache').image).toBe('redis:8');
  });

  it('lets Docker pick network addresses, and says so', () => {
    const { model, warnings } = isolateModel(
      {
        services: {
          app: {
            image: 'node:24-alpine',
            networks: { backend: { ipv4_address: '172.28.0.10', aliases: ['api'] }, other: null },
          },
          cache: { image: 'redis:8', networks: { backend: null } },
        },
        networks: {
          backend: {
            name: 'x_backend',
            ipam: { driver: 'default', config: [{ subnet: '172.28.0.0/16' }] },
          },
          other: { name: 'x_other' },
        },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [] },
    );
    expect(model.networks).toEqual({ backend: { ipam: { driver: 'default' } }, other: {} });
    expect(serviceOf(model, 'app')['networks']).toEqual({
      backend: { aliases: ['api'] },
      other: null,
    });
    expect(serviceOf(model, 'cache')['networks']).toEqual({ backend: null });
    expect(warnings).toEqual([
      `Service "app" has a fixed address on a network (ipv4_address or ipv6_address), which two copies can't both have, so Docker picks its address instead. Anything that expects the fixed address won't find it.`,
      `Network "backend" has a fixed address range (ipam.config), which two copies can't both have, so Docker picks a free range for each copy instead. Anything that expects the fixed addresses won't find them.`,
    ]);
  });

  it('keeps external volumes and networks as they are, and warns about each', () => {
    const { model, warnings } = isolateModel(
      {
        services: { app: { image: 'node:24-alpine' } },
        volumes: { uploads: { name: 'uploads', external: true }, cache: { name: 'old_cache' } },
        networks: { shared: { name: 'company-net', external: true } },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [] },
    );
    expect(model.volumes).toEqual({ uploads: { name: 'uploads', external: true }, cache: {} });
    expect(model.networks).toEqual({ shared: { name: 'company-net', external: true } });
    expect(warnings).toEqual([
      `Volume "uploads" is external (Compose doesn't create it), so both copies of the app use the same one, and one side's writes can change what the other side sees.`,
      `Network "shared" is external (Compose doesn't create it), so both copies of the app join it, and a service name such as "db" could reach the other side's container.`,
    ]);
  });

  it('warns about network_mode: host and about volumes stored outside Docker', () => {
    const { warnings } = isolateModel(
      {
        services: { app: { image: 'node:24-alpine', network_mode: 'host' } },
        volumes: {
          pgdata: { name: 'x_pgdata', driver_opts: { type: 'none', o: 'bind', device: '/srv/pg' } },
        },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [] },
    );
    expect(warnings).toEqual([
      `Service "app" uses this machine's own network (network_mode: host), so both copies listen on the same ports, and one of them can fail to start.`,
      `Volume "pgdata" keeps its data in a folder or share outside Docker (driver_opts.device), so both copies of the app use the same data.`,
    ]);
  });

  it('gives the database a fresh volume instead of a folder of this machine, and keeps init scripts', () => {
    const initScripts = bindMount('/repo/init', '/docker-entrypoint-initdb.d', true);
    const { model } = isolateModel(
      databaseModel([bindMount('/repo/pgdata', '/var/lib/postgresql/data'), initScripts]),
      { project: 'pairrun-1a2b3c4d-base', expose: [], databaseService: 'db' },
    );
    expect(serviceOf(model, 'db').volumes).toEqual([
      { type: 'volume', source: 'pairrun-db-data', target: '/var/lib/postgresql/data' },
      initScripts,
    ]);
    // Declared at the top, as Compose wants for every named volume.
    expect(model.volumes).toEqual({ 'pairrun-db-data': {} });
  });

  it.each([
    ['stored outside Docker', { driver_opts: { type: 'none', o: 'bind', device: '/srv/pgdata' } }],
    ['external', { external: true }],
  ])('gives the database a fresh volume instead of a volume %s', (_case, definition) => {
    const { model, warnings } = isolateModel(
      {
        ...databaseModel([
          { type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data', volume: {} },
        ]),
        volumes: { pgdata: { name: 'pgdata', ...definition } },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [], databaseService: 'db' },
    );
    expect(serviceOf(model, 'db').volumes).toEqual([
      { type: 'volume', source: 'pairrun-db-data', target: '/var/lib/postgresql/data' },
    ]);
    // Nothing uses the shared volume any more, so it goes, and nothing needs a warning.
    expect(model.volumes).toEqual({ 'pairrun-db-data': {} });
    expect(warnings).toEqual([]);
  });

  it('keeps a shared volume, and its warning, while another service still uses it', () => {
    const shared = { type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' };
    const base = databaseModel([shared]);
    const { model, warnings } = isolateModel(
      {
        ...base,
        services: { ...base.services, backup: { image: 'alpine', volumes: [shared] } },
        volumes: { pgdata: { name: 'pgdata', external: true } },
      },
      { project: 'pairrun-1a2b3c4d-base', expose: [], databaseService: 'db' },
    );
    expect(serviceOf(model, 'db').volumes).toEqual([{ ...shared, source: 'pairrun-db-data' }]);
    expect(model.volumes).toEqual({
      pgdata: { name: 'pgdata', external: true },
      'pairrun-db-data': {},
    });
    expect(warnings).toHaveLength(1);
  });

  it.each([
    ['a custom PGDATA', { PGDATA: '/data/pg' }, '/data/pg'],
    [
      'the folder above PGDATA',
      { PGDATA: '/var/lib/postgresql/data/pgdata' },
      '/var/lib/postgresql/data',
    ],
    ["Postgres 18's folder", {}, '/var/lib/postgresql'],
    ["MySQL's and MariaDB's folder", {}, '/var/lib/mysql'],
    ['a path with a trailing slash', {}, '/var/lib/postgresql/data/'],
  ])('finds the data folder from %s', (_case, environment: Record<string, string>, target) => {
    const { model } = isolateModel(
      databaseModel([bindMount('/repo/pgdata', target)], environment),
      {
        project: 'pairrun-1a2b3c4d-base',
        expose: [],
        databaseService: 'db',
      },
    );
    expect(serviceOf(model, 'db').volumes).toEqual([
      { type: 'volume', source: 'pairrun-db-data', target },
    ]);
  });

  it("leaves mounts alone when the service isn't the database", () => {
    const mounts = [bindMount('/repo/pgdata', '/var/lib/postgresql/data')];
    const { model } = isolateModel(databaseModel(mounts), {
      project: 'pairrun-1a2b3c4d-base',
      expose: [],
    });
    expect(serviceOf(model, 'db').volumes).toEqual(mounts);
    expect(model).not.toHaveProperty('volumes');
  });

  it('throws when a service to expose, or the database service, is not in the model', () => {
    expect(() =>
      isolateModel(SHOP_MODEL, {
        project: 'pairrun-1a2b3c4d-base',
        expose: [{ service: 'app', port: 3000 }],
      }),
    ).toThrow(
      `pairrun can't publish port 3000 of the "app" service: the Compose file has no service by that name (its services: db, web). Check the service names in pairrun.yml.`,
    );
    expect(() =>
      isolateModel(SHOP_MODEL, {
        project: 'pairrun-1a2b3c4d-base',
        expose: [],
        databaseService: 'postgres',
      }),
    ).toThrow(
      `pairrun can't give the database service "postgres" a fresh data folder: the Compose file has no service by that name (its services: db, web). Check app.database.service in pairrun.yml.`,
    );
  });

  it("doesn't change the model it's given", () => {
    const model = structuredClone(SHOP_MODEL);
    // Frozen, so any change throws (module code runs in strict mode).
    deepFreeze(model);
    isolateModel(model, {
      project: 'pairrun-1a2b3c4d-base',
      expose: [{ service: 'web', port: 3000 }],
      databaseService: 'db',
    });
    expect(model).toEqual(SHOP_MODEL);
  });
});

// ---------------------------------------------------------------------------
// ComposeError and ComposeProject without Docker

describe('withQuerySource (F1b)', () => {
  it('mounts the preload into the app and requires it after the service’s own options', () => {
    const model: ComposeModel = {
      services: {
        web: {
          image: 'web',
          environment: { NODE_OPTIONS: '--max-old-space-size=512' },
          volumes: ['./a:/a'],
        },
        db: { image: 'postgres' },
      },
    };
    const next = withQuerySource(model, 'web', '/work/preload/query-source.cjs');
    expect(next.services['web']?.environment?.['NODE_OPTIONS']).toBe(
      '--max-old-space-size=512 --require /pairrun/query-source.cjs',
    );
    expect(next.services['web']?.volumes).toEqual([
      './a:/a',
      {
        type: 'bind',
        source: '/work/preload/query-source.cjs',
        target: '/pairrun/query-source.cjs',
        read_only: true,
      },
    ]);
    expect(next.services['db']).toBe(model.services['db']);
    expect(withQuerySource(model, 'missing', '/x')).toBe(model);
  });
});

describe('withImageNodeOptions (F1b)', () => {
  const model = withQuerySource(
    { services: { web: { image: 'pairrun-x-web' }, db: { image: 'postgres' } } },
    'web',
    '/work/preload/query-source.cjs',
  );

  it("keeps the image's own NODE_OPTIONS before the preload", () => {
    const next = withImageNodeOptions(model, 'web', [
      'PATH=/usr/bin',
      'NODE_OPTIONS=--max-old-space-size=4096',
    ]);
    expect(next.services['web']?.environment?.['NODE_OPTIONS']).toBe(
      '--max-old-space-size=4096 --require /pairrun/query-source.cjs',
    );
    expect(next.services['web']?.volumes).toEqual(model.services['web']?.volumes);
    expect(next.services['db']).toBe(model.services['db']);
  });

  it('changes nothing when the image sets no NODE_OPTIONS, or an empty one', () => {
    expect(withImageNodeOptions(model, 'web', ['PATH=/usr/bin'])).toBe(model);
    expect(withImageNodeOptions(model, 'web', ['NODE_OPTIONS= '])).toBe(model);
    expect(withImageNodeOptions(model, 'web', [])).toBe(model);
    expect(withImageNodeOptions(model, 'missing', ['NODE_OPTIONS=--x'])).toBe(model);
  });
});

describe('withBuildCache (C1)', () => {
  const model: ComposeModel = {
    services: {
      Web: { build: { context: '/app', dockerfile: 'Dockerfile', cache_from: ['myapp:cache'] } },
      db: SHOP_DB,
    },
  };

  it("reads both sides' Docker caches and writes its own, for services that build", () => {
    const cached = withBuildCache(model, { side: 'pr' });
    expect(cached.services['Web']?.build).toEqual({
      context: '/app',
      dockerfile: 'Dockerfile',
      cache_from: [
        'myapp:cache',
        'type=gha,scope=pairrun-web-pr',
        'type=gha,scope=pairrun-web-base',
      ],
      cache_to: ['type=gha,mode=max,scope=pairrun-web-pr'],
    });
    expect(withBuildCache(model, { side: 'base' }).services['Web']?.build).toMatchObject({
      cache_to: ['type=gha,mode=max,scope=pairrun-web-base'],
    });
    // A service that runs an image someone else built is left alone, and the input isn't changed.
    expect(cached.services['db']).toBe(SHOP_DB);
    expect(model.services['Web']?.build).not.toHaveProperty('cache_to');
  });
});

describe('parseImageCommand', () => {
  it('reads a JSON list of words, and null as no command', () => {
    expect(parseImageCommand('["postgres"]\n')).toEqual(['postgres']);
    expect(parseImageCommand('["postgres","-c","wal_level=logical"]')).toEqual([
      'postgres',
      '-c',
      'wal_level=logical',
    ]);
    expect(parseImageCommand('null\n')).toEqual([]);
  });

  it('is undefined for anything else', () => {
    expect(parseImageCommand('')).toBeUndefined();
    expect(parseImageCommand('"postgres"')).toBeUndefined();
    expect(parseImageCommand('[1, 2]')).toBeUndefined();
    expect(parseImageCommand('Error response from daemon: No such image')).toBeUndefined();
  });
});

describe('hideStatements', () => {
  const PREFIX = '1765224000.010 [77] 8121 shop';

  it('drops statement lines, in both ways Postgres logs a query, and says how many', () => {
    const lines = [
      'web-1  | GET /products 200',
      `db-1   | ${PREFIX} LOG:  duration: 0.5 ms  statement: INSERT INTO users (email, password_hash) VALUES ('alice@example.com', '$2b$10$abcdefghijklmnopqrstuv')`,
      `db-1   | ${PREFIX} LOG:  duration: 0.1 ms  parse <unnamed>: SELECT * FROM sessions WHERE sid = 'f3a9c0ffee'`,
      `db-1   | ${PREFIX} LOG:  duration: 0.1 ms  bind <unnamed>: SELECT * FROM sessions WHERE sid = 'f3a9c0ffee'`,
      `db-1   | ${PREFIX} LOG:  duration: 0.1 ms  execute by-sid: SELECT * FROM sessions WHERE sid = 'f3a9c0ffee'`,
      `db-1   | ${PREFIX} LOG:  checkpoint starting: time`,
      // What log_statement writes, should a project turn it on itself.
      "db-1   | 2026-12-08 10:00:00.000 UTC [77] LOG:  statement: SELECT 'bob@example.com'",
    ];
    const hidden = hideStatements(lines);
    expect(hidden).toEqual([
      'web-1  | GET /products 200',
      'db-1   | [pairrun left out 4 statement lines: SQL can hold user data]',
      `db-1   | ${PREFIX} LOG:  checkpoint starting: time`,
      'db-1   | [pairrun left out 1 statement line: SQL can hold user data]',
    ]);
    expect(hidden.join('\n')).not.toMatch(/example\.com|c0ffee|\$2b\$/);
  });

  it('drops the further lines of a query written over several lines', () => {
    const hidden = hideStatements([
      `db-1   | ${PREFIX} LOG:  duration: 0.5 ms  statement: SELECT *`,
      "db-1   | \tFROM users WHERE email = 'alice@example.com'",
      `db-1   | ${PREFIX} LOG:  duration: 0.5 ms  statement: SELECT 1`,
      `db-1   | ${PREFIX} LOG:  database system is ready to accept connections`,
    ]);
    expect(hidden).toEqual([
      'db-1   | [pairrun left out 3 statement lines: SQL can hold user data]',
      `db-1   | ${PREFIX} LOG:  database system is ready to accept connections`,
    ]);
  });

  it("drops a statement's further lines even when its first line is cut off or another service's line comes between", () => {
    const hidden = hideStatements([
      // The tail began in the middle of a statement.
      "db-1   | \tVALUES ('alice@example.com')",
      `db-1   | ${PREFIX} LOG:  duration: 0.5 ms  statement: INSERT INTO users (email)`,
      'web-1  | GET / 200',
      "db-1   | \tVALUES ('bob@example.com')",
    ]);
    expect(hidden.join('\n')).not.toMatch(/example\.com/);
    expect(hidden).toContain('web-1  | GET / 200');
  });

  it("hides the SQL and row values Postgres quotes below an error, and keeps the error's own line", () => {
    const hidden = hideStatements([
      `db-1   | ${PREFIX} ERROR:  duplicate key value violates unique constraint "users_email_key"`,
      `db-1   | ${PREFIX} DETAIL:  Key (email)=(alice@example.com) already exists.`,
      `db-1   | ${PREFIX} CONTEXT:  SQL statement "UPDATE users SET name = 'Alice Smith'"`,
      `db-1   | ${PREFIX} STATEMENT:  INSERT INTO users (email)`,
      "db-1   | \tVALUES ('alice@example.com')",
      `db-1   | ${PREFIX} FATAL:  data directory "/var/lib/postgresql/data" has invalid permissions`,
      `db-1   | ${PREFIX} DETAIL:  Permissions should be u=rwx (0700) or u=rwx,g=rx (0750).`,
    ]);
    expect(hidden).toEqual([
      `db-1   | ${PREFIX} ERROR:  duplicate key value violates unique constraint "users_email_key"`,
      `db-1   | ${PREFIX} DETAIL:  [hidden by pairrun: SQL can hold user data]`,
      `db-1   | ${PREFIX} CONTEXT:  [hidden by pairrun: SQL can hold user data]`,
      `db-1   | ${PREFIX} STATEMENT:  [hidden by pairrun: SQL can hold user data]`,
      'db-1   | [pairrun left out 1 statement line: SQL can hold user data]',
      `db-1   | ${PREFIX} FATAL:  data directory "/var/lib/postgresql/data" has invalid permissions`,
      `db-1   | ${PREFIX} DETAIL:  Permissions should be u=rwx (0700) or u=rwx,g=rx (0750).`,
    ]);
  });

  it("counts each container's statement lines by themselves, and leaves other lines untouched", () => {
    const lines = [
      `db-1     | ${PREFIX} LOG:  duration: 0.5 ms  statement: SELECT 1`,
      `cache-1  | ${PREFIX} LOG:  duration: 0.5 ms  statement: SELECT 2`,
      'web-1    | LOG: duration of the request: 12 ms',
      'no container in front of this line',
    ];
    expect(hideStatements(lines)).toEqual([
      'db-1     | [pairrun left out 1 statement line: SQL can hold user data]',
      'cache-1  | [pairrun left out 1 statement line: SQL can hold user data]',
      'web-1    | LOG: duration of the request: 12 ms',
      'no container in front of this line',
    ]);
    expect(hideStatements([])).toEqual([]);
  });
});

describe('ComposeError', () => {
  it('scrubs its message and every line of its tail', () => {
    const error = new ComposeError(
      'the build said password=hunter2',
      ['password=hunter2', 'done'],
      {
        scrub: (line) => line.replaceAll('hunter2', '***'),
      },
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ComposeError');
    expect(error.message).toBe('the build said password=***');
    expect(error.tail).toEqual(['password=***', 'done']);
  });
});

describe('ComposeProject', () => {
  it("refuses a project name that Compose wouldn't accept", () => {
    expect(() => new ComposeProject('Pairrun Base', 'x.json', { cwd: tmpdir(), env: {} })).toThrow(
      `"Pairrun Base" can't be a Compose project name: use lowercase letters, digits, "-" and "_", and start with a letter or digit.`,
    );
  });

  it('writes the model as JSON, creating its folder', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'pairrun-compose-write-'));
    try {
      const project = new ComposeProject('pairrun-test-write', join('nested', 'base.json'), {
        cwd: folder,
        env: {},
      });
      expect(project.file).toBe(join(folder, 'nested', 'base.json'));
      await project.write(SHOP_MODEL);
      const written: unknown = JSON.parse(readFileSync(project.file, 'utf8'));
      expect(written).toEqual(SHOP_MODEL);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'writes a file only its owner can read, even over an older one',
    async () => {
      const folder = mkdtempSync(join(tmpdir(), 'pairrun-compose-write-'));
      try {
        const file = join(folder, 'base.json');
        writeFileSync(file, '{}', { mode: 0o644 });
        chmodSync(file, 0o644);
        const project = new ComposeProject('pairrun-test-write', file, { cwd: folder, env: {} });
        await project.write(SHOP_MODEL);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        await project.write(DB_MODEL);
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(DB_MODEL);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Talking to docker, with a stand-in

/**
 * A stand-in for docker. It notes its arguments (the last call's in args, one line per call in
 * calls) and a few settings in $FAKE_DOCKER_DIR, then acts
 * as $FAKE_DOCKER says: fail (prints a secret, then an error), no-compose (as docker without the
 * Compose plugin), hang (never ends), print (prints $FAKE_DOCKER_OUTPUT), or else succeed (prints
 * a version number).
 */
const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_DOCKER_DIR/args"
echo "$*" >> "$FAKE_DOCKER_DIR/calls"
echo "COMPOSE_ANSI=$COMPOSE_ANSI COMPOSE_PROGRESS=$COMPOSE_PROGRESS DOCKER_CLI_HINTS=$DOCKER_CLI_HINTS" > "$FAKE_DOCKER_DIR/env"
case "$FAKE_DOCKER" in
  fail)
    echo 'step 1 of 2, password=hunter2' >&2
    echo 'failed to solve: password=hunter2 was refused' >&2
    exit 1
    ;;
  no-compose)
    echo 'docker: unknown command: docker compose' >&2
    echo >&2
    echo "Run 'docker --help' for more information" >&2
    exit 1
    ;;
  busy-once)
    if [ "$(wc -l < "$FAKE_DOCKER_DIR/calls")" -eq 1 ]; then
      echo 'Error response from daemon: toomanyrequests: You have reached your pull rate limit.' >&2
      exit 1
    fi
    ;;
  busy)
    echo 'Error response from daemon: toomanyrequests: You have reached your pull rate limit.' >&2
    exit 1
    ;;
  hang)
    exec sleep 30
    ;;
  print)
    printf '%s\\n' "$FAKE_DOCKER_OUTPUT"
    exit 0
    ;;
esac
echo '2.40.3'
`;

/** What down() always passes to `docker compose down`. */
const DOWN_FLAGS = ['--volumes', '--remove-orphans', '--timeout', '5'];

describe.skipIf(process.platform === 'win32')('talking to docker (a stand-in docker)', () => {
  let folder = '';

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'pairrun-fake-docker-'));
    writeFileSync(join(folder, 'docker'), FAKE_DOCKER);
    chmodSync(join(folder, 'docker'), 0o755);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    if (folder !== '') rmSync(folder, { recursive: true, force: true });
  });

  /** An environment in which `docker` is the stand-in, acting as `mode` says. */
  function fakeEnv(mode: string, output = ''): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: `${folder}:/usr/bin:/bin`,
      FAKE_DOCKER: mode,
      FAKE_DOCKER_DIR: folder,
      FAKE_DOCKER_OUTPUT: output,
    };
  }

  function fakeProject(mode: string, scrub?: (line: string) => string): ComposeProject {
    return new ComposeProject('pairrun-test-fake', 'fake.json', {
      cwd: folder,
      env: fakeEnv(mode),
      ...(scrub === undefined ? {} : { scrub }),
    });
  }

  /** Every call to the stand-in so far, one line each, and forgets them. */
  function calls(): string[] {
    const file = join(folder, 'calls');
    const lines = readFileSync(file, 'utf8').split('\n').slice(0, -1);
    rmSync(file);
    return lines;
  }

  /** The arguments the stand-in was given the last time it ran. */
  function lastArgs(): string[] {
    return readFileSync(join(folder, 'args'), 'utf8').split('\n').slice(0, -1);
  }

  it('starts services with flags that wait for them, recreate them and never build', async () => {
    await fakeProject('ok').up({ services: ['web'], timeoutSec: 30 });
    expect(lastArgs()).toEqual([
      'compose',
      '-p',
      'pairrun-test-fake',
      '-f',
      join(folder, 'fake.json'),
      'up',
      '--detach',
      '--wait',
      '--wait-timeout',
      '30',
      '--force-recreate',
      '--remove-orphans',
      '--no-build',
      'web',
    ]);
    // Plain output: no colours, no progress bars, no tips.
    expect(readFileSync(join(folder, 'env'), 'utf8')).toBe(
      'COMPOSE_ANSI=never COMPOSE_PROGRESS=plain DOCKER_CLI_HINTS=false\n',
    );
  });

  it("keeps the SQL Postgres logged out of the services' last log lines", async () => {
    const project = new ComposeProject('pairrun-test-fake', 'fake.json', {
      cwd: folder,
      env: fakeEnv(
        'print',
        [
          'web-1  | listening, password=hunter2',
          "db-1   | 1765224000.010 [77] 0 shop LOG:  duration: 0.5 ms  statement: INSERT INTO users (email) VALUES ('alice@example.com')",
          'db-1   | 1765224000.020 [77] 0 shop FATAL:  the database system is shutting down',
        ].join('\n'),
      ),
      scrub: (line) => line.replaceAll('hunter2', '***'),
    });
    const lines = await project.logs();
    expect(lines).toEqual([
      'web-1  | listening, password=***',
      'db-1   | [pairrun left out 1 statement line: SQL can hold user data]',
      'db-1   | 1765224000.020 [77] 0 shop FATAL:  the database system is shutting down',
    ]);
    expect(lastArgs().slice(5)).toEqual(['logs', '--no-color', '--tail', '50']);
  });

  it("downloads only the services' images asked for", async () => {
    await fakeProject('ok').pull(['db']);
    expect(lastArgs().slice(5)).toEqual(['pull', 'db']);
    rmSync(join(folder, 'calls'), { force: true });
    await fakeProject('ok').pull([]);
    expect(existsSync(join(folder, 'calls'))).toBe(false);
    const error = await composeError(fakeProject('fail').pull(['db']));
    expect(error.message).toMatch(
      /^Docker Compose couldn't download the images of the Compose project pairrun-test-fake: /,
    );
  });

  it('tries a download again after a pause when the registry has had too many requests', async () => {
    const lines: string[] = [];
    const busy = (mode: string): ComposeProject =>
      new ComposeProject('pairrun-test-fake', 'fake.json', {
        cwd: folder,
        env: fakeEnv(mode),
        log: (line) => lines.push(line),
        registryPausesMs: [1, 1],
      });
    rmSync(join(folder, 'calls'), { force: true });
    await busy('busy-once').up({ timeoutSec: 30 });
    expect(calls()).toHaveLength(2);
    expect(lines).toEqual([
      "pairrun: the registry has had too many requests from this machine's address; trying again in 0 s…",
    ]);

    const error = await composeError(busy('busy').pull(['db']));
    expect(error.tail.join('\n')).toMatch(/toomanyrequests/);
    expect(calls()).toHaveLength(3);

    // Any other failure is final.
    await composeError(busy('fail').pull(['db']));
    expect(calls()).toHaveLength(1);
  });

  it("reads an image's start command, and gives undefined when docker can't say", async () => {
    expect(await imageCommand('postgres:17', fakeEnv('print', '["postgres"]'))).toEqual([
      'postgres',
    ]);
    expect(lastArgs()).toEqual([
      'image',
      'inspect',
      '--format',
      '{{json .Config.Cmd}}',
      'postgres:17',
    ]);
    // An image without a CMD prints null.
    expect(await imageCommand('scratchy', fakeEnv('print', 'null'))).toEqual([]);
    // The image isn't on this machine: docker fails.
    expect(await imageCommand('missing', fakeEnv('fail'))).toBeUndefined();
  });

  it("reads an image's environment, and gives undefined when docker can't say", async () => {
    expect(
      await imageEnvironment('web:1', fakeEnv('print', '["PATH=/bin","NODE_OPTIONS=--x"]')),
    ).toEqual(['PATH=/bin', 'NODE_OPTIONS=--x']);
    expect(lastArgs()).toEqual(['image', 'inspect', '--format', '{{json .Config.Env}}', 'web:1']);
    expect(await imageEnvironment('bare', fakeEnv('print', 'null'))).toEqual([]);
    expect(await imageEnvironment('missing', fakeEnv('fail'))).toBeUndefined();
  });

  it("passes exec's environment variables as -e options", async () => {
    const { tail } = await fakeProject('ok').exec('web', 'npm run seed', {
      env: { NODE_ENV: 'test', GREETING: 'two words' },
    });
    expect(tail).toEqual(['2.40.3']);
    expect(lastArgs().slice(5)).toEqual([
      'exec',
      '-T',
      '-e',
      'NODE_ENV=test',
      '-e',
      'GREETING=two words',
      'web',
      'sh',
      '-c',
      'npm run seed',
    ]);
  });

  it('takes a project down with its file, or by its labels when the file is missing', async () => {
    const project = fakeProject('ok');
    rmSync(join(folder, 'calls'), { force: true });
    expect(await project.down()).toBe(true);
    // Paused containers are unpaused first, and the images it built go afterwards, by name. The
    // stand-in answers "2.40.3" to every question, so that is the one paused container and the
    // one image.
    expect(calls()).toEqual([
      'ps --quiet --filter label=com.docker.compose.project=pairrun-test-fake --filter status=paused',
      'unpause 2.40.3',
      ['compose', '-p', 'pairrun-test-fake', 'down', ...DOWN_FLAGS].join(' '),
      'image ls --format {{.Repository}}:{{.Tag}} --filter reference=pairrun-test-fake-*',
      'image rm 2.40.3',
    ]);

    await project.write({ services: {} });
    try {
      expect(await project.down()).toBe(true);
      expect(calls()[2]).toBe(
        ['compose', '-p', 'pairrun-test-fake', '-f', project.file, 'down', ...DOWN_FLAGS].join(' '),
      );
    } finally {
      rmSync(project.file, { force: true });
    }
  });

  it('returns false from down when Compose fails, and never throws', async () => {
    expect(await fakeProject('fail').down()).toBe(false);
  });

  it('passes each line on scrubbed, and keeps the last lines for the error', async () => {
    const lines: string[] = [];
    const project = fakeProject('fail', (line) => line.replaceAll('hunter2', '***'));
    const error = await composeError(
      project.build({
        onLine: (line) => {
          lines.push(line);
        },
      }),
    );
    expect(lines).toEqual([
      'step 1 of 2, password=***',
      'failed to solve: password=*** was refused',
    ]);
    expect(error.tail).toEqual(lines);
    expect(error.message).toBe(
      "Docker Compose couldn't build the images of the Compose project pairrun-test-fake: failed to solve: password=*** was refused. The last lines of the build output show why.",
    );
  });

  it('stops a command that runs past its time limit', async () => {
    const started = performance.now();
    const seeding = fakeProject('hang').exec('web', 'npm run seed', { timeoutMs: 300 });
    await expect(seeding).rejects.toThrow(
      '`npm run seed` was still running in the "web" service after 0.3 s, so pairrun stopped waiting for it. Check that it ends by itself.',
    );
    // Far sooner than the stand-in's 30 s.
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('stops a running command when the comparison is cancelled', async () => {
    const stop = new AbortController();
    const project = new ComposeProject('pairrun-test-fake', 'fake.json', {
      cwd: folder,
      env: fakeEnv('hang'),
      signal: stop.signal,
    });
    const started = performance.now();
    const building = project.build();
    setTimeout(() => {
      stop.abort();
    }, 200);
    await expect(building).rejects.toThrow();
    // Far sooner than the stand-in's 30 s.
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('says when the Docker Compose plugin is missing', async () => {
    const loading = loadComposeModel(['docker-compose.yml'], {
      cwd: folder,
      env: fakeEnv('no-compose'),
    });
    await expect(loading).rejects.toBeInstanceOf(ComposeError);
    await expect(loading).rejects.toThrow(
      "Docker Compose couldn't read docker-compose.yml: the Docker Compose plugin isn't installed. Install Docker Compose 2.17 or newer, then try again.",
    );
  });

  it("says when docker isn't installed", async () => {
    const empty = join(folder, 'no-programs-here');
    mkdirSync(empty, { recursive: true });
    await expect(
      loadComposeModel(['docker-compose.yml'], {
        cwd: folder,
        env: { ...process.env, PATH: empty },
      }),
    ).rejects.toThrow(
      "Docker Compose couldn't read docker-compose.yml: Docker isn't installed, or isn't on the PATH. Install Docker with the Compose plugin, then try again.",
    );
    vi.stubEnv('PATH', empty);
    expect(await composeVersion()).toBeUndefined();
  });

  it("gives Compose's version", async () => {
    vi.stubEnv('PATH', `${folder}:/usr/bin:/bin`);
    vi.stubEnv('FAKE_DOCKER', 'ok');
    vi.stubEnv('FAKE_DOCKER_DIR', folder);
    expect(await composeVersion()).toBe('2.40.3');
    expect(lastArgs()).toEqual(['compose', 'version', '--short']);
  });
});

// ---------------------------------------------------------------------------
// Two copies side by side, with real Docker Compose

/** True when Docker Compose is installed and the Docker daemon answers. */
async function dockerReady(): Promise<boolean> {
  if ((await composeVersion()) === undefined) return false;
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

const composeAvailable = await dockerReady();

/**
 * A small Compose file with everything that would collide if it ran twice as it is: an image tag,
 * a container name, a host port and a volume name.
 */
function composeFile(suffix: string): string {
  return `services:
  web:
    build: .
    image: pairrun-test-${suffix}-shared:latest
    container_name: pairrun-test-${suffix}-web
    command:
      - node
      - -e
      - "process.on('SIGTERM', () => process.exit(0)); console.log('listening, password=hunter2'); require('http').createServer((q, s) => s.end('ok')).listen(8080)"
    ports:
      - '127.0.0.1:18080:8080'
    volumes:
      - data:/data
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8080').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      interval: 500ms
      retries: 20
volumes:
  data:
`;
}

/** Built on top of the local node:24-alpine, so the build downloads nothing. */
const DOCKERFILE = 'FROM node:24-alpine\nRUN echo built > /built.txt\n';

/** What the app on this port answers. Rejects when it doesn't answer within `timeoutMs`. */
async function answer(port: number, timeoutMs = 5_000): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${String(port)}/`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.text();
}

/** The IDs or names docker prints for these arguments, one per line. */
async function dockerList(args: readonly string[]): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', args, { encoding: 'utf8' });
  return stdout.split('\n').filter((line) => line !== '');
}

/** A Compose project's containers, running or not, found by the label Compose gives them. */
function projectContainers(project: string): Promise<string[]> {
  return dockerList([
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `label=com.docker.compose.project=${project}`,
  ]);
}

/** A Compose project's volumes, found by the label Compose gives them. */
function projectVolumes(project: string): Promise<string[]> {
  return dockerList([
    'volume',
    'ls',
    '--quiet',
    '--filter',
    `label=com.docker.compose.project=${project}`,
  ]);
}

async function imageExists(image: string): Promise<boolean> {
  try {
    await execFileAsync('docker', ['image', 'inspect', image]);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!composeAvailable)(
  'two copies side by side (Docker Compose)',
  { timeout: 60_000 },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scrub = (line: string): string => line.replaceAll('hunter2', '***');
    /** Every project the tests start, so afterAll can take each one down. */
    const projects: ComposeProject[] = [];
    const buildLines: string[] = [];
    let folder = '';
    let resolved: ComposeModel;
    let base: ComposeProject;
    let pr: ComposeProject;

    /** Rewrites the model for one side, then builds and starts that copy. */
    async function startCopy(side: string): Promise<ComposeProject> {
      const name = `pairrun-test-${suffix}-${side}`;
      const { model } = isolateModel(resolved, {
        project: name,
        expose: [{ service: 'web', port: 8080 }],
      });
      const project = new ComposeProject(name, join('.pairrun', `${side}.json`), {
        cwd: folder,
        env: process.env,
        scrub,
      });
      projects.push(project);
      await project.write(model);
      await project.build({
        onLine: (line) => {
          buildLines.push(line);
        },
      });
      await project.up({ timeoutSec: 60 });
      return project;
    }

    beforeAll(async () => {
      folder = mkdtempSync(join(tmpdir(), 'pairrun-compose-'));
      writeFileSync(join(folder, 'docker-compose.yml'), composeFile(suffix));
      writeFileSync(join(folder, 'Dockerfile'), DOCKERFILE);
      resolved = await loadComposeModel(['docker-compose.yml'], { cwd: folder, env: process.env });
      [base, pr] = await Promise.all([startCopy('base'), startCopy('pr')]);
    }, 300_000);

    afterAll(async () => {
      await Promise.all(projects.map((project) => project.down()));
      const images = [
        ...projects.map((project) => `${project.name}-web`),
        `pairrun-test-${suffix}-shared`,
      ];
      await execFileAsync('docker', ['image', 'rm', '--force', ...images]).catch(() => undefined);
      if (folder !== '') rmSync(folder, { recursive: true, force: true });
    }, 120_000);

    it('runs both copies at once, each on a port and a volume of its own', async () => {
      const { warnings } = isolateModel(resolved, {
        project: base.name,
        expose: [{ service: 'web', port: 8080 }],
      });
      expect(warnings).toEqual([]);

      const basePort = await base.hostPort('web', 8080);
      const prPort = await pr.hostPort('web', 8080);
      expect(basePort).not.toBe(prPort);
      expect([basePort, prPort]).not.toContain(18080);
      expect(await answer(basePort)).toBe('ok');
      expect(await answer(prPort)).toBe('ok');
      expect(await projectVolumes(base.name)).toEqual([`${base.name}_data`]);
      expect(await projectVolumes(pr.name)).toEqual([`${pr.name}_data`]);
    });

    it('builds an image for each copy instead of sharing one tag', async () => {
      expect(buildLines.some((line) => line.includes('RUN echo built'))).toBe(true);
      expect(await imageExists(`${base.name}-web`)).toBe(true);
      expect(await imageExists(`${pr.name}-web`)).toBe(true);
      expect(await imageExists(`pairrun-test-${suffix}-shared`)).toBe(false);
    });

    it('freezes a copy with pauseContainers, and unpauseContainers brings it back', async () => {
      const port = await base.hostPort('web', 8080);
      const ids = await base.containerIds();
      expect(ids).toHaveLength(1);
      expect(await base.containerIds(['web'])).toEqual(ids);
      expect(await base.containerIds([])).toEqual([]);

      await pauseContainers(ids);
      await pauseContainers(ids); // already paused: not an error
      await expect(answer(port, 300)).rejects.toThrow();
      // A paused container is still listed, and the other copy still answers.
      expect(await base.containerIds()).toEqual(ids);
      expect(await answer(await pr.hostPort('web', 8080))).toBe('ok');

      await unpauseContainers(ids);
      await unpauseContainers(ids); // already running: not an error
      expect(await answer(port)).toBe('ok');
    });

    it('runs a shell command in a service, with extra environment variables', async () => {
      expect((await base.exec('web', 'echo hi; cat /built.txt')).tail).toEqual(['hi', 'built']);
      const greeting = await base.exec('web', 'echo "$GREETING"', {
        env: { GREETING: 'hello there' },
      });
      expect(greeting.tail).toEqual(['hello there']);

      const error = await composeError(base.exec('web', 'echo password=hunter2; exit 7'));
      expect(error.message).toBe(
        '`echo password=***; exit 7` failed in the "web" service with exit code 7. Its last lines of output show why.',
      );
      expect(error.tail).toEqual(['password=***']);
    });

    it("reads the services' last log lines, scrubbed", async () => {
      const lines = await base.logs();
      expect(lines.some((line) => line.endsWith('listening, password=***'))).toBe(true);
      expect(lines.join('\n')).not.toContain('hunter2');
    });

    it("says when a port isn't published", async () => {
      await expect(base.hostPort('web', 9999)).rejects.toBeInstanceOf(ComposeError);
    });

    it("fails to start with the services' last log lines, and cleans up without its file", async () => {
      const name = `pairrun-test-${suffix}-broken`;
      const broken = new ComposeProject(name, join('.pairrun', 'broken.json'), {
        cwd: folder,
        env: process.env,
        scrub,
      });
      projects.push(broken);
      await broken.write({
        services: {
          web: {
            image: 'node:24-alpine',
            command: ['node', '-e', "console.log('boom, password=hunter2'); process.exit(3)"],
          },
        },
      });

      const error = await composeError(broken.up({ timeoutSec: 30 }));
      // In between comes Compose's own reason, such as "container …-web-1 exited (3)".
      expect(error.message).toMatch(
        /^Docker Compose couldn't start the Compose project pairrun-test-\w+-broken: .+\. The services' last log lines show why\.$/,
      );
      expect(error.tail.some((line) => line.endsWith('boom, password=***'))).toBe(true);
      expect(error.tail.join('\n')).not.toContain('hunter2');

      // As after a crash: the file is gone, but down still finds everything by its labels.
      rmSync(broken.file);
      expect(await broken.down()).toBe(true);
      expect(await projectContainers(name)).toEqual([]);
    });

    it('starts a stack with a service that runs once and ends with exit code 0', async () => {
      const name = `pairrun-test-${suffix}-oneshot`;
      const project = new ComposeProject(name, join('.pairrun', 'oneshot.json'), {
        cwd: folder,
        env: process.env,
        scrub,
      });
      projects.push(project);
      await project.write({
        services: {
          // Ready after a second, so the one-shot service has ended long before.
          web: {
            image: 'node:24-alpine',
            command: [
              'node',
              '-e',
              "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => require('http').createServer((q, s) => s.end('ok')).listen(8080), 1000)",
            ],
            healthcheck: {
              test: [
                'CMD',
                'node',
                '-e',
                "fetch('http://127.0.0.1:8080').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))",
              ],
              interval: '500ms',
              retries: 20,
            },
          },
          'create-buckets': { image: 'node:24-alpine', command: ['true'] },
        },
      });
      await project.up({ timeoutSec: 30 });
      expect(await project.containerIds(['web'])).toHaveLength(1);
    });

    it('takes a copy down with its containers and volumes, and leaves the other running', async () => {
      expect(await base.down()).toBe(true);
      expect(await projectContainers(base.name)).toEqual([]);
      expect(await projectVolumes(base.name)).toEqual([]);
      expect(await imageExists(`${base.name}-web`)).toBe(false);
      expect(await answer(await pr.hostPort('web', 8080))).toBe('ok');
    });
  },
);

describe('withOtel', () => {
  const model = {
    services: {
      app: {
        image: 'app',
        environment: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318', KEEP: 'x' },
      },
      db: { image: 'postgres' },
    },
  };
  it("points the app's exporter at pairrun and lets the container reach this machine", () => {
    const next = withOtel(model, 'app', {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://host.docker.internal:4000',
    });
    expect(next.services['app']?.environment).toEqual({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://host.docker.internal:4000',
      KEEP: 'x',
    });
    expect(next.services['app']?.['extra_hosts']).toEqual(['host.docker.internal:host-gateway']);
    expect(next.services['db']).toBe(model.services.db);
  });
  it('keeps the extra hosts the service has, in either form', () => {
    const list = withOtel(
      { services: { app: { extra_hosts: ['api.test:10.0.0.1', 'host.docker.internal:1.2.3.4'] } } },
      'app',
      {},
    );
    expect(list.services['app']?.['extra_hosts']).toEqual([
      'api.test:10.0.0.1',
      'host.docker.internal:host-gateway',
    ]);
    const map = withOtel(
      { services: { app: { extra_hosts: { 'api.test': '10.0.0.1' } } } },
      'app',
      {},
    );
    expect(map.services['app']?.['extra_hosts']).toEqual({
      'api.test': '10.0.0.1',
      'host.docker.internal': 'host-gateway',
    });
    expect(withOtel(model, 'missing', {})).toBe(model);
  });
});
