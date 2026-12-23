/**
 * The files a Node app is made of (spec §13 M36): its code, the code of the packages of the same
 * repository it uses, and nothing that only tests or other scripts run.
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

import { isDirectory, isRecord, listDirs, readText, readTextUpTo } from './files.js';

export interface PackageJson {
  readonly name?: string;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly prisma?: { readonly seed?: string };
}

export const CODE = /\.([cm]?[jt]sx?|vue|svelte|astro|prisma)$/;
const SKIPPED_FOLDERS = new Set([
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'coverage',
  'public',
  'vendor',
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'e2e',
  'cypress',
  'playwright',
  'examples',
  'docs',
  'generated',
  'fixtures',
  'integration',
  'testing',
  // Run only by whoever calls them: those the followed scripts name are read, and those the code imports.
  'scripts',
  'script',
  'tools',
]);
const isSkipped = (folder: string): boolean =>
  SKIPPED_FOLDERS.has(folder) || /^(test|e2e)-?\w*$|fixtures?$/i.test(folder);
/** Files for tests and tools, which neither the app nor its seed runs. */
const FOR_TESTS =
  /(\.(test|spec|e2e|stories|d)\.\w+$)|^(playwright|vitest|jest|cypress|eslint|wdio)[\w.-]*\.\w+$|^(test|tests|testing|test-?(utils?|helpers?|setup|env|environment|db|database))\.\w+$/i;
/** What a build writes: a script there was made from code that is searched. */
export const BUILT = /(^|\/)(dist|build|out|lib|\.output|\.next|\.svelte-kit|\.medusa)\//;
const MOST_FILES = 20_000;
const BIGGEST_FILE = 2_000_000;

export interface Source {
  readonly path: string;
  /** Without its comments. */
  readonly text: string;
}

/** Everything the app's code and scripts are made of, also outside the app's folder. */
export class Files {
  readonly sources = new Map<string, Source>();
  readonly folders = new Set<string>();
  /** package.json of the app and of each package of the repository it uses. */
  readonly packages: { readonly dir: string; readonly json: PackageJson }[] = [];
  /** What couldn't be looked at, in plain words. */
  unread: string | undefined;
  readonly #app: string;
  readonly #root: string;
  readonly #workspace: ReadonlyMap<string, string>;
  readonly #packageFolders: ReadonlySet<string>;
  readonly #queue: string[] = [];

  constructor(app: string) {
    this.#app = real(app);
    this.#root = repositoryRoot(this.#app);
    this.#workspace = workspacePackages(this.#root);
    this.#packageFolders = new Set(this.#workspace.values());
  }

  get workspace(): ReadonlyMap<string, string> {
    return this.#workspace;
  }

  show(path: string): string {
    return relative(this.#app, path).split('\\').join('/') || '.';
  }

  addFolder(dir: string): void {
    const path = real(dir);
    if (!this.#inside(path)) return;
    if (this.folders.has(path)) return;
    this.folders.add(path);
    const json = readPackage(path);
    if (json !== undefined) {
      this.packages.push({ dir: path, json });
      // Those for development are read when some code imports them.
      for (const name of Object.keys(json.dependencies ?? {})) {
        const local = this.#workspace.get(name);
        if (local !== undefined) this.addFolder(local);
      }
    }
    // Paths like `@db/*` in tsconfig.json can lead to another folder of the repository.
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      for (const [, target = ''] of readText(join(path, name)).matchAll(
        /["'](\.\.\/[^"'*]*)\*?["']/g,
      )) {
        const at = resolve(path, target);
        if (isDirectory(at) && at !== this.#root) this.addFolder(at);
      }
    }
    this.#walk(path, 0, new Set());
    this.#follow();
  }

  addFile(path: string): void {
    this.#queue.push(path);
    this.#follow();
  }

  /**
   * Leaves out the files that only a script pairrun doesn't run would run, like `db:setup`'s: named in
   * a package.json, not by the scripts that were followed, and imported by nothing.
   */
  leaveOutOtherScripts(followed: ReadonlySet<string>): void {
    const imported = new Set(
      [...this.sources.values()].flatMap(({ text }) =>
        importsOf(text).map((target) => stem(target)),
      ),
    );
    for (const { dir, json } of this.packages) {
      for (const text of Object.values(json.scripts ?? {})) {
        for (const word of text.split(/[\s"']+/)) {
          if (!CODE.test(word)) continue;
          const path = real(resolve(dir, word));
          if (!followed.has(path) && !imported.has(stem(path))) this.sources.delete(path);
        }
      }
    }
  }

  /** Whether the files at a path are read anyway, since their folder is. Saves looking them up. */
  #isWalked(path: string): boolean {
    let folder = dirname(path);
    if (FOR_TESTS.test(`${basename(path)}.ts`) || FOR_TESTS.test(basename(path))) return false;
    if (isSkipped(basename(path)) || basename(path).startsWith('.')) return false;
    while (!this.folders.has(folder)) {
      const name = basename(folder);
      if (isSkipped(name) || name.startsWith('.') || dirname(folder) === folder) {
        return false;
      }
      if (this.#packageFolders.has(folder)) return false;
      folder = dirname(folder);
    }
    return true;
  }

  #inside(path: string): boolean {
    if (path === this.#root || path.startsWith(`${this.#root}/`)) return true;
    this.unread ??= `${this.show(path)} is outside this repository`;
    return false;
  }

  #walk(dir: string, depth: number, seen: Set<string>): void {
    const path = real(dir);
    if (depth > 12 || seen.has(path) || !this.#inside(path)) return;
    seen.add(path);
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.name.startsWith('.')) continue;
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(child))) {
        if (isSkipped(entry.name)) continue;
        // A package of its own in a folder below: read when the app uses it.
        if (this.#packageFolders.has(child)) continue;
        this.#walk(child, depth + 1, seen);
      } else if (CODE.test(entry.name) && !FOR_TESTS.test(entry.name)) {
        this.#queue.push(child);
      }
    }
  }

  /** Reads the files in the queue, and those they import that aren't in a folder that was read. */
  #follow(): void {
    for (let path = this.#queue.pop(); path !== undefined; path = this.#queue.pop()) {
      const at = real(path);
      if (this.sources.has(at) || !this.#inside(at)) continue;
      if (this.sources.size >= MOST_FILES) {
        this.unread ??= 'the app has more code than pairrun reads';
        return;
      }
      if (sizeOf(at) > BIGGEST_FILE) {
        this.unread ??= `${this.show(at)} is too big to read`;
        continue;
      }
      const text = withoutComments(readTextUpTo(at, BIGGEST_FILE), at);
      this.sources.set(at, { path: at, text });
      for (const target of importsOf(text)) {
        const local = this.#workspace.get(packageName(target));
        if (local !== undefined) {
          if (!this.folders.has(local)) this.addFolder(local);
          continue;
        }
        // `~/db`, `@/lib/db` and `#app/db` start at a folder that tsconfig.json or package.json names.
        const alias = /^[@~#][\w-]*\/(.+)$/.exec(target)?.[1];
        const starts = target.startsWith('.')
          ? [resolve(dirname(at), target)]
          : alias === undefined
            ? []
            : [...this.folders].flatMap((folder) =>
                ['.', 'src', 'app'].map((part) => join(folder, part, alias)),
              );
        for (const start of starts) {
          if (this.#isWalked(start)) continue;
          const found = resolveImport(start);
          if (found !== undefined && !this.sources.has(found)) this.#queue.push(found);
        }
      }
    }
  }
}

export function importsOf(text: string): string[] {
  return [
    ...text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"`]([^'"`\n]+)['"`]/g),
  ].map(([, target = '']) => target);
}

/** The last part of a path, without its ending: `db` for `../lib/db.js`. */
function stem(path: string): string {
  return basename(path).replace(CODE, '');
}

export function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function repositoryRoot(dir: string): string {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (dirname(at) === at) return dir;
  }
}

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function resolveImport(path: string): string | undefined {
  // `./db.js` in TypeScript is db.ts.
  const plain = path.replace(/\.[cm]?js$/, '');
  return [
    path,
    ...EXTENSIONS.flatMap((extension) => [`${path}${extension}`, `${plain}${extension}`]),
    ...EXTENSIONS.map((extension) => join(path, `index${extension}`)),
  ].find((file) => CODE.test(file) && existsSync(file) && !isDirectory(file));
}

/** The packages of the repository by name, wherever they are. */
function workspacePackages(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const look = (dir: string, depth: number): void => {
    const name = readPackage(dir)?.name;
    if (name !== undefined && !found.has(name)) found.set(name, dir);
    if (depth >= 4) return;
    for (const folder of listDirs(dir)) {
      if (['node_modules', 'dist', 'build', 'vendor'].includes(folder)) continue;
      look(join(dir, folder), depth + 1);
    }
  };
  look(root, 0);
  return found;
}

export function readPackage(dir: string): PackageJson | undefined {
  try {
    const json: unknown = JSON.parse(readText(join(dir, 'package.json')));
    return isRecord(json) ? json : undefined;
  } catch {
    return undefined;
  }
}

/** Code without its comments. A `//` in a string (an address) stays. */
function withoutComments(text: string, path: string): string {
  if (extname(path) === '.prisma') return text.replace(/(^|\s)\/\/[^\n]*/g, '$1');
  return text.replace(
    /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|(^|[\s;,(){}[\]])(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g,
    (_, string: string | undefined, before: string | undefined) => string ?? before ?? '',
  );
}

export function packageName(imported: string): string {
  if (imported.startsWith('node:') || imported.startsWith('bun:')) return imported;
  const [first = '', second = ''] = imported.split('/');
  return first.startsWith('@') ? `${first}/${second}` : first;
}
