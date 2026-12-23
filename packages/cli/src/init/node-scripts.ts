/** The scripts of a package.json, with everything they call (spec §13 M36). */

import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { isDirectory, listFiles, readText } from './files.js';
import {
  BUILT,
  CODE,
  type Files,
  importsOf,
  insideFolder,
  readPackage,
  real,
  resolveImport,
  stem,
} from './node-files.js';
import { nameKind } from './node-names.js';

interface Script {
  /** Where it's written, for a message. */
  readonly from: string;
  readonly text: string;
}

export interface Followed {
  readonly scripts: readonly Script[];
  /** The code files they name. */
  readonly named: readonly string[];
  /** The names of the built files they run, without the ending: `seed` for dist/seed.js. */
  readonly built: readonly string[];
  /** What couldn't be followed. */
  readonly unread?: string;
}

interface Follow {
  /** Scripts of package.json. */
  readonly names?: readonly string[];
  /** Commands as they are, and where they are written. */
  readonly commands?: readonly Script[];
  /** They make tables and rows: a program whose own settings pairrun doesn't read is a no. */
  readonly seeding?: boolean;
  /** In a container, a code file that isn't in the repository was built there. */
  readonly container?: boolean;
}

/** Runs a file, whose ending needn't be written: `node scripts/seed`. */
const RUNS_A_FILE =
  /(^|\s)(node|nodemon|tsx|ts-node[\w-]*|babel-node|esno|jiti|swc-node|vite-node|bun|pm2|pm2-runtime)\s/;
/** Programs with settings or code of their own that pairrun doesn't read. */
const OWN_SETTINGS =
  /^(python[\d.]*|ruby|php|perl|java|dotnet|go|cargo|deno|flyway|liquibase|wireit|atlas|goose|sqitch|hasura)$/;
const STARTS_ANOTHER = /^(npx|bunx|pnpm|yarn|exec|dlx|sudo|env|cross-env|time|\w+=.*)$/;

/** What a script runs, with the scripts and files it calls. */
export function followScripts(
  dir: string,
  { names = [], commands = [], seeding = false, container = false }: Follow,
  files: Files,
): Followed {
  const scripts: Script[] = [];
  const codeFiles: string[] = [];
  const built = new Set<string>();
  const seen = new Set<string>();
  let unread: string | undefined;

  const file = (at: string, word: string, from: string, beside?: string): void => {
    // A shell script runs in the folder it was called from, but may look next to itself.
    const near = beside === undefined ? undefined : resolve(beside, word);
    let path = near !== undefined && existsSync(near) ? near : resolve(at, word);
    if (container && isAbsolute(word) && !path.startsWith(`${files.root}/`)) {
      // A place in the image, never this machine's file with the same path.
      const own = insideFolder(at, word);
      // It only waits for a port.
      if (own === undefined && /^wait-?for/.test(basename(word))) return;
      path = own ?? join(at, basename(word));
    }
    if (BUILT.test(word)) built.add(stem(word));
    if (!existsSync(path)) {
      if (container && CODE.test(word)) built.add(stem(word));
      else if (!BUILT.test(word) && !word.includes('node_modules/')) {
        unread ??= `${from} runs ${word}, which isn't in the repository`;
      }
      return;
    }
    if (isDirectory(path)) return;
    // seed.sql, data.csv: read by the program that is given them.
    if (/\.\w+$/.test(path) && !/\.(sh|bash|mk)$/.test(path) && !CODE.test(path)) return;
    if (CODE.test(path) || /^#!.*\b(node|tsx|ts-node|bun|deno)\b/.test(readText(path))) {
      codeFiles.push(real(path));
      files.addFile(path);
    } else {
      const own = dirname(path);
      const text = readText(path)
        .replace(/(^|\s)#[^\n]*/g, '$1')
        .replace(
          /"?\$\(\s*dirname\s+(--\s+)?["']?\$(\{?BASH_SOURCE(\[0\])?\}?|\{?0\}?)["']?\s*\)/g,
          own,
        );
      command(at, text, files.show(path), own);
    }
  };

  const script = (at: string, name: string): void => {
    const pkg = readPackage(at);
    for (const one of [`pre${name}`, name, `post${name}`]) {
      const text = pkg?.scripts?.[one];
      if (text === undefined) continue;
      const shown = files.show(join(at, 'package.json'));
      command(at, text, `${shown}'s ${one} script`);
    }
  };

  /** In the packages the command names (`--filter @shop/db`), or in all when it names none. */
  const inPackages = (name: string, words: readonly string[]): void => {
    const picked = words
      .map((word) => files.workspace.get(word.replace(/^(--?[\w-]+=)?\.*\^?|\.\.\.$|#.*$/g, '')))
      .filter((at) => at !== undefined);
    for (const at of picked.length > 0 ? picked : files.workspace.values()) {
      if (readPackage(at)?.scripts?.[name] === undefined) continue;
      files.addFolder(at);
      script(at, name);
    }
  };

  const command = (at: string, text: string, from: string, beside?: string): void => {
    const key = `${at}\0${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    scripts.push({ from, text });
    const pkg = readPackage(at);
    const known = Object.keys(pkg?.scripts ?? {});

    // Another folder: `cd ../db && …`, `npm --prefix ../db run …`, `pnpm -C ../db …`.
    let here = at;
    if (/\s(-e|--eval|-p|-pe)\s/.test(text)) {
      for (const target of importsOf(text)) {
        const found = target.startsWith('.') ? resolveImport(resolve(at, target)) : undefined;
        if (found !== undefined) file(at, found, from);
      }
    }
    for (const part of text.split(/[;&|\n]+/)) {
      if (/^\s*(chmod|mkdir|cp|rm|rimraf|echo|touch)\s[^$`]*$/.test(part)) continue;
      const folder =
        /^\s*(?:cd|pushd)\s+["']?([^\s"']+)/.exec(part)?.[1] ??
        /\s(?:--prefix|--cwd|--dir|-C)[ =]["']?([^\s"']+)/.exec(part)?.[1];
      if (folder !== undefined) {
        const target = resolve(here, folder);
        if (isDirectory(target)) files.addFolder(target);
        else unread ??= `${from} goes to ${folder}, which isn't in the repository`;
        if (/^\s*(cd|pushd)\b/.test(part)) {
          here = target;
          continue;
        }
      }
      const inside = folder === undefined ? here : resolve(here, folder);
      const words = part
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/^["']|["']$/g, ''));
      const before = scripts.length;

      if (/\bprisma\s+(db\s+seed|migrate\s+(reset|dev))\b/.test(part)) {
        const seed = readPackage(inside)?.prisma?.seed;
        if (seed !== undefined)
          command(inside, seed, `${files.show(join(inside, 'package.json'))}'s prisma.seed`);
        for (const name of listFiles(inside).filter((one) => one.startsWith('prisma.config.'))) {
          const written = /\bseed\s*:\s*(['"`])(.*?)\1/.exec(readText(join(inside, name)))?.[2];
          if (written !== undefined) command(inside, written, files.show(join(inside, name)));
        }
      }

      if (/\b(npm|pnpm|yarn|bun|turbo|nx|lerna|run-s|run-p|npm-run-all|wsrun|vlt)\b/.test(part)) {
        const others =
          /\b(turbo|nx|lerna|wsrun)\b|\s(-r|--recursive|--filter|-F|-w|--workspaces?|workspaces?)\b/.test(
            part,
          );
        for (const word of words) {
          // `turbo run db#seed`, `nx run db:seed`, `run-s build:*`.
          const name = word.split('#').at(-1) ?? word;
          if (others) inPackages(name, words);
          if (known.includes(name)) script(inside, name);
          else if (readPackage(inside)?.scripts?.[name] !== undefined) script(inside, name);
          else if (word.includes('*')) {
            const start = word.slice(0, word.indexOf('*'));
            for (const one of known.filter((each) => each.startsWith(start))) script(inside, one);
          }
        }
      }
      for (const [at, word] of words.entries()) {
        // `concurrently "npm:seed:real"`, `node --run seed:real`.
        const name =
          /^(?:npm|pnpm|yarn|bun):(.+)$/.exec(word)?.[1] ??
          (words[at - 1] === '--run' ? word : /^--run=(.+)$/.exec(word)?.[1]);
        if (name !== undefined) script(inside, name);
      }
      if (/(^|\s)make(\s|$)/.test(part)) {
        file(
          inside,
          /\s(?:-f|--file|--makefile)[ =]?([^\s"']+)/.exec(part)?.[1] ?? 'Makefile',
          from,
        );
      }
      const program = words.find((word) => !STARTS_ANOTHER.test(word) && !word.startsWith('-'));
      if (
        seeding &&
        (OWN_SETTINGS.test(program ?? '') || (program === 'nx' && scripts.length === before))
      ) {
        unread ??= `${from} runs ${program ?? 'a program'}, whose own settings pairrun doesn't read`;
      }
      if (/(^|\s)(just|task|mise|rake|ansible-playbook)\s/.test(part)) {
        unread ??= `${from} runs ${words[0] ?? 'a program'}, whose tasks pairrun doesn't read`;
      }
      const runsAFile = RUNS_A_FILE.test(part);
      for (const written of words) {
        // `--config drizzle.config.ts`, `--import=./env.js`, `--schema=../db/schema.prisma`.
        const word = written.replace(/^--?[\w-]+=/, '');
        if (/^[\w@./~-]+\.([cm]?[jt]sx?|sh|bash|prisma)$/.test(word)) {
          const isSettings = /(^|\/)[\w.-]*(config|rc)[\w.-]*\.[cm]?[jt]s$/.test(word);
          if (!isSettings || existsSync(resolve(inside, word))) file(inside, word, from, beside);
        } else if (runsAFile && /^[\w@./~][\w@./~-]*$/.test(word)) {
          const own = word === '.' ? (readPackage(inside)?.main ?? 'index') : word;
          if (BUILT.test(`${own}/`)) built.add(isBuildFolder(own) ? 'index' : stem(own));
          const found = resolveImport(resolve(inside, own));
          if (found !== undefined) file(inside, found, from);
          else if (word.includes('/') && existsSync(resolve(inside, word))) {
            file(inside, word, from, beside);
          }
        } else if (
          /^(\.{1,2}\/|scripts\/|bin\/)[\w./-]+$/.test(word) &&
          [inside, beside ?? inside].some((one) => existsSync(resolve(one, word)))
        ) {
          file(inside, word, from, beside);
        }
      }
    }
  };

  for (const name of names) {
    if (readPackage(dir)?.scripts?.[name] === undefined && /\s/.test(name)) {
      command(dir, name, name);
    } else script(dir, name);
  }
  for (const { text, from } of commands) command(dir, text, from);
  return {
    scripts,
    named: codeFiles,
    built: [...built],
    ...(unread === undefined ? {} : { unread }),
  };
}

const isBuildFolder = (path: string): boolean => /^(\.\/)?[\w.-]+\/?$/.test(path);

/** Where a program's name can be: first in a command, or after what starts another one. */
const FIRST = String.raw`(?:^|[;&|(\n"']|--\s|\b(?:npx|bunx|pnpm|yarn|exec|dlx|sudo|env|cross-env|time)\s)\s*(?:-\S+\s+)*(?:\w+=\S*\s+)*`;
/** Programs that run something with settings, or on a machine, that pairrun can't see. */
const RUNS_ELSEWHERE = new RegExp(
  String.raw`${FIRST}(doppler|infisical|aws-vault|op\s+(run|inject)|chamber|sops|vault|vercel|railway|heroku|fly|flyctl|render|netlify|ssh|kubectl|helm|gcloud|aws|az|wrangler|supabase|neon|neonctl|pscale|turso|sst|convex|firebase|eb|dokku|kamal|teleport|tsh|cloud_sql_proxy|cloud-sql-proxy)(?=\s)`,
);
/** A file of settings that wins over the variables pairrun gives the app. */
const SETTINGS_WIN = [
  /\bdotenv(x|-cli)?\b[^\n;&|]*\s(-o|--override|--overload)\b/,
  /\benv-cmd\b(?![^\n;&|]*--no-override)/,
  /(^|[\s;&|(])(source|\.)\s+["']?\S*\.?env\b/,
  /\bDOTENV_CONFIG_OVERRIDE=["']?true/,
  /^[-s]?include\s+\S*\.?env\b/m,
  /\bexport\s+["']?\$[({\w]|\benv\s+["']?\$\(|\bset\s+-\w*a\b|\bset\s+-o\s+allexport\b|\beval\s/,
];
const DATABASE_PROGRAM = new RegExp(
  String.raw`${FIRST}(psql|pg_restore|createdb|dropdb|mysql|mysqladmin|mariadb|mongosh?|mongorestore|mongoimport|sqlcmd|cqlsh|clickhouse-client)(?=\s|$)`,
);
const IN_A_CONTAINER = new RegExp(String.raw`${FIRST}(docker|docker-compose|podman)\s`);
export const ADDRESS =
  /\b(?:postgres(?:ql)?|mysql2?|mariadb|mongodb(?:\+srv)?|cockroachdb|sqlserver|libsql):\/\/[^\s'"`<>)]+/;

/** Parts of an install or build that never open a connection, whatever address they are given. */
const HARMLESS =
  /^(prisma\s+(generate|format|validate)|next\s+build|vite\s+build|nest\s+build|tsc|tsup|husky|echo|patch-package)\b/;
const BEFORE_IT =
  /^(\w+=("[^"]*"|'[^']*'|[^\s"']*)|npx|bunx|pnpm|yarn|exec|dlx|cross-env|dotenv|-e|\S*\.env\S*|--)\s+/;

function isHarmless(part: string): boolean {
  if (/\$\(|`/.test(part)) return false;
  let rest = part.trimStart();
  for (let found = BEFORE_IT.exec(rest); found !== null; found = BEFORE_IT.exec(rest)) {
    rest = rest.slice(found[0].length);
  }
  return HARMLESS.test(rest);
}

export function inScripts(
  scripts: readonly Script[],
  addresses: readonly string[],
  containers: boolean,
): string | undefined {
  for (const { from, text: whole } of scripts) {
    const text = whole
      .split(/(?<=[;&|\n])/)
      .filter((part) => !isHarmless(part))
      .join('');
    const elsewhere = RUNS_ELSEWHERE.exec(text)?.[1];
    if (elsewhere !== undefined) {
      return `${from} uses ${elsewhere}, which can bring other settings or run on another machine`;
    }
    if (SETTINGS_WIN.some((pattern) => pattern.test(text))) {
      return `${from} loads a file of settings that wins over the address pairrun gives the app`;
    }
    if (ADDRESS.test(text)) return `${from} has a database's address in it`;
    for (const [, name = '', value = ''] of text.matchAll(/\b([A-Z][A-Z0-9_]*)=(\S*)/g)) {
      const kind = nameKind(name);
      if (kind === undefined || kind === 'cache') continue;
      if (addresses.some((one) => new RegExp(`^["']?\\$\\{?${one}\\b`).test(value))) continue;
      return `${from} sets ${name} itself`;
    }
    for (const line of text.split('\n')) {
      if (
        DATABASE_PROGRAM.test(line) &&
        !addresses.some((name) => new RegExp(`\\$\\{?${name}\\b`).test(line))
      ) {
        return `${from} runs ${DATABASE_PROGRAM.exec(line)?.[1] ?? 'a database program'} without the address pairrun gives the app`;
      }
    }
    if (!containers && IN_A_CONTAINER.test(text)) {
      return `${from} runs Docker, and pairrun can't tell which database that reaches`;
    }
  }
  return undefined;
}
