/**
 * One side of a two-commit comparison, base or PR, from its build to its
 * cleanup (spec C1, A3, A9, A4, C5, C10):
 *
 * - build it from its clean worktree (C1);
 * - start it. With plain commands (A9): its backing services (the database)
 *   as a Compose project, then the app on a free port, with `$PORT` and the
 *   database URL set. With Docker Compose (A3): the whole stack as a Compose
 *   project. Either way the project is rewritten so the two sides share
 *   nothing: no ports, volumes, container names or images (compose.ts);
 * - seed its database once; after the saved login, copy it to a template (A4);
 * - around every run: unfreeze it, reset the database from the copy (Postgres, MySQL or
 *   the app's SQLite files) and any
 *   other service pairrun.yml's `app.reset` names, send one warm-up request (C5,
 *   C5b), and freeze it again afterwards (C10).
 *
 * Everything it starts is added to the comparison's cleanup as soon as it
 * exists, so a failure or Ctrl-C still stops it.
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { AppConfig } from '@pairrun/config';

import type { Cleanup } from './cleanup.js';
import {
  ComposeError,
  ComposeProject,
  containerPid,
  imageCommand,
  imageEnvironment,
  isolateModel,
  loadComposeModel,
  pauseContainers,
  studyModel,
  unpauseContainers,
  withBuildCache,
  bridgeGateway,
  withImageNodeOptions,
  withOtel,
  withQuerySource,
  type ComposeModel,
} from './compose.js';
import {
  DatabaseSnapshots,
  postgresSettings,
  postgresUrl,
  isJdbcName,
  jdbcUrl,
  type PostgresAccess,
} from './database.js';
import {
  isMysqlService,
  mysqlPort,
  mysqlSettings,
  MysqlSnapshots,
  mysqlUrl,
  type MysqlAccess,
} from './mysql.js';
import { SqliteBusyError, SqliteFiles } from './sqlite.js';
import { cgroupCpuMs, cgroupDirOf, processGroupSnapshot, type CpuSnapshot } from './cpu-time.js';
import type { StorageState } from './flow-api.js';
import {
  CommandFailedError,
  freePort,
  runCommand,
  scrubLine,
  startProcess,
  waitForReady,
  type AppProcess,
} from './processes.js';
import { missingVariables } from './missing-variables.js';
import { isSecretValue } from './secrets.js';
import type { Side, SideTarget } from './run-loop.js';
import {
  needsImageCommand,
  openQueryLog,
  statementLogFromImage,
  tooOldForStatementLog,
  withStatementLog,
  type QueryLog,
} from './query-log.js';
import { OtelReceiver, otelEnvironment } from './otel-receiver.js';
import { SOURCE_ROOT_ENV, withPreload, writeQuerySourcePreload } from './query-source.js';
import { readV8CoverageDir, ServerCoverageMapper, type ServerCoverage } from './server-coverage.js';
import { onCpus } from './study.js';
import { analyzeDatabase, explainShapes, type SidePlans } from './query-plans.js';

/** Where a side failed: building, starting, seeding, logging in (auth.setup), or during the runs. */
export type Stage = 'build' | 'start' | 'seed' | 'login' | 'run';

/**
 * A side's app failed at some stage. For the PR that's a result ("⛔ the PR's
 * app doesn't start"); for base it's a pairrun error. `tail` holds the last log
 * lines, scrubbed, for the run log only (spec I6: never in the comment).
 */
export class AppStageError extends Error {
  override name = 'AppStageError';

  constructor(
    readonly side: Side,
    readonly stage: Stage,
    message: string,
    readonly tail: readonly string[] = [],
  ) {
    super(message);
  }

  /** The variables the app says are missing (§13 A7b): names only, safe to show. */
  get missing(): readonly string[] {
    return missingVariables([this.message, ...this.tail], isSecretValue);
  }
}

export interface AppSideOptions {
  readonly side: Side;
  readonly app: AppConfig;
  /** The app's folder inside this side's worktree. */
  readonly appDir: string;
  /** This side's Compose project name, e.g. `pairrun-1a2b3c4d-base`. */
  readonly project: string;
  /** A folder for pairrun's own files about this side (the rewritten Compose file, the pid file). */
  readonly workDir: string;
  /** The environment the app's commands get (pairrun adds `$PORT` and the database URL). */
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: Cleanup;
  /** For notes about what takes longer than usual. */
  readonly log?: (line: string) => void;
  /** Aborted on Ctrl-C: a running build or seed is stopped at once. */
  readonly signal?: AbortSignal;
  /** The noise study's settings for this side (study.ts). Default: none of them. */
  readonly study?: SideStudy;
  /**
   * This side's checkout (its worktree's top folder): the query-source preload writes paths
   * from it (F1b). Without it, paths are from the app's folder.
   */
  readonly sourceRoot?: string;
  /** `gha`: Docker builds read and write GitHub Actions' cache (C1; the Action sets it up). */
  readonly dockerCache?: 'gha';
  /**
   * G15, the PR that adds pairrun: the PR's app folder, where `app.services` is read from when
   * this side's commit doesn't have it yet (init writes a database file along with pairrun.yml).
   * Also pairrun's own folder with the database file a guessed setup needs (§13 A7).
   * Backing services only, never the app's own Compose file.
   */
  readonly servicesFallbackDir?: string;
  /**
   * B6h: record which server functions the build runs (NODE_V8_COVERAGE), for the coverage
   * file. Plain commands with a receiver and `sourceRoot` only.
   */
  readonly buildCoverage?: boolean;
}

/** What the noise study changes about a side (study.ts). */
export interface SideStudy {
  /** Freeze the side while the other one runs (C10). Default true. */
  readonly pause?: boolean;
  /** Run the app and its services on these CPUs, e.g. `2,3` (C6). */
  readonly cpus?: string;
  /** The database's data folder in memory. */
  readonly ramDisk?: boolean;
  /** Compose health checks every second while starting, then hourly. */
  readonly quietHealthchecks?: boolean;
}

/**
 * Whether a side's database queries are counted (spec D3), and if not, why not, in plain
 * words for the run log.
 */
export interface DatabaseProbe {
  readonly on: boolean;
  readonly reason?: string;
  /** Off for good, since pairrun reads no log of this kind of database: only spans count (D3.5). */
  readonly spansOnly?: true;
}

/** Longest a build may take. */
const BUILD_TIMEOUT_MS = 30 * 60_000;
/** Longest a seed may take. */
const SEED_TIMEOUT_MS = 10 * 60_000;
/** Longest one service's reset command (`app.reset`, C5b) may take before a run. */
const RESET_TIMEOUT_MS = 30_000;
/** How often, and how long apart, the app runs on so that it lets go of its SQLite file. */
const SQLITE_TRIES = 40;
const SQLITE_PAUSE_MS = 50;
/** Longest `docker compose up` may take, including pulling images on a fresh machine. */
const UP_TIMEOUT_SEC = 300;
/** Postgres's port inside its container, unless the service sets PGPORT. */
const POSTGRES_PORT = 5432;

/**
 * The app's environment with the address of its database, in the form the variable's name asks for
 * (`isJdbcName`), and always as PAIRRUN_DATABASE_URL too, for a seed that calls `psql`. Rails takes
 * PRIMARY_DATABASE_URL before DATABASE_URL: one in a developer's shell would lead the app to a real
 * database. PGHOSTADDR, and a PGSERVICE with one, win over the host in an address for everything that
 * uses Postgres's own library (psql, Rails, Django, Laravel), so the app doesn't get them.
 */
export function withDatabase(
  env: NodeJS.ProcessEnv,
  urlEnv: string,
  url: string,
): NodeJS.ProcessEnv {
  const primary = 'PRIMARY_DATABASE_URL' in env ? { PRIMARY_DATABASE_URL: url } : {};
  const others = Object.entries(env).filter(
    ([name]) => name !== 'PGHOSTADDR' && name !== 'PGSERVICE',
  );
  return {
    ...Object.fromEntries(others),
    ...primary,
    PAIRRUN_DATABASE_URL: url,
    [urlEnv]: isJdbcName(urlEnv) ? jdbcUrl(url) : url,
  };
}

/**
 * The environment without the variables `app.unset` names (spec §13 M35). Capitals don't matter,
 * since Spring reads `spring_datasource_url` too. What `app.secrets` names stays.
 */
export function withoutVariables(
  env: NodeJS.ProcessEnv,
  { unset = [], secrets }: Pick<AppConfig, 'unset' | 'secrets'>,
): NodeJS.ProcessEnv {
  if (unset.length === 0) return env;
  const patterns = unset.map((name) => name.toUpperCase());
  const goes = (name: string): boolean =>
    patterns.some((pattern) =>
      pattern.endsWith('*')
        ? name.toUpperCase().startsWith(pattern.slice(0, -1))
        : name.toUpperCase() === pattern,
    );
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => secrets.includes(name) || !goes(name)),
  );
}

export class AppSide {
  readonly side: Side;
  readonly #options: AppSideOptions;
  /** Compose project: backing services (plain commands) or the whole stack (Compose). */
  #project: ComposeProject | undefined;
  #model: ComposeModel | undefined;
  #process: AppProcess | undefined;
  #database: DatabaseSnapshots | MysqlSnapshots | undefined;
  /** The database service runs MySQL or MariaDB; known once the Compose file is read. */
  #isMysql = false;
  /** The app's own SQLite files (`app.sqlite`). */
  readonly #sqlite: SqliteFiles | undefined;
  /** How pairrun reaches the app's own database (D3.4), once it has started. */
  #access: PostgresAccess | undefined;
  #databaseUrl: string | undefined;
  /** Why ANALYZE before the snapshot failed (D3.4b), for a note. */
  #analyzeFailed: string | undefined;
  #url: string | undefined;
  /** With plain commands, the port the app listens on (`$PORT`), once it has started. */
  #port: number | undefined;
  #appContainers: readonly string[] = [];
  #serviceContainers: readonly string[] = [];
  #warnings: readonly string[] = [];
  /** The app container's cgroup folder (Compose), for its CPU time (D1.7). */
  #appCgroup: string | undefined;
  /** Whether Postgres's logging flags were added to the database service's command (D3). */
  #statementLog = false;
  /**
   * True while the decision about the flags waits for the image: a database service without
   * a command gets them only once pairrun has seen what its image runs (#decideFromImage).
   */
  #imagePending = false;
  /**
   * True while the query-source preload waits for the app image's own `NODE_OPTIONS`: the
   * Compose file sets none, so the image may bake one in, which must come first (F1b).
   */
  #preloadImagePending = false;
  /** Reads the database's log during runs (D3). Only set when the probe is on. */
  #queryLog: QueryLog | undefined;
  /** Why the database probe is off, once that's known. */
  #probeOff: string | undefined;
  /** The query-source preload's file, once written (F1b). */
  #preload: string | undefined;
  /** This side's OpenTelemetry receiver (D6), once started. */
  #otel: OtelReceiver | undefined;
  /** Why there's no receiver, when app.otel is on but it couldn't start. */
  #otelOff: string | undefined;
  /** How the app reaches the receiver: `127.0.0.1`, or `host.docker.internal` in Compose. */
  #otelHost = '127.0.0.1';
  /** Maps server coverage (B6h), made when first needed. */
  #mapper: ServerCoverageMapper | undefined;
  /** What the build ran (B6h), when asked for. */
  #buildCoverage: ServerCoverage | undefined;

  constructor(options: AppSideOptions) {
    this.side = options.side;
    this.#options = { ...options, env: withoutVariables(options.env, options.app) };
    const { app, appDir, workDir, side } = options;
    if (app.mode === 'commands' && app.sqlite !== undefined) {
      this.#sqlite = new SqliteFiles(app.sqlite, appDir, workDir, side);
    }
  }

  /** Why `ANALYZE` failed before the snapshot (D3.4b), when it did. */
  get analyzeFailed(): string | undefined {
    return this.#analyzeFailed;
  }

  /** Whether D3.4 and D3.4b are on: a Postgres database with `explain` not turned off. */
  #explains(): boolean {
    return this.#options.app.database?.explain !== false && this.#access !== undefined;
  }

  /**
   * After the last run (D3.4): unfreezes the services, puts the database back to its seeded
   * state, and asks Postgres for each shape's plan, from the latest text the app sent for it.
   * undefined when plans are off or the statement log wasn't read (no texts).
   */
  async explain(shapes: readonly string[]): Promise<SidePlans | undefined> {
    const access = this.#access;
    const queryLog = this.#queryLog;
    if (!this.#explains() || access === undefined || queryLog === undefined) return undefined;
    if (shapes.length === 0) return { plans: {}, notes: [] };
    try {
      await unpauseContainers(this.#serviceContainers);
      await this.#database?.reset();
    } catch (error) {
      return {
        plans: {},
        notes: [`couldn't reset the database to read query plans: ${describe(error)}`],
      };
    }
    return explainShapes(access, shapes, (shape) => queryLog.sample(shape));
  }

  /**
   * What prepare() found the two sides can't keep apart in the Compose file, such as an
   * external volume both would share. Plain sentences, for the run log.
   */
  get warnings(): readonly string[] {
    return this.#warnings;
  }

  /**
   * Whether this side's database queries are counted (D3): on once the database has started
   * with its statement log and pairrun is reading it. undefined when the app has no database.
   */
  get databaseProbe(): DatabaseProbe | undefined {
    if (this.#options.app.database === undefined) return undefined;
    if (this.#isMysql) {
      return {
        on: false,
        reason: "pairrun counts MySQL's queries from the app's OpenTelemetry spans",
        spansOnly: true,
      };
    }
    if (this.#queryLog !== undefined) return { on: true };
    return this.#probeOff === undefined ? { on: false } : { on: false, reason: this.#probeOff };
  }

  /**
   * Whether this side has an OpenTelemetry receiver (D6f): undefined when `app.otel` is off,
   * else on, or off with the reason.
   */
  get otelProbe(): DatabaseProbe | undefined {
    if (this.#options.app.otel === false) return undefined;
    if (this.#otel !== undefined) return { on: true };
    return this.#otelOff === undefined ? { on: false } : { on: false, reason: this.#otelOff };
  }

  /** The receiver, for server coverage (B6h); undefined when there is none. */
  get otelReceiver(): OtelReceiver | undefined {
    return this.#otel;
  }

  /** The app's address once it has started, e.g. `http://localhost:41234`. */
  get url(): string {
    if (this.#url === undefined) throw new Error(`pairrun: the ${this.side} app hasn't started`);
    return this.#url;
  }

  /**
   * Reads and rewrites the Compose files, and with plain commands starts the
   * backing services, so the build can already reach the database.
   */
  async prepare(): Promise<void> {
    const { app, appDir, env, workDir } = this.#options;
    await this.#startOtel();
    const file = app.mode === 'compose' ? app.compose : app.services;
    if (file === undefined) {
      if (app.database !== undefined) {
        throw new Error(
          'pairrun.yml: app.database names a Compose service, so app.services must name the Compose file that runs it',
        );
      }
      return;
    }
    // The Compose file comes from this side's commit, so a PR can break it: that's the PR's failure.
    const path = this.#servicesPath(file);
    if (path === undefined) throw this.#missingFile(file);
    let model: ComposeModel;
    try {
      model = await loadComposeModel([path], { cwd: appDir, env });
    } catch (error) {
      throw this.#stageError('start', `${file} can't be read`, error);
    }
    const database = app.database?.service;
    if (database !== undefined && model.services[database] === undefined) {
      throw new AppStageError(
        this.side,
        'start',
        `pairrun.yml: app.database.service is "${database}", but ${file} has no such service (it has: ${serviceNames(model)})`,
      );
    }
    for (const service of Object.keys(app.reset ?? {})) {
      if (model.services[service] === undefined) {
        throw new AppStageError(
          this.side,
          'start',
          `pairrun.yml: app.reset names "${service}", but ${file} has no such service (it has: ${serviceNames(model)})`,
        );
      }
    }
    if (app.mode === 'compose' && model.services[app.service] === undefined) {
      throw new AppStageError(
        this.side,
        'start',
        `pairrun.yml: app.service is "${app.service}", but ${file} has no such service (it has: ${serviceNames(model)})`,
      );
    }
    this.#isMysql =
      database !== undefined &&
      isMysqlService(model.services[database]?.image, environmentOf(model, database));
    const expose = [
      ...(app.mode === 'compose' ? [{ service: app.service, port: app.port }] : []),
      ...(database === undefined
        ? []
        : [{ service: database, port: this.#databasePort(model, database) }]),
    ];
    const isolated = isolateModel(model, {
      project: this.#options.project,
      expose,
      ...(database === undefined ? {} : { databaseService: database }),
    });
    const study = this.#options.study ?? {};
    const studied = studyModel(isolated.model, {
      ...(study.cpus === undefined ? {} : { cpuset: study.cpus }),
      ...(database === undefined ? {} : { databaseService: database }),
      ramDisk: study.ramDisk === true,
      quietHealthchecks: study.quietHealthchecks === true,
    });
    const cached =
      this.#options.dockerCache === 'gha' ? withBuildCache(studied, { side: this.side }) : studied;
    const probed = this.#withQueryProbe(cached);
    const preload = this.#querySourceFile();
    const withPreloadFile = app.mode === 'compose' && preload !== undefined;
    this.#preloadImagePending =
      withPreloadFile && probed.services[app.service]?.environment?.['NODE_OPTIONS'] == null;
    const preloaded = withPreloadFile ? withQuerySource(probed, app.service, preload) : probed;
    const receiver = this.#otel;
    this.#model =
      app.mode === 'compose' && receiver !== undefined
        ? withOtel(preloaded, app.service, otelEnvironment(this.#otelHost, receiver.port))
        : preloaded;
    this.#warnings = isolated.warnings;
    this.#project = new ComposeProject(
      this.#options.project,
      join(workDir, `${this.side}.compose.json`),
      {
        cwd: workDir,
        env,
        scrub: scrubLine,
        ...(this.#options.log === undefined ? {} : { log: this.#options.log }),
        ...this.#signal(),
      },
    );
    // Added before anything exists, so the images a build makes go too when the comparison ends
    // before start() (the other side's build failed, or Ctrl-C).
    this.#addComposeCleanup(this.#project);
    await this.#project.write(this.#model);
    if (app.mode === 'commands') await this.#startCompose();
  }

  /**
   * What the build ran (B6h): set by build() when `buildCoverage` was asked for and the side
   * records server coverage; empty when there's no build command.
   */
  get buildServerCoverage(): ServerCoverage | undefined {
    return this.#buildCoverage;
  }

  /** Builds the app (C1). Throws AppStageError with the build's last lines. */
  async build(): Promise<void> {
    const { app, appDir } = this.#options;
    const mapper = this.#options.buildCoverage === true ? this.#coverageMapper() : undefined;
    if (app.mode === 'compose') {
      try {
        await this.#compose().build();
      } catch (error) {
        throw this.#stageError('build', `docker compose build failed`, error);
      }
      return;
    }
    if (app.build === undefined) {
      if (mapper !== undefined) this.#buildCoverage = { ran: {}, loaded: [] };
      return;
    }
    // Every Node process of the build writes what it ran here as it exits (B6h).
    const coverageDir =
      mapper === undefined ? undefined : mkdtempSync(join(this.#options.workDir, 'v8-build-'));
    try {
      await runCommand(app.build, {
        cwd: appDir,
        env: {
          ...this.#appEnv(),
          ...(coverageDir === undefined ? {} : { NODE_V8_COVERAGE: coverageDir }),
        },
        timeoutMs: BUILD_TIMEOUT_MS,
        ...this.#signal(),
      });
      if (mapper !== undefined && coverageDir !== undefined) {
        this.#buildCoverage = await mapper
          .map(readV8CoverageDir(coverageDir))
          .catch(() => undefined);
      }
    } catch (error) {
      throw this.#stageError('build', `"${app.build}" failed`, error);
    } finally {
      if (coverageDir !== undefined) rmSync(coverageDir, { recursive: true, force: true });
    }
  }

  /**
   * Maps this side's server coverage (B6h), or undefined when it can't record any: Compose
   * (the app's files are in the image), no receiver, or no checkout to read scripts from.
   */
  #coverageMapper(): ServerCoverageMapper | undefined {
    const { app, sourceRoot } = this.#options;
    if (app.mode === 'compose' || this.#otel === undefined || sourceRoot === undefined) {
      return undefined;
    }
    this.#mapper ??= new ServerCoverageMapper(sourceRoot);
    return this.#mapper;
  }

  /** Starts the app and waits until its ready path answers 200 (A3). */
  async start(): Promise<void> {
    const { app, appDir, cleanup, workDir } = this.#options;
    if (app.mode === 'compose') {
      await this.#startCompose();
      const project = this.#compose();
      try {
        this.#url = `http://127.0.0.1:${String(await project.hostPort(app.service, app.port))}`;
        // Inside its container the app is itself at its own port.
        this.#otel?.setAppHosts([
          `localhost:${String(app.port)}`,
          `${app.service}:${String(app.port)}`,
        ]);
      } catch (error) {
        throw this.#stageError('start', `the "${app.service}" service can't be reached`, error);
      }
      try {
        await waitForReady(`${this.#url}${app.ready}`, {
          // `ps` lists running containers only: none means the app's container stopped.
          isAlive: async () => (await project.containerIds([app.service])).length > 0,
          ...this.#signal(),
        });
      } catch (error) {
        throw new AppStageError(this.side, 'start', describe(error), await this.tail());
      }
      const [container] = await project.containerIds([app.service]).catch(() => []);
      const pid =
        container === undefined ? undefined : await containerPid(container, this.#options.env);
      this.#appCgroup =
        pid === undefined || container === undefined ? undefined : cgroupDirOf(pid, container);
      return;
    }

    const port = await freePort();
    this.#port = port;
    const cpus = this.#options.study?.cpus;
    const child = startProcess(cpus === undefined ? app.start : onCpus(cpus, app.start), {
      cwd: appDir,
      env: { ...this.#appEnv(), ...this.#querySourceEnv(), ...this.#otelEnv(), PORT: String(port) },
    });
    this.#process = child;
    const pidFile = pidFileOf(workDir, this.side);
    writeFileSync(pidFile, `${String(child.pid)}\n`);
    cleanup.add(`stop the ${this.side} app`, async () => {
      await child.stop();
      rmSync(pidFile, { force: true });
    });
    this.#url = `http://localhost:${String(port)}`;
    this.#otel?.setAppHosts([`localhost:${String(port)}`]);
    try {
      await waitForReady(`${this.#url}${app.ready}`, {
        isAlive: () => child.isRunning(),
        ...this.#signal(),
      });
    } catch (error) {
      throw new AppStageError(this.side, 'start', describe(error), child.tail());
    }
  }

  /**
   * Whether a failed seed can run again. One that stopped halfway leaves rows behind, and running
   * it on top of them would give the two sides different data: only when pairrun's own services
   * hold that data, so they can be made anew.
   */
  get canSeedAgain(): boolean {
    const { app } = this.#options;
    return app.mode === 'compose' || app.database !== undefined;
  }

  /**
   * Stops the app and starts it again. With Compose, and after a failed seed, the services start
   * from nothing too: new containers and empty volumes, from the images that are there.
   */
  async startOver(stage: 'start' | 'seed'): Promise<void> {
    await this.#process?.stop();
    this.#process = undefined;
    const { app } = this.#options;
    if (this.#project !== undefined && (app.mode === 'compose' || stage === 'seed')) {
      this.#queryLog?.stop();
      this.#queryLog = undefined;
      await this.#database?.close();
      this.#database = undefined;
      if (!(await this.#project.down({ keepImages: true }))) {
        throw new AppStageError(
          this.side,
          stage,
          `Docker Compose couldn't take down ${this.#project.name} to start it again`,
        );
      }
      if (app.mode === 'commands') await this.#startCompose();
    }
    await this.start();
  }

  /**
   * Runs `app.seed` once (A4): on this machine with plain commands, in the app's container with
   * Compose. The app is up by then, so with plain commands the seed gets `$PORT` too (A4b) and
   * can fill the app through its own API.
   */
  async seed(): Promise<void> {
    const { app, appDir } = this.#options;
    if (app.seed === undefined) return;
    // A5: the seed decides what the number means.
    const scale =
      app.seedScale === undefined ? undefined : { PAIRRUN_SEED_SCALE: String(app.seedScale) };
    try {
      if (app.mode === 'compose') {
        await this.#compose().exec(app.service, app.seed, {
          timeoutMs: SEED_TIMEOUT_MS,
          ...(scale === undefined ? {} : { env: scale }),
        });
      } else {
        await runCommand(app.seed, {
          cwd: appDir,
          env: {
            ...this.#appEnv(),
            ...(this.#port === undefined ? {} : { PORT: String(this.#port) }),
            ...scale,
          },
          timeoutMs: SEED_TIMEOUT_MS,
          ...this.#signal(),
        });
      }
    } catch (error) {
      throw this.#stageError('seed', `"${app.seed}" failed`, error);
    }
  }

  /**
   * Copies the seeded database to its template (A4), then freezes the whole
   * side. The app is frozen first, so it can't reconnect while Postgres copies
   * the database.
   */
  async snapshot(): Promise<void> {
    await this.#freezeApp();
    // D3.4b: fresh planner statistics in the template, the same way on both sides.
    if (this.#explains() && this.#access !== undefined) {
      this.#analyzeFailed = await analyzeDatabase(this.#access);
    }
    await this.#database?.snapshot();
    await this.#saveSqlite();
    if (this.#pauses()) {
      await this.#freezeServices();
    } else {
      this.#process?.resume();
      await unpauseContainers(this.#appContainers);
    }
  }

  /** What the run loop needs: the address, the saved login, and the hooks around each run. */
  target(storageState?: StorageState): SideTarget {
    return {
      url: this.url,
      ...(storageState === undefined ? {} : { storageState }),
      beforeRun: () => this.#beforeRun(),
      afterRun: () => this.#afterRun(),
      serverCpu: () => this.#serverCpu(),
      // Called inside the measured part of a run: beginRun() starts no process.
      queries: () => this.#queryLog?.beginRun(),
      spans: () => this.#otel?.beginRun({ logOn: this.#queryLog !== undefined }),
      ...this.#serverCoverageHooks(),
      ...this.#serverMemoryHooks(),
    };
  }

  /** §13 D4.3, F4: the Node processes' heap, and where what stays was allocated. */
  #serverMemoryHooks(): Pick<SideTarget, 'serverMemory'> {
    const receiver = this.#otel;
    if (receiver === undefined) return {};
    const mapper = this.#coverageMapper();
    return {
      serverMemory: {
        heap: async () => {
          const answers = await receiver.ask('heap');
          const read = answers.filter((a) => typeof a.bytes === 'number');
          return read.length === 0
            ? undefined
            : Object.fromEntries(read.map((a) => [a.pid, a.bytes ?? 0]));
        },
        startSampling: async () => {
          await receiver.ask('heap-sampling-start');
        },
        ...(mapper === undefined
          ? {}
          : {
              takeSampling: async () =>
                mapper.heapSampling(await receiver.ask('heap-sampling-take', 10_000)),
            }),
      },
    };
  }

  /** B6h: start and take the app's server coverage through the receiver. */
  #serverCoverageHooks(): Pick<SideTarget, 'serverCoverage'> {
    const mapper = this.#coverageMapper();
    const receiver = this.#otel;
    if (mapper === undefined || receiver === undefined) return {};
    return {
      serverCoverage: {
        start: async () => {
          await receiver.coverage('start', 2000, { profile: true });
        },
        take: async () => {
          const raw = await receiver.coverage('take');
          if (raw.length === 0) return undefined;
          const profile = await mapper.profile(raw);
          return { coverage: await mapper.map(raw), ...(profile === undefined ? {} : { profile }) };
        },
      },
    };
  }

  /**
   * Switches the database's statement log on in the Compose model (D3), unless pairrun.yml
   * says `queries: false` or the service's command isn't one pairrun can add flags to. Then
   * the model stays as it is, and the reason is kept for the run log.
   *
   * A service without a command is decided later, in #decideFromImage(): what pairrun may do
   * to it depends on what its image runs, and the image may not be on this machine yet.
   */
  #withQueryProbe(model: ComposeModel): ComposeModel {
    const database = this.#options.app.database;
    if (database === undefined || this.#isMysql) return model;
    if (!database.queries) {
      this.#probeOff = 'app.database.queries is false in pairrun.yml';
      return model;
    }
    if (needsImageCommand(model, database.service)) {
      this.#imagePending = true;
      return model;
    }
    const rewritten = withStatementLog(model, database.service);
    this.#statementLog = rewritten.on;
    if (!rewritten.on) this.#probeOff = rewritten.reason;
    return rewritten.model;
  }

  /**
   * Decides about a database service that has no command, just before the project starts:
   * looks at what the service's image runs (statementLogFromImage() says how), and adds the
   * logging flags only when that is Postgres. The Compose file is then written again with
   * the new command. With Docker Compose mode the images have been built by now.
   *
   * Whatever goes wrong, the service stays as the Compose file has it and the probe is off
   * with a reason: the database probe must never keep a side from starting.
   */
  /**
   * Puts the query-source preload after the app image's own `NODE_OPTIONS` (F1b), once the
   * image is built. Only reads the image: one that isn't on this machine yet (pulled by `up`)
   * keeps the preload alone, as does any docker failure.
   */
  async #preloadAfterImageOptions(project: ComposeProject): Promise<void> {
    if (!this.#preloadImagePending) return;
    this.#preloadImagePending = false;
    const { app } = this.#options;
    if (app.mode !== 'compose') return;
    const model = this.#modelOrThrow();
    const image = model.services[app.service]?.image;
    if (image === undefined) return;
    const imageEnv = await imageEnvironment(image, this.#options.env).catch(() => undefined);
    if (imageEnv === undefined) return;
    const next = withImageNodeOptions(model, app.service, imageEnv);
    if (next === model) return;
    try {
      await project.write(next);
      this.#model = next;
    } catch {
      await project.write(model).catch(() => undefined);
    }
  }

  async #decideFromImage(project: ComposeProject): Promise<void> {
    const database = this.#options.app.database;
    if (!this.#imagePending || database === undefined) return;
    this.#imagePending = false;
    try {
      const rewritten = await statementLogFromImage(this.#modelOrThrow(), database.service, {
        command: (image) => imageCommand(image, this.#options.env),
        pull: (service) => project.pull([service]),
      });
      if (!rewritten.on) {
        this.#probeOff = rewritten.reason;
        return;
      }
      await project.write(rewritten.model);
      this.#model = rewritten.model;
      this.#statementLog = true;
    } catch (error) {
      this.#probeOff = `pairrun couldn't add its logging flags to the "${database.service}" service: ${describe(error)}`;
      // If the new file was half written, put the unchanged one back; `up` reports the rest.
      await project.write(this.#modelOrThrow()).catch(() => undefined);
    }
  }

  /**
   * Starts reading the database's log (D3), once pairrun is connected to it. The database
   * probe is an extra: whatever goes wrong here switches it off with a reason (openQueryLog()
   * lists what is checked), and the comparison goes on without query counts.
   */
  async #startQueryLog(project: ComposeProject, service: string): Promise<void> {
    const database = this.#database;
    if (!this.#statementLog || !(database instanceof DatabaseSnapshots)) return;
    const opened = await openQueryLog({
      service,
      show: (name) => database.show(name),
      containers: () => project.containerIds([service]),
      queryLog: { env: this.#options.env, mark: (sql) => database.logMarker(sql) },
    });
    if (!opened.on) {
      this.#probeOff = opened.reason;
      return;
    }
    const { queryLog } = opened;
    this.#queryLog = queryLog;
    this.#options.cleanup.add(`stop reading the ${this.side} database log`, () => {
      queryLog.stop();
      return Promise.resolve();
    });
  }

  /**
   * Between runs: makes sure the database's log is still being followed (D3). `docker logs`
   * is started again here if it has ended, so that never happens inside a measured run. If
   * it keeps ending, the probe goes off for the rest of the comparison, with the reason.
   */
  #keepQueryLog(): void {
    const queryLog = this.#queryLog;
    if (queryLog === undefined) return;
    queryLog.ensureFollowing();
    if (queryLog.gaveUp === undefined) return;
    this.#probeOff = `pairrun stopped reading the "${this.#options.app.database?.service ?? ''}" database's log during the runs: ${queryLog.gaveUp}`;
    this.#queryLog = undefined;
    queryLog.stop();
  }

  /**
   * The app's CPU time so far (D1.7): every process in its group (plain commands), or its
   * container's cgroup (Compose). undefined when it can't be read (not Linux, cgroup v1).
   */
  #serverCpu(): CpuSnapshot | undefined {
    if (this.#process !== undefined) return processGroupSnapshot(this.#process.pid);
    if (this.#appCgroup === undefined) return undefined;
    const ms = cgroupCpuMs(this.#appCgroup);
    return ms === undefined ? undefined : new Map([['cgroup', ms * 1e6]]);
  }

  /**
   * The app's last log lines, scrubbed, for a failure message. Never throws: if Docker can't give
   * the logs, the message goes without them.
   */
  async tail(): Promise<readonly string[]> {
    if (this.#process !== undefined) return this.#process.tail();
    if (this.#project !== undefined && this.#options.app.mode === 'compose') {
      return this.#project.logs(50).catch(() => []);
    }
    return [];
  }

  /**
   * Unfreeze, reset the database and the services `app.reset` names, then one warm-up request
   * through the app (C5, C5b, C10).
   */
  async #beforeRun(): Promise<{ readonly resetMs?: number }> {
    // Without pausing between runs (a noise study setting), the app is still frozen during the
    // reset (C5), so the reset is the same either way.
    if (!this.#pauses()) await this.#freezeApp();
    // Before the reset, so a follower that had to be started again has that time to attach.
    this.#keepQueryLog();
    await unpauseContainers(this.#serviceContainers);
    const databaseMs = await this.#database?.reset();
    const filesMs = await this.#withoutLocks((files) => files.restore());
    const servicesMs = await this.#resetServices();
    this.#process?.resume();
    await unpauseContainers(this.#appContainers);
    await this.#warmUpRequest();
    const times = [databaseMs, filesMs, servicesMs].filter((ms) => ms !== undefined);
    return times.length === 0 ? {} : { resetMs: times.reduce((sum, ms) => sum + ms, 0) };
  }

  /** Saves the app's SQLite files. A wrong path in pairrun.yml shows here, after the seed. */
  async #saveSqlite(): Promise<void> {
    const files = this.#sqlite;
    if (files === undefined) return;
    this.#options.cleanup.add(`remove the ${this.side} copies of the SQLite files`, () => {
      for (const path of files.saved) rmSync(path, { force: true });
      return Promise.resolve();
    });
    try {
      await this.#withoutLocks((own) => own.snapshot());
    } catch (error) {
      throw this.#stageError('seed', "the app's SQLite files can't be saved", error);
    }
  }

  /**
   * Works on the SQLite files while the app is frozen. If it was frozen in the middle of a write,
   * it holds a lock: then it runs on for a moment, and pairrun tries again.
   */
  async #withoutLocks<T>(work: (files: SqliteFiles) => Promise<T>): Promise<T | undefined> {
    if (this.#sqlite === undefined) return undefined;
    for (let tries = 1; ; tries++) {
      try {
        return await work(this.#sqlite);
      } catch (error) {
        if (!(error instanceof SqliteBusyError) || tries === SQLITE_TRIES) throw error;
        this.#process?.resume();
        await delay(SQLITE_PAUSE_MS);
        this.#process?.pause();
      }
    }
  }

  /**
   * Runs each `app.reset` command in its service's container (C5b), one after the other, while
   * the app is still frozen. Returns how long they took, or undefined when there are none. A
   * failing command is a pairrun error, not the PR's: it throws a plain Error, which the run
   * loop doesn't catch.
   */
  async #resetServices(): Promise<number | undefined> {
    const commands = Object.entries(this.#options.app.reset ?? {});
    if (commands.length === 0) return undefined;
    const started = performance.now();
    for (const [service, command] of commands) {
      try {
        await this.#compose().exec(service, command, { timeoutMs: RESET_TIMEOUT_MS });
      } catch (error) {
        const tail = error instanceof ComposeError ? error.tail.slice(-10) : [];
        const output = tail.map((line) => `\n  │ ${line}`).join('');
        throw new Error(
          `pairrun: the ${this.side} side's reset of "${service}" (app.reset) failed: ${describe(error)}${output}`,
          { cause: error },
        );
      }
    }
    return performance.now() - started;
  }

  async #afterRun(): Promise<void> {
    if (!this.#pauses()) return;
    await this.#freezeApp();
    await this.#freezeServices();
  }

  /** Whether the side is frozen while the other one runs (C10); off only in the noise study. */
  #pauses(): boolean {
    return this.#options.study?.pause ?? true;
  }

  async #freezeApp(): Promise<void> {
    this.#process?.pause();
    await pauseContainers(this.#appContainers);
  }

  async #freezeServices(): Promise<void> {
    await pauseContainers(this.#serviceContainers);
  }

  /**
   * One request to the ready path, thrown away (C5). After a reset the app's
   * database connections are closed; this opens one again before the timer.
   */
  async #warmUpRequest(): Promise<void> {
    const url = `${this.url}${this.#options.app.ready}`;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      await response.arrayBuffer();
      if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
    } catch (error) {
      const stopped = this.#process !== undefined && !this.#process.isRunning();
      throw new AppStageError(
        this.side,
        'run',
        stopped
          ? 'the app stopped during the runs'
          : `the app stopped answering: ${describe(error)}`,
        await this.tail(),
      );
    }
  }

  /**
   * Adds the steps that take the Compose project down. The rewritten Compose file is removed only
   * once `down` worked: it holds the resolved environment (passwords, keys), and if `down` failed
   * the next comparison of this repository uses it to remove what's left.
   */
  #addComposeCleanup(project: ComposeProject): void {
    const { cleanup } = this.#options;
    // Added first, so it runs last (cleanup goes in reverse): once the containers are gone,
    // closing takes no time. Before, the database is usually paused and wouldn't answer.
    cleanup.add(
      `close the ${this.side} database connection`,
      () => this.#database?.close() ?? Promise.resolve(),
    );
    cleanup.add(`remove the ${this.side} containers`, async () => {
      if (!(await project.down())) {
        throw new Error(
          `Docker Compose couldn't take down ${project.name}, so some of its containers, volumes or images may be left. The next comparison of this repository tries again; or run "docker compose -p ${project.name} down --volumes".`,
        );
      }
      rmSync(project.file, { force: true });
    });
  }

  /**
   * Starts the Compose project and, if there's a database, connects to it for the resets. Every
   * step depends on this side's Compose file (its images, its database settings), so a failure
   * is this side's failure, at the start stage.
   */
  async #startCompose(): Promise<void> {
    const project = this.#compose();
    const { app } = this.#options;
    await this.#decideFromImage(project);
    await this.#preloadAfterImageOptions(project);
    try {
      await project.up({ timeoutSec: UP_TIMEOUT_SEC });
    } catch (error) {
      throw (
        this.#tooOldPostgres(error instanceof ComposeError ? error.tail : []) ??
        this.#stageError('start', 'docker compose up failed', error)
      );
    }
    try {
      const all = await project.containerIds();
      this.#appContainers = app.mode === 'compose' ? await project.containerIds([app.service]) : [];
      this.#serviceContainers = all.filter((id) => !this.#appContainers.includes(id));
    } catch (error) {
      throw this.#stageError('start', "the services can't be listed", error);
    }

    const database = app.database;
    if (database === undefined) return;
    try {
      const model = this.#modelOrThrow();
      const environment = environmentOf(model, database.service);
      const host = '127.0.0.1';
      const port = await project.hostPort(
        database.service,
        this.#databasePort(model, database.service),
      );
      if (this.#isMysql) {
        const access: MysqlAccess = { host, port, ...mysqlSettings(environment) };
        this.#databaseUrl = mysqlUrl(access);
        this.#database = await MysqlSnapshots.connect(access, this.#signal());
        return;
      }
      const access: PostgresAccess = { host, port, ...postgresSettings(environment) };
      this.#databaseUrl = postgresUrl(access);
      this.#database = await DatabaseSnapshots.connect(access, this.#signal());
      this.#access = access;
    } catch (error) {
      const tail = await this.#serviceLogs();
      throw (
        this.#tooOldPostgres(tail) ??
        this.#stageError(
          'start',
          `pairrun couldn't use the "${database.service}" database`,
          error,
          tail,
        )
      );
    }
    await this.#startQueryLog(project, database.service);
  }

  /**
   * The start failure to report when the database didn't come up because it's too old for the
   * logging flags pairrun added (D3), or undefined when the log lines in `tail` don't show that.
   */
  #tooOldPostgres(tail: readonly string[]): AppStageError | undefined {
    const service = this.#options.app.database?.service;
    if (!this.#statementLog || service === undefined) return undefined;
    const message = tooOldForStatementLog(service, tail);
    return message === undefined ? undefined : new AppStageError(this.side, 'start', message, tail);
  }

  /** The Compose project's last log lines (all services), or none if Docker can't give them. */
  async #serviceLogs(): Promise<readonly string[]> {
    return this.#project === undefined ? [] : this.#project.logs(50).catch(() => []);
  }

  /** The Compose file's path: this side's copy, or the PR's backing-services file (G15). */
  #servicesPath(file: string): string | undefined {
    const { app, appDir, servicesFallbackDir } = this.#options;
    const own = resolve(appDir, file);
    if (existsSync(own)) return own;
    if (app.mode !== 'commands' || servicesFallbackDir === undefined) return undefined;
    const fallback = resolve(servicesFallbackDir, file);
    return existsSync(fallback) ? fallback : undefined;
  }

  /** The error for a Compose file that isn't in this side's commit (G15: the first PR). */
  #missingFile(file: string): AppStageError {
    const why =
      this.side === 'base'
        ? ` If this PR adds it along with pairrun.yml, base can't be started the way pairrun.yml says: merge ${file} first, then the PR that adds pairrun.yml.`
        : '';
    return new AppStageError(
      this.side,
      'start',
      `${file} isn't in the ${this.side} commit, so its services can't be started.${why}`,
    );
  }

  /**
   * The query-source preload (F1b), written into this side's work folder the first time it's
   * asked for. Undefined when it's off: `app.query_source: off`, or no query probe to read it.
   */
  #querySourceFile(): string | undefined {
    const { app, cleanup, workDir } = this.#options;
    if (app.querySource === false) return undefined;
    // Wanted by the database probe (F1b's comments) or by the receiver (D6c's spans).
    if (app.database?.queries !== true && this.#otel === undefined) return undefined;
    if (this.#preload === undefined) {
      const dir = join(workDir, `${this.side}-preload`);
      cleanup.add(`remove the ${this.side} query-source preload`, () => {
        rmSync(dir, { recursive: true, force: true });
        return Promise.resolve();
      });
      this.#preload = writeQuerySourcePreload(dir);
    }
    return this.#preload;
  }

  /** What `app.start` gets for the preload (plain commands): `NODE_OPTIONS` and the paths' root. */
  #querySourceEnv(): NodeJS.ProcessEnv {
    const file = this.#querySourceFile();
    if (file === undefined) return {};
    const { sourceRoot } = this.#options;
    return {
      NODE_OPTIONS: withPreload(this.#appEnv()['NODE_OPTIONS'], file),
      ...(sourceRoot === undefined ? {} : { [SOURCE_ROOT_ENV]: sourceRoot }),
    };
  }

  /** What `app.start` gets for the receiver (plain commands, D6b). */
  #otelEnv(): NodeJS.ProcessEnv {
    const receiver = this.#otel;
    if (receiver === undefined) return {};
    // Plain commands run from the checkout, so their server coverage can be mapped (B6h).
    return otelEnvironment(this.#otelHost, receiver.port);
  }

  /**
   * Starts this side's OpenTelemetry receiver (D6), unless `app.otel` is off. With Compose it
   * also listens on the Docker bridge's gateway, so containers reach it; without that address
   * there's no receiver, with the reason. Never fails the side.
   */
  async #startOtel(): Promise<void> {
    const { app, appDir, cleanup, env, sourceRoot } = this.#options;
    if (app.otel === false || this.#otel !== undefined) return;
    const hosts = ['127.0.0.1'];
    if (app.mode === 'compose') {
      const gateway = await bridgeGateway(env).catch(() => undefined);
      if (gateway === undefined) {
        this.#otelOff =
          "pairrun couldn't find Docker's bridge address, so the app's containers can't reach its OpenTelemetry receiver";
        return;
      }
      hosts.push(gateway);
      this.#otelHost = 'host.docker.internal';
    }
    try {
      const receiver = await OtelReceiver.start({
        hosts,
        run: {
          logOn: false,
          roots: [
            appDir,
            ...(sourceRoot === undefined ? [] : [sourceRoot]),
            '/app',
            '/usr/src/app',
          ],
          topFolders: topFolders(appDir),
        },
      });
      if (app.mode === 'compose' && receiver.hosts.length < hosts.length) {
        await receiver.close();
        this.#otelOff = `pairrun couldn't listen on Docker's bridge address (${hosts[1] ?? ''}), so the app's containers can't reach its OpenTelemetry receiver`;
        return;
      }
      this.#otel = receiver;
      cleanup.add(`stop the ${this.side} OpenTelemetry receiver`, () => receiver.close());
    } catch (error) {
      this.#otelOff = `pairrun couldn't start its OpenTelemetry receiver: ${describe(error)}`;
    }
  }

  /** The app's environment: pairrun's, plus the database URL under `url_env` (plain commands). */
  #appEnv(): NodeJS.ProcessEnv {
    const database = this.#options.app.database;
    if (database === undefined || this.#databaseUrl === undefined) return this.#options.env;
    return withDatabase(this.#options.env, database.urlEnv, this.#databaseUrl);
  }

  #signal(): { readonly signal?: AbortSignal } {
    const { signal } = this.#options;
    return signal === undefined ? {} : { signal };
  }

  #compose(): ComposeProject {
    if (this.#project === undefined) throw new Error('pairrun: prepare() must run first');
    return this.#project;
  }

  #modelOrThrow(): ComposeModel {
    if (this.#model === undefined) throw new Error('pairrun: prepare() must run first');
    return this.#model;
  }

  /** The database's port in its container: PGPORT if the service sets it, else 5432. */
  #databasePort(model: ComposeModel, service: string): number {
    if (this.#isMysql) return mysqlPort(environmentOf(model, service));
    const port = Number(environmentOf(model, service)['PGPORT'] ?? POSTGRES_PORT);
    return Number.isInteger(port) && port > 0 ? port : POSTGRES_PORT;
  }

  #stageError(
    stage: Stage,
    what: string,
    error: unknown,
    tail: readonly string[] = [],
  ): AppStageError {
    if (error instanceof CommandFailedError) {
      const how = error.timedOut
        ? 'took too long'
        : error.exitCode === null
          ? `was stopped (${error.signal ?? 'signal'})`
          : `exited with code ${String(error.exitCode)}`;
      return new AppStageError(this.side, stage, `${what}: it ${how}`, error.tail);
    }
    if (error instanceof ComposeError) {
      return new AppStageError(this.side, stage, `${what}: ${error.message}`, error.tail);
    }
    return new AppStageError(this.side, stage, `${what}: ${describe(error)}`, tail);
  }
}

/**
 * A service's environment from the resolved Compose model. Compose writes a
 * literal `$` as `$$` there (so the file can be read again); this undoes that.
 */
function environmentOf(
  model: ComposeModel,
  service: string,
): Readonly<Record<string, string | undefined>> {
  const environment = model.services[service]?.environment ?? {};
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [key, value?.replaceAll('$$', '$')]),
  );
}

function serviceNames(model: ComposeModel): string {
  return Object.keys(model.services).join(', ');
}

/** Where a side's app process id is kept while it runs, so a later run can stop a leftover. */
export function pidFileOf(workDir: string, side: Side): string {
  return join(workDir, `${side}.pid`);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stops an app a crashed earlier comparison left running (its pid file is
 * still there), so it doesn't hold a port and memory for ever. Only a process
 * whose folder is inside this side's worktree is stopped: a pid can be reused
 * by an unrelated process. Linux only (it reads /proc); elsewhere it does nothing.
 */
export function stopLeftoverApp(pidFile: string, worktree: string): void {
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 1) return;
  let folder: string;
  try {
    folder = readlinkSync(`/proc/${String(pid)}/cwd`);
  } catch {
    return; // not running, or not Linux
  }
  if (!folder.startsWith(worktree)) return;
  for (const signal of ['SIGCONT', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      // already gone
    }
  }
}

/** The app folder's own top-level folders (for paths in the app's spans, D6d). */
function topFolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules',
      )
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}
