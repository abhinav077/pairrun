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

import { type ComposeInfo, composeServices } from './detect.js';
import { isRecord, listFiles, readText } from './files.js';
import { type Code, hostOf, readCode } from './node-code.js';
import { Files, type Source } from './node-files.js';
import { isPlace, isSameDatabase, nameKind } from './node-names.js';
import { ADDRESS, followScripts, inScripts } from './node-scripts.js';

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
  /** The variable the app reads the address from; undefined when none was found. */
  readonly urlEnv?: string;
  /** Other variables with an address: they get the same one (`DIRECT_URL`). */
  readonly others: readonly string[];
  /** With plain commands: why the app may use a database that isn't pairrun's. */
  readonly foreign?: string;
  /** With plain commands: why even starting the app could change that database. */
  readonly noStart?: string;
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

/** Those that can run in a container next to the app. */
const OTHER_DATABASES: readonly OtherDatabase[] = [
  [/^(mysql2?|@databases\/mysql|@mikro-orm\/mysql)$/, 'MySQL', /MYSQL/],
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

/** Those that are a service on the internet: no Compose file runs a copy for each side. */
const HOSTED: readonly OtherDatabase[] = [
  [/^@supabase\/(supabase-js|ssr|auth-helpers-\w+)$/, 'Supabase', /SUPABASE/],
  [/^(firebase|firebase-admin|@google-cloud\/(firestore|datastore|spanner))$/, 'Firebase'],
  [/^(@aws-sdk\/(client|lib)-dynamodb|dynamoose|electrodb)$/, 'DynamoDB'],
  [/^(@planetscale\/database|@prisma\/adapter-planetscale)$/, 'PlanetScale', /PLANETSCALE/],
  [/^(@libsql\/client|@prisma\/adapter-libsql|@tursodatabase\/\w+)$/, 'Turso', /TURSO|LIBSQL/],
  [/^(@prisma\/adapter-d1|@tidbcloud\/serverless|@xata\.io\/client)$/, 'a hosted database'],
  [/^(faunadb|fauna|convex|pocketbase|appwrite|node-appwrite)$/, 'a hosted database'],
];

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

const LOCAL = /^(localhost|127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0)$/;
const CHANGES_TABLES =
  /\b(prisma\s+(migrate|db)|drizzle-kit\s+(push|migrate)|knex\s+(migrate|seed)|sequelize(-cli)?\s+db:|typeorm\S*\s+(migration|schema)|migrat\w*|seed\w*|db:(push|reset|setup|sync))\b/i;

export function nodeDatabase(dir: string, commands: NodeCommands): NodeDatabase {
  const files = new Files(dir);
  files.addFolder(dir);
  const seeding = followScripts(dir, commands.seed, files);
  const starting = followScripts(
    dir,
    ['preinstall', 'install', 'postinstall', 'prepare', ...commands.start],
    files,
  );
  files.leaveOutOtherScripts(new Set([...seeding.named, ...starting.named]));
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
      if (found !== undefined && !isOptional(found[2])) return [name, found[1]];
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
  const other =
    named(OTHER_DATABASES) ??
    (speaks('mysql', 'mysql2', 'mariadb', 'mongodb', 'sqlserver', 'mssql', 'cockroachdb')
      ? (['its settings', 'another kind of database'] as const)
      : undefined);
  const sqlite =
    [...packages].some((name) => SQLITE.test(name)) ||
    speaks('sqlite', 'sqlite3', 'better-sqlite3');

  // @vercel/postgres reads this one without the code saying so.
  if (packages.has('@vercel/postgres') || packages.has('@payloadcms/db-vercel-postgres')) {
    if (![...code.addresses.values()].some((count) => count > 0)) {
      (code.addresses as Map<string, number>).set('POSTGRES_URL', 1);
    }
  }
  const read = [...code.addresses]
    .filter(([, count]) => count > 0)
    .toSorted(
      ([a, one], [b, two]) =>
        Number(isSameDatabase(b)) - Number(isSameDatabase(a)) || two - one || a.localeCompare(b),
    );
  const urlEnv = read[0]?.[0];
  const others = [...code.addresses.keys()]
    .filter((name) => name !== urlEnv && isSameDatabase(name))
    .toSorted();
  const given = urlEnv === undefined ? [] : [urlEnv, ...others];

  const inBoth = (containers: boolean): string | undefined => {
    if (files.unread !== undefined) return files.unread;
    const settings = [...packages].find((name) => SETTINGS_ELSEWHERE.test(name));
    if (settings !== undefined) return `${settings} can bring an address from another machine`;
    if (hosted !== undefined)
      return `the app uses ${hosted[1]} (${hosted[0]}), which pairrun can't start a copy of`;
    return (
      code.ownWay ??
      seeding.unread ??
      starting.unread ??
      inScripts([...seeding.scripts, ...starting.scripts], given, containers)
    );
  };

  const plain = (): string | undefined => {
    const both = inBoth(false);
    if (both !== undefined) return both;
    if (other !== undefined)
      return `the app uses ${other[1]} (${other[0]}), and pairrun starts only Postgres with plain commands`;
    if (!postgres) {
      if (!sqlite) return "pairrun didn't find which database the app uses";
      return sqliteElsewhere(files);
    }
    const own = code.written.find(({ fallback }) => !fallback.some((name) => given.includes(name)));
    if (own !== undefined)
      return `${own.file} has a database's address in it (${own.host || 'no host'})`;
    const apart = inSettings.find(({ values }) =>
      [...values].some(
        ([name, value]) =>
          nameKind(name) === 'address' &&
          !given.includes(name) &&
          ADDRESS.test(value) &&
          code.names.has(name),
      ),
    );
    if (apart !== undefined) return `${apart.file} has another database's address`;
    const [host] = code.hosts;
    if (host !== undefined) {
      return `${host.file} takes the database's host from ${host.name ?? 'a setting'}, and pairrun gives the app one address, in one variable`;
    }
    if (code.noAddress !== undefined) return code.noAddress;
    if (urlEnv === undefined)
      return 'no variable was found that the app reads its database address from';
    return undefined;
  };

  const foreign = plain();
  const leads = [...code.names].filter(
    (name) => foreign !== undefined || !postgres || !given.includes(name),
  );
  const changes =
    starting.scripts.find(({ text }) => CHANGES_TABLES.test(text))?.from ??
    code.changesTables ??
    [...packages].find((name) => TABLES_AT_START.test(name));
  // Where the app would go with nothing in its shell: an address in the code, or in a committed file.
  const inFiles = inSettings.find(({ values }) =>
    [...values].some(([name, value]) => value !== '' && isPlace(name)),
  );
  const reaches = (isOwn: (host: string) => boolean): string | undefined =>
    code.ownWay ??
    code.written.find(({ host }) => !isOwn(host))?.file ??
    code.noAddress ??
    inFiles?.file;
  const noStart = (why: string, isOwn: (host: string) => boolean): string | undefined => {
    const place = reaches(isOwn);
    return changes === undefined || place === undefined
      ? undefined
      : `starting the app can change its tables (${changes}), and that may not be pairrun's database: ${why}`;
  };
  const stop = foreign === undefined ? undefined : noStart(foreign, () => false);

  return {
    postgres,
    ...(urlEnv === undefined ? {} : { urlEnv }),
    others,
    ...(foreign === undefined ? {} : { foreign }),
    ...(stop === undefined ? {} : { noStart: stop }),
    unset: shellNames(leads),
    compose: (info) => {
      const answer = inCompose(
        dir,
        info,
        code,
        inSettings,
        inBoth(true),
        sqlite && !postgres && other === undefined,
      );
      const halt = answer.foreign === undefined ? undefined : noStart(answer.foreign, answer.isOwn);
      return {
        ...(answer.foreign === undefined ? {} : { foreign: answer.foreign }),
        ...(halt === undefined ? {} : { noStart: halt }),
        unset: shellNames(answer.unset),
      };
    },
  };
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
        /^(config|database|db|ormconfig|knexfile|sequelize|\.sequelizerc|default|production|development)(\.(json|ya?ml|json5))?$/.test(
          basename(path),
        ),
      )
      .map((path) => ({ path, text: readText(path) })),
  );
}

/** A SQLite file that isn't in pairrun's own copy of the app. */
function sqliteElsewhere(files: Files): string | undefined {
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
        isPlace(name) && /^(file:|sqlite:(\/\/)?)?(\/|~|\.\.\/\.\.\/\.\.)/.test(value),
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

function inCompose(
  dir: string,
  { file, appServices }: ComposeInfo,
  code: Code,
  settings: readonly EnvFile[],
  both: string | undefined,
  onlySqlite: boolean,
): {
  readonly foreign?: string;
  readonly unset: readonly string[];
  readonly isOwn: (host: string) => boolean;
} {
  const path = join(dir, file);
  const services = composeServices(path) ?? new Map<string, never>();
  // In a container `localhost` is the container itself.
  const isOwn = (host: string): boolean =>
    host.split(',').every((one) => {
      const name = one.trim().replace(/:\d+$/, '');
      return services.has(name) || LOCAL.test(name);
    });
  const service: Readonly<Record<string, unknown>> = {
    ...services.get(appServices[0]?.name ?? ''),
  };
  const unset = new Set<string>();
  const answer = (foreign?: string): ReturnType<typeof inCompose> => ({
    ...(foreign === undefined ? {} : { foreign }),
    unset: [...unset],
    isOwn,
  });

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
        if (isPlace(key) || new RegExp(`(^|@)\\$\\{?${key}\\b`).test(value)) unset.add(key);
        return beside.get(key) ?? (operator === '-' ? fill(rest ?? '') : '');
      },
    );

  const values = new Map<string, string>();
  const lists = Array.isArray(service['env_file']) ? service['env_file'] : [service['env_file']];
  for (const entry of lists as unknown[]) {
    const name = isRecord(entry) ? entry['path'] : entry;
    if (typeof name !== 'string') continue;
    if (!existsSync(join(dirname(path), name))) {
      if (isRecord(entry) && entry['required'] === false) continue;
      return answer(`${file} takes settings from ${name}, which isn't in the repository`);
    }
    for (const [key, value] of readEnv(readText(join(dirname(path), name)))) values.set(key, value);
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
    values.set(name, fill(text));
    if (!isPlace(name)) for (const key of unset) if (!before.has(key)) unset.delete(key);
  }

  if (both !== undefined) return answer(both);
  for (const key of ['network_mode', 'extra_hosts', 'external_links', 'extends', 'volumes_from']) {
    if (key in service)
      return answer(`${file} gives the app ${key}, which can lead out of its containers`);
  }
  const far = code.written.find(
    ({ host, fallback }) =>
      !isOwn(host) && !fallback.some((name) => (values.get(name) ?? '') !== ''),
  );
  if (far !== undefined)
    return answer(`${far.file} has a database's address in it (${far.host || 'no host'})`);

  let found = 0;
  for (const [name, value] of values) {
    if (!isPlace(name)) continue;
    const host = value.includes('://') ? hostOf(value) : value;
    if (host === '' || !isOwn(host)) {
      return answer(
        interpolated.has(name) && host === ''
          ? `${file} takes ${name} from outside the file`
          : `${file} sets ${name} to another machine`,
      );
    }
    found++;
  }
  // A file of settings can be copied into the image; what the Compose file sets wins over it.
  for (const { file: from, values: own } of settings) {
    const led = [...own].find(
      ([name, value]) =>
        isPlace(name) &&
        !values.has(name) &&
        value !== '' &&
        !isOwn(value.includes('://') ? hostOf(value) : value),
    );
    if (led !== undefined) return answer(`${from} has another database's address (${led[0]})`);
  }
  if (found === 0 && !onlySqlite) {
    return answer(`${file} doesn't tell the app where its database is`);
  }
  return answer();
}
