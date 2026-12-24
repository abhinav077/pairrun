/**
 * Docker Compose for both sides of a comparison (spec A3; also A9's backing services, C10's
 * freezing and I6's scrubbing).
 *
 * pairrun runs the same Compose file twice at once, as two Compose projects (base and PR). Run as
 * they are, the two copies would collide: on fixed host ports, on container names, on image tags
 * and, worst of all, on the database's data, since both would use the same named volume or folder.
 * So pairrun asks Compose for the fully resolved model (`docker compose config`), rewrites it here
 * so each copy has its own of everything (isolateModel), writes it out as JSON, and runs that file
 * under its own project name (ComposeProject). An override file couldn't do this: Compose merges
 * lists such as `ports`, so an override can add ports but never remove them.
 *
 * In plain-commands mode (A9), the same code runs only the backing services (the database).
 *
 * docker runs without a shell, with plain output (no colours, no progress bars), in a process
 * group of its own, so a time limit stops all of it. Output lines are scrubbed (I6) as they are
 * read; only the last 50 are kept, for error messages in the run log.
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { CONTAINER_PRELOAD, withPreload } from './query-source.js';

/** How many lines of output an error keeps (spec I6: the last 50, scrubbed, go to the run log). */
const TAIL_LINES = 50;

/** Longer lines keep only their start, so one huge line can't fill the memory. */
const MAX_LINE_LENGTH = 10_000;

/** `config`, `port`, `ps`, `logs`, `inspect`: quick, unless Docker itself is stuck. */
const QUERY_TIMEOUT_MS = 60_000;
/** `docker pause` and `unpause` take milliseconds; much longer means Docker is stuck. */
const FREEZE_TIMEOUT_MS = 10_000;
/** Building images can take a long time (installing dependencies, compiling). */
const BUILD_TIMEOUT_MS = 30 * 60_000;
/** How long `up` waits for the services to be running or healthy (spec A3: 120 s). */
const DEFAULT_WAIT_SEC = 120;
/** Before it waits, `up` may download images and create containers: room for a slow download. */
const UP_EXTRA_MS = 15 * 60_000;
/** `down` stops the containers (5 s each at most, side by side), then removes networks and volumes. */
const DOWN_TIMEOUT_MS = 2 * 60_000;
/** How a registry refuses a download because of too many others (HTTP 429). */
const TOO_MANY_REQUESTS = /toomanyrequests|too many requests|pull rate limit/i;

/** The pauses before trying such a download again. */
const REGISTRY_PAUSES_MS: readonly number[] = [30_000, 90_000];

/** What `down` is told: remove volumes and leftover containers too, and give each container 5 s to stop. */
const DOWN_FLAGS: readonly string[] = ['--volumes', '--remove-orphans', '--timeout', '5'];

/** The volume that replaces the database's data folder when that folder is on this machine. */
const DATABASE_VOLUME = 'pairrun-db-data';

/** Where the official Postgres image keeps its data when PGDATA isn't set (up to Postgres 17). */
const POSTGRES_DEFAULT_DATA = '/var/lib/postgresql/data';
/**
 * Mount points that hold the official Postgres image's data: /var/lib/postgresql/data up to
 * Postgres 17, and /var/lib/postgresql from Postgres 18 on (the data sits in a folder inside it).
 */
const DATA_FOLDERS: readonly string[] = [
  POSTGRES_DEFAULT_DATA,
  '/var/lib/postgresql',
  // MySQL's and MariaDB's.
  '/var/lib/mysql',
];

/** How often up() looks again at services that are still starting, after `--wait` gave up early. */
const STATE_POLL_MS = 500;

/** Compose's rule for project names: lowercase letters, digits, "-" and "_", starting with a letter or digit. */
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** What docker prints when the Compose plugin is missing (newer docker, then older docker). */
const COMPOSE_MISSING = /unknown command:.*\bcompose\b|'compose' is not a docker command/i;

// ---------------------------------------------------------------------------
// The model

/**
 * The resolved model that `docker compose config --format json` prints: every file merged,
 * variables filled in, paths made absolute, everything in its long form. Only the fields pairrun
 * reads are typed; everything else passes through untouched. A literal `$` appears doubled (`$$`),
 * the way Compose escapes it, so the model can be loaded again without changing.
 */
export interface ComposeModel {
  readonly name?: string;
  readonly services: Readonly<Record<string, ComposeService>>;
  readonly volumes?: Readonly<Record<string, Readonly<Record<string, unknown>> | null>>;
  readonly networks?: Readonly<Record<string, Readonly<Record<string, unknown>> | null>>;
  readonly [key: string]: unknown;
}

/** One service of a ComposeModel. */
export interface ComposeService {
  readonly image?: string;
  readonly build?: unknown;
  readonly environment?: Readonly<Record<string, string | null>>;
  readonly ports?: readonly unknown[];
  readonly volumes?: readonly unknown[];
  readonly container_name?: string;
  readonly network_mode?: string;
  readonly [key: string]: unknown;
}

/** The named volume and network definitions of a model (`volumes:` and `networks:` at the top). */
type Definitions = NonNullable<ComposeModel['volumes']>;

/**
 * A Compose (or docker) command that failed. The message says what went wrong and what to do;
 * `tail` holds the last lines of output, for the run log only (never for the PR comment: I6).
 */
export class ComposeError extends Error {
  override name = 'ComposeError';

  /** The last lines of Compose's output (for `up`, followed by the services' last log lines). */
  readonly tail: readonly string[];

  /**
   * `scrub` removes secrets from the message and from each line (pass scrubLine from
   * processes.ts). Scrubbing is safe to repeat, so lines that are already scrubbed can pass again.
   */
  constructor(
    message: string,
    tail: readonly string[],
    options: { readonly scrub?: (line: string) => string; readonly cause?: unknown } = {},
  ) {
    const scrub = options.scrub ?? unchanged;
    super(scrub(message), options.cause === undefined ? undefined : { cause: options.cause });
    this.tail = tail.map(scrub);
  }
}

/** Where and how Compose runs. */
export interface ComposeOptions {
  /** The folder docker runs in. Relative Compose files and paths are taken from here. */
  readonly cwd: string;
  /**
   * The complete environment for docker (callers pass process.env plus their additions).
   * Compose fills the files' `${VARIABLES}` from it.
   */
  readonly env: NodeJS.ProcessEnv;
  /**
   * Removes secrets from output lines and error messages (spec I6): pass scrubLine from
   * processes.ts. By default, lines stay as they are.
   */
  readonly scrub?: (line: string) => string;
  /**
   * Aborted on Ctrl-C: a running build, `up` or `exec` is stopped at once. `down` and the
   * queries ignore it, because the cleanup after Ctrl-C needs them.
   */
  readonly signal?: AbortSignal;
  /** For notes about what takes longer than usual, such as waiting for a registry. */
  readonly log?: (line: string) => void;
  /** How long to wait before each new try when a registry says "too many requests". */
  readonly registryPausesMs?: readonly number[];
}

/**
 * Resolves Compose files into one model with `docker compose -f <file>… config --format json`,
 * run in `options.cwd`: includes followed, `.env` and environment variables filled in, paths made
 * absolute. Throws ComposeError with Compose's own message when the files don't load.
 */
export async function loadComposeModel(
  files: readonly string[],
  options: ComposeOptions,
): Promise<ComposeModel> {
  const scrub = options.scrub ?? unchanged;
  const fileArgs = files.flatMap((file) => ['-f', file]);
  const result = await runDocker(['compose', ...fileArgs, 'config', '--format', 'json'], {
    cwd: options.cwd,
    env: options.env,
    scrub,
    timeoutMs: QUERY_TIMEOUT_MS,
    keepStdout: true,
  });
  const what = `Docker Compose couldn't read ${files.join(' and ')}`;
  if (!succeeded(result)) {
    throw failure(what, result, 'Fix the Compose file, then try again.', scrub);
  }
  const model = parseModel(result.stdout);
  if (model === undefined) {
    throw new ComposeError(
      `${what}: it printed something other than the model pairrun asked for. Check that "docker compose config --format json" works in ${options.cwd}.`,
      result.tail,
      { scrub },
    );
  }
  return model;
}

/** How isolateModel rewrites a model for one side. */
export interface IsolateOptions {
  /** The project name the model will run under, e.g. 'pairrun-1a2b3c4d-base'. */
  readonly project: string;
  /** Container ports to reach from this machine: published on 127.0.0.1 with a port the OS picks. */
  readonly expose: readonly { readonly service: string; readonly port: number }[];
  /** The database service, if any: its data folder must be a fresh volume, never a shared folder. */
  readonly databaseService?: string;
}

/**
 * Rewrites a resolved model so two copies can run side by side. A pure function: the model it's
 * given is never changed; it returns a new one.
 *
 * - The top-level `name` goes (the project name comes from `-p`).
 * - Every service's `ports` go, then the `expose` ports are published on 127.0.0.1 with a host
 *   port the OS picks (`127.0.0.1::<port>`): fixed host ports would collide.
 * - `container_name` goes: a fixed name would collide.
 * - A service with a `build` gets the image name `<project>-<service>`, so the two sides never
 *   share an image tag (with `image: myapp:latest`, the second build would overwrite the first).
 *   Its `build.tags` go too: they would be shared tags as well. A service that runs the image
 *   another service builds (`image: myapp` and no `build`) gets that service's new image name.
 * - Volumes and networks that aren't `external` lose their generated `name`, so Compose names
 *   them after the new project instead of sharing the old one.
 * - Networks that aren't `external` lose their fixed address ranges (`ipam.config`), and services
 *   their fixed addresses (`ipv4_address`, `ipv6_address`): Docker refuses to create two networks
 *   with the same range, so Docker picks free ones instead.
 * - In the database service, the data folder (PGDATA, the folder above it, or the official image's
 *   data folders) becomes the fresh named volume `pairrun-db-data` when it is a folder of this
 *   machine, an external volume, or a volume stored outside Docker (`driver_opts.device`): each
 *   of those would be shared by both copies and kept from one run to the next. Other folders it
 *   mounts, such as init scripts, stay.
 *
 * Returns warnings (plain sentences) about what can't be kept apart, or was changed in a way the
 * app might notice: external volumes and networks, volumes stored outside Docker, fixed network
 * addresses, `network_mode: host`. Throws when an `expose` service or the database service isn't
 * in the model.
 */
export function isolateModel(
  model: ComposeModel,
  options: IsolateOptions,
): { readonly model: ComposeModel; readonly warnings: readonly string[] } {
  for (const { service, port } of options.expose) {
    requireService(
      model,
      service,
      `pairrun can't publish port ${String(port)} of the "${service}" service`,
      'Check the service names in pairrun.yml.',
    );
  }
  if (options.databaseService !== undefined) {
    requireService(
      model,
      options.databaseService,
      `pairrun can't give the database service "${options.databaseService}" a fresh data folder`,
      'Check app.database.service in pairrun.yml.',
    );
  }

  const warnings = Object.entries(model.services)
    .filter(([, service]) => service.network_mode === 'host')
    .map(([name]) => hostNetworkWarning(name));
  const context: ServiceContext = {
    ...options,
    builtImages: builtImages(model),
    sharedVolumes: sharedVolumes(model.volumes),
    warnings,
  };
  const services = Object.fromEntries(
    Object.entries(model.services).map(([name, service]) => [
      name,
      isolateService(name, service, context),
    ]),
  );
  // A shared volume that only held the database's data is no longer used by anything: leave it
  // out, so Compose doesn't look for it, and pairrun doesn't warn about it.
  const mountedBefore = mountedVolumes(model);
  const mountedAfter = mountedVolumes({ ...model, services });
  const unused = [...context.sharedVolumes].filter(
    (volume) => mountedBefore.has(volume) && !mountedAfter.has(volume),
  );
  const volumes = withoutGeneratedNames(omitKeys(model.volumes, unused), 'volume', warnings);
  const networks = withoutGeneratedNames(model.networks, 'network', warnings);
  const database =
    options.databaseService === undefined ? undefined : services[options.databaseService];
  const usesDataVolume = database !== undefined && mountsVolume(database, DATABASE_VOLUME);
  // A volume a service uses must also be declared at the top.
  const allVolumes = usesDataVolume ? { ...volumes, [DATABASE_VOLUME]: {} } : volumes;

  return {
    model: {
      ...omit(model, ['name']),
      services,
      ...(allVolumes === undefined ? {} : { volumes: allVolumes }),
      ...(networks === undefined ? {} : { networks }),
    },
    warnings,
  };
}

/** The noise study's changes to a Compose model (study.ts). */
export interface StudyRewrite {
  /** Every service runs on these CPUs (`cpuset`), e.g. `2,3`. */
  readonly cpuset?: string;
  /** The database service, whose data folder becomes a `tmpfs` when `ramDisk` is set. */
  readonly databaseService?: string;
  readonly ramDisk?: boolean;
  /** Health checks every second while starting (`start_interval`), then once an hour. */
  readonly quietHealthchecks?: boolean;
}

/** How long a container may take to become healthy under quiet health checks: longer than `up` waits. */
const QUIET_START_PERIOD = '10m0s';
const QUIET_INTERVAL = '1h0m0s';

/**
 * Applies the noise study's settings to an isolated model. A pure function, like isolateModel;
 * with no settings the model comes back as it is.
 */
export function studyModel(model: ComposeModel, rewrite: StudyRewrite): ComposeModel {
  const services = Object.fromEntries(
    Object.entries(model.services).map(([name, service]) => {
      let next: ComposeService = service;
      if (rewrite.cpuset !== undefined) next = { ...next, cpuset: rewrite.cpuset };
      if (rewrite.ramDisk === true && name === rewrite.databaseService) next = inMemoryData(next);
      if (rewrite.quietHealthchecks === true) next = quietHealthcheck(next);
      return [name, next];
    }),
  );
  return { ...model, services };
}

/**
 * The query-source preload in the app's container (spec F1b): the file mounted read-only at
 * CONTAINER_PRELOAD, and `NODE_OPTIONS` set to require it, after whatever the service sets
 * itself. A pure function; the model is returned as it is when the service isn't in it.
 */
export function withQuerySource(model: ComposeModel, service: string, file: string): ComposeModel {
  const app = model.services[service];
  if (app === undefined) return model;
  const own = app.environment?.['NODE_OPTIONS'];
  const mount = { type: 'bind', source: file, target: CONTAINER_PRELOAD, read_only: true };
  return {
    ...model,
    services: {
      ...model.services,
      [service]: {
        ...app,
        environment: {
          ...app.environment,
          NODE_OPTIONS: withPreload(own ?? undefined, CONTAINER_PRELOAD),
        },
        volumes: [...(app.volumes ?? []), mount],
      },
    },
  };
}

/**
 * The app service's OpenTelemetry settings (spec §13 D6b): `env` written into its
 * `environment` (over what the Compose file sets), and `host.docker.internal` resolving to
 * this machine, so the app's exporter reaches pairrun's receiver. A pure function; the model
 * is returned as it is when the service isn't in it.
 */
export function withOtel(
  model: ComposeModel,
  service: string,
  env: Readonly<Record<string, string>>,
): ComposeModel {
  const app = model.services[service];
  if (app === undefined) return model;
  const own = app['extra_hosts'];
  const hostEntry = 'host.docker.internal:host-gateway';
  const extraHosts: unknown =
    own === undefined || own === null
      ? [hostEntry]
      : Array.isArray(own)
        ? [
            ...(own as unknown[]).filter(
              (entry) => !String(entry).startsWith('host.docker.internal'),
            ),
            hostEntry,
          ]
        : { ...(own as Record<string, unknown>), 'host.docker.internal': 'host-gateway' };
  return {
    ...model,
    services: {
      ...model.services,
      [service]: {
        ...app,
        environment: { ...app.environment, ...env },
        extra_hosts: extraHosts,
      },
    },
  };
}

/**
 * The address containers reach this machine at (`host-gateway`): the default bridge
 * network's gateway, from `docker network inspect bridge`. Undefined when it can't be read.
 */
export async function bridgeGateway(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const result = await runDocker(
    ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}'],
    { env, scrub: unchanged, timeoutMs: QUERY_TIMEOUT_MS, keepStdout: true },
  );
  if (!succeeded(result)) return undefined;
  return result.stdout
    .trim()
    .split(/\s+/)
    .find((address) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address));
}

/**
 * The preload after the image's own `NODE_OPTIONS` (spec F1b, "after any value already there").
 * A value in the Compose file's `environment` replaces the image's `ENV`, so when the service
 * sets no `NODE_OPTIONS` itself, withQuerySource() alone would drop one the image bakes in (say
 * `--max-old-space-size=4096`). `imageEnv` is the image's `ENV` list (`NAME=value`); the model
 * is returned as it is when the image sets no `NODE_OPTIONS` or the service isn't in it.
 */
export function withImageNodeOptions(
  model: ComposeModel,
  service: string,
  imageEnv: readonly string[],
): ComposeModel {
  const app = model.services[service];
  if (app === undefined) return model;
  const entry = imageEnv.find((line) => line.startsWith('NODE_OPTIONS='));
  const own = entry?.slice('NODE_OPTIONS='.length);
  if (own === undefined || own.trim() === '') return model;
  return {
    ...model,
    services: {
      ...model.services,
      [service]: {
        ...app,
        environment: { ...app.environment, NODE_OPTIONS: withPreload(own, CONTAINER_PRELOAD) },
      },
    },
  };
}

/**
 * Docker's build cache in GitHub Actions' cache (spec C1): every service that builds an image
 * reads the cache both sides saved and writes its own side's (`type=gha`, one scope per service
 * and side, so base's build doesn't overwrite the PR's). Needs a buildx builder that can export
 * a cache, and GitHub's cache variables in Docker's environment: the Action sets up both. A pure
 * function; the model is returned as it is when no service builds.
 */
export function withBuildCache(
  model: ComposeModel,
  options: { readonly side: 'base' | 'pr' },
): ComposeModel {
  const services = Object.fromEntries(
    Object.entries(model.services).map(([name, service]) => {
      if (!isRecord(service.build)) return [name, service];
      const scope = (side: string): string => `pairrun-${name}-${side}`.toLowerCase();
      const from = (service.build['cache_from'] ?? []) as readonly unknown[];
      return [
        name,
        {
          ...service,
          build: {
            ...service.build,
            cache_from: [
              ...from,
              `type=gha,scope=${scope(options.side)}`,
              `type=gha,scope=${scope(options.side === 'pr' ? 'base' : 'pr')}`,
            ],
            cache_to: [`type=gha,mode=max,scope=${scope(options.side)}`],
          },
        },
      ];
    }),
  );
  return { ...model, services };
}

/** The database's data folder as a `tmpfs` instead of whatever held it. */
function inMemoryData(service: ComposeService): ComposeService {
  const dataFolder = postgresDataFolder(service);
  const mounts = service.volumes ?? [];
  const holdsData = (mount: unknown): boolean =>
    isRecord(mount) &&
    typeof mount['target'] === 'string' &&
    holdsDatabaseData(mount['target'], dataFolder);
  const kept = mounts.filter((mount) => !holdsData(mount));
  const replaced = mounts.flatMap((mount) =>
    holdsData(mount) && isRecord(mount) ? [{ type: 'tmpfs', target: mount['target'] }] : [],
  );
  if (replaced.length === 0 && service.environment?.['PGDATA'] == null) {
    // Postgres 18's image keeps its data in a different folder than 17's; guessing would put the
    // RAM disk where nothing is written, and the study would record a switch that did nothing.
    throw new Error(
      `ramdisk=on: the database service mounts nothing at its data folder and doesn't set PGDATA, so pairrun can't tell where its data is. Add a volume for the data folder, or set PGDATA.`,
    );
  }
  const tmpfs = replaced.length > 0 ? replaced : [{ type: 'tmpfs', target: dataFolder }];
  return { ...service, volumes: [...kept, ...tmpfs] };
}

/** A health check that runs every second (or its own interval) while starting, then hourly. */
function quietHealthcheck(service: ComposeService): ComposeService {
  const check = service['healthcheck'];
  if (!isRecord(check) || check['disable'] === true) return service;
  const interval = typeof check['interval'] === 'string' ? check['interval'] : '1s';
  return {
    ...service,
    healthcheck: {
      ...check,
      start_interval: check['start_interval'] ?? interval,
      start_period: QUIET_START_PERIOD,
      interval: QUIET_INTERVAL,
    },
  };
}

/** Throws a plain error when the model has no service by this name. */
function requireService(model: ComposeModel, service: string, what: string, fix: string): void {
  if (Object.hasOwn(model.services, service)) return;
  const names = Object.keys(model.services);
  const known = names.length === 0 ? 'it has none' : `its services: ${names.join(', ')}`;
  throw new Error(`${what}: the Compose file has no service by that name (${known}). ${fix}`);
}

/** What isolateService needs to know about the whole model. */
interface ServiceContext extends IsolateOptions {
  /** The image name each building service had, spelled one way, and that service's name. */
  readonly builtImages: ReadonlyMap<string, string>;
  /** Named volumes that both copies would share: external ones, and ones stored outside Docker. */
  readonly sharedVolumes: ReadonlySet<string>;
  /** Where isolateService adds its warnings. */
  readonly warnings: string[];
}

/** One service, rewritten so its copy can't collide with the other side's. */
function isolateService(
  name: string,
  service: ComposeService,
  context: ServiceContext,
): ComposeService {
  const ports = context.expose
    .filter((entry) => entry.service === name)
    .map((entry) => localPort(entry.port));
  const volumes =
    name === context.databaseService
      ? withFreshDataFolder(service, context.sharedVolumes)
      : service.volumes;
  const image = isolatedImage(name, service, context);
  const networks = withoutFixedAddresses(service['networks']);
  if (networks !== service['networks']) context.warnings.push(fixedAddressWarning(name));
  return {
    ...omit(service, ['ports', 'container_name']),
    ...(ports.length === 0 ? {} : { ports }),
    ...(volumes === undefined ? {} : { volumes }),
    ...(image === undefined ? {} : { image }),
    ...(isRecord(service.build) ? { build: omit(service.build, ['tags']) } : {}),
    ...(networks === undefined ? {} : { networks }),
  };
}

/**
 * The image a service runs in this project: `<project>-<service>` for one it builds, and the
 * same name for one that runs the image another service builds (otherwise it would run an old
 * image of that name, or try to download it). Undefined when the image stays as it is.
 */
function isolatedImage(
  name: string,
  service: ComposeService,
  context: ServiceContext,
): string | undefined {
  const builder =
    service.build === undefined
      ? service.image === undefined
        ? undefined
        : context.builtImages.get(imageReference(service.image))
      : name;
  // Image names must be lowercase; service names may not be.
  return builder === undefined ? undefined : `${context.project}-${builder}`.toLowerCase();
}

/**
 * The image name of each service that builds one, spelled one way (see imageReference), and the
 * service. Without `image`, Compose names the image `<project>-<service>` after the original
 * project. When two services build the same name, the first one wins.
 */
function builtImages(model: ComposeModel): ReadonlyMap<string, string> {
  const images = new Map<string, string>();
  for (const [name, service] of Object.entries(model.services)) {
    if (service.build === undefined) continue;
    const image =
      service.image ?? (typeof model.name === 'string' ? `${model.name}-${name}` : undefined);
    if (image === undefined) continue;
    const reference = imageReference(image);
    if (!images.has(reference)) images.set(reference, name);
  }
  return images;
}

/** An image name spelled one way: `myapp` and `myapp:latest` are the same image. */
function imageReference(image: string): string {
  const lastPart = image.slice(image.lastIndexOf('/') + 1);
  const name = image.toLowerCase();
  return lastPart.includes(':') || lastPart.includes('@') ? name : `${name}:latest`;
}

/**
 * A service's `networks` without fixed addresses: Docker only accepts them on a network with a
 * fixed range, which isolateModel removes. The same value when there were none.
 */
function withoutFixedAddresses(networks: unknown): unknown {
  if (!isRecord(networks)) return networks;
  const fixed = (attachment: unknown): boolean =>
    isRecord(attachment) &&
    (attachment['ipv4_address'] !== undefined || attachment['ipv6_address'] !== undefined);
  if (!Object.values(networks).some(fixed)) return networks;
  return Object.fromEntries(
    Object.entries(networks).map(([key, attachment]) => [
      key,
      isRecord(attachment) && fixed(attachment)
        ? omit(attachment, ['ipv4_address', 'ipv6_address'])
        : attachment,
    ]),
  );
}

/**
 * A container port published on 127.0.0.1 with a host port the OS picks: `127.0.0.1::<port>`,
 * in the long form `docker compose config` writes it in.
 */
function localPort(port: number): Readonly<Record<string, unknown>> {
  return { mode: 'ingress', host_ip: '127.0.0.1', target: port, protocol: 'tcp' };
}

/**
 * The database service's mounts, with the data folder made a fresh volume when it is a folder of
 * this machine or a shared volume (`sharedVolumes`): either would be shared by both copies, and
 * would keep data from one run to the next.
 */
function withFreshDataFolder(
  service: ComposeService,
  sharedVolumes: ReadonlySet<string>,
): readonly unknown[] | undefined {
  const dataFolder = postgresDataFolder(service);
  return service.volumes?.map((mount) =>
    isSharedMount(mount, sharedVolumes) && holdsDatabaseData(mount.target, dataFolder)
      ? { type: 'volume', source: DATABASE_VOLUME, target: mount.target }
      : mount,
  );
}

/**
 * True for a mount whose contents both copies would share: a folder of this machine (a "bind
 * mount"), or one of `sharedVolumes`, as `docker compose config` writes them.
 */
function isSharedMount(
  value: unknown,
  sharedVolumes: ReadonlySet<string>,
): value is { readonly type: string; readonly target: string } {
  if (!isRecord(value) || typeof value['target'] !== 'string') return false;
  if (value['type'] === 'bind') return true;
  const source = value['source'];
  return value['type'] === 'volume' && typeof source === 'string' && sharedVolumes.has(source);
}

/**
 * The named volumes that Compose doesn't keep apart by project: external ones (they exist
 * outside Compose) and ones whose data lives outside Docker (`driver_opts.device`).
 */
function sharedVolumes(definitions: Definitions | undefined): ReadonlySet<string> {
  return new Set(
    Object.entries(definitions ?? {})
      .filter(
        ([, definition]) =>
          definition !== null &&
          (definition['external'] === true || storedOutsideDocker(definition)),
      )
      .map(([key]) => key),
  );
}

/** The named volumes the model's services mount. */
function mountedVolumes(model: ComposeModel): ReadonlySet<string> {
  const names = new Set<string>();
  for (const service of Object.values(model.services)) {
    for (const mount of service.volumes ?? []) {
      if (isRecord(mount) && mount['type'] === 'volume' && typeof mount['source'] === 'string') {
        names.add(mount['source']);
      }
    }
  }
  return names;
}

/** Where this Postgres keeps its data: PGDATA when the service sets it, else the image's default. */
function postgresDataFolder(service: ComposeService): string {
  const pgdata = service.environment?.['PGDATA'];
  return pgdata === undefined || pgdata === null || pgdata === '' ? POSTGRES_DEFAULT_DATA : pgdata;
}

/**
 * True when a mount at `target` holds the database's data: `target` is one of the official
 * images' data folders, or the data folder itself, or a folder above it (PGDATA is often a
 * folder inside the mount, such as /var/lib/postgresql/data/pgdata).
 */
function holdsDatabaseData(target: string, dataFolder: string): boolean {
  const folder = containerPath(target);
  const data = containerPath(dataFolder);
  return DATA_FOLDERS.includes(folder) || data === folder || data.startsWith(`${folder}/`);
}

/** A path inside a container, spelled one way: no doubled or trailing slashes. */
function containerPath(path: string): string {
  const normal = posix.normalize(path);
  return normal.length > 1 && normal.endsWith('/') ? normal.slice(0, -1) : normal;
}

/** True when one of the service's mounts uses the named volume `volume`. */
function mountsVolume(service: ComposeService, volume: string): boolean {
  return (
    service.volumes?.some(
      (mount) => isRecord(mount) && mount['type'] === 'volume' && mount['source'] === volume,
    ) ?? false
  );
}

/**
 * Volume or network definitions without their generated `name` (such as `pairrun-shop_db-data`),
 * so Compose names them after the new project, and networks without their fixed address ranges,
 * so Docker picks a free range for each copy (it refuses two networks with the same range).
 * External ones stay as they are: they exist outside Compose, so both copies use them, and that
 * gets a warning.
 */
function withoutGeneratedNames(
  definitions: Definitions | undefined,
  kind: 'volume' | 'network',
  warnings: string[],
): Definitions | undefined {
  if (definitions === undefined) return undefined;
  const entries: [string, Readonly<Record<string, unknown>> | null][] = [];
  for (const [key, definition] of Object.entries(definitions)) {
    if (definition === null) {
      entries.push([key, null]);
    } else if (definition['external'] === true) {
      warnings.push(externalWarning(kind, key));
      entries.push([key, definition]);
    } else if (kind === 'volume') {
      if (storedOutsideDocker(definition)) warnings.push(deviceWarning(key));
      entries.push([key, omit(definition, ['name'])]);
    } else {
      const ipam = definition['ipam'];
      const fixedRange =
        isRecord(ipam) && Array.isArray(ipam['config']) && ipam['config'].length > 0;
      if (fixedRange) warnings.push(fixedRangeWarning(key));
      entries.push([
        key,
        {
          ...omit(definition, ['name']),
          ...(isRecord(ipam) ? { ipam: omit(ipam, ['config']) } : {}),
        },
      ]);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * True for a volume whose data lives in a folder or share outside Docker (`driver_opts.device`):
 * two volumes pointing at the same device share their data, whatever they're called.
 */
function storedOutsideDocker(definition: Readonly<Record<string, unknown>>): boolean {
  const driverOptions = definition['driver_opts'];
  return isRecord(driverOptions) && driverOptions['device'] !== undefined;
}

function externalWarning(kind: 'volume' | 'network', key: string): string {
  return kind === 'volume'
    ? `Volume "${key}" is external (Compose doesn't create it), so both copies of the app use the same one, and one side's writes can change what the other side sees.`
    : `Network "${key}" is external (Compose doesn't create it), so both copies of the app join it, and a service name such as "db" could reach the other side's container.`;
}

function deviceWarning(key: string): string {
  return `Volume "${key}" keeps its data in a folder or share outside Docker (driver_opts.device), so both copies of the app use the same data.`;
}

function fixedRangeWarning(key: string): string {
  return `Network "${key}" has a fixed address range (ipam.config), which two copies can't both have, so Docker picks a free range for each copy instead. Anything that expects the fixed addresses won't find them.`;
}

function fixedAddressWarning(service: string): string {
  return `Service "${service}" has a fixed address on a network (ipv4_address or ipv6_address), which two copies can't both have, so Docker picks its address instead. Anything that expects the fixed address won't find it.`;
}

function hostNetworkWarning(service: string): string {
  return `Service "${service}" uses this machine's own network (network_mode: host), so both copies listen on the same ports, and one of them can fail to start.`;
}

// ---------------------------------------------------------------------------
// A Compose project

/**
 * One Compose project: one side's copy of the app (or of its database). Every command runs
 * `docker compose -p <name> -f <file> …`, so it only ever touches this project's containers,
 * networks and volumes.
 */
export class ComposeProject {
  /** The project name, e.g. 'pairrun-1a2b3c4d-base'. Compose names everything it makes after it. */
  readonly name: string;
  /** The model's JSON file, as an absolute path. */
  readonly file: string;
  readonly #cwd: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #scrub: (line: string) => string;
  readonly #signal: AbortSignal | undefined;
  readonly #log: (line: string) => void;
  readonly #registryPausesMs: readonly number[];

  /**
   * `file` is where write() puts the model; a relative path is taken from `options.cwd`.
   * Throws when `name` isn't a valid Compose project name.
   */
  constructor(name: string, file: string, options: ComposeOptions) {
    if (!PROJECT_NAME.test(name)) {
      throw new Error(
        `"${name}" can't be a Compose project name: use lowercase letters, digits, "-" and "_", and start with a letter or digit.`,
      );
    }
    this.name = name;
    this.file = resolve(options.cwd, file);
    this.#cwd = options.cwd;
    this.#env = options.env;
    this.#scrub = options.scrub ?? unchanged;
    this.#signal = options.signal;
    this.#log = options.log ?? (() => undefined);
    this.#registryPausesMs = options.registryPausesMs ?? REGISTRY_PAUSES_MS;
  }

  /**
   * Writes `model` as JSON to the project's file, creating its folder. Only the user can read the
   * file (mode 0600): Compose has filled in `env_file` contents and `${VARIABLES}`, which can be
   * secrets.
   */
  async write(model: ComposeModel): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    // `mode` only applies to a new file, so an older file (perhaps readable by others) goes first.
    await rm(this.file, { force: true });
    await writeFile(this.file, `${JSON.stringify(model, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  }

  /**
   * Builds the images of the services that have a `build` section (`docker compose build`), and
   * passes each line of the build's output, scrubbed, to `onLine`. Rejects with ComposeError,
   * whose tail is the end of the build's output.
   */
  async build(options: { readonly onLine?: (line: string) => void } = {}): Promise<void> {
    const result = await this.#download(['build'], {
      timeoutMs: BUILD_TIMEOUT_MS,
      onLine: options.onLine,
      signal: this.#signal,
    });
    if (!succeeded(result)) {
      throw failure(
        `Docker Compose couldn't build the images of ${this.#label()}`,
        result,
        'The last lines of the build output show why.',
        this.#scrub,
      );
    }
  }

  /**
   * Downloads the images of `services` (`docker compose pull <services…>`), which `up` would
   * otherwise do itself. For callers that need to look at an image before the project starts.
   * Rejects with ComposeError.
   */
  async pull(services: readonly string[]): Promise<void> {
    if (services.length === 0) return;
    const result = await this.#download(['pull', ...services], {
      timeoutMs: UP_EXTRA_MS,
      signal: this.#signal,
    });
    if (!succeeded(result)) {
      throw failure(
        `Docker Compose couldn't download the images of ${this.#label()}`,
        result,
        "The last lines of Compose's output show why.",
        this.#scrub,
      );
    }
  }

  /**
   * Starts the services and waits until each is running, or healthy if it has a health check:
   * `up --detach --wait --wait-timeout <s> --force-recreate --remove-orphans --no-build
   * [services…]`. `timeoutSec` (default 120) bounds the wait, not the image downloads before it.
   * Never builds: call build() first, so the images that run are the ones just built.
   * A service that runs once and ends with exit code 0, such as one that creates a bucket, is
   * fine: `--wait` counts it as a failure, so up() then checks the containers itself.
   * Rejects with ComposeError whose tail ends with the services' last log lines.
   */
  async up(
    options: { readonly services?: readonly string[]; readonly timeoutSec?: number } = {},
  ): Promise<void> {
    const waitSec = options.timeoutSec ?? DEFAULT_WAIT_SEC;
    const deadline = performance.now() + waitSec * 1000;
    const result = await this.#download(
      [
        'up',
        '--detach',
        '--wait',
        '--wait-timeout',
        String(Math.ceil(waitSec)),
        '--force-recreate',
        '--remove-orphans',
        '--no-build',
        ...(options.services ?? []),
      ],
      { timeoutMs: waitSec * 1000 + UP_EXTRA_MS, signal: this.#signal },
    );
    if (succeeded(result)) return;
    if (failedOnItsOwn(result) && this.#signal?.aborted !== true) {
      if (await this.#onlyOneShotsEnded(deadline)) return;
    }
    const logs = await this.#logsIfAny();
    throw failure(
      `Docker Compose couldn't start ${this.#label()}`,
      result,
      "The services' last log lines show why.",
      this.#scrub,
      [...result.tail, ...logs],
    );
  }

  /**
   * Stops and removes the project's containers, networks and volumes: unpauses anything paused
   * (a frozen container can't stop by itself), then `down --volumes --remove-orphans --timeout 5`.
   * Works even when the model's file is missing, such as after a crash. Then removes the images
   * this project built (isolateModel names them `<project>-<service>`), so comparisons don't pile
   * up images of about 500 MB each; Docker's build cache stays, so the next build is still quick.
   * With `keepImages` they stay, for a project that starts again from nothing.
   * Never throws, because cleanup must go on; returns false when it failed.
   */
  async down(options: { readonly keepImages?: boolean } = {}): Promise<boolean> {
    try {
      await this.#unpauseAll();
      const result = existsSync(this.file)
        ? await this.#compose(['down', ...DOWN_FLAGS], { timeoutMs: DOWN_TIMEOUT_MS })
        : await this.#downWithoutFile();
      const removed = options.keepImages === true || (await this.#removeBuiltImages());
      return succeeded(result) && removed;
    } catch {
      return false;
    }
  }

  /** The host port that a service's container port is published on (`docker compose port`). */
  async hostPort(service: string, containerPort: number): Promise<number> {
    const result = await this.#compose(['port', service, String(containerPort)], {
      timeoutMs: QUERY_TIMEOUT_MS,
      keepStdout: true,
    });
    const port = succeeded(result) ? parseHostPort(result.stdout) : undefined;
    if (port === undefined) {
      throw failure(
        `pairrun couldn't find which port of this machine reaches port ${String(containerPort)} of the "${service}" service in ${this.#label()}`,
        result,
        'Check that the service is running and that pairrun published that port.',
        this.#scrub,
      );
    }
    return port;
  }

  /**
   * The IDs of the project's running containers, paused ones included (`ps --quiet`). With
   * `services`, only theirs; an empty list asks for no services, so it gives no IDs.
   */
  async containerIds(services?: readonly string[]): Promise<string[]> {
    if (services?.length === 0) return [];
    const result = await this.#compose(['ps', '--quiet', ...(services ?? [])], {
      timeoutMs: QUERY_TIMEOUT_MS,
      keepStdout: true,
    });
    if (!succeeded(result)) {
      throw failure(
        `pairrun couldn't list the containers of ${this.#label()}`,
        result,
        'Check that Docker is running.',
        this.#scrub,
      );
    }
    return nonEmptyLines(result.stdout);
  }

  /**
   * Runs a shell command in a running service, such as the seed command:
   * `exec -T [-e K=V…] <service> sh -c <command>`. Resolves with the last lines of its output,
   * scrubbed. Rejects with ComposeError when it fails, or runs past `timeoutMs` (no limit when
   * omitted). At the limit pairrun stops waiting, but the command may go on inside the container
   * until the project is taken down: docker can't stop it from outside.
   */
  async exec(
    service: string,
    command: string,
    options: { readonly env?: Readonly<Record<string, string>>; readonly timeoutMs?: number } = {},
  ): Promise<{ readonly tail: readonly string[] }> {
    const variables = Object.entries(options.env ?? {}).flatMap(([key, value]) => [
      '-e',
      `${key}=${value}`,
    ]);
    const result = await this.#compose(['exec', '-T', ...variables, service, 'sh', '-c', command], {
      timeoutMs: options.timeoutMs,
      signal: this.#signal,
    });
    if (succeeded(result)) return { tail: result.tail };
    throw new ComposeError(execFailureMessage(command, service, result), result.tail, {
      scrub: this.#scrub,
      cause: result.startError,
    });
  }

  /**
   * The last `lines` lines (default 50) of each service's logs, scrubbed
   * (`logs --no-color --tail N`). Each line starts with its container, as in "web-1  | ready".
   * SQL that Postgres logged is left out (hideStatements): these lines go to the run log.
   */
  async logs(lines = TAIL_LINES): Promise<string[]> {
    const result = await this.#compose(['logs', '--no-color', '--tail', String(lines)], {
      timeoutMs: QUERY_TIMEOUT_MS,
      keepStdout: true,
    });
    if (!succeeded(result)) {
      throw failure(
        `pairrun couldn't read the logs of ${this.#label()}`,
        result,
        'Check that Docker is running.',
        this.#scrub,
      );
    }
    return hideStatements(splitLines(result.stdout)).map(this.#scrub);
  }

  /** Runs `docker compose -p <name> -f <file> <args>` in the project's folder. */
  /**
   * A Compose command that may download images. A registry that has had too many requests says so
   * (Docker Hub counts them per address, and GitHub's machines share theirs): that isn't the
   * app's fault and often passes, so it's tried again after a pause.
   */
  async #download(
    args: readonly string[],
    options: {
      readonly timeoutMs: number | undefined;
      readonly onLine?: ((line: string) => void) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<DockerResult> {
    let result = await this.#compose(args, options);
    for (const pause of this.#registryPausesMs) {
      if (succeeded(result) || !result.tail.some((line) => TOO_MANY_REQUESTS.test(line))) break;
      this.#log(
        `pairrun: the registry has had too many requests from this machine's address; trying again in ${String(Math.round(pause / 1000))} s…`,
      );
      await delay(pause, undefined, { signal: this.#signal }).catch(() => undefined);
      if (this.#signal?.aborted === true) break;
      result = await this.#compose(args, options);
    }
    return result;
  }

  #compose(
    args: readonly string[],
    options: {
      readonly timeoutMs: number | undefined;
      readonly keepStdout?: boolean;
      readonly onLine?: ((line: string) => void) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<DockerResult> {
    return runDocker(['compose', '-p', this.name, '-f', this.file, ...args], {
      cwd: this.#cwd,
      env: this.#env,
      scrub: this.#scrub,
      ...options,
    });
  }

  /**
   * `down` without the model's file: Compose finds the project's containers, networks and volumes
   * by their labels. It runs in "/" and without COMPOSE_FILE, because without `-f` Compose looks
   * for a Compose file in the folder it runs in and the folders above, and would load that one.
   */
  #downWithoutFile(): Promise<DockerResult> {
    return runDocker(['compose', '-p', this.name, 'down', ...DOWN_FLAGS], {
      cwd: '/',
      env: { ...this.#env, COMPOSE_FILE: undefined },
      scrub: this.#scrub,
      timeoutMs: DOWN_TIMEOUT_MS,
    });
  }

  /**
   * Removes the images named `<project>-<service>`, by name rather than by ID: if an image also
   * has another name, only pairrun's name goes, and the image stays for that other name (docker
   * refuses to remove by ID an image that has several names). True when there were none or all went.
   */
  async #removeBuiltImages(): Promise<boolean> {
    const options = { env: this.#env, scrub: this.#scrub, timeoutMs: QUERY_TIMEOUT_MS };
    const listed = await runDocker(
      [
        'image',
        'ls',
        '--format',
        '{{.Repository}}:{{.Tag}}',
        '--filter',
        `reference=${this.name}-*`,
      ],
      { ...options, keepStdout: true },
    );
    if (!succeeded(listed)) return false;
    const names = [...new Set(nonEmptyLines(listed.stdout))];
    if (names.length === 0) return true;
    return succeeded(await runDocker(['image', 'rm', ...names], options));
  }

  /**
   * Unpauses every paused container of the project, found by its label (no file needed). Never
   * throws: if this fails, down still removes paused containers; it just waits longer for them.
   */
  async #unpauseAll(): Promise<void> {
    try {
      const result = await runDocker(
        [
          'ps',
          '--quiet',
          '--filter',
          `label=com.docker.compose.project=${this.name}`,
          '--filter',
          'status=paused',
        ],
        { env: this.#env, scrub: this.#scrub, timeoutMs: QUERY_TIMEOUT_MS, keepStdout: true },
      );
      if (succeeded(result)) await setPaused(nonEmptyLines(result.stdout), false, this.#env);
    } catch {
      // Nothing more to do: down goes on.
    }
  }

  /**
   * After `up --wait` failed: true when at least one container ended with exit code 0 and every
   * other one is running (and healthy, if it has a health check). `--wait` counts a container that
   * ended as a failure, even with exit code 0, though it is a service that runs once and is done.
   * Containers still starting are given until `deadline`. False at once on Ctrl-C (the signal).
   */
  async #onlyOneShotsEnded(deadline: number): Promise<boolean> {
    for (;;) {
      if (this.#signal?.aborted === true) return false;
      const states = await this.#containerStates();
      if (states === undefined || states.length === 0) return false;
      if (!states.some((state) => state.state === 'exited' && state.exitCode === 0)) return false;
      const verdicts = states.map(containerVerdict);
      if (verdicts.includes('failed')) return false;
      if (!verdicts.includes('starting')) return true;
      if (performance.now() + STATE_POLL_MS > deadline) return false;
      try {
        await delay(STATE_POLL_MS, undefined, { signal: this.#signal });
      } catch {
        return false; // Ctrl-C while waiting.
      }
    }
  }

  /** The state of each of the project's containers (`ps --all`), or undefined when unreadable. */
  async #containerStates(): Promise<ContainerState[] | undefined> {
    const result = await this.#compose(['ps', '--all', '--format', 'json'], {
      timeoutMs: QUERY_TIMEOUT_MS,
      keepStdout: true,
    });
    return succeeded(result) ? parseContainerStates(result.stdout) : undefined;
  }

  /** The services' last log lines, or none when even they can't be read. */
  async #logsIfAny(): Promise<string[]> {
    try {
      return await this.logs();
    } catch {
      return [];
    }
  }

  #label(): string {
    return `the Compose project ${this.name}`;
  }
}

/** `db-1  | ` at the start of a `docker compose logs` line, then the container's own line. */
const COMPOSE_LOG_LINE = /^(\S+\s*\| ?)?(.*)$/s;
/**
 * A Postgres statement-log line: `LOG:  duration: 0.5 ms  statement: …`, or `parse <name>:`,
 * `bind <name>:`, `execute <name>:` for a query sent with separate values. With the database
 * probe on (spec D3), Postgres writes one for every query. Without the duration it's what
 * `log_statement` writes, if a project turns that on itself.
 */
const STATEMENT_LINE =
  /\bLOG: {2}(?:duration: [\d.]+ ms {2})?(?:statement|parse|bind|execute)\b[^:]*:/;
/**
 * The lines Postgres adds below an error: group 1 is everything up to and including the
 * label, group 2 the label, group 3 the text after it.
 */
const ERROR_EXTRA = /^(.*?\b(STATEMENT|QUERY|DETAIL|CONTEXT): {2})(.*)$/s;
/**
 * Which of those quote SQL or row values. `STATEMENT:` (the failed statement) and `QUERY:`
 * (an inner one) always do. `DETAIL:` and `CONTEXT:` do when they start like this, as in
 * `DETAIL:  Key (email)=(alice@example.com) already exists.`; other details, such as why
 * the server can't start, stay readable.
 */
const QUOTES_DATA: Readonly<Record<string, RegExp>> = {
  STATEMENT: /^/,
  QUERY: /^/,
  DETAIL: /^(?:Key \(|Failing row contains|parameters:)/i,
  CONTEXT: /^(?:SQL statement|unnamed portal|portal )/i,
};
const HIDDEN = '[hidden by pairrun: SQL can hold user data]';

/**
 * Takes the SQL that Postgres logged out of log lines (as `docker compose logs` prints them)
 * before they're shown in the run log, which is public on a public repository (spec I6).
 *
 * Why: with the database probe on, the database's log holds the full text of every query the
 * app sent. Values written into the SQL itself, such as
 * `INSERT INTO users (email) VALUES ('alice@example.com')`, are user data, and scrubbing
 * secrets doesn't catch them.
 *
 * - Statement lines (`LOG:  duration: … statement: …`) are dropped; each run of them is
 *   replaced by one line saying how many were left out, so the tail stays readable.
 * - `STATEMENT:` and `QUERY:` lines, and `DETAIL:`/`CONTEXT:` lines that quote values or SQL,
 *   keep their label and lose their text.
 * - A query written over several lines continues on lines that start with a tab: those go
 *   with the line they belong to.
 *
 * Everything else stays: start-up messages, `ERROR:` and `FATAL:` lines, other services' logs.
 */
export function hideStatements(lines: readonly string[]): string[] {
  const kept: string[] = [];
  /** The run of statement lines being dropped: the container prefix they had, and how many. */
  let dropped: { readonly prefix: string; count: number } | undefined;
  const endRun = (): void => {
    if (dropped === undefined) return;
    const what = dropped.count === 1 ? 'statement line' : 'statement lines';
    kept.push(
      `${dropped.prefix}[pairrun left out ${String(dropped.count)} ${what}: SQL can hold user data]`,
    );
    dropped = undefined;
  };
  for (const line of lines) {
    const [, prefix = '', text = ''] = COMPOSE_LOG_LINE.exec(line) ?? [];
    // A line starting with a tab continues a multi-line log entry: in Postgres's log, the rest
    // of a statement. It's always left out: the tail can start in the middle of a statement,
    // and another service's line can come in between, so whether its first line was hidden
    // can't be known for sure.
    if (text.startsWith('\t') || STATEMENT_LINE.test(text)) {
      if (dropped !== undefined && dropped.prefix !== prefix) endRun();
      dropped ??= { prefix, count: 0 };
      dropped.count += 1;
      continue;
    }
    endRun();
    const [, upToLabel = '', label = '', rest = ''] = ERROR_EXTRA.exec(text) ?? [];
    const hidden = QUOTES_DATA[label]?.test(rest) === true;
    kept.push(hidden ? `${prefix}${upToLabel}${HIDDEN}` : line);
  }
  endRun();
  return kept;
}

/** What `docker compose ps --format json` says about one container. */
interface ContainerState {
  /** Such as 'running', 'exited', 'created' or 'restarting'. */
  readonly state: string;
  /** 'healthy', 'unhealthy', 'starting', or '' without a health check. */
  readonly health: string;
  readonly exitCode: number;
}

/**
 * The containers in what `docker compose ps --format json` prints: one JSON object per line
 * (newer Compose) or one JSON list (older Compose). Undefined when it is neither.
 */
function parseContainerStates(output: string): ContainerState[] | undefined {
  try {
    const text = output.trim();
    const values: unknown[] = text.startsWith('[')
      ? (JSON.parse(text) as unknown[])
      : nonEmptyLines(text).map((line): unknown => JSON.parse(line));
    const states = values.map((value) =>
      isRecord(value)
        ? {
            state: typeof value['State'] === 'string' ? value['State'] : '',
            health: typeof value['Health'] === 'string' ? value['Health'] : '',
            exitCode: typeof value['ExitCode'] === 'number' ? value['ExitCode'] : -1,
          }
        : undefined,
    );
    return states.every((state) => state !== undefined) ? states : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a container is ready, ended badly, or may still get ready. */
function containerVerdict(container: ContainerState): 'ready' | 'failed' | 'starting' {
  switch (container.state) {
    case 'exited':
      return container.exitCode === 0 ? 'ready' : 'failed';
    case 'running':
      if (container.health === 'starting') return 'starting';
      return container.health === 'unhealthy' ? 'failed' : 'ready';
    case 'created':
    case 'restarting':
      return 'starting';
    default:
      return 'failed';
  }
}

/** True when docker ran and failed by itself: not stopped by pairrun, and not unable to start. */
function failedOnItsOwn(result: DockerResult): boolean {
  return result.startError === undefined && !result.timedOut && result.exitCode !== null;
}

/** The port number in what `docker compose port` prints ("127.0.0.1:49153"), or undefined. */
function parseHostPort(output: string): number | undefined {
  const text = output.trim();
  const port = Number(text.slice(text.lastIndexOf(':') + 1));
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

/** Explains why `exec` failed: the command's exit code, its time limit, or docker itself. */
function execFailureMessage(command: string, service: string, result: DockerResult): string {
  const shown = `\`${command}\``;
  const where = `in the "${service}" service`;
  const why = failureReason(result);
  if (why.fix !== undefined) {
    return `pairrun couldn't run ${shown} ${where}: ${sentence(why.reason)} ${why.fix}`;
  }
  if (result.timedOut) {
    return `${shown} was still running ${where} after ${seconds(result.timeoutMs)}, so pairrun stopped waiting for it. Check that it ends by itself.`;
  }
  if (result.exitCode !== null) {
    return `${shown} failed ${where} with exit code ${String(result.exitCode)}. Its last lines of output show why.`;
  }
  return `${shown} failed ${where}: ${sentence(why.reason)}`;
}

// ---------------------------------------------------------------------------
// Freezing containers (spec C10) and the Compose version

/**
 * Freezes containers with `docker pause` (spec C10), so the idle side can't use the CPU while the
 * other side is measured. Pausing a paused container is not an error.
 */
export function pauseContainers(ids: readonly string[]): Promise<void> {
  return setPaused(ids, true, process.env);
}

/** Unfreezes containers with `docker unpause`. Unpausing a running container is not an error. */
export function unpauseContainers(ids: readonly string[]): Promise<void> {
  return setPaused(ids, false, process.env);
}

/** `docker compose version --short` (such as "2.40.3"), or undefined when Compose isn't installed. */
export async function composeVersion(): Promise<string | undefined> {
  const result = await runDocker(['compose', 'version', '--short'], {
    env: process.env,
    scrub: unchanged,
    timeoutMs: QUERY_TIMEOUT_MS,
    keepStdout: true,
  });
  const version = result.stdout.trim();
  return succeeded(result) && version !== '' ? version : undefined;
}

/** Pauses or unpauses containers; a container that's already that way is fine. */
async function setPaused(
  ids: readonly string[],
  paused: boolean,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (ids.length === 0) return;
  const verb = paused ? 'pause' : 'unpause';
  const result = await runDocker([verb, ...ids], {
    env,
    scrub: unchanged,
    timeoutMs: FREEZE_TIMEOUT_MS,
  });
  if (succeeded(result)) return;
  // docker refuses to pause a paused container (or unpause a running one) and fails the whole
  // call, though it did the others. What matters is that every container ends up as asked.
  const states = await pausedStates(ids, env);
  if (states?.length === ids.length && states.every((state) => state === paused)) return;
  throw failure(
    `pairrun couldn't ${verb} the app's containers`,
    result,
    'Check that the app is still running (docker ps).',
    unchanged,
  );
}

/**
 * The main process id of a running container, as this machine sees it (`docker inspect`), or
 * undefined when docker can't say. Used to find the container's cgroup (D1.7).
 */
export async function containerPid(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number | undefined> {
  const result = await runDocker(
    ['inspect', '--type', 'container', '--format', '{{.State.Pid}}', id],
    { env, scrub: unchanged, timeoutMs: FREEZE_TIMEOUT_MS, keepStdout: true },
  );
  if (!succeeded(result)) return undefined;
  const pid = Number(result.stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * The start command baked into an image on this machine (its CMD, read with `docker image
 * inspect`): what a container of it runs when the Compose file gives no `command`. `[]` when
 * the image has none; undefined when the image isn't on this machine or docker can't say.
 * Only reads; never downloads anything.
 */
export async function imageCommand(
  image: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly string[] | undefined> {
  const result = await runDocker(['image', 'inspect', '--format', '{{json .Config.Cmd}}', image], {
    env,
    scrub: unchanged,
    timeoutMs: QUERY_TIMEOUT_MS,
    keepStdout: true,
  });
  return succeeded(result) ? parseImageCommand(result.stdout) : undefined;
}

/**
 * The environment baked into an image on this machine (its `ENV`, read with `docker image
 * inspect`) as `NAME=value` lines; undefined when the image isn't here or docker can't say.
 * Only reads; never downloads anything.
 */
export async function imageEnvironment(
  image: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly string[] | undefined> {
  const result = await runDocker(['image', 'inspect', '--format', '{{json .Config.Env}}', image], {
    env,
    scrub: unchanged,
    timeoutMs: QUERY_TIMEOUT_MS,
    keepStdout: true,
  });
  // The same shape as a CMD: a JSON list of strings, or null for none.
  return succeeded(result) ? parseImageCommand(result.stdout) : undefined;
}

/**
 * What `{{json .Config.Cmd}}` printed: a JSON list of words, or `null` for an image without
 * a CMD (read as an empty list). Undefined for anything else.
 */
export function parseImageCommand(output: string): readonly string[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const words: unknown[] = value;
  return words.every((word): word is string => typeof word === 'string') ? words : undefined;
}

/** Whether each container is paused (`docker inspect`), or undefined when docker can't say. */
async function pausedStates(
  ids: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean[] | undefined> {
  const result = await runDocker(
    ['inspect', '--type', 'container', '--format', '{{.State.Paused}}', ...ids],
    { env, scrub: unchanged, timeoutMs: FREEZE_TIMEOUT_MS, keepStdout: true },
  );
  if (!succeeded(result)) return undefined;
  return nonEmptyLines(result.stdout).map((line) => line === 'true');
}

// ---------------------------------------------------------------------------
// Running docker

/** Where and how runDocker runs one docker command. */
interface DockerOptions {
  /** The folder to run in; pairrun's own when undefined. */
  readonly cwd?: string | undefined;
  /** The caller's environment; runDocker adds the settings for plain output. */
  readonly env: NodeJS.ProcessEnv;
  readonly scrub: (line: string) => string;
  /** Stop docker, and everything it started, after this long. No limit when undefined. */
  readonly timeoutMs: number | undefined;
  /** Keep stdout, for commands whose output pairrun reads (other commands can print a lot). */
  readonly keepStdout?: boolean;
  /** Called with each line of output (stdout and stderr), already scrubbed. */
  readonly onLine?: ((line: string) => void) | undefined;
  /** Aborted: stop docker, and everything it started, at once (Ctrl-C). */
  readonly signal?: AbortSignal | undefined;
}

/** What one docker command did. */
interface DockerResult {
  /** docker's exit code; null when it didn't start or a signal stopped it. */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Why docker couldn't start at all, such as not being installed. */
  readonly startError: Error | undefined;
  /** True when pairrun stopped it for running past `timeoutMs`. */
  readonly timedOut: boolean;
  readonly timeoutMs: number | undefined;
  readonly cwd: string | undefined;
  /** What it printed on stdout, untouched; '' unless `keepStdout` was set. */
  readonly stdout: string;
  /** The last TAIL_LINES lines of stdout and stderr together, scrubbed. */
  readonly tail: readonly string[];
}

type DockerChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * Runs `docker <args>` without a shell and resolves once it has ended. Never rejects: failures
 * are in the result, for the caller to explain.
 */
function runDocker(args: readonly string[], options: DockerOptions): Promise<DockerResult> {
  const child = spawn('docker', args, {
    cwd: options.cwd,
    env: dockerEnvironment(options.env),
    // `docker compose` runs Compose as a second program. In a process group of their own, a time
    // limit stops both, and Ctrl-C in the terminal reaches pairrun only, which then cleans up.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tail = new LineTail();
  const takeLine = (line: string): void => {
    const clean = options.scrub(line);
    tail.add(clean);
    options.onLine?.(clean);
  };
  const stdoutLines = new LineSplitter(takeLine);
  const stderrLines = new LineSplitter(takeLine);
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => {
    if (options.keepStdout === true) stdout += text;
    stdoutLines.push(text);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    stderrLines.push(text);
  });

  // Set by the timer below. An object property, because TypeScript would assume a plain `let`
  // stays false.
  const limit = { reached: false };
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          limit.reached = true;
          stopGroup(child);
        }, options.timeoutMs);
  // Ctrl-C: stopped at once, like a time limit, but not reported as one.
  const onAbort = (): void => {
    stopGroup(child);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted === true) onAbort();

  return new Promise((resolve) => {
    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      startError: Error | undefined,
    ): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        signal,
        startError,
        timedOut: limit.reached,
        timeoutMs: options.timeoutMs,
        cwd: options.cwd,
        stdout,
        tail: tail.lines(),
      });
    };
    // `on`, not `once`: an 'error' event with no listener would crash pairrun.
    child.on('error', (error) => {
      // Only a failure to start ends the command here; once docker has started, 'close' comes.
      if (child.pid === undefined) finish(null, null, error);
    });
    child.once('close', (code, signal) => {
      // A last line without a newline ends only when the output does.
      stdoutLines.flush();
      stderrLines.flush();
      finish(code, signal, undefined);
    });
  });
}

/** The environment docker runs with: the caller's, plus plain output (no colours, progress bars or tips). */
function dockerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, COMPOSE_ANSI: 'never', COMPOSE_PROGRESS: 'plain', DOCKER_CLI_HINTS: 'false' };
}

/** Stops docker and everything in its process group, and stops reading its output. */
function stopGroup(child: DockerChild): void {
  if (child.pid !== undefined) {
    try {
      // A negative PID means "the whole group".
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group has already ended.
    }
  }
  // Something docker started could hold the output open; stop waiting for it.
  child.stdout.destroy();
  child.stderr.destroy();
}

/** True when docker ran to the end and succeeded. */
function succeeded(result: DockerResult): boolean {
  return result.exitCode === 0 && !result.timedOut;
}

/** Why a docker command failed, in a phrase, and what to do when the cause is clear. */
interface FailureReason {
  /** Compose's own error line when it printed one. */
  readonly reason: string;
  /** Set when the cause is the machine (no Docker, no Compose), not the command. */
  readonly fix?: string;
}

function failureReason(result: DockerResult): FailureReason {
  if (result.startError !== undefined) return startFailure(result.startError, result.cwd);
  if (result.tail.some((line) => COMPOSE_MISSING.test(line))) {
    return {
      reason: "the Docker Compose plugin isn't installed",
      fix: 'Install Docker Compose 2.17 or newer, then try again.',
    };
  }
  if (result.timedOut) {
    return {
      reason: `it was still running after ${seconds(result.timeoutMs)}, so pairrun stopped it`,
    };
  }
  if (result.signal !== null) return { reason: `it was stopped by ${result.signal}` };
  return { reason: lastLine(result.tail) ?? `exit code ${String(result.exitCode)}` };
}

/** Why docker couldn't start. */
function startFailure(error: Error, cwd: string | undefined): FailureReason {
  if (hasErrorCode(error, 'ENOENT')) {
    // Node reports a missing folder to run in the same way as a missing program.
    return cwd !== undefined && !existsSync(cwd)
      ? { reason: `the folder ${cwd} doesn't exist`, fix: 'Check the path.' }
      : {
          reason: "Docker isn't installed, or isn't on the PATH",
          fix: 'Install Docker with the Compose plugin, then try again.',
        };
  }
  return { reason: `docker couldn't start (${error.message})` };
}

/**
 * A ComposeError that says what pairrun was doing, why it failed, and what to do: the fix for a
 * machine problem when there is one, else the caller's hint.
 */
function failure(
  what: string,
  result: DockerResult,
  hint: string,
  scrub: (line: string) => string,
  tail: readonly string[] = result.tail,
): ComposeError {
  const why = failureReason(result);
  return new ComposeError(`${what}: ${sentence(why.reason)} ${why.fix ?? hint}`, tail, {
    scrub,
    cause: result.startError,
  });
}

/** True when `error` is a Node system error with this code, such as ENOENT. */
function hasErrorCode(error: Error, code: string): boolean {
  return 'code' in error && error.code === code;
}

// ---------------------------------------------------------------------------
// Output: lines and the last few of them

/**
 * Turns chunks of text into lines. Handles `\r\n`, a last line with no newline, and very long
 * lines (only their start is kept).
 */
class LineSplitter {
  readonly #onLine: (line: string) => void;
  /** The line being read, until its newline arrives. */
  #partial = '';
  /** True when the line being read was too long: the rest of it is dropped. */
  #cut = false;

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  push(text: string): void {
    const pieces = text.split('\n');
    // Every piece but the last ended with a newline.
    const last = pieces.pop() ?? '';
    for (const piece of pieces) {
      this.#append(piece);
      this.#endLine();
    }
    this.#append(last);
  }

  /** Ends the last line, if the text didn't end with a newline. */
  flush(): void {
    if (this.#partial !== '' || this.#cut) this.#endLine();
  }

  #append(piece: string): void {
    if (this.#cut) return;
    this.#partial += piece;
    if (this.#partial.length > MAX_LINE_LENGTH) {
      this.#partial = this.#partial.slice(0, MAX_LINE_LENGTH);
      this.#cut = true;
    }
  }

  #endLine(): void {
    let line = this.#partial.endsWith('\r') ? this.#partial.slice(0, -1) : this.#partial;
    if (this.#cut) line += ' [line cut short]';
    this.#partial = '';
    this.#cut = false;
    this.#onLine(line);
  }
}

/** Keeps the last TAIL_LINES lines. */
class LineTail {
  readonly #lines: string[] = [];

  add(line: string): void {
    this.#lines.push(line);
    if (this.#lines.length > TAIL_LINES) this.#lines.shift();
  }

  lines(): readonly string[] {
    return [...this.#lines];
  }
}

// ---------------------------------------------------------------------------
// Small helpers

/** The default scrub: keeps a line as it is. */
function unchanged(line: string): string {
  return line;
}

/** The lines of `text`, without `\r` and without the empty line after a final newline. */
function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line !== '');
}

/** The lines of `text`, trimmed, without empty ones: for IDs and other one-word answers. */
function nonEmptyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** The last line that isn't empty, trimmed. */
function lastLine(lines: readonly string[]): string | undefined {
  return lines.findLast((line) => line.trim() !== '')?.trim();
}

/** `text` as a sentence: with a full stop, unless it already ends like one. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function seconds(ms: number | undefined): string {
  return `${String((ms ?? 0) / 1000)} s`;
}

/** A plain object (not null, not an array). */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A copy of `definitions` without `keys`; undefined stays undefined. */
function omitKeys(
  definitions: Definitions | undefined,
  keys: readonly string[],
): Definitions | undefined {
  return definitions === undefined || keys.length === 0 ? definitions : omit(definitions, keys);
}

/** A copy of `object` without `keys`. Only for keys that T allows to be missing. */
function omit<T extends Readonly<Record<string, unknown>>>(object: T, keys: readonly string[]): T {
  // Object.fromEntries loses the type; the copy has T's shape, minus keys T makes optional.
  return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key))) as T;
}

/**
 * The model in Compose's JSON, or undefined when it isn't one. Only the top is checked: the rest
 * comes from Compose and passes through as it is.
 */
function parseModel(json: string): ComposeModel | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || !isRecord(value['services'])) return undefined;
  return value as ComposeModel;
}
