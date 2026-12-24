/**
 * What `pairrun init` can work out about a Rails app (spec §13 M34): a Gemfile next to a
 * config/application.rb that makes a `Rails::Application`. Reads files only; runs nothing.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isAlias, isMap, isScalar, isSeq, type Node, parseDocument } from 'yaml';

import {
  type ComposeInfo,
  composeServices,
  HEALTH_PATHS,
  type OtherStack,
  UNKNOWN_SQLITE,
} from './detect.js';
import { isRecord, listFiles, readText, readTextUpTo } from './files.js';

/**
 * The app's secret_key_base. The same on both sides, because signed addresses (Active Storage's)
 * depend on it. SECRET_KEY_BASE_DUMMY would make another one for each side.
 */
const TEST_KEY = 'pairrun-test-key-only-not-secret';

/**
 * A new Rails app asks for HTTPS in production, and pairrun opens it on http://localhost. This
 * file turns that off, and the list of allowed hosts, in pairrun's own copy of the app only. The
 * name makes it the last initializer, after those that fill the list.
 */
/**
 * Turns off what keeps an app from working on http://localhost. Rails sends no session cookie at all
 * over http when it is marked secure, so a login would never work.
 */
const PLAIN_HTTP = `echo 'Rails.application.config.tap { |c| c.force_ssl = c.assume_ssl = false; c.hosts.clear; c.session_options = c.session_options.to_h.merge(:secure => false) }' > config/initializers/zz_pairrun.rb`;

/** Gems whose assets:precompile makes the CSS and scripts. */
const ASSETS = [
  'propshaft',
  'sprockets-rails',
  'vite_rails',
  'vite_ruby',
  'shakapacker',
  'webpacker',
];
/** Those that need the npm packages for it. */
const NEEDS_NODE = [
  'jsbundling-rails',
  'cssbundling-rails',
  'vite_rails',
  'vite_ruby',
  'shakapacker',
  'webpacker',
];

/** Postgres extensions the `postgres` image doesn't have, and an image that does. */
const EXTENSION_IMAGES: Readonly<Record<string, string>> = {
  vector: 'pgvector/pgvector:pg17',
  postgis: 'postgis/postgis:17-3.5',
  timescaledb: 'timescale/timescaledb:latest-pg17',
};

export function isRails(dir: string): boolean {
  return (
    existsSync(join(dir, 'Gemfile')) &&
    /\bRails::Application\b/.test(withoutComments(readText(join(dir, 'config/application.rb'))))
  );
}

/**
 * The app's commands, and the Compose files pairrun can use. `installPackages` installs the npm
 * packages of its package.json, which the assets may need.
 */
export function railsApp(
  dir: string,
  compose: readonly ComposeInfo[],
  installPackages: string | undefined,
  packageJson: { readonly dependencies?: object } | undefined,
  notes: string[],
): {
  readonly stack: OtherStack;
  readonly compose: readonly ComposeInfo[];
  readonly envExample: readonly string[];
} {
  const gems = readGems(dir);
  const has = (...names: readonly string[]): boolean => names.some((name) => gems.names.has(name));
  const settings = readSettings(dir);
  const database = findDatabase(dir, gems.names);
  const version = gems.names.get('rails') ?? gems.names.get('railties');
  const old = version !== undefined && isBefore(version, 7, 1);

  // As chooseApp decides: a Compose file with the app and its database, and none with only that.
  const usable = compose.filter((file) => !isDevelopmentCompose(dir, file));
  const service = database.kind === 'mysql' ? 'mysql' : 'postgres';
  const inCompose =
    usable.some((file) => file.appServices.length > 0 && file[service].length > 0) &&
    !usable.some((file) => file.appServices.length === 0 && file[service].length > 0);

  if (!gems.locked) {
    notes.push(
      'Rails: there is no Gemfile.lock, so base and the PR could install different versions of a gem. Commit it',
    );
  }
  const seeds = ['db/seeds.rb', ...findRuby(dir, 'db/seeds')]
    .map((path) => withoutComments(readText(join(dir, path))))
    .join('\n');
  const fakes = /\bFaker\b|\bFFaker\b|\bFactoryBot\b|\bFabricate\b/.test(seeds);
  if (
    (fakes || /\brand\b|\.sample\b|\.shuffle\b/.test(seeds)) &&
    !/\bsrand\b|Random\.new\(\s*\d/.test(seeds)
  ) {
    notes.push(
      `Rails: db/seeds.rb makes random data, so base and the PR would get different rows. Add srand(1)${fakes ? ' and Faker::Config.random = Random.new(1)' : ''} at its top`,
    );
  }
  const secure =
    /\bforce_ssl\s*=(?!=)|\bassume_ssl\s*=(?!=)|\bconfig\.hosts\b/.test(settings) ||
    /\bsession_store\b[^\n]*(?:,\s*\n[^\n]*)*\bsecure(?::|\s*=>)(?!\s*false\b)/.test(settings);
  if (secure) {
    notes.push(
      inCompose
        ? "Rails: the app asks for HTTPS or for certain host names, and pairrun opens it on http://localhost. Make config.force_ssl, config.assume_ssl, config.hosts and a secure session cookie depend on a variable that your Compose file sets, or the pages won't open (guide/rails.md)"
        : "Rails: the app asks for HTTPS or for certain host names, and pairrun opens it on http://localhost. So app.build writes config/initializers/zz_pairrun.rb, which turns that off, in pairrun's own copy of the app only",
    );
  }
  const tracing = tracingFile(dir);
  const openTelemetry = [...gems.names.keys()].some((name) => name.startsWith('opentelemetry-'));
  databaseNotes(dir, database, inCompose, notes);
  credentialNotes(dir, settings, notes);
  if (!inCompose) {
    gemNotes(dir, has, settings, notes);
  }
  tracingNotes(tracing, openTelemetry, database.kind, notes);

  const health = healthPath(dir, settings);
  if (health === undefined) {
    notes.push(
      'Rails: no page found that works before the tables are there. Add get "up" => "rails/health#show" to config/routes.rb and set app.ready to /up',
    );
  }

  if (health === '/404.html') {
    notes.push(
      'Rails: app.ready is a file from public/, since the app has no health page. It answers 200 as soon as the app has started',
    );
  }

  const rails = existsSync(join(dir, 'bin/rails')) ? 'bin/rails' : 'bundle exec rails';
  const variables = [
    `RAILS_ENV=production SECRET_KEY_BASE=${TEST_KEY}`,
    // Until Rails 7.1 a new app serves its own CSS and scripts only when asked.
    ...(settings.includes('RAILS_SERVE_STATIC_FILES') ? ['RAILS_SERVE_STATIC_FILES=true'] : []),
    ...(settings.includes('RAILS_LOG_TO_STDOUT') ? ['RAILS_LOG_TO_STDOUT=true'] : []),
  ].join(' ');
  // tracing.rb sends the queries already; OpenTelemetry's gems would send each one again.
  const oneTracer = tracing && openTelemetry ? 'OTEL_TRACES_EXPORTER=none ' : '';
  const more = [
    // First, since it's env's own option. Rails would use these addresses instead of the SQLite file.
    ...(database.unset.length > 0
      ? [`env ${database.unset.map((name) => `-u ${name}`).join(' ')}`]
      : []),
    ...database.others,
  ]
    .map((part) => `${part} `)
    .join('');
  const severalDatabases = database.others.length > (database.kind === 'mysql' ? 1 : 0);
  const schema = ['db/schema.rb', 'db/structure.sql'].some((path) => existsSync(join(dir, path)));
  const tables = old
    ? // Before 7.1, db:prepare leaves the seeds out when the database is there already. Without
      // DISABLE_DATABASE_ENVIRONMENT_CHECK: a new database passes Rails' check, a live one doesn't.
      `${rails} ${severalDatabases ? 'db:create ' : ''}${schema ? 'db:schema:load' : 'db:migrate'} db:seed`
    : `${rails} db:prepare`;

  // Without a lock file only the gems the Gemfile names are known, not what those bring along.
  const precompile = has(...ASSETS) || (!gems.locked && existsSync(join(dir, 'app/assets')));
  const packages =
    precompile &&
    (has(...NEEDS_NODE) || Object.keys(packageJson?.dependencies ?? {}).length > 0) &&
    installPackages !== undefined;
  return {
    stack: {
      framework: 'Rails',
      build: [
        ...(database.example === undefined
          ? []
          : [`([ -f config/database.yml ] || cp ${database.example} config/database.yml)`]),
        // Into the checkout, so base and the PR don't share them.
        'bundle config set --local path vendor/bundle',
        // Unless the seeds need them: Faker and factories are mostly development gems.
        ...(fakes ? [] : ["bundle config set --local without 'development test'"]),
        'bundle install',
        ...(secure ? [PLAIN_HTTP] : []),
        ...(packages ? [installPackages] : []),
        ...(precompile ? [`${variables} ${rails} assets:precompile`] : []),
      ].join(' && '),
      start: `${more}${oneTracer}${variables} ${rails} server -b 127.0.0.1 -p $PORT`,
      startFrom: "Rails' own command, in production mode",
      migrate: inCompose ? tables : `${more}${variables} ${tables}`,
      ...(database.kind === 'postgresql'
        ? { postgres: { urlEnv: database.urlEnv, ...(tracing ? { fromSpans: true } : {}) } }
        : {}),
      ...(database.kind === 'mysql' ? { mysql: { urlEnv: database.urlEnv, image: 'mysql' } } : {}),
      ...(database.files.length === 0 ? {} : { sqlite: database.files }),
      ...(database.foreign === undefined ? {} : { foreignDatabase: true }),
      ...(health === undefined ? {} : { health }),
    },
    compose: usable,
    envExample: emptyNames(dir),
  };
}

// ---------------------------------------------------------------------------
// Gems
// ---------------------------------------------------------------------------

/** The app's gems and their versions: Gemfile.lock's, or else those the Gemfile names. */
function readGems(dir: string): {
  readonly names: ReadonlyMap<string, string>;
  readonly locked: boolean;
} {
  const lock = readTextUpTo(join(dir, 'Gemfile.lock'), 5_000_000);
  if (lock !== '') {
    const found = lock.matchAll(/^ {4}([\w.-]+) \(([^)]+)\)$/gm);
    return { names: new Map([...found].map(([, name = '', v = '']) => [name, v])), locked: true };
  }
  const found = withoutComments(readText(join(dir, 'Gemfile'))).matchAll(
    /^\s*gem\s*\(?\s*['"]([\w.-]+)['"](?:\s*,\s*['"][^\d'"]*([\d.]+)['"])?/gm,
  );
  return { names: new Map([...found].map(([, name = '', v = '']) => [name, v])), locked: false };
}

function isBefore(version: string, major: number, minor: number): boolean {
  const [first = NaN, second = 0] = version === '' ? [] : version.split('.').map(Number);
  return first < major || (first === major && second < minor);
}

function gemNotes(
  dir: string,
  has: (...names: string[]) => boolean,
  settings: string,
  notes: string[],
): void {
  const engine = /^\s*(jruby|truffleruby)/m.exec(
    readText(join(dir, '.ruby-version')) || readText(join(dir, '.tool-versions')),
  )?.[1];
  if (engine !== undefined) {
    notes.push(
      `Rails: the app runs on ${engine}, which GitHub's machines don't have. Run it with Docker Compose (app.compose) instead (guide/rails.md)`,
    );
  }
  if (!has('puma')) {
    notes.push(
      "Rails: the app's gems have no puma, which bin/rails server uses. If production runs on another server, set app.start to it",
    );
  }
  const using = [
    ...(/\bredis_cache_store\b/.test(settings) ? ['its cache'] : []),
    ...(has('sidekiq', 'resque') ? [has('sidekiq') ? 'Sidekiq' : 'Resque'] : []),
    ...(cableAdapter(dir) === 'redis' ? ['Action Cable'] : []),
  ];
  if (using.length > 0) {
    notes.push(
      `Rails: the app uses Redis (${using.join(', ')}). If your pages need it, make sure the Compose file in app.services starts Redis too, on the port the app uses`,
    );
  }
  if (/\bmem_cache_store\b/.test(settings)) {
    notes.push(
      'Rails: the cache is in Memcached. Make sure the Compose file in app.services starts it too, on the port the app uses',
    );
  }
  if (
    has('ruby-vips') &&
    ['app/models', 'app/helpers', 'app/controllers', 'app/views']
      .flatMap((folder) => findFiles(dir, folder, /\.(rb|erb|haml|slim|jbuilder)$/))
      .some((path) => readText(join(dir, path)).includes('.variant('))
  ) {
    notes.push(
      "Rails: the app makes smaller versions of uploaded pictures with libvips, which GitHub's machines don't have. If your pages show some, put sudo apt-get install --yes libvips42 && at the start of app.build",
    );
  }
  const sources = [
    ...withoutComments(readText(join(dir, 'Gemfile'))).matchAll(
      /^\s*source\s*\(?\s*['"]https:\/\/([\w.-]+)/gm,
    ),
  ].map((match) => match[1] ?? '');
  const paid = [...new Set(sources)].filter((host) => !/(^|\.)rubygems\.org$/.test(host));
  if (paid.length > 0) {
    const names = paid.map(
      (host) => `BUNDLE_${host.toUpperCase().replaceAll('-', '___').replaceAll('.', '__')}`,
    );
    notes.push(
      `Rails: the Gemfile takes gems from ${paid.join(', ')}. If that needs a login, put it in a secret and add its name to app.secrets: ${names.join(', ')}`,
    );
  }
}

/** What Action Cable uses in production, from config/cable.yml. */
function cableAdapter(dir: string): unknown {
  const { production } = parseErbYaml(readText(join(dir, 'config/cable.yml'))).document;
  return isRecord(production) ? production['adapter'] : undefined;
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

type Kind = 'postgresql' | 'mysql' | 'sqlite' | 'other' | 'unknown';

interface Database {
  readonly kind: Kind;
  readonly urlEnv: string;
  /** `CACHE_DATABASE_URL="…"` for each database next to the main one (Solid Cache's, a replica). */
  readonly others: readonly string[];
  /** The app's SQLite files, when it is certain where they are. */
  readonly files: readonly string[];
  /** Variables that would lead Rails away from the app's SQLite file, when a shell has them. */
  readonly unset: readonly string[];
  /** The example to copy when config/database.yml isn't committed. */
  readonly example?: string;
  /** Why the app may use a database that isn't pairrun's; undefined when it can't. */
  readonly foreign?: string;
}

const KINDS: Readonly<Record<string, Kind>> = {
  postgresql: 'postgresql',
  postgres: 'postgresql',
  postgis: 'postgresql',
  mysql2: 'mysql',
  mysql: 'mysql',
  trilogy: 'mysql',
  sqlite3: 'sqlite',
  sqlite: 'sqlite',
  sqlserver: 'other',
  oracle_enhanced: 'other',
  cockroachdb: 'other',
};

function findDatabase(dir: string, gems: ReadonlyMap<string, string>): Database {
  const committed = existsSync(join(dir, 'config/database.yml'));
  const example = committed
    ? undefined
    : [
        ...['example', 'sample', 'dist', 'default', 'template'].flatMap((word) => [
          `config/database.yml.${word}`,
          `config/database.${word}.yml`,
        ]),
      ].find((path) => existsSync(join(dir, path)));
  const text = readText(join(dir, example ?? 'config/database.yml'));
  const { document, code, readable } = parseErbYaml(text);
  const main = production(document);

  const adapters = (value: unknown): Kind[] => {
    const written = typeof value === 'string' ? expand(value, code) : '';
    return [...written.matchAll(/\w+/g)].flatMap(([word]) => KINDS[word] ?? []);
  };
  const kindOf = (config: Readonly<Record<string, unknown>>): Kind => {
    const kinds = new Set([...adapters(config['adapter']), ...adapters(config['url'])]);
    return kinds.size === 1 ? ([...kinds][0] ?? 'unknown') : 'unknown';
  };
  let kind = main === undefined ? 'unknown' : kindOf(main.config);
  if (kind === 'unknown') {
    // The adapter every environment has; or the only driver among the gems.
    const all = new Set(
      [...text.matchAll(/^[^#\n]*\badapter:\s*["']?(\w+)/gm)].map((m) => KINDS[m[1] ?? '']),
    );
    const drivers = new Set(
      (
        [
          ['pg', 'postgresql'],
          ['mysql2', 'mysql'],
          ['trilogy', 'mysql'],
          ['sqlite3', 'sqlite'],
        ] as const
      ).flatMap(([gem, its]) => (gems.has(gem) ? [its] : [])),
    );
    const only = all.size > 0 ? all : drivers;
    kind = only.size === 1 ? ([...only][0] ?? 'unknown') : 'unknown';
  }

  const urlEnv = main === undefined ? 'DATABASE_URL' : addressEnv(main.name, main.config, code);
  // The address's first word picks the adapter. pairrun's says mysql, which older Rails doesn't know.
  const trilogy =
    /\badapter:[^\n]*\btrilogy\b/.test(text) || (gems.has('trilogy') && !gems.has('mysql2'));
  const address = (name: string): string =>
    kind === 'mysql' ? `${trilogy ? 'trilogy' : 'mysql2'}\${${name}#mysql}` : `\${${name}}`;
  const files = new Set<string>();
  const others = new Map<string, string>();
  const found = {
    kind,
    urlEnv: urlEnv ?? 'DATABASE_URL',
    ...(example === undefined ? {} : { example }),
  };
  /** The first thing that lets the app reach a database pairrun didn't start. */
  const foreign = (): string | undefined => {
    if (kind !== 'postgresql' && kind !== 'mysql' && kind !== 'sqlite') {
      return 'pairrun starts only Postgres, MySQL and MariaDB with plain commands';
    }
    if (!readable) return "config/database.yml can't be read without running its Ruby";
    const other = otherConnection(dir, text, found.urlEnv);
    if (other !== undefined) return other;
    if (kind === 'sqlite' && main === undefined) return 'there are no settings for production';
    for (const [name, config] of main?.all ?? []) {
      const its = kindOf(config);
      const isMain = name === main?.name;
      // A file in the checkout, which is pairrun's own copy of the app.
      const file = its === 'sqlite' ? ownFile(config, code) : undefined;
      if (file !== undefined) {
        // Rails makes no file for one it has no tables for.
        if (config['database_tasks'] !== false) files.add(file);
        continue;
      }
      if (
        kind === 'sqlite' ||
        (its !== kind && (its !== 'unknown' || config['adapter'] !== undefined) && !isMain)
      ) {
        return `the database "${name}" isn't ${kind === 'mysql' ? 'MySQL' : 'Postgres'} or a SQLite file in the app's folder`;
      }
      if (trilogy && kind === 'mysql' && 'socket' in config) {
        return `config/database.yml sets a socket for "${name}", which may win over the address pairrun gives it`;
      }
      const variable = addressEnv(name, config, code);
      if (variable === undefined) {
        return `config/database.yml sets the address of "${name}" itself, and Rails then ignores the one pairrun gives it`;
      }
      if (isMain || variable === urlEnv || others.has(variable)) continue;
      const replica = config['replica'] === true ? '' : `_${name}`;
      others.set(variable, `${variable}="${address(found.urlEnv)}${replica}"`);
    }
    return undefined;
  };
  const reason = foreign();
  return {
    ...found,
    others: [
      ...others.values(),
      // Last: the shell fills the others in from the address as pairrun gave it.
      ...(kind === 'mysql' ? [`${found.urlEnv}="${address(found.urlEnv)}"`] : []),
    ],
    files: reason === undefined ? [...files] : [],
    unset:
      kind === 'sqlite'
        ? [
            'DATABASE_URL',
            ...(main?.all ?? [])
              .map(([name]) => `${name.toUpperCase()}_DATABASE_URL`)
              .filter((name) => /^\w+$/.test(name)),
          ]
        : [],
    ...(reason === undefined ? {} : { foreign: reason }),
  };
}

/** Another way into the database than config/database.yml's production settings. */
function otherConnection(dir: string, databaseYml: string, urlEnv: string): string | undefined {
  const places = [
    ...['application', 'boot', 'environment', 'puma', 'environments/production'].map(
      (name) => `config/${name}.rb`,
    ),
    ...findRuby(dir, 'config/initializers'),
    ...findRuby(dir, 'app/models'),
    ...findRuby(dir, 'db/seeds'),
    'db/seeds.rb',
  ];
  // Its own file of addresses, one that wins over the variable, or a connection made by hand. One
  // with no address, with a name from database.yml, or with pairrun's variable is fine.
  const own =
    /\bdatabase_configuration\b|\bpaths(?:\.add\b|\[)[\s(]*['"]config\/database['"]|\bDotenv\.overload\b|\boverwrite:\s*true|\bENV\[['"]\w*DATABASE_URL['"]\]\s*=(?![=~])/;
  const byHand = new RegExp(
    `\\bestablish_connection\\b(?![ \\t]*(?:$|\\)|if\\b|unless\\b|[;}]|\\(?\\s*(?::\\w|\\)|ENV(?:\\.fetch\\(|\\[)['"]${urlEnv}['"][)\\]]+[ \\t]*$)))`,
    'm',
  );
  if (own.test(databaseYml)) return 'config/database.yml changes the address itself';
  const place = places.find((path) => {
    const ruby = withoutComments(readText(join(dir, path)));
    return own.test(ruby) || byHand.test(ruby);
  });
  return place === undefined ? undefined : `${place} connects to a database in its own way`;
}

/**
 * The variable that surely decides a connection's address. Rails takes `<NAME>_DATABASE_URL` for
 * each one, and DATABASE_URL for the one called primary; whatever host, user or password the file
 * has gives way. But one with a `url:` of its own, even an empty one, never sees those.
 */
function addressEnv(name: string, config: Settings, code: readonly string[]): string | undefined {
  // It wins over the host in any address.
  if (config['hostaddr'] !== undefined) return undefined;
  if ('url' in config) {
    const index = /^ERB(\d+)_$/.exec(typeof config['url'] === 'string' ? config['url'] : '')?.[1];
    return index === undefined ? undefined : firstVariable(code[Number(index)] ?? '');
  }
  if (name === 'primary') return 'DATABASE_URL';
  return /^\w+$/.test(name) ? `${name.toUpperCase()}_DATABASE_URL` : undefined;
}

/**
 * The X in `ENV["X"]`, `ENV.fetch("X", …)` and `ENV["X"] || …`: what follows doesn't count once X
 * is set. Nothing for any other Ruby, where something else could win.
 */
function firstVariable(ruby: string): string | undefined {
  const text = `"[^"\\\\#]*"|'[^'\\\\]*'`;
  const env = `ENV\\[(?:${text})\\]|ENV\\.fetch\\((?:${text})\\)`;
  const secret = `Rails\\.application\\.credentials(?:&?\\.\\w+|\\[:\\w+\\]|\\([:\\w, ]*\\))*`;
  const other = `(?:${text}|nil|${env}|${secret})`;
  const match = new RegExp(
    `^\\s*ENV(?:\\[\\s*['"](\\w+)['"]\\s*\\](?:\\.presence)?|\\.fetch\\(\\s*['"](\\w+)['"]\\s*(?:,\\s*${other}\\s*)?\\)(?:\\s*\\{\\s*${other}?\\s*\\})?)(?:\\s*\\|\\|\\s*${other})*\\s*$`,
  ).exec(ruby);
  return match?.[1] ?? match?.[2];
}

/** A SQLite file in the app's folder: no `url:`, no variable, no way out of the folder. */
function ownFile(config: Settings, code: readonly string[]): string | undefined {
  const file = typeof config['database'] === 'string' ? config['database'] : '';
  const path = file.replace(/ERB(\d+)_/g, (_, index: string) =>
    code[Number(index)]?.trim() === 'Rails.env' ? 'production' : '//',
  );
  return !('url' in config) && /^\w[\w.-]*(\/\w[\w.-]*)*$/.test(path) ? path : undefined;
}

type Settings = Readonly<Record<string, unknown>>;

/**
 * Production's connections, as Rails puts them together (with what's under `shared:`). The app's own
 * is the one called primary, or else the first. Undefined with no settings for production.
 */
function production(document: Settings):
  | {
      readonly name: string;
      readonly config: Settings;
      readonly all: readonly (readonly [string, Settings])[];
    }
  | undefined {
  if (!('production' in document)) return undefined;
  const written = document['production'];
  const shared = isRecord(document['shared']) ? document['shared'] : {};
  // `production: <%= ENV["X"] %>` is an address by itself.
  const settings: Settings = isRecord(written) ? written : { url: written };
  const parts = Object.entries(settings);
  const several = parts.filter((entry): entry is [string, Settings] => isRecord(entry[1]));
  const all =
    several.length === parts.length
      ? several.map(([name, config]): [string, Settings] => [name, { ...shared, ...config }])
      : [['primary', { ...shared, ...settings }] as [string, Settings]];
  const main = all.find(([name]) => name === 'primary') ?? all[0];
  return main === undefined ? undefined : { name: main[0], config: main[1], all };
}

/**
 * A YAML file with Ruby in it (`<%= ENV["X"] %>`), without running the Ruby: each piece becomes a
 * word (`ERB0_`), and `expand` puts its text back. Not `readable` when Ruby decides which lines of
 * the file count.
 */
function parseErbYaml(text: string): {
  readonly document: Settings;
  readonly code: readonly string[];
  readonly readable: boolean;
} {
  const code: string[] = [];
  const plain = text
    .replace(/^[ \t]*#.*$/gm, '')
    .replace(/<%(?!=)[\s\S]*?%>/g, '')
    .replace(/<%=([\s\S]*?)-?%>/g, (_, ruby: string) => `ERB${String(code.push(ruby) - 1)}_`);
  const choices = /<%-?\s*(?:end\b|\}|else\b|elsif\b|when\b|in\b)/.test(text);
  const parsed = parseDocument(plain, { uniqueKeys: false, logLevel: 'silent' });
  const document = parsed.errors.length > 0 ? null : asRuby(parsed.contents);
  return {
    document: isRecord(document) ? document : {},
    code,
    readable: !choices && (isRecord(document) || (document === null && parsed.errors.length === 0)),
  };

  /** Merges `<<` as Ruby does: in the order of the lines, so a later one wins over a key above it. */
  function asRuby(node: unknown, seen = new Map<Node, unknown>()): unknown {
    const target = isAlias(node) ? node.resolve(parsed) : node;
    if (isScalar(target)) return target.value;
    if (isSeq(target)) return target.items.map((item) => asRuby(item, seen));
    if (!isMap(target)) return null;
    if (seen.has(target)) return seen.get(target);
    const map: Record<string, unknown> = {};
    seen.set(target, map);
    for (const { key, value } of target.items) {
      const name = String(isScalar(key) ? key.value : key);
      const its = asRuby(value, seen);
      if (name !== '<<') map[name] = its;
      else
        for (const part of Array.isArray(its) ? its.toReversed() : [its]) Object.assign(map, part);
    }
    return map;
  }
}

function expand(value: string, code: readonly string[]): string {
  return value.replace(/ERB(\d+)_/g, (_, index: string) => code[Number(index)] ?? '');
}

function databaseNotes(dir: string, database: Database, inCompose: boolean, notes: string[]): void {
  if (
    database.foreign !== undefined &&
    !inCompose &&
    ['postgresql', 'mysql', 'sqlite'].includes(database.kind)
  ) {
    const fix =
      database.kind === 'sqlite'
        ? "make every database in config/database.yml's production settings a file in the app's folder"
        : 'make production read its address from a variable (url: <%= ENV["DATABASE_URL"] %>, or no url: at all)';
    notes.push(
      `Rails: pairrun can't be sure the app uses a database of its own, not a real one: ${database.foreign}. Before you run pairrun, ${fix}, because app.start would use the real one too (guide/rails.md)`,
    );
  }
  if (database.kind === 'postgresql') {
    const schema = withoutComments(readTextUpTo(join(dir, 'db/schema.rb'), 2_000_000));
    const sql = readTextUpTo(join(dir, 'db/structure.sql'), 10_000_000);
    const extensions = [
      ...schema.matchAll(/\benable_extension\s*\(?\s*['"](\w+)['"]/g),
      ...sql.matchAll(/^CREATE EXTENSION (?:IF NOT EXISTS )?"?(\w+)/gm),
    ].map((match) => match[1] ?? '');
    for (const [name, image] of Object.entries(EXTENSION_IMAGES)) {
      if (extensions.includes(name)) {
        notes.push(
          `Rails: the tables need Postgres's ${name} extension, which the postgres image doesn't have. Use an image with it in the Compose file of app.services, like ${image}`,
        );
      }
    }
    if (schema === '' && sql !== '') {
      notes.push(
        "Rails: the tables come from db/structure.sql, which Rails loads with the psql program. GitHub's machines have it; on your own you need it too. If loading fails on a setting it doesn't know, use the Postgres version that wrote the file in the Compose file of app.services",
      );
    }
  } else if (database.kind === 'sqlite') {
    if (database.files.length === 0 && database.foreign === undefined) {
      notes.push(`Rails: ${UNKNOWN_SQLITE}`);
    }
  } else if (database.kind === 'mysql') {
    if (!existsSync(join(dir, 'db/schema.rb')) && existsSync(join(dir, 'db/structure.sql'))) {
      notes.push(
        "Rails: the tables come from db/structure.sql, which Rails loads with the mysql program. GitHub's machines have it; on your own you need it too",
      );
    }
  } else if (database.kind === 'unknown') {
    notes.push(
      "Rails: pairrun couldn't tell which database the app uses: neither config/database.yml nor the gems say one. With Postgres or MySQL, add app.database to pairrun.yml; with SQLite, add app.sqlite (guide/rails.md)",
    );
  } else {
    notes.push(
      "Rails: the app uses a database that is neither Postgres, MySQL nor SQLite, which pairrun can't start or reset with plain commands. Run the app and its database with Docker Compose (app.compose) instead, so each side gets its own (guide/rails.md)",
    );
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** What production reads: the app's own settings, production's, and the initializers. */
function readSettings(dir: string): string {
  return [
    'config/application.rb',
    'config/environments/production.rb',
    ...findRuby(dir, 'config/initializers'),
  ]
    .map((path) => withoutComments(readText(join(dir, path))))
    .join('\n');
}

/** Rails keeps its secrets in an encrypted file; its key isn't in the repository. */
function credentialNotes(dir: string, settings: string, notes: string[]): void {
  const file = ['config/credentials/production', 'config/credentials'].find((path) =>
    existsSync(join(dir, `${path}.yml.enc`)),
  );
  if (file === undefined) return;
  const needed = /\brequire_master_key\s*=\s*true/.test(settings);
  const files = ['database', 'storage', 'cable'].map((name) =>
    withoutComments(readText(join(dir, `config/${name}.yml`))),
  );
  const used = /\bcredentials\b(?!\.secret_key_base)[.[(]/.test([settings, ...files].join('\n'));
  if (needed || used) {
    notes.push(
      `Rails: the app's settings ${needed ? 'need' : 'read'} its credentials (${file}.yml.enc), and the key to them isn't in the repository. Add a secret RAILS_MASTER_KEY and put its name under app.secrets${needed ? '' : ", if the app doesn't start without them"}`,
    );
  }
}

/** The guide's file, which sends each query with its line. */
function tracingFile(dir: string): boolean {
  return findRuby(dir, 'config/initializers').some((path) =>
    readText(join(dir, path)).includes('"code.stacktrace"'),
  );
}

function tracingNotes(
  tracing: boolean,
  openTelemetry: boolean,
  database: Kind,
  notes: string[],
): void {
  if (tracing) return;
  notes.push(
    openTelemetry
      ? "Rails: OpenTelemetry's gems don't say which line sent a query. To have pairrun name it, copy the guide's tracing.rb into config/initializers (guide/rails.md)"
      : database === 'postgresql'
        ? "Rails: pairrun counts Postgres queries without any setup. To name the line behind each one, copy the guide's tracing.rb into config/initializers (guide/rails.md)"
        : "Rails: to have pairrun count the queries and name the line behind each one, copy the guide's tracing.rb into config/initializers (guide/rails.md)",
  );
}

// ---------------------------------------------------------------------------
// The health page
// ---------------------------------------------------------------------------

/**
 * A page that answers before the tables are there: pairrun makes those once the app is ready.
 * Rails' own health page (7.1 and later) does, and so does one the app wrote without its models.
 * Then a file from public/. Another health page comes last: it may ask the database.
 */
function healthPath(dir: string, settings: string): string | undefined {
  const routes = topRoutes(withoutComments(readText(join(dir, 'config/routes.rb'))));
  const own = [...HEALTH_PATHS, '/up'].flatMap((path) =>
    routes.filter((route) => route.path === path),
  );
  const safe =
    routes.find(({ to }) => to.includes('rails/health#show')) ??
    own.find(({ to }) => /\b(?:proc|lambda)\b|->/.test(to) || needsNoDatabase(dir, to));
  if (safe !== undefined) return safe.path;
  if (!/public_file_server\.enabled\s*=\s*false/.test(settings)) {
    const file = ['robots.txt', 'favicon.ico', '404.html'].find((name) =>
      existsSync(join(dir, 'public', name)),
    );
    if (file !== undefined) return `/${file}`;
  }
  return own[0]?.path;
}

/** `to: "health#show"` whose controller has none of the app's filters and asks no model. */
function needsNoDatabase(dir: string, to: string): boolean {
  const name = /['"]([\w/]+)#\w+['"]/.exec(to)?.[1];
  const code = withoutComments(readText(join(dir, `app/controllers/${name ?? ''}_controller.rb`)));
  return (
    /<\s*(?:::)?ActionController::(?:Base|API|Metal)\b/.test(code) &&
    !/\bActiveRecord\b|\.(?:connection|count|exists\?|first|last|find\w*|where|all|ping)\b/.test(
      code,
    )
  );
}

/** `get "up" => "x#y"` and `get "up", to: "x#y"`, for the routes that aren't in a group with a prefix. */
function topRoutes(routes: string): { readonly path: string; readonly to: string }[] {
  const lines = routes.split('\n');
  const indent = (line: string): number => line.length - line.trimStart().length;
  return lines.flatMap((line, index) => {
    const match = /^\s*(?:get|match|mount)\s*\(?\s*['"]\/?([^'"]*)['"](.*)$/.exec(line);
    if (match === null) return [];
    // The lines this one is inside of: each earlier one with a smaller indentation.
    let depth = indent(line);
    for (let at = index - 1; at >= 0 && depth > 0; at--) {
      const outer = lines[at] ?? '';
      if (outer.trim() === '' || indent(outer) >= depth) continue;
      depth = indent(outer);
      if (/^\s*(namespace|resources?|member|collection)\b/.test(outer)) return [];
      if (/^\s*scope\b(?!\s*\(?\s*(module|constraints|as|format):[^,]*(do|\{)\s*$)/.test(outer)) {
        return [];
      }
    }
    return [{ path: `/${match[1] ?? ''}`, to: match[2] ?? '' }];
  });
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

/**
 * Compose files that run the app for development, or only part of it: many Rails repositories have
 * one, with `rails server` in development mode and the code mounted into it. pairrun uses one only
 * when it says production, and says which port.
 */
function isDevelopmentCompose(dir: string, { file, appServices, prebuilt }: ComposeInfo): boolean {
  if (appServices.length === 0) return false;
  if (prebuilt.length > 0 || appServices.length > 1 || appServices[0]?.port === undefined) {
    return true;
  }
  const service: Settings = {
    ...composeServices(join(dir, file))?.get(appServices[0].name),
  };
  const build = service['build'];
  const context = isRecord(build) ? build['context'] : build;
  const dockerfile = isRecord(build) ? (build['dockerfile'] ?? 'Dockerfile') : 'Dockerfile';
  const image =
    typeof context === 'string' && typeof dockerfile === 'string'
      ? readText(join(dir, context, dockerfile))
      : '';
  const said = JSON.stringify([service['environment'], service['command'], build]);
  if (/RAILS_ENV"?[:=]\s*"?(?:\$\{RAILS_ENV:?-)?(development|test)/.test(said)) return true;
  return !(
    /RAILS_ENV"?[:=]\s*"?production/.test(said) ||
    /^\s*(?:ENV\s+)?(?:.*\s)?RAILS_ENV[= ]\s*"?production/m.test(image)
  );
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/**
 * The variables an example file names without a value, which are the ones an app may stop without.
 * Not what pairrun sets itself.
 */
function emptyNames(dir: string): string[] {
  const text = ['.env.example', '.env.sample', '.env.template', '.env_sample']
    .map((name) => readText(join(dir, name)))
    .find((found) => found !== '');
  return [
    ...(text ?? '').matchAll(
      /^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*(?:""|'')?[ \t]*(?:#.*)?$/gm,
    ),
  ]
    .map((match) => match[1] ?? '')
    .filter((name) => !/^(RAILS_|RACK_|SECRET_KEY_BASE$)|DATABASE_URL$/.test(name));
}

/** The files with such a name under a folder, a few folders deep, as paths from the app's folder. */
function findFiles(dir: string, folder: string, wanted: RegExp, depth = 0): string[] {
  if (depth > 3) return [];
  return listFiles(join(dir, folder)).flatMap((name) => {
    const path = `${folder}/${name}`;
    if (wanted.test(name)) return [path];
    return name.includes('.') ? [] : findFiles(dir, path, wanted, depth + 1);
  });
}

function findRuby(dir: string, folder: string): string[] {
  return findFiles(dir, folder, /\.rb$/);
}

/** Ruby without its comments. A `#` in a string stays, and so does `#{…}`. */
function withoutComments(ruby: string): string {
  return ruby.replace(
    /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|^=begin\b[\s\S]*?^=end\b.*$|#(?!\{).*$/gm,
    (_, text: string | undefined) => text ?? '',
  );
}
