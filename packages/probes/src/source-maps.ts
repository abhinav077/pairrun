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

/** One mapped position of the app's own code in a script. */
interface AppSegment {
  /** Character offset in the script. */
  readonly offset: number;
  readonly source: string;
  /** 1-based. */
  readonly line: number;
  readonly column: number;
}

export interface LoadedScript {
  readonly url: string;
  /** Character offset of each line's start. */
  readonly lineStarts: readonly number[];
  /** The app's own mapped positions, in offset order. Empty without a map. */
  readonly segments: readonly AppSegment[];
  /** The app's own source files in the map. */
  readonly sources: readonly string[];
}

/** A V8 coverage range: character offsets and how often that code ran. */
export interface CoverageRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

const SOURCE_MAPPING_URL = /\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/;

export class SourceMaps {
  readonly #fetch: FetchText;
  readonly #scripts = new Map<string, Promise<LoadedScript | undefined>>();

  constructor(fetchText: FetchText) {
    this.#fetch = fetchText;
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
    if (segment === undefined) return undefined;
    return {
      file: segment.source,
      line: segment.line,
      column: segment.column + 1,
      ...(fn === undefined || fn === '' ? {} : { fn }),
    };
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
    return { url, lineStarts, ...appSegments(map, lineStarts) };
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
): Pick<LoadedScript, 'segments' | 'sources'> {
  const resolved = map.resolvedSources;
  const own = resolved.map((source, index) => {
    const path = sourcePath(source);
    const dependency = isIgnored(map, map.sources[index] ?? '') || isDependency(path);
    return dependency || path === '' ? undefined : path;
  });
  const segments: AppSegment[] = [];
  for (const [line, lineSegments] of decodedMappings(map).entries()) {
    const start = lineStarts[line];
    if (start === undefined) break;
    for (const segment of lineSegments) {
      if (segment.length < 4) continue;
      const source = own[segment[1] ?? -1];
      if (source === undefined) continue;
      segments.push({
        offset: start + segment[0],
        source,
        line: (segment[2] ?? 0) + 1,
        column: segment[3] ?? 0,
      });
    }
  }
  return { segments, sources: [...new Set(own.filter((s): s is string => s !== undefined))] };
}

/**
 * The lines of each of the app's own files that ran, from a script's coverage ranges. A
 * position ran when the innermost range around it ran (V8 nests block ranges inside their
 * function's range).
 */
export function ranLines(
  script: LoadedScript,
  ranges: readonly CoverageRange[],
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
  for (const part of rest.split('/')) {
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
