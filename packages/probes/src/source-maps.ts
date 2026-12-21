/**
 * Source maps (spec F2): turn a position in the app's built browser code into
 * the original file and line, and say which original lines a coverage range
 * covers. Scripts and maps are fetched from the app itself, once per address.
 *
 * Only the app's own files count: a source in `node_modules`, or one the map's
 * `ignoreList` marks as a dependency, is left out, so a stack's first frame is
 * the app's own line, not React's.
 */

import { decodedMappings, FlattenMap, isIgnored, type TraceMap } from '@jridgewell/trace-mapping';

import type { LineRanges, SourceFrame } from './evidence.js';

/** Fetches a text file; undefined when it can't. */
export type FetchText = (url: string) => Promise<string | undefined>;

/** One mapped position in a script: the app's own code, or a dependency's. */
interface AppSegment {
  /** Character offset in the script. */
  readonly offset: number;
  /** The app's own file; `''` for a dependency's code or the bundler's. */
  readonly source: string;
  /** 1-based. */
  readonly line: number;
  readonly column: number;
  /** For a dependency's code: its npm package (F10), when its path names one. */
  readonly pkg?: string;
}

export interface LoadedScript {
  readonly url: string;
  /** Character offset of each line's start. */
  readonly lineStarts: readonly number[];
  /** The mapped positions, in offset order: the app's own and its dependencies'. Empty without a map. */
  readonly segments: readonly AppSegment[];
  /** The app's own source files in the map. */
  readonly sources: readonly string[];
  /** The npm packages whose code is in the map (F10). */
  readonly packages?: readonly string[];
  /** The app's own files' text, from the map's `sourcesContent`, by path. */
  readonly contents?: ReadonlyMap<string, string>;
}

/** A V8 coverage range: character offsets and how often that code ran. */
export interface CoverageRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

const SOURCE_MAPPING_URL = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/;

export interface SourceMapsOptions {
  /**
   * A `file:` URL ending in `/` (the checkout, for server scripts read from disk, B6h): a map's
   * source inside it is taken relative to it, so `file:///work/pr/src/a.ts` is `src/a.ts`.
   */
  readonly root?: string;
}

export class SourceMaps {
  readonly #fetch: FetchText;
  readonly #root: string | undefined;
  readonly #scripts = new Map<string, Promise<LoadedScript | undefined>>();

  constructor(fetchText: FetchText, options: SourceMapsOptions = {}) {
    this.#fetch = fetchText;
    this.#root = options.root;
  }

  /** The script at `url` with its map, fetched once. */
  load(url: string): Promise<LoadedScript | undefined> {
    let loading = this.#scripts.get(url);
    if (loading === undefined) {
      loading = this.#loadScript(url).catch(() => undefined);
      this.#scripts.set(url, loading);
    }
    return loading;
  }

  /** The app's own original position of a 0-based line and column, if the script has a map. */
  async frame(
    url: string,
    line0: number,
    column0: number,
    fn?: string,
  ): Promise<SourceFrame | undefined> {
    const script = await this.load(url);
    if (script === undefined) return undefined;
    const offset = (script.lineStarts[line0] ?? Infinity) + column0;
    const segment = segmentAt(script.segments, offset, script.lineStarts[line0] ?? 0);
    // A dependency's code is no frame of the app's own.
    if (segment === undefined || segment.source === '') return undefined;
    return {
      file: segment.source,
      line: segment.line,
      column: segment.column + 1,
      ...(fn === undefined || fn === '' ? {} : { fn }),
    };
  }

  /**
   * A function's name as the developer wrote it (§13 F3, F4): built code renames functions or
   * drops their names, so the name is read from the original line the function starts on
   * (`function sortByRecency(`, `const onResize = () =>`). Without that line's text, the name
   * V8 gave; with it, V8's name only when the line has it too, else `''`.
   */
  async functionName(url: string, file: string, line: number, runtime: string): Promise<string> {
    const script = await this.load(url);
    const text = script?.contents?.get(file)?.split('\n')[line - 1];
    if (text === undefined) return runtime;
    const declared = declaredName(text);
    if (declared !== undefined) return declared;
    return runtime !== '' && new RegExp(`(^|[^\\w$])${escapeRegExp(runtime)}([^\\w$]|$)`).test(text)
      ? runtime
      : '';
  }

  /** The npm package whose code is at a 0-based line and column (F10), if the map says. */
  async packageAt(url: string, line0: number, column0: number): Promise<string | undefined> {
    const script = await this.load(url);
    if (script === undefined) return undefined;
    const offset = (script.lineStarts[line0] ?? Infinity) + column0;
    return segmentAt(script.segments, offset, script.lineStarts[line0] ?? 0)?.pkg;
  }

  async #loadScript(url: string): Promise<LoadedScript | undefined> {
    const text = await this.#fetch(url);
    if (text === undefined) return undefined;
    const lineStarts = starts(text);
    const tail = text.slice(Math.max(0, text.length - 2_000)).trimEnd();
    const reference = SOURCE_MAPPING_URL.exec(tail)?.[1];
    const empty: LoadedScript = { url, lineStarts, segments: [], sources: [] };
    if (reference === undefined) return empty;
    const mapUrl = new URL(reference, url).href;
    const json = mapUrl.startsWith('data:') ? dataUrlText(mapUrl) : await this.#fetch(mapUrl);
    if (json === undefined) return empty;
    const map = new FlattenMap(json, mapUrl);
    return { url, lineStarts, ...appSegments(map, lineStarts, this.#root) };
  }
}

/** The segment covering `offset`: the last one at or before it on the same line. */
function segmentAt(
  segments: readonly AppSegment[],
  offset: number,
  lineStart: number,
): AppSegment | undefined {
  let low = 0;
  let high = segments.length - 1;
  let found: AppSegment | undefined;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const segment = segments[middle];
    if (segment === undefined) break;
    if (segment.offset <= offset) {
      found = segment;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found !== undefined && found.offset >= lineStart ? found : undefined;
}

function appSegments(
  map: TraceMap,
  lineStarts: readonly number[],
  root?: string,
): Pick<LoadedScript, 'segments' | 'sources' | 'packages'> {
  const resolved = map.resolvedSources;
  const kinds = resolved.map((source, index) => {
    const path = sourcePath(
      root !== undefined && source.startsWith(root) ? source.slice(root.length) : source,
    );
    const dependency = isIgnored(map, map.sources[index] ?? '') || isDependency(path);
    if (!dependency && path !== '') return { own: path };
    const pkg = packageOf(path);
    return pkg === undefined ? {} : { pkg };
  });
  const segments: AppSegment[] = [];
  for (const [line, lineSegments] of decodedMappings(map).entries()) {
    const start = lineStarts[line];
    if (start === undefined) break;
    for (const segment of lineSegments) {
      if (segment.length < 4) continue;
      const kind = kinds[segment[1] ?? -1];
      if (kind === undefined) continue;
      segments.push({
        offset: start + segment[0],
        source: kind.own ?? '',
        line: (segment[2] ?? 0) + 1,
        column: segment[3] ?? 0,
        ...(kind.pkg === undefined ? {} : { pkg: kind.pkg }),
      });
    }
  }
  const own = kinds.flatMap((kind) => (kind.own === undefined ? [] : [kind.own]));
  const packages = kinds.flatMap((kind) => (kind.pkg === undefined ? [] : [kind.pkg]));
  const contents = new Map<string, string>();
  for (const [index, kind] of kinds.entries()) {
    const text = map.sourcesContent?.[index];
    if (kind.own !== undefined && typeof text === 'string') contents.set(kind.own, text);
  }
  return {
    segments,
    sources: [...new Set(own)],
    packages: [...new Set(packages)].sort(),
    ...(contents.size === 0 ? {} : { contents }),
  };
}

/**
 * The npm package a dependency's path belongs to: what follows its last `node_modules/`
 * (`node_modules/.pnpm/chart.js@4.4.1/node_modules/chart.js/dist/x.js` → `chart.js`).
 */
/** Folder names a package's own nested source maps leave behind (node_modules/src/…), not packages. */
const NOT_PACKAGES = new Set([
  'src',
  'lib',
  'dist',
  'build',
  'esm',
  'cjs',
  'es',
  'source',
  'sources',
]);

export function packageOf(path: string): string | undefined {
  const at = path.lastIndexOf('node_modules/');
  if (at === -1) return undefined;
  const parts = path.slice(at + 'node_modules/'.length).split('/');
  const first = parts[0] ?? '';
  const name = first.startsWith('@') ? `${first}/${parts[1] ?? ''}` : first;
  return name === '' || name.startsWith('.') || name.endsWith('/') || NOT_PACKAGES.has(name)
    ? undefined
    : name;
}

/**
 * The lines of each of the app's own files that ran, from a script's coverage ranges. A
 * position ran when the innermost range around it ran (V8 nests block ranges inside their
 * function's range).
 */
export function ranLines(
  script: LoadedScript,
  ranges: readonly CoverageRange[],
  /** Filled with the npm packages whose code ran (F10), when given. */
  packages?: Set<string>,
): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  const sorted = [...ranges].sort(
    (a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset,
  );
  const open: CoverageRange[] = [];
  let next = 0;
  for (const segment of script.segments) {
    while (open.length > 0 && (open.at(-1)?.endOffset ?? 0) <= segment.offset) open.pop();
    while (next < sorted.length && (sorted[next]?.startOffset ?? Infinity) <= segment.offset) {
      const range = sorted[next++];
      if (range === undefined) break;
      // Drop ranges that ended before this position (they held nothing mapped).
      while (open.length > 0 && (open.at(-1)?.endOffset ?? 0) <= range.startOffset) open.pop();
      if (range.endOffset > segment.offset) open.push(range);
    }
    const innermost = open.at(-1);
    if (innermost === undefined || innermost.count === 0) continue;
    if (segment.source === '') {
      if (segment.pkg !== undefined) packages?.add(segment.pkg);
      continue;
    }
    let lines = result.get(segment.source);
    if (lines === undefined) result.set(segment.source, (lines = new Set()));
    lines.add(segment.line);
  }
  return result;
}

/** Sorted lines as `[first, last]` ranges. */
export function toRanges(lines: Iterable<number>): LineRanges {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const line of sorted) {
    const last = ranges.at(-1);
    if (last !== undefined && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
}

/**
 * A source map's source as a plain relative path: no scheme, host, webpack namespace or
 * Turbopack `[project]`, no `./`. `webpack://_N_E/./src/a.tsx` → `src/a.tsx`;
 * `turbopack:///[project]/examples/shop/src/a.tsx` → `examples/shop/src/a.tsx`.
 */
export function sourcePath(source: string): string {
  let rest = source;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme !== null) {
    rest = rest.slice(scheme[0].length);
    const name = (scheme[1] ?? '').toLowerCase();
    // The host, or webpack's namespace (`_N_E`), comes first.
    if (['http', 'https', 'webpack'].includes(name)) rest = rest.slice(rest.indexOf('/') + 1);
  }
  rest = rest.split(/[?#]/)[0] ?? '';
  const parts: string[] = [];
  for (const raw of rest.split('/')) {
    // Some maps write a path's brackets and spaces escaped: `category/%5Bslug%5D/page.tsx`.
    const part = decodeSegment(raw);
    if (part === '' || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    if (parts.length === 0 && /^\[.*\]$/.test(part)) continue;
    parts.push(part);
  }
  const path = parts.join('/');
  // An inline script the bundler named after its data: address is no file.
  return /(^|\/)data:/.test(path) ? '' : path;
}

/** `%5Bslug%5D` → `[slug]`; left as it is when it isn't valid, or would hold a `/`. */
function decodeSegment(segment: string): string {
  if (!segment.includes('%')) return segment;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.includes('/') || decoded.includes('\\') ? segment : decoded;
  } catch {
    return segment;
  }
}

/** A dependency's file, or the bundler's own code. */
export function isDependency(path: string): boolean {
  return (
    path.split('/').includes('node_modules') ||
    path.startsWith('webpack/') ||
    path.startsWith('(webpack)') ||
    path.startsWith('turbopack/')
  );
}

function starts(text: string): number[] {
  const result = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) result.push(i + 1);
  return result;
}

function dataUrlText(url: string): string | undefined {
  const comma = url.indexOf(',');
  if (comma < 0) return undefined;
  const meta = url.slice(5, comma);
  const data = url.slice(comma + 1);
  return meta.endsWith(';base64')
    ? Buffer.from(data, 'base64').toString('utf8')
    : decodeURIComponent(data);
}

/**
 * The file and lines one function holds, or undefined when that isn't sure: the script's top
 * level (offset 0), code that maps to no file or to several, a function whose first character
 * isn't the file's own code (a bundler's wrapper), or one that holds the whole file as the
 * script maps it (a module's wrapper: its lines run when the module loads).
 */
export function functionLines(
  script: LoadedScript,
  start: number,
  end: number,
  ownPath: string | undefined,
): { readonly source: string; readonly lines: readonly [number, number] } | undefined {
  if (start <= 0 || end <= start) return undefined;
  if (!hasMap(script)) {
    if (ownPath === undefined) return undefined;
    return { source: ownPath, lines: [lineOf(script, start), lineOf(script, end - 1)] };
  }
  const { segments } = script;
  // The segment the function starts in: the last one at or before it, on its line.
  const at = lastAtOrBefore(segments, start);
  const first = at < 0 ? undefined : segments[at];
  const lineStart = script.lineStarts[lineOf(script, start) - 1] ?? 0;
  if (first === undefined || first.offset < lineStart || first.source === '') return undefined;
  const source = first.source;
  let from = first.line;
  let to = first.line;
  for (let i = at + 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined || segment.offset >= end) break;
    if (segment.source === '') continue;
    if (segment.source !== source) return undefined;
    from = Math.min(from, segment.line);
    to = Math.max(to, segment.line);
  }
  // The file's first and last line as this script maps them.
  let fileFirst = Infinity;
  let fileLast = -Infinity;
  for (const segment of segments) {
    if (segment.source !== source) continue;
    fileFirst = Math.min(fileFirst, segment.line);
    fileLast = Math.max(fileLast, segment.line);
  }
  if (from <= fileFirst && to >= fileLast) return undefined;
  return { source, lines: [from, to] };
}

/** Whether a script came with a source map. */
export function hasMap(script: LoadedScript): boolean {
  return script.segments.length > 0 || script.sources.length > 0;
}

/** The 1-based line of a character offset. */
export function lineOf(script: LoadedScript, offset: number): number {
  const starts = script.lineStarts;
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((starts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low + 1;
}

/** Index of the last segment whose offset is at or before `offset`; −1 when none is. */
function lastAtOrBefore(segments: LoadedScript['segments'], offset: number): number {
  let low = 0;
  let high = segments.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((segments[middle]?.offset ?? Infinity) <= offset) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/** Words that look like a name before `(` but start a statement. */
const KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
  'with',
  'await',
  'typeof',
  'new',
]);

const NAME = '[A-Za-z_$][\\w$]*';
/** `function name(`, `function* name<T>(`. */
const FUNCTION_DECLARATION = new RegExp(`\\bfunction\\s*\\*?\\s*(${NAME})\\s*[<(]`);
/** `name = (`, `name: async function`, `name = x =>`, `name = async <T>(`. */
const ASSIGNED = new RegExp(
  `(${NAME})\\s*(?::\\s*[^=]*?)?[:=]\\s*(?:async\\s*)?(?:function\\b|<[^>]*>\\s*\\(|\\(|${NAME}\\s*=>)`,
);
/** A method: `name(…) {`, `async name(…): T {`, `get name() {`. */
const METHOD = new RegExp(
  `^\\s*(?:(?:public|private|protected|static|async|get|set|override)\\s+)*\\*?\\s*(${NAME})\\s*(?:<[^>]*>)?\\([^)]*\\)\\s*(?::[^{]*)?\\{`,
);

/** The name a line of source code declares a function under, if it does. */
export function declaredName(line: string): string | undefined {
  for (const pattern of [FUNCTION_DECLARATION, ASSIGNED, METHOD]) {
    const name = pattern.exec(line)?.[1];
    if (name !== undefined && !KEYWORDS.has(name)) return name;
  }
  return undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
