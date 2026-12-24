/**
 * Looks for ways a Node app could reach a database pairrun didn't start (spec §13 M36). Its seed and
 * migrations often empty what they find, so missing one here could cost somebody their data. When in
 * doubt the answer is a no. It is a search for the ways that are known, not a proof: code can always
 * open a connection in some other way.
 *
 * pairrun gives the app its database's address in one variable. What this asks: does everything that
 * opens a connection read that variable, or one that can be given the same address?
 */

import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
  BACKING_SERVICE,
  type ComposeInfo,
  composeServices,
  type MysqlImage,
  POSTGRES_IMAGE,
} from './detect.js';
import { isRecord, listFiles, readText } from './files.js';
import { type Code, hostOf, readCode } from './node-code.js';
import { containerCommands } from './node-container.js';
import { Files, real, type Source } from './node-files.js';
import { isPlace, isSameDatabase, nameKind, SQLITE_PLACE } from './node-names.js';
import { ADDRESS, type Followed, followScripts, inScripts } from './node-scripts.js';

/** The commands `init` would write, as names of package.json scripts or as the commands themselves. */
export interface NodeCommands {
  /** Scripts of package.json that install, build and start the app. */
  readonly start: readonly string[];
  /** Scripts that make tables and rows. */
  readonly seed: readonly string[];
}

export interface NodeDatabase {
  /** The app has a Postgres driver, its own or in a package of the same repository. */
  readonly postgres: boolean;
  /** The app has a MySQL driver and no Postgres one: the image to start for it (§13 M39). */
  readonly mysql?: MysqlImage;
  /** The app's one SQLite file, or `unknown` when it has SQLite and the code doesn't say where. */
  readonly sqlite?: string;
  /** The variable the app reads the address from; undefined when none was found. */
  readonly urlEnv?: string;
  /** Other variables with an address: they get the same one (`DIRECT_URL`). */
  readonly others: readonly string[];
  /** With plain commands: why the app may use a database that isn't pairrun's. */
  readonly foreign?: string;
  /** With plain commands: why even starting the app could change that database. */
  readonly noStart?: string;
  /** A database pairrun can't start, by the package that talks to it. */
  readonly other?: string;
  /** Variables of the shell that could lead to a database, when pairrun doesn't set them. */
  readonly unset: readonly string[];
  /** The same questions for a Compose file that runs the app. */
  readonly compose: (file: ComposeInfo) => ComposeAnswer;
}

export interface ComposeAnswer {
  readonly foreign?: string;
  readonly noStart?: string;
  readonly unset: readonly string[];
}

// ---------------------------------------------------------------------------
// What the packages say
// ---------------------------------------------------------------------------

const POSTGRES =
  /^(pg|pg-native|pg-promise|pg-boss|postgres|slonik|graphile-worker|@databases\/pg|@neondatabase\/serverless|@vercel\/postgres|@vercel\/postgres-kysely|@prisma\/adapter-(pg|neon)|@payloadcms\/db-(vercel-)?postgres|@mikro-orm\/postgresql)$/;

/**
 * Other databases: the package, a name to show, and the word its variables have. Next to Postgres one
 * is often optional: without its address the app leaves it alone, and pairrun keeps the shell's away.
 */
type OtherDatabase = readonly [package_: RegExp, name: string, word?: RegExp];

const MYSQL: OtherDatabase = [
  /^(mysql2?|@databases\/mysql|@mikro-orm\/mysql)$/,
  'MySQL',
  /MYSQL|MARIADB/,
];

/** Those that can run in a container next to the app. */
const OTHER_DATABASES: readonly OtherDatabase[] = [
  // Its driver takes only addresses that start with mariadb://.
  [/^(mariadb|@prisma\/adapter-mariadb|@mikro-orm\/mariadb)$/, 'MariaDB', /MARIADB|MYSQL/],
  [
    /^(mongodb|mongoose|monk|mongojs|@typegoose\/typegoose|@payloadcms\/db-mongodb)$/,
    'MongoDB',
    /MONGO/,
  ],
  [/^(mssql|tedious|@prisma\/adapter-mssql)$/, 'SQL Server', /MSSQL|SQLSERVER/],
  [/^oracledb$/, 'Oracle', /ORACLE/],
  [/^cassandra-driver$/, 'Cassandra'],
  [/^neo4j-driver$/, 'Neo4j', /NEO4J/],
  [/^(couchbase|nano|pouchdb)$/, 'CouchDB or Couchbase', /COUCH/],
  [/^(arangojs|rethinkdb|ravendb|surrealdb|edgedb|gel)$/, 'another database', /SURREAL/],
  [/^(@clickhouse\/client|clickhouse)$/, 'ClickHouse', /CLICKHOUSE/],
  [/^(influx|@influxdata\/influxdb-client)$/, 'InfluxDB', /INFLUX/],
];

/** Often there only to sign people in, so it counts when the code uses its databases. */
const FIREBASE = /^(firebase|firebase-admin)$/;

/** Those that are a service on the internet: no Compose file runs a copy for each side. */
const HOSTED: readonly OtherDatabase[] = [
  [/^@supabase\/(supabase-js|ssr|auth-helpers-\w+)$/, 'Supabase', /SUPABASE/],
  [FIREBASE, 'Firebase'],
  [/^@google-cloud\/(firestore|datastore|spanner)$/, 'Google Cloud'],
  [/^(@aws-sdk\/(client|lib)-dynamodb|dynamoose|electrodb)$/, 'DynamoDB'],
  [/^(@planetscale\/database|@prisma\/adapter-planetscale)$/, 'PlanetScale', /PLANETSCALE/],
  [/^(@libsql\/client|@prisma\/adapter-libsql|@tursodatabase\/\w+)$/, 'Turso', /TURSO|LIBSQL/],
  [/^(@prisma\/adapter-d1|@tidbcloud\/serverless|@xata\.io\/client)$/, 'a hosted database'],
  [/^(faunadb|fauna|convex|pocketbase|appwrite|node-appwrite)$/, 'a hosted database'],
];

/** Where the name of a database comes from when no package says it. */
const UNNAMED = 'its settings';

/** Libraries that load a driver by the name in their settings. */
const ORM =
  /^(@prisma\/client|prisma|drizzle-(orm|kit)|typeorm|sequelize(-typescript|-cli)?|knex|objection|kysely|@mikro-orm\/\w+|bookshelf|@keystone-6\/core|payload)$/;

const SQLITE =
  /^(better-sqlite3|sqlite3?|node:sqlite|bun:sqlite|sql\.js|@prisma\/adapter-better-sqlite3|@mikro-orm\/(better-)?sqlite)$/;

/** Libraries that fetch settings, and so maybe an address, from another machine. */
const SETTINGS_ELSEWHERE =
  /^(@aws-sdk\/client-(secrets-manager|ssm)|@google-cloud\/secret-manager|@azure\/(keyvault-secrets|app-configuration)|@infisical\/(sdk|node)|infisical-node|node-vault|@1password\/sdk|@dopplerhq\/[\w-]+)$/;

/** Frameworks that make or change their tables when they start. */
const TABLES_AT_START =
  /^(@strapi\/strapi|payload|@keystone-6\/core|directus|@medusajs\/medusa|mongoose|@typegoose\/typegoose)$/;

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

const MYSQL_WORD = /MYSQL|MARIADB/;
const LOCAL = /^(localhost|127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0)$/;
const CHANGES_TABLES =
  /\b(prisma\s+(migrate|db)|drizzle-kit\s+(push|migrate)|knex\s+(migrate|seed)|sequelize(-cli)?\s+db:|typeorm\S*\s+(migration|schema)|migrat\w*|seed\w*|db:(push|reset|setup|sync))\b/i;

export function nodeDatabase(dir: string, commands: NodeCommands): NodeDatabase {
  const files = new Files(dir);
  files.addFolder(dir);
  const seeding = followScripts(dir, { names: commands.seed, seeding: true }, files);
  const hooks = ['preinstall', 'install', 'postinstall', 'prepare'];
  const starting = together([
    followScripts(dir, { names: [...hooks, ...commands.start] }, files),
    // An install in a monorepo runs those of the root and of the other packages too.
    ...[...new Set([files.root, ...files.packages.map((one) => one.dir)])]
      .filter((one) => one !== real(dir))
      .map((one) => followScripts(one, { names: hooks }, files)),
  ]);
  files.leaveOutOtherScripts(
    new Set([...seeding.named, ...starting.named]),
    new Set([...seeding.built, ...starting.built]),
  );
  const code = readCode(files, settingsFiles(files));

  const packages = new Set([
    ...files.packages.flatMap(({ json }) => Object.keys(json.dependencies ?? {})),
    ...code.imports,
  ]);
  const inSettings = envFiles(files);
  /** Next to Postgres, a database whose address only the shell could give is one the app does without. */
  const isOptional = (word: RegExp | undefined): boolean =>
    word !== undefined &&
    postgres &&
    [...code.urls].some((name) => word.test(name)) &&
    !code.written.some(
      ({ scheme, fallback }) => word.test(scheme) || fallback.some((name) => word.test(name)),
    ) &&
    !inSettings.some(({ values }) =>
      [...values].some(([name, value]) => word.test(name) && isPlace(name) && value !== ''),
    );
  const named = (table: readonly OtherDatabase[]): readonly [string, string] | undefined => {
    for (const name of packages) {
      const found = table.find(([pattern]) => pattern.test(name));
      if (found === undefined || isOptional(found[2])) continue;
      if (found[0] === FIREBASE && postgres && !code.firestore) continue;
      return [name, found[1]];
    }
    return undefined;
  };
  // Words like `dialect: 'mysql'` mean something next to a library that takes them.
  const orm = [...packages].some((name) => ORM.test(name));
  const speaks = (...words: readonly string[]): boolean =>
    orm && words.some((word) => code.dialects.has(word));
  const development = files.packages.flatMap(({ json }) => Object.keys(json.devDependencies ?? {}));
  const postgres =
    [...packages, ...development].some((name) => POSTGRES.test(name)) ||
    speaks('postgresql', 'postgres', 'pg');
  const hosted = named(HOSTED);
  const speaksMysql = speaks('mysql', 'mysql2', 'mariadb');
  const mysqlDriver = named([MYSQL]) ?? (speaksMysql ? ([UNNAMED, 'MySQL'] as const) : undefined);
  const other =
    named(OTHER_DATABASES) ??
    (speaks('mongodb', 'sqlserver', 'mssql', 'cockroachdb')
      ? ([UNNAMED, 'another kind of database'] as const)
      : // Next to Postgres: pairrun starts one database.
        postgres
        ? mysqlDriver
        : undefined);
  const mysql = !postgres && other === undefined && mysqlDriver !== undefined;
  /** The app talks to a server pairrun can start. */
  const server = postgres || mysql;
  const sqlite =
    [...packages].some((name) => SQLITE.test(name)) ||
    speaks('sqlite', 'sqlite3', 'better-sqlite3');

  // @vercel/postgres reads this one without the code saying so.
  if (packages.has('@vercel/postgres') || packages.has('@payloadcms/db-vercel-postgres')) {
    if (![...code.addresses.values()].some((count) => count > 0)) {
      (code.addresses as Map<string, number>).set('POSTGRES_URL', 1);
    }
  }
  // MYSQL_URL is another database's address for an app on Postgres, and this one's for one on MySQL.
  const mysqlUrls = mysql ? [...code.urls].filter((name) => MYSQL_WORD.test(name)) : [];
  const read = [
    ...[...code.addresses].filter(([, count]) => count > 0),
    ...mysqlUrls.map((name) => [name, 1] as const),
  ].toSorted(
    ([a, one], [b, two]) =>
      Number(isSameDatabase(b)) - Number(isSameDatabase(a)) || two - one || a.localeCompare(b),
  );
  const mysqlHost = mysql
    ? [...code.names].find((name) => MYSQL_WORD.test(name) && !mysqlUrls.includes(name))
    : undefined;
  const urlEnv = read[0]?.[0];
  const others = [...code.addresses.keys()]
    .filter((name) => name !== urlEnv && isSameDatabase(name))
    .toSorted();
  const given = urlEnv === undefined ? [] : [urlEnv, ...others];

  const inBoth = (code: Code, extra?: Followed): string | undefined => {
    const containers = extra !== undefined;
    if (files.unread !== undefined) return files.unread;
    const settings = [...packages].find((name) => SETTINGS_ELSEWHERE.test(name));
    if (settings !== undefined) return `${settings} can bring an address from another machine`;
    if (hosted !== undefined)
      return `the app uses ${hosted[1]} (${hosted[0]}), which pairrun can't start a copy of`;
    return (
      code.ownWay ??
      seeding.unread ??
      starting.unread ??
      extra?.unread ??
      inScripts(
        [...seeding.scripts, ...starting.scripts, ...(extra?.scripts ?? [])],
        given,
        containers,
      )
    );
  };

  const plain = (): string | undefined => {
    const both = inBoth(code);
    if (both !== undefined) return both;
    if (other !== undefined)
      return `the app uses ${other[1]} (${other[0]}), and pairrun starts only Postgres, MySQL and MariaDB with plain commands`;
    if (!server) {
      if (!sqlite) return "pairrun didn't find which database the app uses";
      return sqliteElsewhere(files, code);
    }
    const own = code.written.find(({ fallback }) => !fallback.some((name) => given.includes(name)));
    if (own !== undefined)
      return `${own.file} has a database's address in it (${own.host || 'no host'})`;
    const apart = inSettings.find(({ values }) =>
      [...values].some(
        ([name, value]) =>
          !given.includes(name) &&
          code.names.has(name) &&
          (nameKind(name) === 'host' ? value !== '' : ADDRESS.test(value) && isSql(name)),
      ),
    );
    if (apart !== undefined) return `${apart.file} has another database's address`;
    const [host] = code.hosts;
    if (host !== undefined) {
      return `${host.file} takes the database's host from ${host.name ?? 'a setting'}, and pairrun gives the app one address, in one variable`;
    }
    if (mysqlHost !== undefined) {
      return `the app takes MySQL's place from ${mysqlHost}, and pairrun gives the app one address, in one variable`;
    }
    if (code.noAddress !== undefined) return code.noAddress;
    if (mysql && code.mysqlInParts !== undefined) return code.mysqlInParts;
    if (urlEnv === undefined)
      return 'no variable was found that the app reads its database address from';
    const second = [...code.needed].find(([name]) => !given.includes(name));
    if (second !== undefined) {
      return `${second[1]} takes a second address from ${second[0]}, and pairrun starts one database`;
    }
    const another = mysqlUrls.find((name) => name !== urlEnv);
    if (another !== undefined || (mysqlUrls.length > 0 && read.length > 1)) {
      return `the app reads more than one address (${read.map(([name]) => name).join(', ')}), and pairrun starts one database`;
    }
    return undefined;
  };

  const foreign = plain();
  const leads = [
    ...[...code.names].filter((name) => foreign !== undefined || !server || !given.includes(name)),
    ...(sqlite ? code.sqlitePlaces : []),
  ];
  const changesIn = (code: Code, extra?: Followed): string | undefined =>
    [...starting.scripts, ...(extra?.scripts ?? [])].find(({ text }) => CHANGES_TABLES.test(text))
      ?.from ??
    code.changesTables ??
    [...packages].find((name) => TABLES_AT_START.test(name));
  // Where the app would go with nothing in its shell: an address in the code, or in a committed file.
  const inFiles = inSettings.find(({ values }) =>
    [...values].some(([name, value]) => value !== '' && isPlace(name)),
  );
  // Without an address or a host the driver takes localhost, so the developer's own database.
  const otherHost = [...code.names].some(
    (name) => nameKind(name) === 'other' && /(HOST|SERVER)/.test(name),
  );
  const reaches =
    code.ownWay !== undefined ||
    code.written.length > 0 ||
    code.noAddress !== undefined ||
    code.hosts.length > 0 ||
    code.needed.size > given.filter((name) => code.needed.has(name)).length ||
    (mysql && code.mysqlInParts !== undefined) ||
    (server && urlEnv === undefined) ||
    otherHost ||
    inFiles !== undefined ||
    starting.unread !== undefined ||
    inScripts(starting.scripts, given, false) !== undefined;
  const noStart = (why: string, changes: string | undefined): string | undefined =>
    changes === undefined
      ? undefined
      : `starting the app can change its tables (${changes}), and that may not be pairrun's database: ${why}`;
  const stop = foreign === undefined || !reaches ? undefined : noStart(foreign, changesIn(code));

  // `mysql` (not `mysql2`) can't log in to MySQL 8.4 and later; to MariaDB it can.
  const image = packages.has('mysql') && !packages.has('mysql2') ? 'mariadb' : 'mysql';
  const onlySqlite = sqlite && !server && other === undefined;
  return {
    postgres,
    ...(mysql ? { mysql: image } : {}),
    ...(onlySqlite && foreign === undefined
      ? {
          sqlite:
            sqliteFile(
              files,
              starting.scripts.map(({ text }) => text),
            ) ?? 'unknown',
        }
      : {}),
    ...(urlEnv === undefined ? {} : { urlEnv }),
    others,
    ...(foreign === undefined ? {} : { foreign }),
    ...(other === undefined || other[0] === UNNAMED ? {} : { other: `${other[1]} (${other[0]})` }),
    ...(stop === undefined ? {} : { noStart: stop }),
    unset: shellNames(leads),
    compose: (info) => {
      // What the containers run can bring more code: scripts/entrypoint.sh, scripts/wait.js.
      const read = files.sources.size;
      const extra = inContainers(dir, info, files);
      const all = files.sources.size === read ? code : readCode(files, settingsFiles(files));
      const both = inBoth(all, extra);
      const answer = inCompose(dir, info, all, inSettings, both, onlySqlite);
      const away =
        answer.away ||
        all.ownWay !== undefined ||
        extra.unread !== undefined ||
        inScripts([...starting.scripts, ...extra.scripts], given, true) !== undefined;
      const halt =
        answer.foreign === undefined || !away
          ? undefined
          : noStart(answer.foreign, changesIn(all, extra));
      return {
        ...(answer.foreign === undefined ? {} : { foreign: answer.foreign }),
        ...(halt === undefined ? {} : { noStart: halt }),
        unset: shellNames(answer.unset),
      };
    },
  };
}

const isSql = (name: string): boolean => nameKind(name) === 'address';

function together(all: readonly Followed[]): Followed {
  const unread = all.find((one) => one.unread !== undefined)?.unread;
  return {
    scripts: all.flatMap(({ scripts }) => scripts),
    named: all.flatMap(({ named }) => named),
    built: all.flatMap(({ built }) => built),
    ...(unread === undefined ? {} : { unread }),
  };
}

/** What the services that are built from the repository run. */
function inContainers(dir: string, { file }: ComposeInfo, files: Files): Followed {
  const path = join(dir, file);
  return together(
    startedServices(path)
      .filter(([, service]) => service['build'] !== undefined)
      .map(([, service]) => {
        const { dir: at, commands } = containerCommands(path, service);
        return followScripts(at, { commands, container: true }, files);
      }),
  );
}

/** The services `docker compose up` starts: those with a profile stay off. */
function startedServices(path: string): [string, Readonly<Record<string, unknown>>][] {
  return [...(composeServices(path, true) ?? [])]
    .map(([name, service]): [string, Record<string, unknown>] => [name, { ...service }])
    .filter(([, service]) => !Array.isArray(service['profiles']));
}

/** The variables to keep from the app. A name the code never says can still lead `pg` away. */
function shellNames(names: readonly string[]): string[] {
  const pg = names.some((name) => name.startsWith('PG'));
  return [
    ...new Set([...names.filter((name) => !pg || !name.startsWith('PG')), ...(pg ? ['PG*'] : [])]),
  ].toSorted();
}

/** Settings of an ORM that aren't code: sequelize's config.json, ormconfig.json, .sequelizerc. */
function settingsFiles(files: Files): Source[] {
  return [...files.folders].flatMap((folder) =>
    ['.', 'config', 'src/config', 'db', 'src/db', 'database', 'src/database', 'server/config']
      .flatMap((part) => listFiles(join(folder, part)).map((name) => join(folder, part, name)))
      .filter((path) =>
        /^(config|settings|database|db|ormconfig|knexfile|sequelize|\.sequelizerc|default|production|development|local)([.-][\w-]+)?(\.(json|ya?ml|json5))?$/.test(
          basename(path),
        ),
      )
      .map((path) => ({ path, text: readText(path) })),
  );
}

/**
 * The one file the code opens by a path from the app's folder, like `new Database('data/app.db')`.
 * Undefined with any other way to say where it is.
 */
function sqliteFile(files: Files, starting: readonly string[]): string | undefined {
  if (starting.some((text) => /\bcd\s/.test(text))) return undefined;
  const opens =
    /\bnew\s+(?:[\w$]+\.)?(?:Database|DatabaseSync)\s*\(\s*(?:(?:process\.)?env\.\w+\s*(?:\?\?|\|\|)\s*)?(?=([^\n]*))/g;
  const paths = new Set<string | undefined>();
  for (const { text } of files.sources.values()) {
    for (const [, rest = ''] of text.matchAll(opens)) {
      const path = /^(['"])(?:\.\/)?(\w[\w.-]*(?:\/\w[\w.-]*)*)\1\s*[,)]/.exec(rest)?.[2];
      paths.add(path);
    }
  }
  const [only] = paths;
  return paths.size === 1 ? only : undefined;
}

/** A SQLite file that isn't in pairrun's own copy of the app. */
function sqliteElsewhere(files: Files, code: Code): string | undefined {
  const outside =
    /['"`](?:file:|sqlite:(?:\/\/)?)?(?:\/(?!\/)|~\/|(?:\.\/)?(?:\.\.\/){3,})[^'"`\n]*\.(?:db|sqlite3?|db3)\b/;
  for (const { path, text } of files.sources.values()) {
    if (outside.test(text))
      return `${files.show(path)} opens a SQLite file outside the app's folder`;
    if (/\bhomedir\(\)|\benv\.(HOME|XDG_\w+)\b/.test(text) && /sqlite/i.test(text)) {
      return `${files.show(path)} keeps its SQLite file in the home folder`;
    }
  }
  const named = envFiles(files).find(({ values }) =>
    [...values].some(
      ([name, value]) =>
        (isPlace(name) || (SQLITE_PLACE.test(name) && code.sqlitePlaces.has(name))) &&
        /^(file:|sqlite:(\/\/)?)?(\/|~|\.\.\/\.\.\/\.\.)/.test(value),
    ),
  );
  return named === undefined
    ? undefined
    : `${named.file} names a SQLite file outside the app's folder`;
}

interface EnvFile {
  readonly file: string;
  readonly values: ReadonlyMap<string, string>;
}

/** The .env files that are there, without the examples. */
function envFiles(files: Files): EnvFile[] {
  return [...files.folders].flatMap((folder) =>
    listFiles(folder)
      .filter(
        (name) => /^\.env(\.|$)/.test(name) && !/example|sample|template|dist$|test/.test(name),
      )
      .map((name) => join(folder, name))
      .map((path) => ({ file: files.show(path), values: readEnv(readText(path)) })),
  );
}

function readEnv(text: string): Map<string, string> {
  return new Map(
    [
      ...text.matchAll(
        /^[ \t]*(?:export[ \t]+)?(\w+)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s#]*))/gm,
      ),
    ].map(([, name = '', double, single, bare]) => [name, double ?? single ?? bare ?? '']),
  );
}

// ---------------------------------------------------------------------------
// Docker Compose
// ---------------------------------------------------------------------------

interface FromCompose {
  readonly foreign?: string;
  /** What the file itself says leads out of its containers. */
  readonly away: boolean;
  readonly unset: readonly string[];
}

/** Programs that make another machine's database look like a service of the file. */
const LEADS_AWAY = /cloud[-_]?sql|gce-proxy|\bssh\b|autossh|\btunnel\b|tailscale|socat/i;

function inCompose(
  dir: string,
  { file, appServices }: ComposeInfo,
  code: Code,
  settings: readonly EnvFile[],
  both: string | undefined,
  onlySqlite: boolean,
): FromCompose {
  const path = join(dir, file);
  const services = composeServices(path, true) ?? new Map<string, never>();
  // In a container `localhost` is the container itself.
  const isOwn = (host: string): boolean =>
    host.split(',').every((one) => {
      const name = one.trim().replace(/:\d+$/, '');
      return services.has(name) || LOCAL.test(name);
    });
  const holdsPlace = (name: string, value: string): boolean =>
    isPlace(name) || code.addresses.has(name) || ADDRESS.test(value);
  const unset = new Set<string>();

  // Compose fills in ${X} from the shell first, then from the .env file next to the Compose file.
  const beside = readEnv(readText(join(dirname(path), '.env')));
  const fill = (value: string): string =>
    value.replace(
      /\$\{(\w+)(?::?([-?+])((?:[^{}]|\$\{[^}]*\})*))?\}|\$(\w+)/g,
      (
        _,
        name: string | undefined,
        operator: string | undefined,
        rest: string | undefined,
        bare: string | undefined,
      ) => {
        const key = name ?? bare ?? '';
        // `${X}` that is the address or its host, or has the `@` before the host in it.
        const isHost = new RegExp(`(^|@)\\$\\{?${key}\\b|://\\$\\{?${key}\\b[^@]*$`).test(value);
        if (isPlace(key) || isHost || rest?.includes('@') === true) unset.add(key);
        return beside.get(key) ?? (operator === '-' ? fill(rest ?? '') : '');
      },
    );

  /** Where one service's variables lead: a reason when that is out of the containers. */
  const leads = (service: Readonly<Record<string, unknown>>, isApp: boolean): Lead | undefined => {
    const built = service['build'] !== undefined;
    const values = new Map<string, string>(built ? containerCommands(path, service).env : []);
    const lists = Array.isArray(service['env_file']) ? service['env_file'] : [service['env_file']];
    for (const entry of lists as unknown[]) {
      const name = isRecord(entry) ? entry['path'] : entry;
      if (typeof name !== 'string') continue;
      if (!existsSync(join(dirname(path), name))) {
        if (isRecord(entry) && entry['required'] === false) continue;
        // Compose stops there, so nothing starts.
        return { reason: `${file} takes settings from ${name}, which isn't in the repository` };
      }
      for (const [key, value] of readEnv(readText(join(dirname(path), name)))) {
        values.set(key, value);
      }
    }
    const written = service['environment'];
    const pairs: [string, unknown][] = Array.isArray(written)
      ? written.map((line): [string, unknown] => {
          const [name = '', ...rest] = String(line).split('=');
          return [name, rest.length === 0 ? undefined : rest.join('=')];
        })
      : isRecord(written)
        ? Object.entries(written)
        : [];
    const interpolated = new Set<string>();
    for (const [name, value] of pairs) {
      // Without a value it is the shell's.
      const text =
        typeof value === 'string' ? value : value == null ? `\${${name}}` : JSON.stringify(value);
      if (text.includes('$')) interpolated.add(name);
      // Only an address needs its shell variables kept away.
      const before = new Set(unset);
      const filled = fill(text);
      values.set(name, filled);
      if (!holdsPlace(name, filled)) {
        for (const key of unset) if (!before.has(key)) unset.delete(key);
      }
    }

    const keys = ['network_mode', 'extra_hosts', 'external_links', 'extends', 'volumes_from'];
    const key = built ? keys.find((one) => one in service) : undefined;
    if (key !== undefined) {
      return {
        reason: `${file} gives the app ${key}, which can lead out of its containers`,
        away: true,
      };
    }
    if (isApp) {
      const far = code.written.find(
        ({ host, fallback }) =>
          !isOwn(host) && !fallback.some((name) => (values.get(name) ?? '') !== ''),
      );
      if (far !== undefined) {
        return {
          reason: `${far.file} has a database's address in it (${far.host || 'no host'})`,
          away: true,
        };
      }
    }

    let found = 0;
    for (const [name, value] of values) {
      if (!holdsPlace(name, value)) continue;
      const host = value.includes('://') ? hostOf(value) : value;
      if (host === '' || !isOwn(host)) {
        return interpolated.has(name) && host === ''
          ? { reason: `${file} takes ${name} from outside the file` }
          : { reason: `${file} sets ${name} to another machine`, away: true };
      }
      found++;
    }
    if (!isApp) return undefined;
    // A file of settings can be copied into the image; what the Compose file sets wins over it.
    for (const { file: from, values: own } of settings) {
      const led = [...own].find(
        ([name, value]) =>
          isPlace(name) &&
          !values.has(name) &&
          value !== '' &&
          !isOwn(value.includes('://') ? hostOf(value) : value),
      );
      if (led !== undefined) {
        return { reason: `${from} has another database's address (${led[0]})`, away: true };
      }
    }
    return found === 0 && !onlySqlite
      ? { reason: `${file} doesn't tell the app where its database is` }
      : undefined;
  };

  const app = appServices[0]?.name ?? '';
  const started = startedServices(path);
  const all: Lead[] = [];
  // The app, then what else is started with it: a migrate service changes tables too.
  for (const [name, service] of started.toSorted(
    ([a], [b]) => Number(b === app) - Number(a === app),
  )) {
    const image = typeof service['image'] === 'string' ? service['image'] : '';
    if (service['build'] === undefined) {
      if (LEADS_AWAY.test(`${image} ${JSON.stringify(service['command'] ?? '')}`)) {
        all.push({ reason: `${file}'s ${name} leads to another machine`, away: true });
        continue;
      }
      if (POSTGRES_IMAGE.test(image) || BACKING_SERVICE.test(image)) continue;
    }
    const lead = leads(service, name === app);
    if (lead !== undefined) all.push(lead);
  }
  const foreign = both ?? all[0]?.reason;
  return {
    ...(foreign === undefined ? {} : { foreign }),
    away: all.some(({ away }) => away === true),
    unset: [...unset],
  };
}

interface Lead {
  readonly reason: string;
  /** To another machine for sure, or to this one outside the containers. */
  readonly away?: boolean;
}
