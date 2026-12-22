/**
 * Reads a Spring Boot app's settings files as Spring does (spec §13 M35), without starting it:
 * `application.yml` and `.properties`, with those of every profile.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';

import { parseAllDocuments } from 'yaml';

import { isDirectory, isRecord, listDirs, listFiles, readText } from './files.js';

export interface Setting {
  /** As Spring compares names: `spring.datasource.hikari.jdbcurl`, whatever the file wrote. */
  readonly key: string;
  readonly value: string;
  /** The file, for a message. */
  readonly file: string;
  /** The profile it's for; undefined when it always counts. */
  readonly profile?: string;
  /** Whether Spring reads the file by itself. Other files count only if code loads them. */
  readonly own: boolean;
}

export interface SpringSettings {
  readonly all: readonly Setting[];
  /** A file this couldn't read, or one with keys that are filled in during the build. */
  readonly unread?: string;
}

/** The folders of a part that end up in the app. A build can take settings from those of code too. */
const RESOURCES = ['resources', 'java', 'kotlin', 'groovy', 'scala', 'webapp/WEB-INF'].map(
  (name) => `src/main/${name}`,
);

/** Files that code names (`@PropertySource`); `unread` when it names one that can't be followed. */
export interface NamedInCode {
  readonly locations: readonly string[];
  readonly unread?: string;
}

/**
 * Spring's own files are `application*` and `bootstrap*`. The others count too: code can load any
 * of them, with the same names inside.
 */
export function readSettings(
  app: string,
  parts: readonly string[],
  dir: string,
  named: NamedInCode = { locations: [] },
): SpringSettings {
  const all: Setting[] = [];
  let unread = named.unread ?? linkedFolder([...parts, app, dir], dir);
  const folders = [
    // Lowest first: what the app has inside, then the folders it is started in.
    ...parts
      .filter((part) => part !== app)
      .flatMap((part) => RESOURCES.flatMap((name) => settingsFiles(join(part, name)))),
    ...RESOURCES.flatMap((name) => settingsFiles(join(app, name))),
    ...[...new Set([app, dir])].flatMap((folder) => [
      ...ownFiles(folder),
      ...ownFiles(join(folder, 'config')),
      ...listDirs(join(folder, 'config')).flatMap((name) => ownFiles(join(folder, 'config', name))),
    ]),
  ];
  const seen = new Set<string>();
  const read = (path: string, imported: boolean, variant?: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    const file = relative(dir, path).split('\\').join('/');
    const spring = imported || /(^|\/)(application|bootstrap)[^/]*$/.test(file);
    const inName = variant ?? /(?:application|bootstrap)-([^/]+)\.\w+$/.exec(file)?.[1];
    const text = readText(path);
    if ((text === '' && spring && statSync(path).size > 0) || path.endsWith('.xml')) {
      unread ??= file;
      return;
    }
    const documents = /\.ya?ml$/.test(path) ? readYaml(text) : readProperties(text);
    if (
      documents === undefined ||
      documents.some((one) => one.some(([key]) => /[@$#]/.test(key)))
    ) {
      if (spring || /jdbc|datasource|:\/\/[^/\s]*@/i.test(text)) unread ??= file;
      return;
    }
    for (const document of documents) {
      const profile =
        inName ??
        document.find(
          ([key]) => key === 'spring.config.activate.onprofile' || key === 'spring.profiles',
        )?.[1];
      for (const [key, value] of document) {
        all.push({ key, value, file, own: spring, ...(profile === undefined ? {} : { profile }) });
      }
    }
  };
  // The lowest of all: what is in a file that code names, any other file can change.
  for (const location of named.locations) {
    const found = (importedFiles(location, dir, parts, dir) ?? []).filter((path) =>
      existsSync(path),
    );
    if (found.length === 0) unread ??= `the file ${location}, which code takes settings from,`;
    for (const path of found) read(path, true);
  }
  for (const path of folders) read(path, false);
  // The files that these name, and those that they name.
  // The list grows on the way.
  for (const { key, value, file } of all) {
    if (!IMPORT.test(key)) continue;
    for (const location of value.split(/[,;]/).map((one) => one.trim())) {
      if (location === '') continue;
      const places = /\.(ya?ml|properties)$/.test(location)
        ? importedFiles(location, dirname(join(dir, file)), parts, dir)
        : undefined;
      if (places === undefined) unread ??= `what ${file} takes from another place (${key})`;
      // One that isn't there isn't in the copy that pairrun starts either.
      for (const path of places ?? []) {
        if (existsSync(path)) read(path, true);
        // With the profile `prod` on, Spring reads conf/db-prod.yml next to conf/db.yml too.
        const extension = extname(path);
        const start = `${basename(path, extension)}-`;
        for (const name of listFiles(dirname(path))) {
          if (name.startsWith(start) && name.endsWith(extension)) {
            read(join(dirname(path), name), true, name.slice(start.length, -extension.length));
          }
        }
      }
    }
  }
  return { all, ...(unread === undefined ? {} : { unread }) };
}

const IMPORT = /^spring\.config\.import(\[\d+\])?$/;

/**
 * Where a location of `spring.config.import` or `@PropertySource` can be in the repository;
 * undefined for a server, or a file outside it.
 */
function importedFiles(
  location: string,
  beside: string,
  parts: readonly string[],
  dir: string,
): string[] | undefined {
  const [, kind, path = ''] =
    /^(?:optional:)?(?:(classpath\*?|file):)?((?:\.?\/)?\w[\w./-]*)$/.exec(location) ?? [];
  if (path === '' || path.split('/').includes('..')) return undefined;
  if (kind === 'file') return path.startsWith('/') ? undefined : [join(dir, path)];
  return [
    ...(kind === undefined ? [join(beside, path)] : []),
    ...parts.flatMap((part) => RESOURCES.map((name) => join(part, name, path))),
  ];
}

const SETTINGS = /\.(ya?ml|properties)$/;

/** Folders of pages and translations, which hold no settings that Spring reads by itself. */
const OTHER_FOLDERS = /^(static|public|templates|i18n|messages|locales?|node_modules)$/;

/** A link to a folder: what is behind it, pairrun doesn't look at. */
function linkedFolder(folders: readonly string[], dir: string): string | undefined {
  const find = (at: string, depth: number): string | undefined => {
    if (depth > 25) return undefined;
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isSymbolicLink() && isDirectory(path)) return path;
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      const found = find(path, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  for (const folder of new Set(folders)) {
    const found = find(join(folder, 'src/main'), 0) ?? find(join(folder, 'config'), 0);
    if (found !== undefined) {
      return `the folder ${relative(dir, found).split('\\').join('/')}, a link to another one,`;
    }
  }
  return undefined;
}

function settingsFiles(resources: string, depth = 0): string[] {
  if (depth > 4) return [];
  return [
    ...listDirs(resources)
      .filter((name) => !OTHER_FOLDERS.test(name))
      .flatMap((name) => settingsFiles(join(resources, name), depth + 1)),
    ...listFiles(resources)
      .filter((name) => SETTINGS.test(name) || /^(application|bootstrap).*\.xml$/.test(name))
      .toSorted()
      .map((name) => join(resources, name)),
  ];
}

function ownFiles(dir: string): string[] {
  return listFiles(dir)
    .filter((name) => /^(application|bootstrap)[\w.-]*\.(ya?ml|properties|xml)$/.test(name))
    .toSorted()
    .map((name) => join(dir, name));
}

/** `jdbc-url`, `jdbcUrl` and `JDBC_URL` are one name to Spring, and `flyway[url]` is `flyway.url`. */
export function plainKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/[-_]/g, '')
    .replace(/\[([a-z][\w.]*)\]/g, '.$1')
    .replace(/^\./, '');
}

type Document = [string, string][];

/** A .properties file as Java reads it, one list for each part between `#---` lines. */
export function readProperties(text: string): Document[] {
  const documents: Document[] = [[]];
  // A line that ends in an odd number of backslashes goes on in the next one.
  const lines = text.split(/\r\n|\r|\n/);
  for (let at = 0; at < lines.length; at++) {
    let line = (lines[at] ?? '').replace(/^[ \t\f]+/, '');
    if (/^[#!]---\s*$/.test(line)) {
      documents.push([]);
      continue;
    }
    if (line === '' || /^[#!]/.test(line)) continue;
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && at + 1 < lines.length) {
      line = line.slice(0, -1) + (lines[++at] ?? '').replace(/^[ \t\f]+/, '');
    }
    const [, key = '', value = ''] =
      /^((?:\\[\s\S]|[^\\\s:=])*)(?:[ \t\f]*[=:][ \t\f]*|[ \t\f]+|$)([\s\S]*)$/.exec(line) ?? [];
    documents.at(-1)?.push([plainKey(unescape(key)), unescape(value).trim()]);
  }
  return documents;
}

function unescape(text: string): string {
  return text.replace(/\\(?:u([\da-fA-F]{4})|([\s\S]))/g, (_, code?: string, letter?: string) => {
    if (code !== undefined) return String.fromCharCode(parseInt(code, 16));
    return { t: '\t', n: '\n', r: '\r', f: '\f' }[letter ?? ''] ?? letter ?? '';
  });
}

/** A YAML file's documents; undefined when it isn't YAML. */
export function readYaml(text: string): Document[] | undefined {
  // Maven puts a value in place of `@name@` during the build.
  const documents = parseAllDocuments(text.replace(/@([\w.-]+)@/g, 'FILLED_IN'), {
    uniqueKeys: false,
    merge: true,
    logLevel: 'silent',
  });
  if (!Array.isArray(documents)) return [];
  const found: Document[] = [];
  for (const document of documents) {
    if (document.errors.length > 0) return undefined;
    let value: unknown;
    try {
      value = document.toJS();
    } catch {
      return undefined;
    }
    if (value === null || value === undefined) continue;
    if (!isRecord(value)) return undefined;
    const settings: Document = [];
    flatten(value, '', settings);
    found.push(settings);
  }
  return found;
}

function flatten(value: unknown, path: string, into: Document): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      flatten(item, `${path}[${String(index)}]`, into);
    });
    if (value.every((item) => typeof item !== 'object')) into.push([path, value.join(',')]);
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const name = plainKey(key);
      flatten(
        item,
        path === '' ? name : name.startsWith('[') ? `${path}${name}` : `${path}.${name}`,
        into,
      );
    }
  } else if (value !== null && value !== undefined) {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- text, a number or a boolean
    into.push([path, String(value)]);
  } else {
    into.push([path, '']);
  }
}

/**
 * The value that counts when the app starts with no variables of the shell: the last one, with
 * those of the profiles that the files themselves switch on. `${X:y}` becomes y; undefined when
 * it can't be told.
 */
export class Effective {
  readonly #settings: readonly Setting[];
  readonly #variables: Readonly<Record<string, string | undefined>>;
  readonly profiles: readonly string[];
  /** The files switch profiles on, but which ones only the build or a variable says. */
  readonly unknownProfiles: boolean;

  constructor(
    { all }: SpringSettings,
    variables: Readonly<Record<string, string | undefined>> = {},
  ) {
    this.#variables = variables;
    this.#settings = all.filter((one) => one.own);
    this.profiles = [];
    const names = (key: string): string[] =>
      (this.value(key) ?? '')
        .split(',')
        .flatMap((name) => (name.trim() === '' ? [] : [name.trim()]));
    const given = variables['SPRING_PROFILES_ACTIVE'];
    const active = given === undefined ? names('spring.profiles.active') : given.split(',');
    this.unknownProfiles =
      given === undefined &&
      ['active', 'include', 'default'].some(
        (name) =>
          this.has(`spring.profiles.${name}`) &&
          this.value(`spring.profiles.${name}`) === undefined,
      );
    const first = [
      ...names('spring.profiles.include'),
      ...(active.length > 0 ? active : ['default', ...names('spring.profiles.default')]),
    ];
    // A group stands for other profiles too.
    this.profiles = first.flatMap((name) => [
      name,
      ...names(`spring.profiles.group.${plainKey(name)}`),
    ]);
  }

  /** Whether any file has the key, for any profile. */
  has(key: string): boolean {
    return this.#settings.some((one) => one.key === key);
  }

  value(key: string): string | undefined {
    const written = this.written(key);
    return written === undefined ? undefined : this.resolve(written);
  }

  written(key: string): string | undefined {
    const common = this.#settings.findLast((one) => one.key === key && one.profile === undefined);
    for (const profile of this.profiles.toReversed()) {
      const its = this.#settings.findLast((one) => one.key === key && one.profile === profile);
      if (its !== undefined) return its.value;
    }
    return common?.value;
  }

  /** Fills in `${name}` and `${name:default}`; undefined when a name has no value here. */
  resolve(value: string, depth = 0): string | undefined {
    if (depth > 10 || value.includes('FILLED_IN')) return undefined;
    const at = value.lastIndexOf('${');
    if (at < 0) return value;
    const end = value.indexOf('}', at);
    if (end < 0) return undefined;
    const inside = value.slice(at + 2, end);
    const colon = inside.indexOf(':');
    const name = colon < 0 ? inside : inside.slice(0, colon);
    const own =
      this.#variables[name] ?? (/[A-Z]/.test(name) ? undefined : this.written(plainKey(name)));
    const filled = own ?? (colon < 0 ? undefined : inside.slice(colon + 1));
    return filled === undefined
      ? undefined
      : this.resolve(value.slice(0, at) + filled + value.slice(end + 1), depth + 1);
  }
}

export function resourceExists(app: string, name: string): boolean {
  return existsSync(join(app, 'src/main/resources', name));
}
