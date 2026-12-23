/** What a Node app's code says about the databases it connects to (spec §13 M36). */

import { basename } from 'node:path';

import { type Files, importsOf, packageName, type Source } from './node-files.js';
import { NAME, nameKind } from './node-names.js';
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
  /** Whatever the variables say, the code can go elsewhere. */
  readonly ownWay?: string;
  /** A connection with neither an address nor a host: the driver takes PGHOST, or localhost. */
  readonly noAddress?: string;
  /** Code that makes or changes tables, outside the seed and the migrations. */
  readonly changesTables?: string;
  /** Names of drivers the settings pick by a word, like `dialect: 'mysql'`. */
  readonly dialects: ReadonlySet<string>;
  readonly imports: ReadonlySet<string>;
}

const READ = (name: string): RegExp =>
  new RegExp(
    `(?:\\benv|\\bENV|\\bprivateEnv|\\bstaticEnv)\\s*(?:\\?\\.|!?\\.|(?:\\?\\.)?\\[\\s*['"\`])\\s*${name}\\b|\\b(?:env|get|getOrThrow|getenv|getEnv|requireEnv|required|str|string)(?:<[^>]*>)?\\(\\s*['"\`]${name}['"\`]|\\{[^{}]*\\b${name}\\b[^{}]*\\}\\s*=\\s*(?:[\\w.]*\\b)?env\\b|["']?use_env_variable["']?\\s*:\\s*["']${name}["']`,
  );

export function readCode(files: Files, extra: readonly Source[]): Code {
  const addresses = new Map<string, number>();
  const hosts: { file: string; name?: string }[] = [];
  const names = new Set<string>();
  const urls = new Set<string>();
  const written: Written[] = [];
  const dialects = new Set<string>();
  const imports = new Set<string>();
  let ownWay: string | undefined;
  let noAddress: string | undefined;
  let changesTables: string | undefined;

  for (const { path, text } of [...files.sources.values(), ...extra]) {
    const file = files.show(path);
    const mine = new Set((text.match(NAME) ?? []).filter((name) => nameKind(name) !== undefined));
    const readHere: string[] = [];
    for (const name of mine) {
      if (nameKind(name) === 'address' || READ(name).test(text)) names.add(name);
      if (
        nameKind(name) === 'other' &&
        /_(URL|URI|DSN|CONNECTION)/.test(name) &&
        READ(name).test(text)
      ) {
        urls.add(name);
      }
      if (nameKind(name) !== 'address') continue;
      const read = READ(name).test(text);
      if (read) readHere.push(name);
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
      const fallback = winners(before);
      const host = hostOf(match[2] ?? '');
      if (host.includes('${') && fallback.length === 0) {
        noAddress ??= `${file} puts the database's address together from parts`;
        continue;
      }
      const scheme = (match[2] ?? '').split(':')[0]?.toUpperCase() ?? '';
      written.push({ file, host, scheme, fallback });
    }
    for (const match of text.matchAll(/["']?\bhost(?:name)?["']?\s*:\s*(['"])([^'"\n]+)\1/g)) {
      const around = text.slice(Math.max(0, match.index - 250), match.index + 250);
      if (/["']?\b(database|dbname|dialect|dbName)["']?\s*:/.test(around)) {
        written.push({ file, host: match[2] ?? '', scheme: '', fallback: [] });
      }
    }

    const hostNames = [...mine].filter(
      (name) => nameKind(name) === 'host' && READ(name).test(text),
    );
    if (readHere.length === 0) {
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
    if (/\bdotenv|\bloadEnv|\benvConfig\b/.test(text) && /\boverride\s*:\s*(true|!0)/.test(text)) {
      ownWay ??= `${file} loads a file of settings that wins over the address pairrun gives the app (override: true)`;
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
    if (!/seed|migrat/i.test(file)) {
      const change =
        /\bsynchronize\s*:\s*(?!false)\w|\bmigrationsRun\s*:\s*(?!false)\w|\bmigrate\.latest\s*\(|\bmigrateToLatest\b|\brunMigrations\s*\(|\bsequelize\.sync\s*\(|\.sync\(\s*\{\s*(alter|force)\b|\bCREATE\s+TABLE\b|\b(DROP|TRUNCATE)\s+TABLE\b|\bawait\s+migrate\s*\(|\bprisma\s+(migrate|db\s+push)\b/i.exec(
          text,
        );
      if (change !== null) changesTables ??= file;
    }
  }
  return {
    addresses,
    hosts,
    names,
    urls,
    written,
    dialects,
    imports,
    ...(ownWay === undefined ? {} : { ownWay }),
    ...(noAddress === undefined ? {} : { noAddress }),
    ...(changesTables === undefined ? {} : { changesTables }),
  };
}

/**
 * The variables that win over an address written right after this text: `A ?? B ?? '…'`,
 * `A ? A : '…'`, `A: z.string().default('…')`, `A: str({ default: '…' })` and `get('A', '…')`.
 */
function winners(before: string): string[] {
  const operand = String.raw`[\w$.!?()[\]'"]*[\w)\]!'"]`;
  const found = [
    String.raw`(?:${operand}\s*(?:\?\?|\|\|)=?\s*)+$`,
    String.raw`[\w$.]*\b[A-Z][A-Z0-9_]*\s*\?\s*[\w$.!]+\s*:\s*$`,
    String.raw`\b[A-Z][A-Z0-9_]*['"]?\s*:\s*[\w$.()\s'"]*\.(?:default|catch)\(\s*$`,
    String.raw`\b[A-Z][A-Z0-9_]*['"]?\s*:\s*\w+\(\s*\{[^{}]*\b(?:default|devDefault)\s*:\s*$`,
    String.raw`\(\s*['"][A-Z][A-Z0-9_]*['"]\s*,\s*$`,
  ]
    .map((pattern) => new RegExp(pattern).exec(before)?.[0])
    .find((text) => text !== undefined);
  return (found?.match(NAME) ?? []).filter((name) => nameKind(name) !== undefined);
}

/** The ORM's own settings say best which variable it is. */
function weight(path: string): number {
  return /\.prisma$|^(prisma|drizzle)\.config\./.test(basename(path)) ? 10 : 1;
}

/** `new Pool()`, `new Client({ max: 5 })`, `postgres()`: no address, so the driver looks for one. */
function emptyConnection(text: string): boolean {
  if (/\bpostgres\(\s*\)/.test(text) && /['"]postgres['"]/.test(text)) return true;
  return [...text.matchAll(/\bnew\s+(?:[\w$]+\.)?(?:Pool|Client)\s*\(\s*(\{[^{}]*\})?\s*\)/g)].some(
    ([, options = '']) => !/connectionString|\bhost\b|\.\.\./.test(options),
  );
}

export function hostOf(address: string): string {
  const inside = /:\/\/(?:[^@/]*@)?([^/?;]*)/.exec(address)?.[1] ?? '';
  return inside.replace(/:\d+$/, '');
}
