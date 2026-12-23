/** What the names of an app's variables say (spec §13 M36): `DATABASE_URL`, `DB_HOST`, `MONGODB_URI`. */

export const NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*\b/g;
const SQL_WORDS = new Set(
  'DATABASE DB POSTGRES POSTGRESQL PG PSQL PRISMA DRIZZLE NEON SQL TYPEORM'.split(' '),
);
/** Words that say which way to the same database, or which of its copies. */
const SAME_DATABASE = new Set(
  `URL URI DSN CONNECTION CONNECTIONSTRING CONNSTRING CONN STRING POOL POOLED POOLER POOLING UNPOOLED NON
  DIRECT SHADOW READ ONLY READONLY WRITE WRITER REPLICA PRIMARY MAIN MIGRATION MIGRATIONS MIGRATE TEST DEV
  DEVELOPMENT PROD PRODUCTION STAGING PREVIEW PRIVATE PUBLIC INTERNAL ADMIN APP LOCAL API WEB BACKEND
  SERVER`.split(/\s+/),
);
/** DIRECT_URL, MIGRATION_URL: addresses only when nothing else is in the name. */
const HINTS = new Set('DIRECT SHADOW REPLICA MIGRATION MIGRATIONS MIGRATE'.split(' '));
const OTHER_WORDS = new Set(
  'MONGO MONGODB MYSQL MARIADB MSSQL SQLSERVER ORACLE TURSO LIBSQL PLANETSCALE CASSANDRA NEO4J COUCHDB COUCHBASE CLICKHOUSE INFLUX INFLUXDB SURREAL SURREALDB DYNAMODB FIREBASE FIRESTORE'.split(
    ' ',
  ),
);
/** Stores that a seed rarely empties: only the shell's address is kept away. */
const CACHE_WORDS = new Set('REDIS KV UPSTASH VALKEY'.split(' '));
const URL_WORDS = new Set('URL URI DSN CONNECTION CONNECTIONSTRING CONNSTRING CONN'.split(' '));
const HOST_WORDS = new Set('HOST HOSTNAME SERVER SOCKET INSTANCE ENDPOINT CLUSTER'.split(' '));
/** Not an address, whatever else the name says: DB_CONNECTION_TIMEOUT, INVALID_DATABASE_URL. */
const NOT_AN_ADDRESS =
  /(^|_)(TIMEOUT|LIMIT|MAX|MIN|RETRY|RETRIES|COUNT|SIZE|ERROR|INVALID|MISSING|NO|TTL|REGEX|PATTERN|PREFIX|PLACEHOLDER|EXAMPLE|DEFAULT|KEY|NAME|TYPE|ENABLED|SSL|PORT|FAILED|EVENT|AUTH|DOCS|API|JWT|TOKEN|CHECK|IDENTITY|BIN|BASE)(_|$)/;

/** The name without what says nothing about the place: POSTGRES_URL_NO_SSL, API_DATABASE_URL. */
const plain = (name: string): string => name.replace(/_NO_SSL$/, '').replace(/^API_/, '');

type NameKind = 'address' | 'host' | 'other' | 'cache' | undefined;

/** What a variable's name says it holds. */
export function nameKind(written: string): NameKind {
  const name = plain(written);
  if (/^(PGHOST|PGHOSTADDR|PGSERVICE|INSTANCE_(UNIX_SOCKET|CONNECTION_NAME))$/.test(name)) {
    return 'host';
  }
  if (NOT_AN_ADDRESS.test(name)) return undefined;
  const words = name.split('_');
  const has = (set: ReadonlySet<string>): boolean => words.some((word) => set.has(word));
  const place = has(URL_WORDS) || has(HOST_WORDS);
  if (has(CACHE_WORDS) && place) return 'cache';
  if (has(OTHER_WORDS) && place) return 'other';
  if (/^CONNECTION_?(STRING|URL|URI)$/.test(name)) return 'address';
  if (name === 'DATABASEURL' || name === 'DBURL') return 'address';
  // SUPABASE_URL is the service's web address; SUPABASE_DB_URL is Postgres's.
  if (words.includes('SUPABASE') && !words.includes('DB') && !words.includes('DATABASE')) {
    return place ? 'other' : undefined;
  }
  if (!has(SQL_WORDS)) {
    return has(HINTS) && has(URL_WORDS) && isSameDatabase(name) ? 'address' : undefined;
  }
  if (has(URL_WORDS)) return 'address';
  return has(HOST_WORDS) ? 'host' : undefined;
}

/**
 * Whether an address is for the app's one database, by its name. GEO_DATABASE_URL may be anything, a
 * file to download too, so it doesn't get the address: only the shell's is kept away.
 */
export function isSameDatabase(name: string): boolean {
  return plain(name)
    .split('_')
    .every((word) => SQL_WORDS.has(word) || SAME_DATABASE.has(word));
}

/** A variable that says where an app keeps its SQLite file: DB_PATH, SQLITE_FILE. */
export const SQLITE_PLACE =
  /(^|_)(DB|DATABASE|SQLITE\d?)(_\w+)?_(PATH|FILE|FILENAME|FILEPATH|DIR|FOLDER|STORAGE|LOCATION)$|^(DATA_(DIR|PATH)|SQLITE(_DB)?)$/;

/** Whether a variable's name says it holds the place of a database. */
export const isPlace = (name: string): boolean => {
  const kind = nameKind(name);
  return kind !== undefined && kind !== 'cache';
};
