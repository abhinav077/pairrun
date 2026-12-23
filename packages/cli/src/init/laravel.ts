/**
 * What `pairrun init` can work out about a Laravel app (spec §13 M33): `artisan` next to a
 * composer.json that requires `laravel/framework`. Reads files only; runs nothing.
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';

import { type ComposeInfo, composeServices, HEALTH_PATHS, type OtherStack } from './detect.js';
import { isRecord, listFiles, readText, readTextUpTo } from './files.js';

/** PHP on GitHub's machines (ubuntu-latest, which is ubuntu-26.04), and on the older ones. */
const GITHUB_PHP: Version = [8, 5];
const OLDER_GITHUB_PHP: Version = [8, 3];
const OLDER_GITHUB_MACHINE = 'ubuntu-24.04';

/** Extensions an app may require that GitHub's machines don't have. */
const NOT_ON_GITHUB =
  /^ext-(swoole|openswoole|opentelemetry|grpc|protobuf|event|ev|uv|oci8|sqlsrv|pdo_sqlsrv|rdkafka|relay|ffmpeg|v8js|blackfire|newrelic|ddtrace)$/;

/**
 * The app's key when its .env has none: 32 characters, as Laravel wants. The same on both sides,
 * because some addresses depend on it (Livewire 4's), and they have to match between base and PR.
 */
const TEST_KEY = 'pairrun-test-key-only-not-secret';

type Version = readonly [number, number];

interface Package {
  readonly name: string;
  readonly require: Readonly<Record<string, string>>;
}

export function isLaravel(dir: string): boolean {
  return (
    existsSync(join(dir, 'artisan')) &&
    'laravel/framework' in dependencies(readObject(join(dir, 'composer.json')), 'require')
  );
}

/**
 * The app's commands, and the Compose files pairrun can use. `assets` builds the CSS and scripts
 * of its package.json: `public/build` isn't committed, and a page with `@vite` fails without it.
 */
export function laravelApp(
  dir: string,
  compose: readonly ComposeInfo[],
  assets: string | undefined,
  notes: string[],
): {
  readonly stack: OtherStack;
  readonly compose: readonly ComposeInfo[];
  readonly envExample: readonly string[];
} {
  const composer = readObject(join(dir, 'composer.json'));
  const required = dependencies(composer, 'require');
  const packages = { ...dependencies(composer, 'require-dev'), ...required };
  const example = ['.env.example', '.env.sample', '.env.template'].find((name) =>
    existsSync(join(dir, name)),
  );
  const env = example === undefined ? new Map<string, string>() : readEnv(join(dir, example));

  const seeder = readText(join(dir, 'database/seeders/DatabaseSeeder.php'));
  const database = findDatabase(dir, env, required, compose);
  const connection = database.setConnection ? 'DB_CONNECTION=pgsql ' : '';
  if (!existsSync(join(dir, 'composer.lock'))) {
    notes.push(
      'Laravel: there is no composer.lock, so base and the PR could install different versions of a package. Commit it',
    );
  }
  // As chooseApp decides: a Compose file with the app and its database, and none with only that.
  const usable = compose.filter((file) => !runsOnlyPartOfTheApp(dir, file));
  const inCompose =
    usable.some((file) => file.appServices.length > 0 && file.postgres.length > 0) &&
    !usable.some((file) => file.appServices.length === 0 && file.postgres.length > 0);
  if (!inCompose) {
    phpNotes(dir, composer, required, seeder !== '', notes);
    serviceNotes(env, notes);
  }
  databaseNotes(database, notes);
  if (seeder !== '' && usesRandomData(dir, seeder)) {
    notes.push(
      "Laravel: the seeder makes random data, so base and the PR would get different rows. Add fake()->seed(1); at the top of DatabaseSeeder's run()",
    );
  }

  // A provider that asks for HTTPS in production breaks every link on http://localhost.
  const https = findPhp(dir, 'app').some((path) =>
    /\bforceScheme\(\s*['"]https|\bforceHttps\(/.test(readText(path)),
  );
  // Laravel reads `.env.production` instead of `.env` when there is one, and the test key is in .env.
  const environment =
    [...(https ? [] : ['production']), 'staging'].find(
      (name) => !existsSync(join(dir, `.env.${name}`)),
    ) ?? 'pairrun';
  if (!https && environment !== 'production' && !inCompose) {
    notes.push(
      `Laravel: the repository has a .env.production, which the app would read instead of the .env that app.build makes, so app.start says APP_ENV=${environment}`,
    );
  }
  if (https && !inCompose) {
    notes.push(
      `Laravel: the app forces HTTPS links, and pairrun opens it on http://localhost, so app.start says APP_ENV=${environment}. If the pages still link to https://, force it only when app()->isProduction()`,
    );
  }
  if (!inCompose) {
    notes.push(
      "Laravel: app.start uses PHP's own small server, as artisan serve does: the same PHP and opcache as in production, but now and then two requests at once wait for each other. If your pages send many at once, run your real server instead (guide/laravel.md)",
    );
  }
  if ('laravel/octane' in required && !inCompose) {
    notes.push(
      'Laravel: the app has Octane. If production runs on it, set app.start to its server, like php artisan octane:start --host=127.0.0.1 --port=$PORT',
    );
  }
  const tracing = tracingProvider(dir);
  if (tracing === 'missing') {
    notes.push(
      Object.keys(packages).some((name) => name.startsWith('open-telemetry/'))
        ? "Laravel: OpenTelemetry's packages don't say which line sent a query. To have pairrun name it, copy the guide's TracingServiceProvider.php into the app (guide/laravel.md)"
        : database.kind !== 'pgsql'
          ? "Laravel: to have pairrun count the queries and name the line behind each one, copy the guide's TracingServiceProvider.php into the app (guide/laravel.md)"
          : "Laravel: pairrun counts Postgres queries without any setup. To name the line behind each one, copy the guide's TracingServiceProvider.php into the app (guide/laravel.md)",
    );
  } else if (tracing === 'unused') {
    notes.push(
      `Laravel: TracingServiceProvider isn't in ${existsSync(join(dir, 'bootstrap/providers.php')) ? 'bootstrap/providers.php' : "config/app.php's providers"}, so it sends nothing. Add it there${database.kind === 'pgsql' ? ', then set app.database.queries: false' : ''} (guide/laravel.md)`,
    );
  }

  // What `artisan serve` runs. Not that command itself: it moves PHP's workers to a process group of
  // their own, where pairrun can't see their CPU time, pause them or be sure to stop them.
  const router = existsSync(join(dir, 'server.php'))
    ? '../server.php'
    : '../vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php';
  const health = healthRoute(dir, env) ?? staticFile(dir);
  return {
    stack: {
      framework: 'Laravel',
      build: [
        // Seeders and factories use Faker, which is a development package.
        `composer install --no-interaction --no-progress${seeder === '' ? ' --no-dev' : ''}`,
        example === undefined ? 'touch .env' : `([ -f .env ] || cp ${example} .env)`,
        `(grep -qE '^APP_KEY="?[^"[:space:]]' .env || (echo; echo APP_KEY=${TEST_KEY}) >> .env)`,
        ...(assets === undefined ? [] : [assets]),
      ].join(' && '),
      start: `cd public && ${connection}APP_ENV=${environment} APP_DEBUG=false XDEBUG_MODE=off PHP_CLI_SERVER_WORKERS=8 php -S 127.0.0.1:$PORT ${router}`,
      startFrom: "PHP's own server, as artisan serve runs it, with 8 workers",
      migrate: `${connection}php artisan migrate --force`,
      ...(seeder === '' ? {} : { seed: `${connection}php artisan db:seed --force` }),
      ...(database.kind === 'pgsql'
        ? {
            postgres: {
              urlEnv: database.urlEnv,
              ...(tracing === 'used' ? { fromSpans: true } : {}),
            },
          }
        : {}),
      ...(ownDatabase(database) ? {} : { foreignDatabase: true }),
      ...(health === undefined ? {} : { health }),
    },
    compose: usable,
    // The build copies the example, so only the names it leaves empty can be missing.
    envExample: example === undefined ? [] : emptyNames(readText(join(dir, example)), env),
  };
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

interface Database {
  /** Laravel's driver name: `pgsql`, `mysql`, `mariadb`, `sqlite`, `sqlsrv`; `unknown` if no file says. */
  readonly kind: string;
  readonly urlEnv: string;
  /** The app's default connection is another one: DB_CONNECTION has to say pgsql. */
  readonly setConnection: boolean;
  /** config/database.php reads no address for its Postgres connection. */
  readonly noUrl: boolean;
  /** The connection is made in a variable (`$pgsql`) that later lines change. */
  readonly changed?: string;
}

function findDatabase(
  dir: string,
  env: ReadonlyMap<string, string>,
  required: Readonly<Record<string, string>>,
  compose: readonly ComposeInfo[],
): Database {
  // Laravel 11 and later work without this file: its own has the same connections, and DB_URL.
  const config = readConfig(dir, 'database');
  const fallback =
    /['"]default['"]\s*=>\s*(?:env\(\s*['"]DB_CONNECTION['"]\s*,\s*)?['"](\w+)['"]/.exec(
      config,
    )?.[1];
  const named = env.get('DB_CONNECTION') ?? fallback ?? 'unknown';
  const block = connectionBlock(config, named);
  const driver = /['"]driver['"]\s*=>\s*['"](\w+)['"]/.exec(block)?.[1] ?? named;
  // The skeleton's .env.example says sqlite, also in apps that run on Postgres.
  const postgresAround =
    compose.some((file) => file.postgres.length > 0) ||
    'ext-pdo_pgsql' in required ||
    'ext-pgsql' in required;
  const kind = (driver === 'sqlite' || driver === 'unknown') && postgresAround ? 'pgsql' : driver;
  const used = kind === driver ? block : connectionBlock(config, 'pgsql');
  const urlEnv = /['"]url['"]\s*=>\s*env\(\s*['"](\w+)['"]/.exec(used)?.[1];
  return {
    kind,
    urlEnv: urlEnv ?? 'DB_URL',
    setConnection: kind !== driver,
    noUrl: config !== '' && urlEnv === undefined,
    ...changedLater(config, kind === driver ? named : 'pgsql'),
  };
}

/** Postgres at the address pairrun gives it, or a SQLite file in pairrun's own copy of the app. */
function ownDatabase(database: Database): boolean {
  return database.kind === 'pgsql'
    ? !database.noUrl && database.changed === undefined
    : database.kind === 'sqlite';
}

/** A settings file without its comments. Some older apps keep them in app/Config (BookStack does). */
function readConfig(dir: string, name: string): string {
  const file = ['config', 'app/Config']
    .map((folder) => join(dir, folder, `${name}.php`))
    .find((path) => existsSync(path));
  return file === undefined ? '' : withoutComments(readText(file));
}

/** One connection's settings in config/database.php: from its name to the bracket that ends it. */
function connectionBlock(config: string, name: string): string {
  const variable = connectionVariable(config, name);
  const start = new RegExp(
    variable === undefined ? `['"]${name}['"]\\s*=>\\s*\\[` : `\\$${variable}\\s*=\\s*\\[`,
  ).exec(config);
  return start === null ? '' : bracketed(config, start.index + start[0].length - 1);
}

/** `'pgsql' => $pgsql`: the variable a connection is made in, further up in the file. */
function connectionVariable(config: string, name: string): string | undefined {
  return new RegExp(`['"]${name}['"]\\s*=>\\s*\\$(\\w+)\\s*[,\\]]`).exec(config)?.[1];
}

/** Lines such as `$pgsql['read'] = [...]` can send some of the queries to another database. */
function changedLater(config: string, name: string): { readonly changed?: string } {
  const variable = connectionVariable(config, name);
  if (variable === undefined) return {};
  const uses = config.match(new RegExp(`\\$${variable}\\b`, 'g')) ?? [];
  // Once where it is made and once in the list of connections; anything else may change it.
  return uses.length > 2 ? { changed: `$${variable}` } : {};
}

function databaseNotes(database: Database, notes: string[]): void {
  if (database.kind === 'pgsql') {
    if (database.noUrl) {
      notes.push(
        "Laravel: the Postgres connection in config/database.php reads no address. Add 'url' => env('DB_URL') to it, or the app would use another database than the one pairrun gives it",
      );
    }
    if (!database.noUrl && database.changed !== undefined) {
      notes.push(
        `Laravel: config/database.php uses the Postgres connection (${database.changed}) again after it is made, so pairrun can't be sure every query goes to the address in ${database.urlEnv}. Check that, then add app.seed`,
      );
    }
    if (database.setConnection) {
      notes.push(
        "Laravel: .env.example doesn't say Postgres, but the app has it next to it, so pairrun.yml sets DB_CONNECTION=pgsql. Take that out if the app runs on another database",
      );
    }
  } else if (database.kind === 'sqlite') {
    notes.push(
      "Laravel: the app uses SQLite. pairrun can't put a SQLite file back between runs, so what a flow writes stays for the next run. It counts SQLite queries only from spans (guide/laravel.md)",
    );
  } else if (database.kind === 'unknown') {
    notes.push(
      "Laravel: pairrun couldn't tell which database the app uses: neither .env.example (DB_CONNECTION) nor config/database.php says. With Postgres, add app.database to pairrun.yml; with MySQL, run the app and its database with Docker Compose (app.compose); SQLite, Laravel's own default, needs nothing (guide/laravel.md)",
    );
  } else {
    notes.push(
      `Laravel: the app uses ${database.kind === 'mysql' ? 'MySQL' : database.kind === 'mariadb' ? 'MariaDB' : database.kind}. pairrun starts and resets only Postgres with plain commands. Run the app and its database with Docker Compose (app.compose) instead, so each side gets its own (guide/laravel.md)`,
    );
  }
}

/** The seeder or a factory asks Faker for data, and nothing fixes its random numbers. */
function usesRandomData(dir: string, seeder: string): boolean {
  const texts = [
    seeder,
    ...findPhp(dir, 'database/seeders').map(readText),
    ...findPhp(dir, 'database/factories').map(readText),
  ];
  return (
    texts.some((text) => /\bfake\(\)|\$?\bfaker\b|::factory\(|\bfactory\(/.test(text)) &&
    !texts.some((text) => /->seed\(\s*\d|\bmt_srand\(\s*\d/.test(text))
  );
}

/** Sessions, cache or queue in Redis or Memcached: pairrun only starts what `services` names. */
function serviceNotes(env: ReadonlyMap<string, string>, notes: string[]): void {
  const names = [
    'SESSION_DRIVER',
    'CACHE_STORE',
    'CACHE_DRIVER',
    'QUEUE_CONNECTION',
    'BROADCAST_CONNECTION',
  ];
  for (const [value, name] of [
    ['redis', 'Redis'],
    ['memcached', 'Memcached'],
  ] as const) {
    const using = names.filter((key) => env.get(key) === value);
    if (using.length > 0) {
      notes.push(
        `Laravel: ${using.join(', ')} in .env.example ${using.length === 1 ? 'says' : 'say'} ${value}. Make sure the Compose file in app.services starts ${name} too, on the port the app uses, or choose another one at the start of app.start and app.seed (like ${using[0] ?? ''}=file)`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// PHP's version and extensions
// ---------------------------------------------------------------------------

function phpNotes(
  dir: string,
  composer: Readonly<Record<string, unknown>>,
  required: Readonly<Record<string, string>>,
  withDev: boolean,
  notes: string[],
): void {
  const lock = readObject(join(dir, 'composer.lock'));
  const packages: Package[] = [
    { name: 'composer.json', require: required },
    ...lockedPackages(lock['packages']),
    ...(withDev ? lockedPackages(lock['packages-dev']) : []),
  ];
  const refusing = (version: Version): Package | undefined =>
    packages.find(({ require }) => !allowsPhp(require['php'], version));
  const refused = refusing(GITHUB_PHP);
  if (refused !== undefined) {
    const asked = `${refused.name} asks for PHP ${refused.require['php'] ?? ''}`;
    notes.push(
      refusing(OLDER_GITHUB_PHP) === undefined
        ? `Laravel: ${asked}, and GitHub's ubuntu-latest has ${GITHUB_PHP.join('.')}. Add runs-on: ${OLDER_GITHUB_MACHINE} (PHP ${OLDER_GITHUB_PHP.join('.')}) under with: in the pairrun workflows that build the app (measure, calibrate, warm, trend)`
        : `Laravel: ${asked}, and GitHub's machines have ${GITHUB_PHP.join('.')} or ${OLDER_GITHUB_PHP.join('.')}. Run the app with Docker Compose (app.compose), whose image can have any PHP (guide/laravel.md)`,
    );
  }
  const missing = [...new Set(packages.flatMap(({ require }) => Object.keys(require)))].filter(
    (name) => NOT_ON_GITHUB.test(name),
  );
  if (missing.length > 0) {
    notes.push(
      `Laravel: GitHub's machines don't have ${missing.map((name) => name.slice(4)).join(', ')}, which the app's packages need. Run the app with Docker Compose (app.compose) instead (guide/laravel.md)`,
    );
  }
  const repositories = composer['repositories'];
  const hosts = (
    Array.isArray(repositories)
      ? (repositories as unknown[])
      : isRecord(repositories)
        ? Object.values(repositories)
        : []
  ).flatMap((entry) =>
    isRecord(entry) && entry['type'] === 'composer' && typeof entry['url'] === 'string'
      ? [URL.parse(entry['url'])?.hostname ?? '']
      : [],
  );
  const paid = hosts.filter((host) => host !== '' && !/(^|\.)packagist\.org$/.test(host));
  if (paid.length > 0) {
    notes.push(
      `Laravel: composer.json takes packages from ${paid.join(', ')}. If that needs a login, put it in a COMPOSER_AUTH secret and add COMPOSER_AUTH to app.secrets`,
    );
  }
}

function lockedPackages(list: unknown): Package[] {
  if (!Array.isArray(list)) return [];
  return (list as unknown[]).flatMap((entry) =>
    isRecord(entry) && typeof entry['name'] === 'string'
      ? [{ name: entry['name'], require: dependencies(entry, 'require') }]
      : [],
  );
}

/** Whether a Composer constraint (`^8.2`, `>=8.1 <8.5`, `8.3.* || 8.4.*`) allows a PHP version. */
export function allowsPhp(constraint: string | undefined, [major, minor]: Version): boolean {
  if (constraint === undefined) return true;
  const range = constraint
    .replace(/([<>=!~^])\s+/g, '$1')
    .replace(/(\S+)\s+-\s+(\S+)/g, '>=$1 <=$2');
  return range.split(/\s*\|\|?\s*/).some((alternative) =>
    alternative
      .split(/[\s,]+/)
      .filter((part) => part !== '')
      .every((part) => {
        const match = /^(\^|~|>=|<=|>|<|!=|==|=)?v?(\d+)(?:\.(\d+|\*|x))?(?:\.(\d+|\*|x))?/.exec(
          part,
        );
        // `*`, or something this doesn't know: Composer will say.
        if (match === null) return true;
        const [, operator = '', first = '0', second, third] = match;
        const anyMinor = second === undefined || !/\d/.test(second);
        const wanted = Number(first) * 1000 + (anyMinor ? 0 : Number(second));
        const have = major * 1000 + minor;
        switch (operator) {
          case '^':
            return major === Number(first) && have >= wanted;
          case '~':
            return third === undefined
              ? major === Number(first) && have >= wanted
              : have === wanted;
          case '>=':
          case '>':
            return have >= wanted;
          case '<=':
            return have <= wanted;
          case '<':
            // `<8.5` leaves 8.5 out; `<8.5.3` lets its first releases in.
            return have < wanted || (have === wanted && Number(third ?? 0) > 0);
          case '!=':
            return true;
          default:
            return anyMinor ? major === Number(first) : have === wanted;
        }
      }),
  );
}

/** The guide's provider, which sends each query with its line, and whether the app loads it. */
function tracingProvider(dir: string): 'used' | 'unused' | 'missing' {
  const file = findPhp(dir, 'app').find((path) => readText(path).includes("'code.stacktrace'"));
  if (file === undefined) return 'missing';
  const loaded = [
    ...['bootstrap/providers.php', 'bootstrap/app.php'].map((path) =>
      withoutComments(readText(join(dir, path))),
    ),
    readConfig(dir, 'app'),
  ].join('\n');
  return loaded.includes(`${basename(file, '.php')}::class`) ? 'used' : 'unused';
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** The health route: the one bootstrap/app.php names, or one written in the route files. */
function healthRoute(dir: string, env: ReadonlyMap<string, string>): string | undefined {
  const bootstrap = withoutComments(readText(join(dir, 'bootstrap/app.php')));
  const named = /\bhealth:\s*['"]\/?([^'"{]+)['"]/.exec(bootstrap)?.[1];
  if (named !== undefined) return `/${named}`;
  const apiPrefix = /\bapiPrefix:\s*['"]\/?([^'"]*)['"]/.exec(bootstrap)?.[1] ?? 'api';
  // Routes in web.php start a session. With sessions in the database (the default since Laravel 11)
  // they fail until the tables are there, and pairrun makes those once the app is ready.
  const driver =
    env.get('SESSION_DRIVER') ??
    /['"]driver['"]\s*=>\s*(?:env\(\s*['"]SESSION_DRIVER['"]\s*,\s*)?['"](\w+)['"]/.exec(
      readConfig(dir, 'session'),
    )?.[1] ??
    'database';
  const paths = [
    ...(driver === 'database' ? [] : routesAtTheTop(readText(join(dir, 'routes/web.php')))),
    ...routesAtTheTop(readText(join(dir, 'routes/api.php'))).map((path) =>
      `/${apiPrefix}${path}`.replace('//', '/'),
    ),
  ];
  return [...HEALTH_PATHS, '/up'].find((path) => paths.includes(path));
}

/** `Route::get('health', …)` → `/health`, for the routes that aren't inside a group with a prefix. */
function routesAtTheTop(source: string): string[] {
  const text = withoutComments(source);
  const groups: (readonly [number, number])[] = [];
  // Route::prefix('admin')->group(…), ->middleware(…)->prefix('admin')->group(…), and the older
  // Route::group(['prefix' => 'admin'], …).
  for (const match of text.matchAll(
    /(?:\bprefix\(\s*['"][^'"]+['"]\s*\)[^;{]*?->group|\bRoute::group)\s*\(/g,
  )) {
    const open = match.index + match[0].length - 1;
    const inside = bracketed(text, open);
    if (match[0].startsWith('Route::group') && !/^\(\s*\[[^\]]*['"]prefix['"]/.test(inside))
      continue;
    groups.push([open, open + inside.length]);
  }
  return [
    ...text.matchAll(
      /\bRoute::(?:[\w]+\([^;]*?\)->)*?(?:get|any|view|match\(\s*\[[^\]]*\]\s*,|redirect)\s*\(?\s*['"]\/?([^'"]*)['"]/g,
    ),
  ]
    .filter(({ index }) => !groups.some(([from, to]) => index > from && index < to))
    .map((match) => `/${match[1] ?? ''}`);
}

/**
 * A file the server answers with on its own. pairrun makes the tables once the app answers, and
 * without a health route every page would ask for tables that aren't there yet.
 */
function staticFile(dir: string): string | undefined {
  return ['robots.txt', 'favicon.ico']
    .filter((name) => existsSync(join(dir, 'public', name)))
    .map((name) => `/${name}`)[0];
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

/**
 * Compose files that can't start the app on their own: Laravel Sail's (its image is built from
 * vendor/, which isn't there yet, and runs a development server), and PHP-FPM behind a web
 * server of its own (FPM doesn't speak HTTP). The app then runs with plain commands.
 */
function runsOnlyPartOfTheApp(dir: string, { file, appServices, prebuilt }: ComposeInfo): boolean {
  if (appServices.length === 0) return false;
  const sail = [...(composeServices(join(dir, file)) ?? [])].some(([name, { build, image }]) => {
    const context = typeof build === 'string' ? build : isRecord(build) ? build['context'] : '';
    return (
      name === 'laravel.test' ||
      (typeof context === 'string' && context.includes('laravel/sail')) ||
      (typeof image === 'string' && image.startsWith('sail-'))
    );
  });
  const port = appServices[0]?.port;
  return sail || prebuilt.length > 0 || port === undefined || port === 9000;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function readObject(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readTextUpTo(path, 10_000_000));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function dependencies(
  from: Readonly<Record<string, unknown>>,
  key: string,
): Record<string, string> {
  const value = from[key];
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** A .env file's values, quotes and comments off; the lines that are commented out don't count. */
function readEnv(path: string): Map<string, string> {
  const found = readText(path).matchAll(
    /^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s#]*))/gm,
  );
  return new Map(
    [...found].flatMap(([, name = '', double, single, bare]) => {
      const value = double ?? single ?? bare ?? '';
      return value === '' ? [] : [[name, value] as const];
    }),
  );
}

/**
 * The variables an example file names without a value. Left out: the key, which the build makes,
 * and what every new Laravel app's file leaves empty for a service this app doesn't use.
 */
function emptyNames(text: string, env: ReadonlyMap<string, string>): string[] {
  const s3 = env.get('FILESYSTEM_DISK') === 's3' || env.get('MAIL_MAILER') === 'ses';
  const pusher = [env.get('BROADCAST_CONNECTION'), env.get('BROADCAST_DRIVER')].includes('pusher');
  return [...text.matchAll(/^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*(?:""|'')?[ \t]*(?:#.*)?$/gm)]
    .map((match) => match[1] ?? '')
    .filter(
      (name) =>
        name !== 'APP_KEY' &&
        (s3 || !name.startsWith('AWS_')) &&
        (pusher || !name.startsWith('PUSHER_')),
    );
}

/** The .php files under a folder, a few folders deep. */
function findPhp(dir: string, folder: string, depth = 0): string[] {
  if (depth > 4) return [];
  return listFiles(join(dir, folder)).flatMap((name) => {
    const path = `${folder}/${name}`;
    if (name.endsWith('.php')) return [join(dir, path)];
    return name.includes('.') ? [] : findPhp(dir, path, depth + 1);
  });
}

/** PHP without its comments. A `//` in a string (an address) stays. */
function withoutComments(php: string): string {
  return php.replace(
    /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|(?:\/\/|#(?!\[))[^\n]*/g,
    (_, text: string | undefined) => text ?? '',
  );
}

/** From an opening bracket to the one that closes it, strings skipped. */
function bracketed(text: string, open: number): string {
  let depth = 0;
  for (const match of text
    .slice(open)
    .matchAll(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[([{]|[)\]}]/g)) {
    if (/^[([{]$/.test(match[0])) depth++;
    else if (/^[)\]}]$/.test(match[0]) && --depth === 0) {
      return text.slice(open, open + match.index + 1);
    }
  }
  return text.slice(open);
}
