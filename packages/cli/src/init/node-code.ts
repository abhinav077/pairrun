/** What a Node app's code says about the databases it connects to (spec §13 M36). */

import { basename } from 'node:path';

import { type Files, importsOf, inBrackets, packageName, type Source } from './node-files.js';
import { NAME, nameKind, SQLITE_PLACE } from './node-names.js';
import { ADDRESS } from './node-scripts.js';

/** A place the code names itself. `fallback` are the variables that win over it when they are set. */
interface Written {
  readonly file: string;
  readonly host: string;
  /** In capitals, like the words in the names of variables: MYSQL. */
  readonly scheme: string;
  readonly fallback: readonly string[];
}

export interface Code {
  readonly addresses: ReadonlyMap<string, number>;
  /** Files that read a host, and not an address: name of the variable, or undefined for a setting. */
  readonly hosts: readonly { readonly file: string; readonly name?: string }[];
  readonly names: ReadonlySet<string>;
  /** Variables read as another database's whole address, like CLICKHOUSE_URL. */
  readonly urls: ReadonlySet<string>;
  readonly written: readonly Written[];
  /** Addresses the code connects with even when they aren't set, and the file that does. */
  readonly needed: ReadonlyMap<string, string>;
  /** Variables that say where a SQLite file is. */
  readonly sqlitePlaces: ReadonlySet<string>;
  /** Uses Firebase's databases, and not only its sign-in. */
  readonly firestore: boolean;
  /** Whatever the variables say, the code can go elsewhere. */
  readonly ownWay?: string;
  /** A connection with neither an address nor a host: the driver takes PGHOST, or localhost. */
  readonly noAddress?: string;
  /** A connection to MySQL made from anything but one address: from a host, or from nothing. */
  readonly mysqlInParts?: string;
  /** Code that makes or changes tables, outside the seed and the migrations. */
  readonly changesTables?: string;
  /** Names of drivers the settings pick by a word, like `dialect: 'mysql'`. */
  readonly dialects: ReadonlySet<string>;
  readonly imports: ReadonlySet<string>;
}

const READ = (name: string): RegExp =>
  new RegExp(
    `(?:\\benv|\\bENV|\\bprivateEnv|\\bstaticEnv)\\s*(?:\\?\\.|!?\\.|(?:\\?\\.)?\\[\\s*['"\`])\\s*${name}\\b|\\b(?:env|get\\w{0,30}|requireEnv|required|str|string)(?:<[^>]{0,200}>)?\\(\\s*['"\`]${name}['"\`]|["']?use_env_variable["']?\\s*:\\s*["']${name}["']`,
  );

/** `const { DATABASE_URL } = process.env`. */
function takenApart(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/\}\s*=\s*(?:[\w.]*\b)?env\b/g)].flatMap(({ index }) => {
      const before = text.slice(Math.max(0, index - 3000), index);
      return before.slice(before.lastIndexOf('{')).match(NAME) ?? [];
    }),
  );
}

/** A connection made with a variable, whatever its name: `new Pool({ connectionString: process.env.DB })`. */
const CONNECTS_WITH =
  /(?:\bconnectionString\s*:|\bdbCredentials\s*:\s*\{\s*url\s*:|\bnew\s+(?:[\w$]+\.)?(?:Pool|Client|Sequelize)\(|\b(?:postgres|neon|drizzle|pgp)\()\s*(?:process\.)?env(?:\.|\[\s*['"`])(\w+)(?!\w|['"`\]]*\s*(?:[=!]==?|\?(?![?.])|&&))/g;
const SQL_PACKAGE =
  /['"](pg|pg-promise|postgres|sequelize|knex|typeorm|drizzle-orm[\w/-]*|drizzle-kit|@neondatabase\/serverless|@vercel\/postgres)['"]/;

/** Whether the code does something else when the variable isn't set, so it is fine without it. */
function isChecked(name: string, text: string): boolean {
  return new RegExp(
    `\\b${name}\\b['"\`\\])!]*\\s*(?:\\?(?![.?:])|&&|\\)\\s*(?:\\{|return\\b|&&)|(?:\\?\\?|\\|\\|)\\s*(?:process\\.)?env\\b)|(?:!\\s*|\\bif\\s*\\(\\s*)[\\w.]*\\b${name}\\b`,
  ).test(text);
}

/** `if (DATABASE_URL) { … } else { … }`, `DATABASE_URL ? … : …`: the rest is for when it isn't set. */
function chooses(name: string, text: string): boolean {
  return new RegExp(`\\b${name}\\b['"\`\\])!]*\\s*(?:\\?(?![.?:])|(?<=\\)\\s*)\\{)`).test(text);
}

/** Whether the code uses a host, or parts of an address, only when the variable isn't set. */
function decides(name: string, text: string): boolean {
  return new RegExp(
    `\\b${name}\\b['"\`\\])!]*\\s*(?:\\?(?![.?:])|&&|\\)\\s*(?:\\{|return\\b)|(?:\\|\\||\\?\\?)=?\\s*(?:\`|(?!process|env)[\\w$(]))|!\\s*[\\w.]*\\b${name}\\b(?!['"\\])]*\\)\\s*\\{?\\s*throw)`,
  ).test(text);
}

const KEYS_OF_A_CONNECTION = /["']?\b(database|dbname|dbName|user|username)["']?\s*[:,}]/;
const SAYS_WHERE =
  /connectionString|\bhost(name)?\b|\bHOST\b|\burl\b|\buri\b|clientUrl|socketPath|\.\.\.|\breplication\b|use_env_variable|\bstream\b/;

/** A connection whose settings have no address and no host: the driver looks for one. */
function withoutPlace(text: string, chosen: boolean): string | undefined {
  const made =
    /\bnew\s+(?:[\w$]+\.)?(Pool|Client|DataSource|Sequelize)\s*\(\s*\{|\bforRoot\w*\(\s*\{|["']?\bconnection["']?\s*:\s*\{/g;
  for (const match of chosen ? [] : text.matchAll(made)) {
    const settings = inBrackets(text, match.index + match[0].length - 1);
    if (SAYS_WHERE.test(settings)) continue;
    const isPg = /^(Pool|Client)$/.test(match[1] ?? '') && SQL_PACKAGE.test(text);
    if (isPg || (match[1] !== 'Client' && KEYS_OF_A_CONNECTION.test(settings))) {
      return 'connects without an address';
    }
  }
  // new Sequelize('shop', 'me', 'secret', { dialect: 'postgres' })
  const positional = /\bnew\s+(?:[\w$]+\.)?Sequelize\s*\((?=\s*[^\s{)])/g;
  for (const match of chosen ? [] : text.matchAll(positional)) {
    const settings = inBrackets(text, match.index + match[0].length - 1);
    const last = settings.indexOf('{');
    if (/\bdialect\b/.test(settings) && !SAYS_WHERE.test(settings)) {
      const commas = settings.slice(0, last === -1 ? undefined : last).split(',').length - 1;
      if (commas >= 3) return 'connects without an address';
    }
  }
  if (/\bdbName\s*:/.test(text) && /mikro-?orm|PostgreSqlDriver/i.test(text)) {
    if (!SAYS_WHERE.test(text)) return 'connects without an address';
  }
  // knexfile.js and Sequelize's config.js: the variable is often only for production.
  for (const match of text.matchAll(/["']?\bdevelopment["']?\s*:\s*\{/g)) {
    const settings = inBrackets(text, match.index + match[0].length - 1);
    const isRead = [...(settings.match(NAME) ?? [])].some((name) => nameKind(name) === 'address');
    if (
      !isRead &&
      /["']?\b(database|dbname|dbName|filename)["']?\s*:/.test(settings) &&
      !/\.\.\.|connectionString|\burl\b|use_env_variable|\bfilename\b/.test(settings)
    ) {
      return "has settings for development that don't use the variable";
    }
  }
  return undefined;
}

export function readCode(files: Files, extra: readonly Source[]): Code {
  const addresses = new Map<string, number>();
  const hosts: { file: string; name?: string }[] = [];
  const names = new Set<string>();
  const urls = new Set<string>();
  const written: Written[] = [];
  const dialects = new Set<string>();
  const imports = new Set<string>();
  const needed = new Map<string, string>();
  const checked = new Set<string>();
  const sqlitePlaces = new Set<string>();
  let firestore = false;
  let ownWay: string | undefined;
  let noAddress: string | undefined;
  let mysqlInParts: string | undefined;
  let changesTables: string | undefined;

  for (const { path, text } of [...files.sources.values(), ...extra]) {
    const file = files.show(path);
    const mine = new Set((text.match(NAME) ?? []).filter((name) => nameKind(name) !== undefined));
    const apart = takenApart(text);
    const isRead = (name: string): boolean => apart.has(name) || READ(name).test(text);
    const readHere: string[] = [];
    if (SQL_PACKAGE.test(text)) {
      for (const [, name = ''] of text.matchAll(CONNECTS_WITH)) {
        if (nameKind(name) !== undefined) continue;
        names.add(name);
        readHere.push(name);
        addresses.set(name, (addresses.get(name) ?? 0) + 1);
        needed.set(name, file);
      }
    }
    for (const name of new Set(text.match(NAME) ?? [])) {
      if (SQLITE_PLACE.test(name) && isRead(name)) sqlitePlaces.add(name);
    }
    firestore ||=
      /\b(getFirestore|initializeFirestore|getDatabase)\b|\bfirestore\s*\(|\bnew\s+Firestore\b/.test(
        text,
      );
    for (const name of mine) {
      if (nameKind(name) === 'address' || isRead(name)) names.add(name);
      if (nameKind(name) === 'other' && /_(URL|URI|DSN|CONNECTION)/.test(name) && isRead(name)) {
        urls.add(name);
      }
      if (nameKind(name) !== 'address') continue;
      const read = isRead(name);
      if (read) {
        readHere.push(name);
        // A file to download, like GEO_DATABASE_URL, isn't a database to connect to.
        if (
          !/(^|_)GEO/.test(name) &&
          !new RegExp(`\\b${name}\\b[^\\n]{0,80}https?://`).test(text)
        ) {
          needed.set(name, file);
        }
      }
      if (isChecked(name, text)) checked.add(name);
      addresses.set(name, (addresses.get(name) ?? 0) + (read ? weight(path) : 0));
    }
    for (const target of importsOf(text)) {
      if (!target.startsWith('.')) imports.add(packageName(target));
    }
    for (const [, word = ''] of text.matchAll(
      /["']?\b(?:dialect|client|type|provider|driver)["']?\s*[:=]\s*['"](\w[\w-]*)['"]/g,
    )) {
      dialects.add(word);
    }

    // The variable wins over what's written after `??`, `||` or in `.default(…)`.
    for (const match of text.matchAll(new RegExp(`(['"\`])(${ADDRESS.source})`, 'g'))) {
      const before = text.slice(Math.max(0, match.index - 240), match.index);
      if (/\bplaceholder["']?\s*[=:]\s*\{?\s*$/i.test(before)) continue;
      const fallback = winners(before);
      const host = hostOf(match[2] ?? '');
      if (host.includes('${') && fallback.length === 0) {
        noAddress ??= `${file} puts the database's address together from parts`;
        continue;
      }
      const scheme = (match[2] ?? '').split(':')[0]?.toUpperCase() ?? '';
      written.push({ file, host, scheme, fallback });
    }
    if (/(['"`])(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?):\/\/\1\s*\+/.test(text)) {
      noAddress ??= `${file} puts the database's address together from parts`;
    }
    for (const match of text.matchAll(
      /\b(\w{0,40}host(?:name)?)["']?\s*[:=]\s*(['"`])([^'"`\n$]+)\2/gi,
    )) {
      const [, name = '', , host = ''] = match;
      if (host === '0.0.0.0') continue;
      const around = text.slice(Math.max(0, match.index - 250), match.index + 250);
      if (
        nameKind(name) === 'host' ||
        (/^(host(name)?|(db|database|pg|postgres|sql)_?host(name)?)$/i.test(name) &&
          /["']?\b(database|dbname|dialect|dbName)["']?\s*:/.test(around))
      ) {
        written.push({ file, host, scheme: '', fallback: [] });
      }
    }

    const onlyWhenSet = (name: string): boolean =>
      readHere.length > 0 && new RegExp(`\\b${name}\\b['"\`\\])!]*\\s*\\?(?![.?:])`).test(text);
    const hostNames = [...mine].filter(
      (name) => nameKind(name) === 'host' && isRead(name) && !onlyWhenSet(name),
    );
    // With an address in the same file, the host counts unless the address decides about it.
    if (!readHere.some((name) => decides(name, text))) {
      for (const name of hostNames) hosts.push({ file, name });
      if (
        /\bhost\s*:\s*[\w.]*\b(db|database|postgres|pg|sql)(Config)?\.host(name)?\b/i.test(text)
      ) {
        hosts.push({ file });
      }
    }

    for (const name of mine) {
      if (nameKind(name) === 'cache') continue;
      if (
        new RegExp(`\\benv(?:\\.${name}|\\[\\s*['"\`]${name}['"\`]\\s*\\])\\s*=(?![=>])`).test(text)
      ) {
        ownWay ??= `${file} sets ${name} itself`;
      }
    }
    if (
      /\bdotenv|\bloadEnv|\benvConfig\b/.test(text) &&
      /\boverride\s*:\s*(true|!0)|\b(config|configDotenv|loadEnv\w*)\s*\(\s*\{[^{}]{0,400}\boverride\s*:\s*(?!false\b|!1)\S/.test(
        text,
      )
    ) {
      ownWay ??= `${file} loads a file of settings that wins over the address pairrun gives the app (override)`;
    }
    if (
      /\benv\s*\[\s*[A-Za-z_$][\w$.]*\s*\]\s*=(?![=>])/.test(text) &&
      !/!\s*(process\.)?env\s*\[|\benv\s*\[[^\]\n]+\]\s*([=!]==?\s*(undefined|null)|\?\?)|\bin\s+(process\.)?env\b|hasOwn/.test(
        text,
      )
    ) {
      ownWay ??= `${file} sets the app's variables from something else`;
    }
    if (/\bObject\.assign\(\s*process\.env\b/.test(text)) {
      ownWay ??= `${file} changes the app's variables (Object.assign(process.env, …))`;
    }
    if (
      /\benv\s*\[\s*(?!['"])/.test(text) &&
      /`[^`\n]*\$\{[^`\n]*(DATABASE|DB|POSTGRES|PG)[A-Z_]*`/.test(text)
    ) {
      ownWay ??= `${file} makes up the name of the variable it reads the address from`;
    }
    if (/['"](pg|postgres|@neondatabase\/serverless|@vercel\/postgres)['"]/.test(text)) {
      noAddress ??= emptyConnection(text) ? `${file} connects without an address` : undefined;
    }
    if (/['"](mysql2?(\/promise)?|@databases\/mysql)['"]/.test(text)) {
      const readsOne = [...mine].some((name) => isAddress(name) && isRead(name));
      if (mysqlWithoutAddress(text, readsOne)) {
        mysqlInParts ??= `${file} connects to MySQL without an address in one variable`;
      }
    }
    const unplaced = withoutPlace(
      text,
      readHere.some((name) => chooses(name, text)),
    );
    if (unplaced !== undefined) noAddress ??= `${file} ${unplaced}`;
    if (!/seed|migrat/i.test(file)) {
      const change =
        /\bsynchronize\s*:\s*(?!false)\w|\bmigrationsRun\s*:\s*(?!false)\w|\bmigrate\.latest\s*\(|\bmigrateToLatest\b|\brunMigrations\s*\(|\bsequelize\.sync\s*\(|\.sync\(\s*\{\s*(alter|force)\b|\bCREATE\s+TABLE\b|\b(DROP|TRUNCATE)\s+TABLE\b|\bawait\s+migrate\s*\(|\bprisma\s+(migrate|db\s+push)\b/i.exec(
          text,
        );
      if (change !== null) changesTables ??= file;
    }
  }
  for (const name of checked) needed.delete(name);
  return {
    addresses,
    needed,
    sqlitePlaces,
    firestore,
    hosts,
    names,
    urls,
    written,
    dialects,
    imports,
    ...(ownWay === undefined ? {} : { ownWay }),
    ...(noAddress === undefined ? {} : { noAddress }),
    ...(mysqlInParts === undefined ? {} : { mysqlInParts }),
    ...(changesTables === undefined ? {} : { changesTables }),
  };
}

/**
 * The variables that win over an address written right after this text: `A ?? B ?? '…'`,
 * `A ? A : '…'`, `A: z.string().default('…')`, `A: str({ default: '…' })` and `get('A', '…')`.
 */
function winners(before: string): string[] {
  const names = (text: string): string[] =>
    (text.match(NAME) ?? []).filter((name) => nameKind(name) !== undefined);
  // Backwards over `A ?? env.B || `, one operand at a time.
  let rest = before;
  let operands = '';
  for (;;) {
    const sign = /(?:\?\?|\|\|)=?\s*$/.exec(rest);
    if (sign === null) break;
    rest = rest.slice(0, sign.index).trimEnd();
    const operand = /[\w$.!()[\]'"]*(?:\?\.[\w$.!()[\]'"]*)*$/.exec(rest)?.[0] ?? '';
    if (operand === '') break;
    operands = `${operand} ${operands}`;
    rest = rest.slice(0, rest.length - operand.length);
  }
  if (operands !== '') return names(operands);
  const found = [
    // The condition is the variable itself: `VERCEL ? DATABASE_URL : '…'` isn't.
    String.raw`\b([A-Z][A-Z0-9_]*)\s*\?\s*[\w$.]*\b\1!?\s*:\s*$`,
    String.raw`\b[A-Z][A-Z0-9_]*['"]?\s*:\s*[\w$.()\s'"]*\.(?:default|catch)\(\s*$`,
    String.raw`\b[A-Z][A-Z0-9_]*['"]?\s*:\s*\w+\(\s*\{[^{}]*\b(?:default|devDefault)\s*:\s*$`,
    String.raw`\(\s*['"][A-Z][A-Z0-9_]*['"]\s*,\s*$`,
  ]
    .map((pattern) => new RegExp(pattern).exec(before)?.[0])
    .find((text) => text !== undefined);
  return found === undefined ? [] : names(found);
}

/** The ORM's own settings say best which variable it is. */
function weight(path: string): number {
  return /\.prisma$|^(prisma|drizzle)\.config\./.test(basename(path)) ? 10 : 1;
}

/** `new Pool()`, `new Client({ max: 5 })`, `postgres()`: no address, so the driver looks for one. */
function emptyConnection(text: string): boolean {
  if (/\bpostgres\(\s*\)/.test(text) && /['"]postgres['"]/.test(text)) return true;
  return [
    ...text.matchAll(/\bnew\s+(?:[\w$]+\.)?(?:Pool|Client)\s*\(\s*(\{[^{}]{0,2000}\})?\s*\)/g),
  ].some(([, options = '']) => !/connectionString|\bhost\b|\.\.\./.test(options));
}

/** A variable with a whole address: DATABASE_URL, MYSQL_URL. */
const isAddress = (name: string): boolean =>
  nameKind(name) === 'address' || (nameKind(name) === 'other' && /_(URL|URI|DSN)/.test(name));

/**
 * `createPool({ user, database })`, `createConnection()`: the driver takes localhost. An address is
 * fine when it is in the call, or in the same file (`createPool(url)`).
 */
function mysqlWithoutAddress(text: string, readsOne: boolean): boolean {
  if (/\bcreatePoolCluster\s*\(/.test(text)) return true;
  return [...text.matchAll(/\bcreate(?:Connection|Pool)\s*\(/g)].some((match) => {
    const settings = inBrackets(text, match.index + match[0].length - 1);
    if ((settings.match(NAME) ?? []).some(isAddress)) return false;
    const inParts = /^\(\s*(?:\{|\))/.test(settings);
    return !readsOne || (inParts && !/\buri\b/.test(settings));
  });
}

export function hostOf(address: string): string {
  const inside = /:\/\/(?:[^@/]*@)?([^/?;]*)/.exec(address)?.[1] ?? '';
  return inside.replace(/:\d+$/, '');
}
