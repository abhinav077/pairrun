/**
 * What `pairrun init` can work out about an app before asking anything (spec
 * A1): its package manager and framework, how to build and start it, its
 * Compose files and database service, a seed script, existing Playwright tests
 * and a Lighthouse CI config. Reads files only; runs nothing.
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';

import { MYSQL_IMAGE } from '@pairrun/runner';
import { parse } from 'yaml';

import { isDirectory, isRecord, listDirs, listFiles, readText } from './files.js';
import { isLaravel, laravelApp } from './laravel.js';
import { nodeDatabase, type NodeDatabase } from './node-database.js';
import { isRails, railsApp } from './rails.js';
import { isSpring, isSpringApp, springApp } from './spring.js';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export type MysqlImage = 'mysql' | 'mariadb';

export interface ComposeInfo {
  /** Relative to the app's folder. */
  readonly file: string;
  /** Services with a `build:`: the app itself. */
  readonly appServices: readonly { readonly name: string; readonly port?: number }[];
  /** Services running a Postgres image. */
  readonly postgres: readonly string[];
  /** Services running MySQL or MariaDB, with the root login and database name pairrun needs. */
  readonly mysql: readonly string[];
  /** Which of the two the file runs, also when pairrun can't use the service. */
  readonly mysqlImage?: MysqlImage;
  /**
   * Services that run a ready-made image of an app (no `build:`), like the project's own
   * published image: a file with one can't serve as the database-only file, since it would
   * start that image too.
   */
  readonly prebuilt: readonly string[];
}

export interface LhciInfo {
  readonly file: string;
  /** Paths on the app, like `/` or `/products`, from `ci.collect.url`. */
  readonly paths: readonly string[];
  readonly startServerCommand?: string;
  /** Set when the file couldn't be read (a .js config, say): what to tell the user. */
  readonly problem?: string;
}

export interface Detection {
  readonly packageManager?: PackageManager;
  /** A name to show, like "Next.js". */
  readonly framework?: string;
  readonly build?: string;
  readonly start?: string;
  /** Where `start` came from, for the summary. */
  readonly startFrom?: string;
  readonly seed?: string;
  /** A command that creates the database's tables, like `npm run db:migrate`. */
  readonly migrate?: string;
  /**
   * The app talks to Postgres (a driver in its dependencies). `urlEnv` is the variable its
   * code reads the address from, like POSTGRES_URL; DATABASE_URL when none is seen.
   */
  readonly postgres?: {
    readonly urlEnv: string;
    /** The app's spans carry the line of each query, so they are counted from those (D6d). */
    readonly fromSpans?: boolean;
  };
  /** The same for an app that talks to MySQL or MariaDB; `image` is the one to start (§13 M39). */
  readonly mysql?: { readonly urlEnv: string; readonly image: MysqlImage };
  /** The app's SQLite files, when it is certain where they are (§13 M39). */
  readonly sqlite?: readonly string[];
  /**
   * The app may talk to a database pairrun didn't start: no variable for its address was found, or
   * it is of another kind. Then nothing that changes a database is written for plain commands.
   */
  readonly foreignDatabase?: boolean;
  /** What was found that could lead to another database, in plain words (Node apps, §13 M36). */
  readonly foreignReason?: string;
  /** A database pairrun can't start that a Node app's packages name, like `MongoDB (mongoose)`. */
  readonly otherDatabase?: string;
  /** The same questions for a Compose file that runs the app (Node apps). */
  readonly inCompose?: NodeDatabase['compose'];
  /**
   * Why no start command is written, when starting the app could already change a database pairrun
   * didn't start (spec §13 M35), or when there are several apps to choose from.
   */
  readonly noStart?: string;
  /** Where there is an app when this folder has nothing to start, in a sentence. */
  readonly below?: string;
  /** Variables that get the same address as the database's `urlEnv`, like DIRECT_URL. */
  readonly sameAddress?: readonly string[];
  /** Variables of the shell that the app must not get (`app.unset`, spec §13 M35). */
  readonly unset?: readonly string[];
  /** The path the whole app is served under, like `/shop`; missing for `/`. */
  readonly basePath?: string;
  /** Variable names in .env.example (or .env.sample) other than the database's address. */
  readonly envExample: readonly string[];
  /** A health route the app has, like `/healthz`: a ready path that needs no data. */
  readonly health?: string;
  /** Every Compose file found, with what it runs. */
  readonly compose: readonly ComposeInfo[];
  readonly playwright?: {
    readonly config: string;
    readonly tests: readonly string[];
    /** `testIdAttribute` from the config, when it isn't Playwright's default (B1b). */
    readonly testIdAttribute?: string;
  };
  readonly lhci?: LhciInfo;
  /** Things worth saying that don't change the answers. */
  readonly notes: readonly string[];
}

interface PackageJson {
  readonly scripts?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly packageManager?: string;
  readonly engines?: Record<string, string>;
}

/** Looks at the app in `dir` (the folder pairrun.yml goes in). */
export function detectProject(dir: string): Detection {
  const notes: string[] = [];
  const json = readJson(join(dir, 'package.json'));
  const allCompose = findCompose(dir);
  // A Laravel, Rails or Spring app's package.json only builds its CSS and scripts (spec §13 M33–M35).
  const whole = isLaravel(dir)
    ? laravelApp(dir, allCompose, json && assetsBuild(dir, json), notes)
    : isRails(dir)
      ? railsApp(dir, allCompose, json && assetsInstall(dir, json), json, notes)
      : // One in a folder below doesn't make a Next.js app in this one a Spring app.
        isSpring(dir) &&
          (isSpringApp(dir) || json === undefined || findFramework(json) === undefined)
        ? springApp(dir, allCompose, json !== undefined, notes)
        : undefined;
  // A Django app often has a package.json too, only to build its CSS or scripts.
  const assetsOnly = json !== undefined && isDjangoWithAssets(dir, json);
  const pkg = assetsOnly || whole !== undefined ? undefined : json;
  if (assetsOnly) {
    notes.push(
      'Django: package.json looks like it only builds CSS or scripts. If your pages need them, add its install and build commands to app.build',
    );
  }
  const packageManager = pkg === undefined ? undefined : findPackageManager(dir, pkg);
  const framework = pkg === undefined ? undefined : findFramework(pkg);
  const commands =
    pkg === undefined || packageManager === undefined
      ? {}
      : nodeCommands(dir, pkg, packageManager, framework, notes);
  const other = whole?.stack ?? (pkg === undefined ? otherStacks(dir, notes) : {});
  const compose = whole?.compose ?? allCompose;
  const playwright = findPlaywright(dir);
  const lhci = findLhci(dir);
  const health = whole === undefined ? (other.health ?? findHealthPath(dir)) : other.health;
  const node = pkg === undefined ? undefined : nodeStack(dir, pkg, commands, notes);
  const postgres = node?.postgres ?? other.postgres;
  const mysql = node?.mysql ?? other.mysql;
  const envExample = (whole?.envExample ?? exampleVariables(dir)).filter(
    (name) => name !== (postgres ?? mysql)?.urlEnv,
  );
  const found = { ...commands, ...other, ...node };
  const below =
    found.start === undefined && found.noStart === undefined ? appBelow(dir) : undefined;
  return {
    ...(packageManager === undefined ? {} : { packageManager }),
    ...(framework === undefined ? {} : { framework: framework.name }),
    ...found,
    ...(below === undefined ? {} : { below }),
    compose,
    ...(playwright === undefined ? {} : { playwright }),
    ...(lhci === undefined ? {} : { lhci }),
    ...(health === undefined ? {} : { health }),
    ...(postgres === undefined ? {} : { postgres }),
    ...(mysql === undefined
      ? {}
      : { mysql: { ...mysql, image: mysqlImage(mysql.image, compose) } }),
    envExample,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Node apps
// ---------------------------------------------------------------------------

function findPackageManager(dir: string, pkg: PackageJson): PackageManager {
  const declared = /^(npm|pnpm|yarn|bun)@/.exec(pkg.packageManager ?? '')?.[1];
  if (declared !== undefined) return declared as PackageManager;
  // The lock file may sit in a workspace root above the app.
  for (let at = dir; ; at = dirname(at)) {
    const locked = LOCKED_BY.filter(([, names]) =>
      names.some((name) => existsSync(join(at, name))),
    );
    const first = locked[0]?.[0];
    if (first !== undefined) {
      if (locked.length === 1) return first;
      // Two lock files, one of them forgotten: the one the project's own CI or image installs from.
      const installs = installsOf(at);
      const used = locked.filter(([, , command]) => command.test(installs));
      return used.length === 1 ? (used[0]?.[0] ?? first) : first;
    }
    if (existsSync(join(at, '.git')) || dirname(at) === at) return 'npm';
  }
}

/** Each package manager's lock files, and how a script calls its install. */
const LOCKED_BY: readonly (readonly [PackageManager, readonly string[], RegExp])[] = [
  ['pnpm', ['pnpm-lock.yaml'], /\bpnpm\s+(i|install)\b/],
  ['yarn', ['yarn.lock'], /\byarn(\s+install\b|\s+--|\s*$)/m],
  ['bun', ['bun.lockb', 'bun.lock'], /\bbun\s+(i|install)\b/],
  ['npm', ['package-lock.json'], /\bnpm\s+(ci|i|install)\b(?!\s+(-g|--global))/],
];

/** The project's workflows and Dockerfiles as one text, without its comments. */
function installsOf(root: string): string {
  const workflows = join(root, '.github/workflows');
  return [
    ...listFiles(workflows)
      .filter((name) => /\.ya?ml$/.test(name) && !name.startsWith('pairrun-'))
      .map((name) => join(workflows, name)),
    ...listFiles(root)
      .filter((name) => name.startsWith('Dockerfile'))
      .map((name) => join(root, name)),
  ]
    .map((path) => readText(path).replace(/^\s*#.*$/gm, ''))
    .join('\n');
}

interface Framework {
  readonly name: string;
  /** How to start the built app on $PORT, when the package has no start script. */
  readonly start?: string;
}

/** The first match wins, so meta-frameworks come before the libraries they're built on. */
const FRAMEWORKS: readonly (readonly [string, Framework])[] = [
  ['next', { name: 'Next.js', start: 'npx next start' }],
  ['nuxt', { name: 'Nuxt', start: 'node .output/server/index.mjs' }],
  ['@remix-run/serve', { name: 'Remix' }],
  ['@react-router/serve', { name: 'React Router' }],
  ['@sveltejs/kit', { name: 'SvelteKit', start: 'node build' }],
  ['astro', { name: 'Astro', start: 'npx astro preview --port $PORT' }],
  ['@angular/core', { name: 'Angular' }],
  ['react-scripts', { name: 'Create React App' }],
  ['vite', { name: 'Vite', start: 'npx vite preview --port $PORT --strictPort' }],
  ['express', { name: 'Express' }],
  ['fastify', { name: 'Fastify' }],
];

function findFramework(pkg: PackageJson): Framework | undefined {
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  return FRAMEWORKS.find(([name]) => name in deps)?.[1];
}

const SEED_SCRIPTS = ['seed', 'db:seed', 'seed:db'];
const MIGRATE_SCRIPTS = ['db:migrate', 'migrate', 'migrate:deploy', 'prisma:migrate'];

/** `npm run build`, `pnpm build` and so on, written so they work on a bare GitHub machine. */
function nodeCommands(
  dir: string,
  pkg: PackageJson,
  pm: PackageManager,
  framework: Framework | undefined,
  notes: string[],
): Pick<Detection, 'build' | 'start' | 'startFrom' | 'seed' | 'migrate'> {
  const scripts = pkg.scripts ?? {};
  const lock = pm === 'pnpm' ? pnpmLockVersion(dir) : undefined;
  const run = runner(pm, pkg, lock);
  const startCommand = pm === 'npm' ? 'npm start' : `${run} start`;
  const install = installCommand(pm, pkg, lock);
  const build = scripts['build'] === undefined ? install : `${install} && ${run} build`;

  let start: string | undefined;
  let startFrom: string | undefined;
  const startScript = scripts['start'];
  if (startScript !== undefined && !isDevServer(startScript)) {
    start = startCommand;
    startFrom = `package.json's start script (${startScript})`;
  } else if (framework?.start !== undefined) {
    start = framework.start;
    startFrom = `${framework.name}'s production server`;
    if (startScript !== undefined) {
      notes.push(
        `package.json's start script (${startScript}) is a dev server, so pairrun.yml starts ${framework.name}'s production server instead`,
      );
    }
  } else if (startScript !== undefined) {
    start = startCommand;
    startFrom = `package.json's start script (${startScript})`;
    notes.push(
      `package.json's start script (${startScript}) looks like a dev server: pairrun would measure a development build. Change app.start to the production server if there is one`,
    );
  }

  const seedScript = SEED_SCRIPTS.find((name) => scripts[name] !== undefined);
  const migrateScript = MIGRATE_SCRIPTS.find((name) => scripts[name] !== undefined);
  const migrate =
    migrateScript !== undefined
      ? `${run} ${migrateScript}`
      : existsSync(join(dir, 'prisma/schema.prisma'))
        ? 'npx prisma migrate deploy'
        : undefined;
  return {
    ...(migrate === undefined ? {} : { migrate }),
    build,
    ...(start === undefined ? {} : { start }),
    ...(startFrom === undefined ? {} : { startFrom }),
    ...(seedScript === undefined ? {} : { seed: `${run} ${seedScript}` }),
  };
}

/**
 * GitHub's machines have npm and yarn but not pnpm or bun, so those run
 * through npx at the version package.json names (or a current one).
 */
function runner(pm: PackageManager, pkg: PackageJson, lock?: string): string {
  if (pm === 'npm') return 'npm run';
  if (pm === 'yarn') return 'yarn';
  return `npx --yes ${pinned(pm, pkg, lock)}${pm === 'bun' ? ' run' : ''}`;
}

function installCommand(pm: PackageManager, pkg: PackageJson, lock?: string): string {
  if (pm === 'npm') return 'npm ci';
  if (pm === 'yarn') return 'yarn install --frozen-lockfile';
  return `npx --yes ${pinned(pm, pkg, lock)} install --frozen-lockfile`;
}

/**
 * Installs a Rails app's npm packages, for its assets:precompile to use (spec §13 M34). That calls
 * the package manager by its name, so one that GitHub's machines don't have is put on PATH.
 */
function assetsInstall(dir: string, pkg: PackageJson): string {
  const pm = findPackageManager(dir, pkg);
  const locked = LOCK_FILES.some((name) => existsSync(join(dir, name)));
  if (pm === 'npm') return locked ? 'npm ci' : 'npm install';
  const frozen = locked ? ' --frozen-lockfile' : '';
  let tool: string;
  let install = `${pm} install${frozen}`;
  if (pm === 'yarn') {
    // The machines' Yarn is version 1. Newer ones have another lock file, and another package name.
    const version = /^yarn@([\d.]+)/.exec(pkg.packageManager ?? '')?.[1];
    const berry = readStart(join(dir, 'yarn.lock')).includes('__metadata:');
    if (version === undefined ? !berry : version.startsWith('1.')) return install;
    tool = `@yarnpkg/cli-dist@${version ?? '4'}`;
    install = `yarn install${locked ? ' --immutable' : ''}`;
  } else {
    tool = pinned(pm, pkg, pm === 'pnpm' ? pnpmLockVersion(dir) : undefined);
  }
  return `npm install --no-save --prefix tmp/pairrun-tools ${tool} && export PATH="$PWD/tmp/pairrun-tools/node_modules/.bin:$PATH" && ${install}`;
}

/** Installs and builds a server app's CSS and scripts (Vite, or Laravel Mix); undefined with no build. */
function assetsBuild(dir: string, pkg: PackageJson): string | undefined {
  const script = ['build', 'production', 'prod'].find((name) => pkg.scripts?.[name] !== undefined);
  if (script === undefined) return undefined;
  const pm = findPackageManager(dir, pkg);
  const lock = pm === 'pnpm' ? pnpmLockVersion(dir) : undefined;
  // `npm ci` and `--frozen-lockfile` stop without a lock file, and Laravel's skeleton has none. One
  // in a folder above may be for other packages; a plain install uses it when it's for this one.
  const install = LOCK_FILES.some((name) => existsSync(join(dir, name)))
    ? installCommand(pm, pkg, lock)
    : installCommand(pm, pkg, lock)
        .replace('npm ci', 'npm install')
        .replace(' --frozen-lockfile', '');
  return `${install} && ${runner(pm, pkg, lock)} ${script}`;
}

const LOCK_FILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

function pinned(pm: 'pnpm' | 'bun', pkg: PackageJson, lockVersion?: string): string {
  const version = new RegExp(`^${pm}@([\\w.-]+)`).exec(pkg.packageManager ?? '')?.[1];
  if (version !== undefined) return `${pm}@${version}`;
  // engines.pnpm: an exact version (umami pins one, and pnpm refuses any other), or ^/~ a major.
  const engine = pkg.engines?.[pm]?.trim() ?? '';
  const exact = /^v?(\d+\.\d+\.\d+)$/.exec(engine)?.[1];
  if (exact !== undefined) return `${pm}@${exact}`;
  const major = /^[\^~]?(\d+)(\.[\dx*]+){0,2}$/.exec(engine)?.[1];
  if (major !== undefined) return `${pm}@${major}`;
  // No pin: the pnpm major that writes this lockfile format, so --frozen-lockfile can read it.
  if (pm === 'pnpm' && lockVersion !== undefined) {
    const major = PNPM_FOR_LOCKFILE[lockVersion.split('.')[0] ?? ''];
    if (major !== undefined) return `pnpm@${major}`;
  }
  return `${pm}@latest`;
}

/** pnpm-lock.yaml's lockfileVersion (major) → a pnpm major that reads and writes it. */
const PNPM_FOR_LOCKFILE: Record<string, string> = { '5': '7', '6': '8', '9': '10' };

/** pnpm-lock.yaml's `lockfileVersion`, from the app's folder or a workspace root above it. */
function pnpmLockVersion(dir: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    const text = readStart(join(at, 'pnpm-lock.yaml'));
    if (text !== '') return /^lockfileVersion:\s*['"]?([\d.]+)/m.exec(text)?.[1];
    if (existsSync(join(at, '.git')) || dirname(at) === at) return undefined;
  }
}

/**
 * Commands that start a development server: pairrun would measure an
 * unoptimised build, with hot reload running. Used by init and doctor (A6).
 */
export function isDevServer(command: string): boolean {
  return DEV_SERVERS.some((pattern) => pattern.test(command));
}

const DEV_SERVERS: readonly RegExp[] = [
  /\bnext\s+dev\b/,
  /\bnuxt\s+dev\b|\bnuxi\s+dev\b/,
  /\bastro\s+dev\b/,
  /\bremix\s+(vite:)?dev\b|\breact-router\s+dev\b/,
  /\bvite(\s+(dev|serve)\b|\s*$|\s+--)/,
  /\bnodemon\b|\bts-node-dev\b|\btsx\s+watch\b|\bnode\s+--watch\b/,
  /\bwebpack(-dev-server|\s+serve)\b/,
  /\breact-scripts\s+start\b/,
  /\bng\s+serve\b/,
  /\bmanage\.py\s+runserver\b/,
  // Its PHP workers leave the process group pairrun measures, pauses and stops.
  /\bartisan\s+(serve|dev)\b|\boctane:start\b.*--watch\b/,
  // `rails server` alone is development mode; with RAILS_ENV or -e it's what they say.
  /^(?!.*(?:\b(?:RAILS|RACK)_ENV=|\s-e|--environment)[ =]?(?![ =]|dev)).*\brails\s+s(?:erver)?\b/s,
  /\b(?:RAILS|RACK)_ENV=dev|\bbin\/dev(?![\w-])/,
  // They compile and reload while they run, and Maven or Gradle stays around the app.
  /\bspring-boot:(run|start)\b|\bbootRun\b|\bbootTestRun\b/,
  /\bflask\s+run\b.*--debug|\bFLASK_DEBUG=1\b/,
];

// ---------------------------------------------------------------------------
// Other stacks: just enough to suggest a start command
// ---------------------------------------------------------------------------

export type OtherStack = Pick<
  Detection,
  | 'framework'
  | 'build'
  | 'start'
  | 'startFrom'
  | 'migrate'
  | 'seed'
  | 'postgres'
  | 'mysql'
  | 'sqlite'
  | 'foreignDatabase'
  | 'noStart'
  | 'unset'
  | 'basePath'
  | 'health'
>;

function otherStacks(dir: string, notes: string[]): OtherStack {
  if (existsSync(join(dir, 'manage.py'))) return djangoApp(dir, notes);
  return {};
}

/** `manage.py` next to a package.json that starts no server of its own. */
function isDjangoWithAssets(dir: string, pkg: PackageJson): boolean {
  if (!existsSync(join(dir, 'manage.py'))) return false;
  const start = pkg.scripts?.['start'];
  const framework = findFramework(pkg)?.name;
  return (
    (framework === undefined || framework === 'Vite') &&
    (start === undefined || isDevServer(start) || /\bwatch\b/.test(start))
  );
}

/** After the name of the framework: what to do about a SQLite file pairrun couldn't find. */
export const UNKNOWN_SQLITE =
  "the app uses SQLite, and pairrun couldn't tell where its file is. Name it in pairrun.yml (app.sqlite, like sqlite: data/app.sqlite3), and pairrun puts it back before every run. Without that, what a flow writes stays for the next run";

const VENV_PYTHON = '.venv/bin/python';

/**
 * A Django app (spec §13 M29). The packages go into `.venv` in the checkout, and everything runs
 * as `.venv/bin/python -m …`: the scripts in `.venv/bin` hold the folder they were made in, which
 * isn't the one a cached build is unpacked to.
 */
function djangoApp(dir: string, notes: string[]): OtherStack {
  const settings = djangoSettings(dir);
  const packages = ['requirements.txt', 'pyproject.toml', 'Pipfile', ...requirementFiles(dir)]
    .map((name) => readText(join(dir, name)))
    .join('\n')
    .toLowerCase();
  const has = (name: RegExp): boolean => name.test(packages);

  const install = pythonInstall(dir);
  if (install === undefined) {
    notes.push(
      "Django: no list of Python packages found (requirements.txt, uv.lock, poetry.lock, Pipfile or a pyproject.toml with dependencies). Set app.build to a command that installs them into .venv, or the app won't start",
    );
  }
  const collect = /^\s*STATIC_ROOT\s*=/m.test(settings);
  const build =
    install === undefined || !collect
      ? install
      : `${install} && ${VENV_PYTHON} manage.py collectstatic --noinput`;

  const wsgi =
    /WSGI_APPLICATION\s*=\s*['"]([\w.]+)\.(\w+)['"]/.exec(settings) ??
    /DJANGO_SETTINGS_MODULE['"]\s*,\s*['"](\w+)\./.exec(readText(join(dir, 'manage.py')));
  const module =
    wsgi === null ? undefined : wsgi[2] === undefined ? `${wsgi[1] ?? ''}.wsgi` : wsgi[1];
  const asgi = /ASGI_APPLICATION\s*=\s*['"]([\w.]+)\.(\w+)['"]/.exec(settings);
  const gunicorn = has(/\bgunicorn\b/) && module !== undefined;
  const object = wsgi?.[2] === undefined || wsgi[2] === 'application' ? '' : `:${wsgi[2]}`;
  const server = gunicorn
    ? {
        start: `${VENV_PYTHON} -m gunicorn ${module}${object} --bind 127.0.0.1:$PORT`,
        from: "gunicorn and the settings' WSGI_APPLICATION",
      }
    : has(/\bgranian\b/) && module !== undefined
      ? {
          start: `${VENV_PYTHON} -m granian --interface wsgi --host 127.0.0.1 --port $PORT ${module}:${wsgi?.[2] ?? 'application'}`,
          from: "granian and the settings' WSGI_APPLICATION",
        }
      : has(/\buvicorn\b/) && asgi !== null
        ? {
            start: `${VENV_PYTHON} -m uvicorn ${asgi[1] ?? ''}:${asgi[2] ?? ''} --host 127.0.0.1 --port $PORT`,
            from: "uvicorn and the settings' ASGI_APPLICATION",
          }
        : undefined;
  if (server === undefined && has(/\buwsgi\b/)) {
    notes.push(
      "Django: the app's packages have uWSGI, but not which settings it runs with, so app.start is Django's development server, which your users never get. Set app.start to your uWSGI command with --http 127.0.0.1:$PORT, and leave out what two copies can't share (a stats port, a pid file)",
    );
  } else if (server === undefined) {
    notes.push(
      "Django's runserver is a development server: pairrun would measure something your users never get. Add gunicorn to the app's packages and set app.start to it",
    );
  }
  notes.push(
    'Django: ALLOWED_HOSTS needs localhost and 127.0.0.1; a SECRET_KEY read from the environment goes under app.secrets',
  );
  const postgres = has(/\bpsycopg/);
  const mysql = !postgres && has(/\b(mysqlclient|pymysql)\b/);
  const fromSpans = mysql || (!postgres && /sqlite/i.test(settings));
  if (!has(/\bopentelemetry/)) {
    notes.push(
      fromSpans
        ? "Django: to have pairrun count the queries and name the line behind each one, copy the guide's tracing.py into the app (guide/django.md)"
        : "Django: pairrun counts the queries without any setup. To name the line behind each one, copy the guide's tracing.py into the app (guide/django.md)",
    );
  } else if (!fromSpans) {
    notes.push(
      "Django: the app has OpenTelemetry already. If its query spans carry the app's own lines (guide/django.md), set app.database.queries: false to have the queries counted from them",
    );
  }
  const urlEnv = djangoDatabaseVariable(settings, mysql);
  if ((postgres || mysql) && urlEnv === undefined) {
    notes.push(
      "Django: the settings don't seem to read one database address. pairrun gives the app its database as DATABASE_URL: read that in the settings when it's set (dj-database-url does it in one line), or the app would use another database",
    );
  }

  // SQLite's file is in pairrun's own copy of the app; the others may be anywhere.
  const foreign =
    postgres || mysql
      ? urlEnv === undefined
      : has(/\b(mysql-connector|oracledb|cx[-_]oracle|mssql-django)\b/) ||
        /backends\.(postgresql|mysql|oracle)\b/.test(settings);
  const sqlite = !postgres && !mysql && !foreign && /sqlite/i.test(settings);
  const file = sqlite ? djangoSqliteFile(dir) : undefined;
  if (sqlite && file === undefined) notes.push(`Django: ${UNKNOWN_SQLITE}`);

  const command = seedCommand(dir);
  const urls = djangoUrls(dir, settings);
  const health = HEALTH_PATHS.find((path) =>
    new RegExp(`path\\(\\s*r?['"]\\^?${path.slice(1)}/?\\$?['"]`).test(urls),
  );
  const slash = health !== undefined && urls.includes(`${health.slice(1)}/`) ? '/' : '';
  return {
    framework: 'Django',
    ...(build === undefined ? {} : { build }),
    start: server?.start ?? `${VENV_PYTHON} manage.py runserver --noreload 127.0.0.1:$PORT`,
    startFrom: server?.from ?? 'manage.py',
    migrate: `${VENV_PYTHON} manage.py migrate --noinput`,
    ...(command === undefined ? {} : { seed: `${VENV_PYTHON} manage.py ${command}` }),
    ...(postgres ? { postgres: { urlEnv: urlEnv ?? 'DATABASE_URL' } } : {}),
    ...(mysql ? { mysql: { urlEnv: urlEnv ?? 'DATABASE_URL', image: 'mysql' } } : {}),
    ...(file === undefined ? {} : { sqlite: [file] }),
    // An address in the shell would win over the file.
    ...(file === undefined || urlEnv === undefined ? {} : { unset: [urlEnv] }),
    ...(foreign ? { foreignDatabase: true } : {}),
    ...(health === undefined ? {} : { health: `${health}${slash}` }),
  };
}

/** Installs the app's packages into `.venv`, with what a bare GitHub machine has (Python, pipx). */
function pythonInstall(dir: string): string | undefined {
  const has = (name: string): boolean => existsSync(join(dir, name));
  if (has('uv.lock')) return 'pipx run uv sync --frozen --no-dev';
  if (has('poetry.lock')) {
    return 'POETRY_VIRTUALENVS_IN_PROJECT=true pipx run poetry install --only main --no-root';
  }
  const pip = `python3 -m venv .venv && ${VENV_PYTHON} -m pip install`;
  const requirements = has('requirements.txt') ? 'requirements.txt' : requirementFiles(dir)[0];
  if (requirements !== undefined) return `${pip} -r ${requirements}`;
  if (has('Pipfile')) {
    const how = has('Pipfile.lock') ? '--deploy' : '--skip-lock';
    return `PIPENV_VENV_IN_PROJECT=1 pipx run pipenv install ${how}`;
  }
  // Not `pip install .`: an app with several folders isn't a package pip can build.
  const project = readText(join(dir, 'pyproject.toml'));
  if (/^\s*\[project\]/m.test(project) && /^\s*dependencies\s*=/m.test(project)) {
    return 'pipx run uv sync --no-dev --no-install-project';
  }
  return /^\s*\[tool\.poetry\.dependencies\]/m.test(project)
    ? 'POETRY_VIRTUALENVS_IN_PROJECT=true pipx run poetry install --only main --no-root'
    : undefined;
}

/** `requirements/production.txt` and the like, the production ones first. */
function requirementFiles(dir: string): string[] {
  const names = ['production', 'prod', 'base', 'common', 'local', 'development', 'dev'];
  return names
    .map((name) => `requirements/${name}.txt`)
    .filter((path) => existsSync(join(dir, path)));
}

/** The app's settings as one text: `settings.py`, or a settings folder's files. */
function djangoSettings(dir: string): string {
  return findPythonFiles(dir)
    .filter((path) => /(^|[\\/])settings(\.py$|[\\/])/.test(relative(dir, path)))
    .map(readText)
    .join('\n');
}

function findPythonFiles(dir: string): string[] {
  return sourceFiles(dir).filter((path) => path.endsWith('.py'));
}

/**
 * The routes served from the site's top: the root `urls.py` and those it includes without a
 * prefix. A health route anywhere else has a prefix this can't tell. With no ROOT_URLCONF to go
 * by, all of them.
 */
function djangoUrls(dir: string, settings: string): string {
  const files = findPythonFiles(dir);
  const read = (module: string): string => {
    const path = `${module.replaceAll('.', '/')}.py`;
    const found = files.find((file) => `/${relative(dir, file)}`.endsWith(`/${path}`));
    return found === undefined ? '' : readText(found);
  };
  const root = /ROOT_URLCONF\s*=\s*['"]([\w.]+)['"]/.exec(settings)?.[1];
  if (root === undefined) {
    return files
      .filter((path) => path.endsWith('urls.py'))
      .map(readText)
      .join('\n');
  }
  const top = read(root);
  const included = top.matchAll(
    /path\(\s*r?(?:''|""|'\^'|"\^")\s*,\s*include\(\s*\(?\s*['"]([\w.]+)['"]/g,
  );
  return [top, ...[...included].map((match) => read(match[1] ?? ''))].join('\n');
}

/**
 * The one SQLite file the settings name in the app's folder: `BASE_DIR / 'db.sqlite3'`, with a
 * BASE_DIR that is surely that folder.
 */
function djangoSqliteFile(dir: string): string | undefined {
  const files = findPythonFiles(dir)
    .filter((path) => /(^|[\\/])settings(\.py$|[\\/])/.test(relative(dir, path)))
    .map((path) => ({ path, text: readText(path).replace(/^\s*#.*$/gm, '') }));
  const names = files.flatMap(({ text }) =>
    [
      ...text.matchAll(
        /\bBASE_DIR\s*(?:\/|,)\s*(['"])([\w-][\w.-]*(?:\/[\w-][\w.-]*)*\.(?:sqlite3?|db3?))\1/g,
      ),
    ].map((match) => match[2] ?? ''),
  );
  const bases = files.flatMap(({ path, text }) => {
    const [, value] = /^BASE_DIR\s*=\s*(.+(?:\n[ \t]+\S.*)*)/m.exec(text) ?? [];
    if (value === undefined) return [];
    if (!value.includes('__file__') || /['"]/.test(value)) return [undefined];
    const up = value.match(/\.parent\b(?!s)|\bdirname\(/g)?.length ?? 0;
    let base = path;
    for (let at = 0; at < up; at++) base = dirname(base);
    return [relative(dir, base)];
  });
  const [name, second] = [...new Set(names)];
  return second === undefined && bases.length > 0 && bases.every((base) => base === '')
    ? name
    : undefined;
}

/** The variable the settings read the database's address from, if they read one. */
function djangoDatabaseVariable(settings: string, mysql: boolean): string | undefined {
  const name = `['"]([A-Z_]*(?:DATABASE|${mysql ? 'MYSQL' : 'POSTGRES|PG'}|DB)[A-Z_]*URL)['"]`;
  const named = (new RegExp(`environ(?:\\.get\\(|\\[)\\s*${name}`).exec(settings) ??
    new RegExp(`\\b(?:env|config|getenv|db|db_url)\\(\\s*(?:env\\s*=\\s*)?${name}`).exec(
      settings,
    ))?.[1];
  // dj-database-url and django-environ read DATABASE_URL when nothing else is named.
  return (
    named ?? (/\bdj_database_url\b|\bdb(?:_url)?\(/.test(settings) ? 'DATABASE_URL' : undefined)
  );
}

/** A management command that makes data, like `<app>/management/commands/seed.py`. */
function seedCommand(dir: string): string | undefined {
  // Apps are often one folder down (`apps/shop/`).
  const folders = listDirs(dir).filter((name) => !['node_modules', 'venv'].includes(name));
  return folders
    .flatMap((app) => [app, ...listDirs(join(dir, app)).map((inner) => join(app, inner))])
    .flatMap((app) => listFiles(join(dir, app, 'management/commands')))
    .map((name) => /^(seed\w*|populate\w*|create_demo\w*|load_demo\w*)\.py$/.exec(name)?.[1])
    .filter((name): name is string => name !== undefined)
    .toSorted()[0];
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

/** Images of services an app talks to, rather than the app itself. */
export const POSTGRES_IMAGE = /(^|\/)postgres(:|$)|postgis|pgvector|timescaledb/;
export const BACKING_SERVICE =
  /\b(redis|valkey|memcached|rabbitmq|kafka|zookeeper|mongo|mysql|mariadb|elasticsearch|opensearch|minio|mailhog|mailpit|clickhouse|nats|localstack|adminer|pgadmin)\b/;

/** MariaDB when the project's own Compose file runs that, whatever the app's driver is called. */
function mysqlImage(image: MysqlImage, compose: readonly ComposeInfo[]): MysqlImage {
  return compose.find((file) => file.mysqlImage !== undefined)?.mysqlImage ?? image;
}

/**
 * Whether pairrun can log in to a MySQL service as root and knows the app's database. A value
 * that only a shell or a .env file has (`${DB_PASSWORD}`) isn't there on GitHub's machines.
 */
function isUsableMysql(service: ComposeService): boolean {
  const written = service.environment;
  const pairs = Array.isArray(written)
    ? written.map((line) => /^([^=]*)=?([\s\S]*)$/.exec(String(line))?.slice(1) ?? [])
    : isRecord(written)
      ? Object.entries(written).map(([name, value]) => [
          name,
          typeof value === 'string' || typeof value === 'number' ? String(value) : '',
        ])
      : [];
  const names = pairs
    .filter(([, value = '']) => value !== '' && !/\$(?!\{\w+:?-[^}])/.test(value))
    .map(([name = '']) => name.replace(/^(MYSQL|MARIADB)_/, ''));
  return (
    names.includes('DATABASE') &&
    ['ROOT_PASSWORD', 'ALLOW_EMPTY_PASSWORD', 'ALLOW_EMPTY_ROOT_PASSWORD'].some((name) =>
      names.includes(name),
    )
  );
}

const COMPOSE_NAME = /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/;

function findCompose(dir: string): ComposeInfo[] {
  return listFiles(dir)
    .filter((name) => COMPOSE_NAME.test(name))
    .toSorted()
    .map((name) => readCompose(dir, name))
    .filter((info): info is ComposeInfo => info !== undefined);
}

export interface ComposeService {
  readonly build?: unknown;
  readonly image?: unknown;
  readonly ports?: unknown;
  readonly expose?: unknown;
  readonly environment?: unknown;
}

function readCompose(dir: string, file: string): ComposeInfo | undefined {
  const services = composeServices(join(dir, file));
  if (services === undefined) return undefined;
  const appServices: { name: string; port?: number }[] = [];
  const postgres: string[] = [];
  const mysql: string[] = [];
  const prebuilt: string[] = [];
  let mysqlImage: MysqlImage | undefined;
  for (const [name, service] of services) {
    const image = typeof service.image === 'string' ? service.image : '';
    if (POSTGRES_IMAGE.test(image)) {
      postgres.push(name);
    } else if (service.build !== undefined) {
      const port = containerPort(service);
      appServices.push(port === undefined ? { name } : { name, port });
    } else if (MYSQL_IMAGE.test(image)) {
      mysqlImage ??= image.includes('mariadb') ? 'mariadb' : 'mysql';
      if (isUsableMysql(service)) mysql.push(name);
    } else if (!BACKING_SERVICE.test(image)) {
      prebuilt.push(name);
    }
  }
  return {
    file,
    appServices,
    postgres,
    mysql,
    ...(mysqlImage === undefined ? {} : { mysqlImage }),
    prebuilt,
  };
}

/**
 * A Compose file's services, with those of the files it `include`s. With `merge`, `<<: *shared` is
 * filled in, as Docker Compose does.
 */
export function composeServices(
  path: string,
  merge = false,
  depth = 0,
): Map<string, ComposeService> | undefined {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, 'utf8'), { merge });
  } catch {
    return undefined;
  }
  if (!isRecord(doc)) return undefined;
  const services = new Map<string, ComposeService>();
  const includes = Array.isArray(doc['include']) ? doc['include'] : [];
  for (const entry of includes) {
    const target = typeof entry === 'string' ? entry : isRecord(entry) ? entry['path'] : undefined;
    if (typeof target !== 'string' || depth > 3) continue;
    for (const [name, service] of composeServices(join(dirname(path), target), merge, depth + 1) ??
      []) {
      services.set(name, service);
    }
  }
  if (isRecord(doc['services'])) {
    for (const [name, service] of Object.entries(doc['services'])) {
      if (isRecord(service)) services.set(name, service);
    }
  }
  return services;
}

/** The port inside the container: `"3000:3000"`, `127.0.0.1:8080:80`, `{ target: 80 }` or `expose`. */
function containerPort(service: ComposeService): number | undefined {
  const entries: unknown[] = [
    ...(Array.isArray(service.ports) ? (service.ports as unknown[]) : []),
    ...(Array.isArray(service.expose) ? (service.expose as unknown[]) : []),
  ];
  for (const entry of entries) {
    const text =
      typeof entry === 'number' || typeof entry === 'string'
        ? String(entry)
        : isRecord(entry) && typeof entry['target'] === 'number'
          ? String(entry['target'])
          : '';
    const port = Number(/(\d+)(\/\w+)?$/.exec(text)?.[1]);
    if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Postgres and the app's variables
// ---------------------------------------------------------------------------

/** Whose database a Node app would use, with the commands `init` would write (spec §13 M36). */
function nodeStack(
  dir: string,
  pkg: PackageJson,
  commands: Pick<Detection, 'migrate' | 'seed'>,
  notes: string[],
): Pick<
  Detection,
  | 'postgres'
  | 'mysql'
  | 'sqlite'
  | 'foreignDatabase'
  | 'foreignReason'
  | 'otherDatabase'
  | 'inCompose'
  | 'noStart'
  | 'unset'
  | 'sameAddress'
> {
  const script = (names: readonly string[]): string[] =>
    names.filter((name) => pkg.scripts?.[name] !== undefined).slice(0, 1);
  const migrate = script(MIGRATE_SCRIPTS);
  const found = nodeDatabase(dir, {
    start: ['build', 'start'],
    seed: [
      ...script(SEED_SCRIPTS),
      ...(migrate.length > 0 || commands.migrate === undefined ? migrate : [commands.migrate]),
    ],
  });
  if (found.sqlite === 'unknown') notes.push(UNKNOWN_SQLITE);
  return {
    ...(found.postgres ? { postgres: { urlEnv: found.urlEnv ?? 'DATABASE_URL' } } : {}),
    ...(found.mysql === undefined
      ? {}
      : { mysql: { urlEnv: found.urlEnv ?? 'DATABASE_URL', image: found.mysql } }),
    ...(found.sqlite === undefined || found.sqlite === 'unknown' ? {} : { sqlite: [found.sqlite] }),
    ...(found.foreign === undefined ? {} : { foreignDatabase: true, foreignReason: found.foreign }),
    ...(found.other === undefined ? {} : { otherDatabase: found.other }),
    ...(found.noStart === undefined ? {} : { noStart: found.noStart }),
    ...(found.others.length === 0 || found.foreign !== undefined
      ? {}
      : { sameAddress: found.others }),
    ...(found.unset.length === 0 ? {} : { unset: found.unset }),
    inCompose: found.compose,
  };
}

function exampleVariables(dir: string): string[] {
  const text = ['.env.example', '.env.sample', '.env.template']
    .map((name) => readText(join(dir, name)))
    .find((found) => found !== '');
  if (text === undefined) return [];
  return [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map(
    (m) => m[1] ?? '',
  );
}

// ---------------------------------------------------------------------------
// A health route: the best ready path, since pairrun seeds only after the app answers
// ---------------------------------------------------------------------------

export const HEALTH_PATHS = [
  '/healthz',
  '/health',
  '/api/health',
  '/api/healthz',
  '/api/heartbeat',
  '/heartbeat',
  '/livez',
  '/readyz',
];

function findHealthPath(dir: string): string | undefined {
  // Next.js, file-based routes: app/healthz/route.ts, pages/api/health.ts and so on.
  for (const path of HEALTH_PATHS) {
    const name = path.slice(1);
    const candidates = ['app', 'src/app'].flatMap((base) =>
      ['ts', 'js', 'mjs'].map((ext) => join(dir, base, name, `route.${ext}`)),
    );
    if (name.startsWith('api/')) {
      candidates.push(
        ...['pages', 'src/pages'].flatMap((base) =>
          ['ts', 'js'].map((ext) => join(dir, base, `${name}.${ext}`)),
        ),
      );
    }
    if (candidates.some((file) => existsSync(file))) return path;
  }
  // Anything else: a quoted route in the server code, like app.get('/healthz', …).
  const quoted = new RegExp(`['"\`](${HEALTH_PATHS.join('|')})['"\`]`);
  for (const file of sourceFiles(dir)) {
    const found = quoted.exec(readText(file))?.[1];
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The app's own source files to search, a few folders deep, skipping dependencies and builds. */
function sourceFiles(dir: string, depth = 0): string[] {
  if (depth > 3) return [];
  const skip = new Set([
    'node_modules',
    'venv',
    'dist',
    'build',
    '.next',
    'coverage',
    'vendor',
    'public',
    'test',
    'tests',
  ]);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (entry.name.startsWith('.') || skip.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path, depth + 1);
    return /\.(m?[jt]sx?|py|rb|go)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)
      ? [path]
      : [];
  });
}

/** The first KB of a file, for a header line in a file that may be huge (a lockfile). */
function readStart(path: string): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(1024);
      return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Playwright and Lighthouse CI
// ---------------------------------------------------------------------------

function findPlaywright(dir: string): Detection['playwright'] {
  const config = listFiles(dir).find((name) => /^playwright\.config\.(ts|js|mjs|cjs)$/.test(name));
  if (config === undefined) return undefined;
  const text = readFileSync(join(dir, config), 'utf8');
  const testDir = /testDir\s*:\s*['"`]([^'"`]+)['"`]/.exec(text)?.[1] ?? 'tests';
  const tests = findSpecs(join(dir, testDir))
    .map((path) => relative(dir, path).split('\\').join('/'))
    .toSorted();
  const testId = /testIdAttribute\s*:\s*['"`]([^'"`]+)['"`]/.exec(text)?.[1];
  return {
    config,
    tests,
    ...(testId === undefined || testId === 'data-testid' ? {} : { testIdAttribute: testId }),
  };
}

function findSpecs(dir: string, depth = 0): string[] {
  if (depth > 4 || !isDirectory(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findSpecs(path, depth + 1);
    return /\.(spec|test)\.(ts|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

const LHCI_FILES = [
  'lighthouserc.json',
  '.lighthouserc.json',
  'lighthouserc.yml',
  '.lighthouserc.yml',
  'lighthouserc.yaml',
  '.lighthouserc.yaml',
  'lighthouserc.js',
  '.lighthouserc.js',
  'lighthouserc.cjs',
  '.lighthouserc.cjs',
];

function findLhci(dir: string): LhciInfo | undefined {
  const file = LHCI_FILES.find((name) => existsSync(join(dir, name)));
  return file === undefined ? undefined : readLhci(join(dir, file), file);
}

/** Reads a Lighthouse CI config (spec A1 `--from-lhci`): its URLs and its start command. */
export function readLhci(path: string, shown: string = path): LhciInfo {
  if (/\.c?js$/.test(path)) {
    return {
      file: shown,
      paths: [],
      problem: `${shown} is JavaScript, which pairrun doesn't run: copy its URLs into flows by hand, or save it as lighthouserc.json`,
    };
  }
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { file: shown, paths: [], problem: `${shown} couldn't be read: ${message}` };
  }
  const collect = isRecord(doc) && isRecord(doc['ci']) ? doc['ci']['collect'] : undefined;
  if (!isRecord(collect)) {
    return { file: shown, paths: [], problem: `${shown} has no ci.collect section` };
  }
  const urls = Array.isArray(collect['url'])
    ? collect['url']
    : collect['url'] === undefined
      ? []
      : [collect['url']];
  const paths = [...new Set(urls.filter((url) => typeof url === 'string').map(toAppPath))].filter(
    (path): path is string => path !== undefined,
  );
  const start = collect['startServerCommand'];
  // Static sites (staticDistDir) have no server: pairrun would need one.
  const problem =
    typeof collect['staticDistDir'] === 'string'
      ? `${shown} serves a static folder (staticDistDir); pairrun needs a command that serves it on $PORT, like npx serve ${collect['staticDistDir']} -l $PORT`
      : undefined;
  return {
    file: shown,
    paths,
    ...(typeof start === 'string' ? { startServerCommand: start } : {}),
    ...(problem === undefined ? {} : { problem }),
  };
}

/** `http://localhost:3000/products?x=1` → `/products?x=1`; a bare path stays. */
function toAppPath(url: string): string | undefined {
  if (url.startsWith('/')) return url;
  try {
    const parsed = new URL(url);
    return posix.normalize(parsed.pathname) + parsed.search;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------

function readJson(path: string): PackageJson | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PackageJson;
  } catch {
    return undefined;
  }
}

const NOT_APPS = new Set(['node_modules', 'vendor', 'venv', 'docs', 'test', 'tests', 'examples']);

/**
 * Where an app is, for a folder in which pairrun found nothing to start: up to two folders below,
 * of a framework whose apps are easy to tell. A sentence, or undefined.
 */
export function appBelow(dir: string): string | undefined {
  const below = listDirs(dir).filter((name) => !NOT_APPS.has(name));
  const folders = [
    ...below,
    ...below.flatMap((name) => listDirs(join(dir, name)).map((inner) => `${name}/${inner}`)),
  ];
  for (const folder of folders) {
    const at = join(dir, folder);
    const name = existsSync(join(at, 'manage.py'))
      ? 'Django'
      : isLaravel(at)
        ? 'Laravel'
        : isRails(at)
          ? 'Rails'
          : undefined;
    if (name !== undefined) return `There is a ${name} app in ${folder}/`;
  }
  // Node apps last, a server before pages that are only built: `backend/` before `frontend/`.
  const node = folders.flatMap((folder) => {
    const pkg = readJson(join(dir, folder, 'package.json'));
    const name = pkg?.scripts?.['start'] === undefined ? undefined : findFramework(pkg)?.name;
    return name === undefined ? [] : [{ folder, name }];
  });
  const [first] = node.toSorted((a, b) => Number(isServer(b.name)) - Number(isServer(a.name)));
  if (first === undefined) return undefined;
  const article = /^[AEIOU]/.test(first.name) ? 'an' : 'a';
  return `There is ${article} ${first.name} app in ${first.folder}/`;
}

const isServer = (framework: string): boolean =>
  !['Vite', 'Create React App', 'Angular', 'Astro'].includes(framework);
