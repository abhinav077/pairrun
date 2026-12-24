/**
 * Tests for app-side.ts: how one side starts and is cleaned up, and which of its failures
 * count as the side's own (AppStageError) rather than pairrun's. Most use real Docker Compose
 * with the local alpine and node:24-alpine images, so nothing is downloaded; they're skipped
 * when Docker isn't there. Every project a test makes is taken down afterwards, even when it
 * fails.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { AppConfig } from '@pairrun/config';
import { POSTGRES_LOG_FLAGS } from '@pairrun/probes';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { AppSide, AppStageError, withDatabase, withoutVariables } from './app-side.js';
import { Cleanup } from './cleanup.js';
import { ComposeProject, composeVersion } from './compose.js';
import type { Side } from './run-loop.js';

const execFileAsync = promisify(execFile);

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

const composeInstalled = (await composeVersion()) !== undefined;
const dockerAvailable = composeInstalled && (await dockerReady());

const suffix = randomBytes(4).toString('hex');
let counter = 0;
const folders: string[] = [];
const projects: string[] = [];

/** One side in fresh folders: the app's folder holds `files`; returns the side and its log. */
function makeSide(
  app: AppConfig,
  files: Readonly<Record<string, string>>,
  options: {
    readonly side?: Side;
    readonly env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    readonly servicesFallbackDir?: string;
  } = {},
): { side: AppSide; cleanup: Cleanup; log: string[]; appDir: string; workDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pairrun-app-side-'));
  folders.push(root);
  const appDir = join(root, 'app');
  const workDir = join(root, 'work');
  mkdirSync(appDir);
  mkdirSync(workDir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(appDir, name), content);
  const log: string[] = [];
  const cleanup = new Cleanup((line) => log.push(line));
  counter += 1;
  const project = `pairrun-test-${suffix}-${String(counter)}`;
  projects.push(project);
  const side = new AppSide({
    side: options.side ?? 'pr',
    app,
    appDir,
    project,
    workDir,
    env: options.env ?? process.env,
    cleanup,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.servicesFallbackDir === undefined
      ? {}
      : { servicesFallbackDir: options.servicesFallbackDir }),
  });
  return { side, cleanup, log, appDir, workDir };
}

function composeApp(extra: Partial<Extract<AppConfig, { mode: 'compose' }>> = {}): AppConfig {
  return {
    mode: 'compose',
    compose: 'docker-compose.yml',
    service: 'web',
    port: 8080,
    ready: '/',
    secrets: [],
    ...extra,
  };
}

function commandsApp(extra: Partial<Extract<AppConfig, { mode: 'commands' }>> = {}): AppConfig {
  return { mode: 'commands', start: 'true', ready: '/', secrets: [], ...extra };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected it to fail');
    },
    (error: unknown) => error,
  );
}

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function imageExists(image: string): Promise<boolean> {
  try {
    await execFileAsync('docker', ['image', 'inspect', image]);
    return true;
  } catch {
    return false;
  }
}

/** Only used when it's already on this machine: tests download nothing. */
const POSTGRES_IMAGE = 'postgres:17-alpine';
const postgresImage = dockerAvailable && (await imageExists(POSTGRES_IMAGE));

/** A container that stops at once on SIGTERM (alpine's sleep as PID 1 would ignore it). */
const SLEEPER = `['sh', '-c', 'trap "exit 0" TERM; sleep 300 & wait']`;

// Each test runs its own cleanup; this only matters when one failed half-way.
afterAll(async () => {
  if (dockerAvailable) {
    for (const project of projects) {
      await new ComposeProject(project, join(tmpdir(), `${project}.json`), {
        cwd: tmpdir(),
        env: process.env,
      }).down();
    }
  }
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('AppSide without Docker', () => {
  it("says plainly when base doesn't have the Compose file (the first PR adds it)", async () => {
    const { side } = makeSide(
      commandsApp({ services: 'docker-compose.db.yml' }),
      {},
      {
        side: 'base',
      },
    );
    const error = await rejection(side.prepare());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'base', stage: 'start' });
    expect(String(error)).toMatch(/docker-compose\.db\.yml isn't in the base commit/);
    expect(String(error)).toMatch(/merge docker-compose\.db\.yml first/);
  });

  it("on the first PR, base reads the PR's services file when it has none (init wrote it)", async () => {
    const prDir = mkdtempSync(join(tmpdir(), 'pairrun-app-side-pr-'));
    folders.push(prDir);
    writeFileSync(join(prDir, 'docker-compose.db.yml'), 'services: [\n');
    const { side } = makeSide(
      commandsApp({ services: 'docker-compose.db.yml' }),
      {},
      { side: 'base', servicesFallbackDir: prDir },
    );
    const error = await rejection(side.prepare());
    // It got as far as reading the PR's (broken) copy.
    expect(String(error)).toMatch(/docker-compose\.db\.yml can't be read/);
  });

  it('stops waiting for the app at once on Ctrl-C (the signal)', async () => {
    const controller = new AbortController();
    const { side, cleanup } = makeSide(
      commandsApp({ start: 'sleep 30' }),
      {},
      {
        signal: controller.signal,
      },
    );
    await side.prepare();
    setTimeout(() => {
      controller.abort();
    }, 300);
    const started = performance.now();
    const error = await rejection(side.start());
    expect(String(error)).toMatch(/pairrun was stopped while it waited/);
    expect(performance.now() - started).toBeLessThan(3_000);
    await cleanup.runAll();
  });

  it.skipIf(!composeInstalled)(
    "warns when the containers can't be removed, and keeps the Compose file for the next run",
    { timeout: 60_000 },
    async () => {
      // Reading the Compose file needs no daemon; taking the project down does.
      const env = { ...process.env, DOCKER_HOST: 'unix:///nonexistent/docker.sock' };
      const { side, cleanup, log, workDir } = makeSide(
        composeApp(),
        { 'docker-compose.yml': `services:\n  web:\n    image: alpine\n` },
        { side: 'base', env },
      );
      await side.prepare();
      expect(existsSync(join(workDir, 'base.compose.json'))).toBe(true);
      await cleanup.runAll();
      expect(log.join('\n')).toMatch(
        /pairrun: couldn't remove the base containers: Docker Compose couldn't take down pairrun-test-/,
      );
      expect(existsSync(join(workDir, 'base.compose.json'))).toBe(true);
    },
  );
});

describe('withDatabase', () => {
  it("leaves out Postgres's variables that win over the address (§13 M35)", () => {
    const shell = { PGHOSTADDR: '10.0.0.1', PGSERVICE: 'live', PGCONNECT_TIMEOUT: '3' };
    expect(withDatabase(shell, 'DATABASE_URL', 'own')).toEqual({
      DATABASE_URL: 'own',
      PAIRRUN_DATABASE_URL: 'own',
      PGCONNECT_TIMEOUT: '3',
    });
  });

  it("gives the app pairrun's database, whatever the shell has", () => {
    expect(withDatabase({ A: '1' }, 'DATABASE_URL', 'own')).toEqual({
      A: '1',
      DATABASE_URL: 'own',
      PAIRRUN_DATABASE_URL: 'own',
    });
    const shell = { DATABASE_URL: 'live', PRIMARY_DATABASE_URL: 'live' };
    expect(withDatabase(shell, 'DATABASE_URL', 'own')).toEqual({
      DATABASE_URL: 'own',
      PRIMARY_DATABASE_URL: 'own',
      PAIRRUN_DATABASE_URL: 'own',
    });
  });

  it('gives a Java app the address in the form its driver takes', () => {
    const url = 'postgres://app:p%40ss@127.0.0.1:5000/app';
    const jdbc = 'jdbc:postgresql://127.0.0.1:5000/app?user=app&password=p%40ss';
    for (const name of [
      'SPRING_DATASOURCE_URL',
      'JDBC_DATABASE_URL',
      'QUARKUS_DATASOURCE_JDBC_URL',
    ]) {
      expect(withDatabase({}, name, url)).toEqual({ [name]: jdbc, PAIRRUN_DATABASE_URL: url });
    }
  });
});

describe('withoutVariables', () => {
  const env = { spring_datasource_url: 'live', SPRING_API_KEY: 'k', PATH: '/bin', JAVA_OPTS: 'x' };

  it('leaves out what app.unset names, whatever its capitals, and keeps the secrets', () => {
    expect(
      withoutVariables(env, { unset: ['SPRING*', 'java_opts'], secrets: ['SPRING_API_KEY'] }),
    ).toEqual({ SPRING_API_KEY: 'k', PATH: '/bin' });
    // A name without a * is only that one.
    expect(withoutVariables(env, { unset: ['SPRING', 'JAVA'], secrets: [] })).toEqual(env);
  });

  it('changes nothing without it', () => {
    expect(withoutVariables(env, { secrets: [] })).toBe(env);
  });
});

describe('AppSide.databaseProbe before anything starts', () => {
  const DATABASE = { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true };
  // Reading the Compose file needs no daemon, and with Compose mode prepare() starts nothing.
  const env = { ...process.env, DOCKER_HOST: 'unix:///nonexistent/docker.sock' };
  const composeFile = (db: string): string =>
    `services:\n  web:\n    image: alpine\n  db:\n    image: postgres:17-alpine\n${db}`;

  it('is undefined for an app without a database', async () => {
    const { side } = makeSide(commandsApp(), {});
    await side.prepare();
    expect(side.databaseProbe).toBeUndefined();
  });

  it.skipIf(!composeInstalled)(
    "adds the logging flags to the database's command, and is off until the database has started",
    { timeout: 60_000 },
    async () => {
      const { side, cleanup, workDir } = makeSide(
        composeApp({ database: DATABASE }),
        { 'docker-compose.yml': composeFile('    command: ["-c", "fsync=off"]\n') },
        { env },
      );
      await side.prepare();
      const written = JSON.parse(readFileSync(join(workDir, 'pr.compose.json'), 'utf8')) as {
        services: Record<string, { command?: string[] }>;
      };
      expect(written.services['db']?.command?.slice(0, 4)).toEqual([
        '-c',
        'fsync=off',
        '-c',
        'log_min_duration_statement=0',
      ]);
      expect(written.services['web']?.command ?? null).toBeNull();
      expect(side.databaseProbe).toEqual({ on: false });
      await cleanup.runAll();
    },
  );

  it.skipIf(!composeInstalled)(
    "leaves a database service without a command as it is until its image's start command is known",
    { timeout: 60_000 },
    async () => {
      const { side, cleanup, workDir } = makeSide(
        composeApp({ database: DATABASE }),
        { 'docker-compose.yml': composeFile('') },
        { env },
      );
      await side.prepare();
      const written = JSON.parse(readFileSync(join(workDir, 'pr.compose.json'), 'utf8')) as {
        services: Record<string, { command?: string[] | null }>;
      };
      // Not `postgres` plus the flags: that would replace whatever the image itself runs.
      // The decision is made when the side starts, from the image (see the Docker test below).
      expect(written.services['db']?.command ?? null).toBeNull();
      expect(side.databaseProbe).toEqual({ on: false });
      await cleanup.runAll();
    },
  );

  it.skipIf(!composeInstalled)(
    'is off, with the reason, when pairrun.yml says queries: false',
    { timeout: 60_000 },
    async () => {
      const { side, cleanup, workDir } = makeSide(
        composeApp({ database: { ...DATABASE, queries: false } }),
        { 'docker-compose.yml': composeFile('') },
        { env },
      );
      await side.prepare();
      const written = JSON.parse(readFileSync(join(workDir, 'pr.compose.json'), 'utf8')) as {
        services: Record<string, { command?: string[] | null }>;
      };
      expect(written.services['db']?.command ?? null).toBeNull();
      expect(side.databaseProbe).toEqual({
        on: false,
        reason: 'app.database.queries is false in pairrun.yml',
      });
      await cleanup.runAll();
    },
  );

  it.skipIf(!composeInstalled)(
    "leaves MySQL's command alone and says its queries come from spans (§13 M39)",
    { timeout: 60_000 },
    async () => {
      const { side, cleanup, workDir } = makeSide(
        composeApp({ database: DATABASE }),
        {
          'docker-compose.yml': composeFile('    command: ["mysqld", "--skip-log-bin"]\n').replace(
            'postgres:17-alpine',
            'mysql:8.4',
          ),
        },
        { env },
      );
      await side.prepare();
      const written = JSON.parse(readFileSync(join(workDir, 'pr.compose.json'), 'utf8')) as {
        services: Record<string, { command?: string[]; ports?: { target?: number }[] }>;
      };
      expect(written.services['db']?.command).toEqual(['mysqld', '--skip-log-bin']);
      expect(written.services['db']?.ports?.map((port) => port.target)).toEqual([3306]);
      expect(side.databaseProbe).toMatchObject({ on: false, spansOnly: true });
      await cleanup.runAll();
    },
  );

  it.skipIf(!composeInstalled)(
    'is off, with the reason, when the database service runs a command of its own',
    { timeout: 60_000 },
    async () => {
      const { side, cleanup } = makeSide(
        composeApp({ database: DATABASE }),
        { 'docker-compose.yml': composeFile('    command: ["/start-db.sh"]\n') },
        { env },
      );
      await side.prepare();
      expect(side.databaseProbe?.on).toBe(false);
      expect(side.databaseProbe?.reason).toMatch(
        /^the "db" service runs its own command \(\/start-db\.sh\).*-c log_min_duration_statement=0/,
      );
      await cleanup.runAll();
    },
  );
});

describe.skipIf(!dockerAvailable)('AppSide with Docker Compose', { timeout: 120_000 }, () => {
  it.skipIf(!postgresImage)(
    'counts the queries of a run: the statement log is on, and markers file them under steps',
    async () => {
      const { side, cleanup, log, workDir } = makeSide(
        commandsApp({
          start: 'node server.mjs',
          services: 'docker-compose.db.yml',
          database: { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true },
        }),
        {
          'server.mjs': `import { createServer } from 'node:http';
createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT));
`,
          // No command: the common case. pairrun reads the image's own (`postgres`) and adds to it.
          'docker-compose.db.yml': `services:
  db:
    image: ${POSTGRES_IMAGE}
    environment:
      POSTGRES_PASSWORD: pw
`,
        },
      );
      try {
        // With plain commands, prepare() starts the database.
        await side.prepare();
        expect(side.databaseProbe).toEqual({ on: true });
        const file = join(workDir, 'pr.compose.json');
        const written = JSON.parse(readFileSync(file, 'utf8')) as {
          services: Record<string, { command?: string[] }>;
        };
        expect(written.services['db']?.command).toEqual(['postgres', ...POSTGRES_LOG_FLAGS]);
        await side.start();

        // An app's own connection, as the shop's would be: not pairrun's.
        const project = new ComposeProject(projects.at(-1) ?? '', file, {
          cwd: workDir,
          env: process.env,
        });
        const app = new pg.Client({
          host: '127.0.0.1',
          port: await project.hostPort('db', 5432),
          user: 'postgres',
          password: 'pw',
          database: 'postgres',
          application_name: 'shop app',
        });
        await app.connect();
        // Anything the app sent before the run (the driver's own start-up) isn't the run's.
        await app.query('select 0');

        const recorder = side.target().queries?.();
        expect(recorder).toBeDefined();
        recorder?.mark('open shop');
        // mark() doesn't wait for its marker to be logged, and this test's queries are on
        // another connection: give each marker a moment, so the order in the log is certain.
        await pause(50);
        try {
          // The two ways a driver sends a query: as text only (Postgres logs one `statement:`
          // line), and with separate values (three lines: parse, bind, execute).
          await app.query('select 1 as one');
          await app.query('select $1::int as two', [2]);
          // A transaction's own statements are bookkeeping, not queries of the app.
          await app.query('begin');
          await app.query('select $1::text as three', ['3']);
          await app.query('commit');
        } finally {
          await app.end();
        }
        await pause(50);
        recorder?.mark('');
        const queries = await recorder?.finish([]);
        expect(queries?.perFlow).toBeUndefined();
        // Each query once under its step, whichever way it was sent. Not counted: `select 0`
        // (before the run), `begin` and `commit`, and pairrun's own markers.
        const steps = queries?.steps ?? [];
        expect(
          steps
            .filter((entry) => entry.step !== '')
            .map((entry) => [entry.step, entry.queries.map((query) => [query.sql, query.count])]),
        ).toEqual([
          [
            'open shop',
            [
              ['select ? as one', 1],
              ['select ?::int as two', 1],
              ['select ?::text as three', 1],
            ],
          ],
        ]);
        // Nothing ran outside the step.
        expect(
          steps.filter((entry) => entry.step === '').flatMap((entry) => entry.queries),
        ).toEqual([]);
      } finally {
        await cleanup.runAll();
      }
      expect(log).toEqual([]);
    },
  );

  it('removes the built images and the Compose file when the comparison ends before start()', async () => {
    const { side, cleanup, log, workDir } = makeSide(composeApp(), {
      'docker-compose.yml': `services:\n  web:\n    build: .\n    command: ${SLEEPER}\n`,
      Dockerfile: 'FROM node:24-alpine\nRUN echo built > /built.txt\n',
    });
    await side.prepare();
    await side.build();
    const image = `${projects.at(-1) ?? ''}-web`;
    expect(await imageExists(image)).toBe(true);
    // The other side's build failed, say: start() never runs.
    await cleanup.runAll();
    expect(log).toEqual([]);
    expect(await imageExists(image)).toBe(false);
    // The rewritten file holds the resolved environment (passwords): it mustn't stay.
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("makes a database pairrun can't use the side's failure, and still cleans up", async () => {
    const services = `services:
  db:
    image: alpine
    command: ${SLEEPER}
    environment:
      POSTGRES_PASSWORD_FILE: /etc/hostname
`;
    const { side, cleanup, log, workDir } = makeSide(
      commandsApp({
        services: 'docker-compose.db.yml',
        database: { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true },
      }),
      { 'docker-compose.db.yml': services },
    );
    const error = await rejection(side.prepare());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'pr', stage: 'start' });
    expect(String(error)).toMatch(/couldn't use the "db" database: .*POSTGRES_PASSWORD_FILE/);
    await cleanup.runAll();
    expect(log).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  });

  describe('the seed and app.reset (A4b, C5b)', () => {
    const SERVER = `import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
createServer((request, response) => {
  if (request.url === '/seeded') writeFileSync('seeded', 'yes');
  response.end('ok');
}).listen(Number(process.env.PORT));
`;
    // Without $PORT the address is http://localhost:undefined/seeded, and fetch throws.
    const SEED = `import { writeFileSync } from 'node:fs';
writeFileSync('scale', String(process.env.PAIRRUN_SEED_SCALE));
const response = await fetch(\`http://localhost:\${process.env.PORT}/seeded\`);
if (!response.ok) process.exit(1);
`;
    const SERVICES = `services:
  cache:
    image: alpine
    command: ${SLEEPER}
`;

    it("gives the seed the app's $PORT and PAIRRUN_SEED_SCALE, and runs each reset before every run", async () => {
      const { side, cleanup, log, appDir, workDir } = makeSide(
        commandsApp({
          start: 'node server.mjs',
          seed: 'node seed.mjs',
          seedScale: 7,
          services: 'docker-compose.services.yml',
          reset: { cache: 'echo reset >> /tmp/resets' },
        }),
        { 'server.mjs': SERVER, 'seed.mjs': SEED, 'docker-compose.services.yml': SERVICES },
      );
      try {
        await side.prepare();
        await side.start();
        await side.seed();
        expect(existsSync(join(appDir, 'seeded'))).toBe(true);
        expect(readFileSync(join(appDir, 'scale'), 'utf8')).toBe('7');
        await side.snapshot();
        const target = side.target();
        for (let run = 0; run < 2; run += 1) {
          const { resetMs } = (await target.beforeRun?.()) ?? {};
          expect(resetMs).toBeGreaterThanOrEqual(0);
          await target.afterRun?.();
        }
        // Read while the side runs: afterRun froze it, so unfreeze it first, as a run would.
        await target.beforeRun?.();
        const project = new ComposeProject(
          projects.at(-1) ?? '',
          join(workDir, 'pr.compose.json'),
          {
            cwd: workDir,
            env: process.env,
          },
        );
        const { tail } = await project.exec('cache', 'wc -l < /tmp/resets');
        expect(tail.join('').trim()).toBe('3');
      } finally {
        await cleanup.runAll();
      }
      expect(log).toEqual([]);
    });

    it('starts over after a failed seed with a new app and empty services', async () => {
      const { side, cleanup, log, workDir } = makeSide(
        commandsApp({ start: 'node server.mjs', services: 'docker-compose.services.yml' }),
        { 'server.mjs': SERVER, 'docker-compose.services.yml': SERVICES },
      );
      try {
        await side.prepare();
        await side.start();
        const first = side.url;
        const project = new ComposeProject(
          projects.at(-1) ?? '',
          join(workDir, 'pr.compose.json'),
          { cwd: workDir, env: process.env },
        );
        await project.exec('cache', 'echo half a seed > /tmp/rows');
        // A start alone leaves the services as they are.
        await side.startOver('start');
        const { tail } = await project.exec('cache', 'cat /tmp/rows');
        expect(tail).toEqual(['half a seed']);
        await side.startOver('seed');
        expect((await fetch(side.url)).status).toBe(200);
        await expect(fetch(first)).rejects.toThrow();
        await expect(project.exec('cache', 'cat /tmp/rows')).rejects.toThrow();
      } finally {
        await cleanup.runAll();
      }
      expect(log).toEqual([]);
    });

    it("says which services there are when app.reset names one the file doesn't have", async () => {
      const { side, cleanup } = makeSide(
        commandsApp({
          services: 'docker-compose.services.yml',
          reset: { redis: 'redis-cli FLUSHALL' },
        }),
        { 'docker-compose.services.yml': SERVICES },
      );
      try {
        const error = await rejection(side.prepare());
        expect(error).toBeInstanceOf(AppStageError);
        expect(error).toMatchObject({ side: 'pr', stage: 'start' });
        expect(String(error)).toMatch(
          /app\.reset names "redis", but docker-compose\.services\.yml has no such service \(it has: cache\)/,
        );
      } finally {
        await cleanup.runAll();
      }
    });

    it("makes a failing reset pairrun's error, not the side's", async () => {
      const { side, cleanup } = makeSide(
        commandsApp({
          start: 'node server.mjs',
          services: 'docker-compose.services.yml',
          reset: { cache: 'echo cannot reset; exit 3' },
        }),
        { 'server.mjs': SERVER, 'docker-compose.services.yml': SERVICES },
      );
      try {
        await side.prepare();
        await side.start();
        await side.snapshot();
        const error = await rejection(side.target().beforeRun?.() ?? Promise.resolve());
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(AppStageError);
        expect(String(error)).toMatch(/the pr side's reset of "cache" \(app\.reset\) failed/);
        expect(String(error)).toMatch(/cannot reset/);
      } finally {
        await cleanup.runAll();
      }
    });
  });

  it("stops waiting soon when the app's container stops, instead of after 120 s", async () => {
    const { side, cleanup, log } = makeSide(composeApp(), {
      'docker-compose.yml': `services:
  web:
    image: alpine
    command: ['sh', '-c', 'echo starting up; sleep 2; echo crashed; exit 1']
`,
    });
    await side.prepare();
    await side.build();
    const started = performance.now();
    const error = await rejection(side.start());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'pr', stage: 'start' });
    expect(String(error)).toMatch(/exited before it was ready/);
    expect((error as AppStageError).tail.join('\n')).toMatch(/crashed/);
    expect(performance.now() - started).toBeLessThan(30_000);
    await cleanup.runAll();
    expect(log).toEqual([]);
  });
});
