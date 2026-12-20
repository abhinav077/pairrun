/**
 * Server coverage (spec B6h): which of the app's server functions ran, as line ranges of its
 * own source files. The preload sends, per script, the offsets of every function that ran
 * (otel-receiver.ts); the build's Node processes write the same thing through
 * NODE_V8_COVERAGE. Here the offsets become lines of the original files, through the
 * scripts' source maps, read from the checkout the app runs from.
 *
 * A range is only kept when pairrun can be sure which lines it holds: one function of one
 * file. A script's top level, a bundler's wrapper around a whole module, and a function
 * whose code maps to several files are dropped, so their lines count as "not run in any
 * flow" (every flow runs when one of them changes), never as reached by the wrong flows.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  FunctionLocator,
  functionLines,
  hasMap,
  mergeHeapSamplings,
  summarizeCpuProfiles,
  summarizeHeapSampling,
  type CpuProfileSummary,
  type HeapSamplingSummary,
  isDependency,
  sourcePath,
  SourceMaps,
  type LoadedScript,
} from '@pairrun/probes';

import type { ControlAnswer, RawServerCoverage } from './otel-receiver.js';

/** First and last line, 1-based, both included. */
export type LineRange = readonly [number, number];

export interface ServerCoverage {
  /**
   * Per source file (the path its map gives, or the script's own path from the checkout), the
   * lines of every function that ran. Ranges nest (a callback inside its function).
   */
  readonly ran: Readonly<Record<string, readonly LineRange[]>>;
  /** Every source file of the app's scripts that were loaded, whether or not they ran. */
  readonly loaded: readonly string[];
}

/** A NODE_V8_COVERAGE file bigger than this is left out (an app's build writes far less). */
const MAX_V8_FILE_BYTES = 256 * 1024 * 1024;

/** Maps raw coverage of one checkout's scripts. Scripts and maps are read once. */
export class ServerCoverageMapper {
  readonly #rootUrl: string;
  readonly #maps: SourceMaps;

  /** `root`: the checkout's top folder (not the app's), where the app's scripts are. */
  constructor(root: string) {
    this.#rootUrl = pathToFileURL(root.endsWith(sep) ? root : `${root}${sep}`).href;
    this.#maps = new SourceMaps(
      async (url) =>
        url.startsWith('file:')
          ? await readFile(fileURLToPath(url), 'utf8').catch(() => undefined)
          : undefined,
      { root: this.#rootUrl },
    );
  }

  async map(raws: readonly RawServerCoverage[]): Promise<ServerCoverage> {
    const ran = new Map<string, Map<string, LineRange>>();
    const loaded = new Set<string>();
    for (const raw of raws) {
      for (const url of raw.loaded) {
        const script = await this.#maps.load(url);
        if (script !== undefined) for (const source of this.#sources(script)) loaded.add(source);
      }
      for (const { url, ran: functions } of raw.scripts) {
        const script = await this.#maps.load(url);
        if (script === undefined) continue;
        for (const source of this.#sources(script)) loaded.add(source);
        for (const [start, end] of functions) {
          const found = functionLines(script, start, end, this.#ownPath(url));
          if (found === undefined) continue;
          let ranges = ran.get(found.source);
          if (ranges === undefined) ran.set(found.source, (ranges = new Map<string, LineRange>()));
          ranges.set(`${String(found.lines[0])}:${String(found.lines[1])}`, found.lines);
        }
      }
    }
    return {
      ran: Object.fromEntries(
        [...ran]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([source, ranges]) => [source, sortRanges([...ranges.values()])]),
      ),
      loaded: [...loaded].sort(),
    };
  }

  /** The processes' CPU profiles (F3), summarised by the app's functions; undefined without any. */
  async profile(raws: readonly RawServerCoverage[]): Promise<CpuProfileSummary | undefined> {
    const profiles = raws.flatMap((raw) => (raw.profile === undefined ? [] : [raw.profile]));
    if (profiles.length === 0) return undefined;
    const locator = this.locator();
    for (const raw of raws) {
      for (const script of raw.scripts) locator.addRanges(script.url, script.ran);
    }
    return summarizeCpuProfiles(profiles, locator).catch(() => undefined);
  }

  /** The processes' sampling heap profiles (F4), summarised by allocation site. */
  async heapSampling(answers: readonly ControlAnswer[]): Promise<HeapSamplingSummary | undefined> {
    const taken = answers.flatMap((a) => (a.profile === undefined ? [] : [a]));
    if (taken.length === 0) return undefined;
    const locator = this.locator();
    for (const answer of taken) {
      for (const script of answer.scripts ?? []) locator.addRanges(script.url, script.ranges);
    }
    const summaries: HeapSamplingSummary[] = [];
    for (const answer of taken) {
      if (answer.profile === undefined) continue;
      const summary = await summarizeHeapSampling(answer.profile, locator).catch(() => undefined);
      if (summary !== undefined) summaries.push(summary);
    }
    return mergeHeapSamplings(summaries);
  }

  /** A function locator over this checkout's scripts. */
  locator(): FunctionLocator {
    return new FunctionLocator(this.#maps, {
      isOwnScript: (url) => url.startsWith(this.#rootUrl),
      ownPath: (url) => this.#ownPath(url),
    });
  }

  /** The app's own files a script holds: its map's sources, or the script itself without one. */
  #sources(script: LoadedScript): string[] {
    if (hasMap(script)) return [...script.sources];
    const own = this.#ownPath(script.url);
    return own === undefined ? [] : [own];
  }

  /** A script's path from the checkout, when it's in it and not a dependency. */
  #ownPath(url: string): string | undefined {
    if (!url.startsWith(this.#rootUrl)) return undefined;
    const path = sourcePath(url.slice(this.#rootUrl.length));
    return path === '' || isDependency(path) ? undefined : path;
  }
}

/** Several runs' or processes' coverage as one. */
export function mergeServerCoverage(list: readonly ServerCoverage[]): ServerCoverage {
  const ran = new Map<string, Map<string, LineRange>>();
  const loaded = new Set<string>();
  for (const coverage of list) {
    for (const path of coverage.loaded) loaded.add(path);
    for (const [source, ranges] of Object.entries(coverage.ran)) {
      let kept = ran.get(source);
      if (kept === undefined) ran.set(source, (kept = new Map<string, LineRange>()));
      for (const range of ranges) kept.set(`${String(range[0])}:${String(range[1])}`, range);
    }
  }
  return {
    ran: Object.fromEntries(
      [...ran]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([source, ranges]) => [source, sortRanges([...ranges.values()])]),
    ),
    loaded: [...loaded].sort(),
  };
}

/**
 * The coverage the build's Node processes wrote to `dir` (NODE_V8_COVERAGE), in the shape
 * the preload sends. Files that can't be read are left out.
 */
export function readV8CoverageDir(dir: string): RawServerCoverage[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const result: RawServerCoverage[] = [];
  for (const name of names.sort()) {
    const path = join(dir, name);
    try {
      if (statSync(path).size > MAX_V8_FILE_BYTES) continue;
      const data = JSON.parse(readFileSync(path, 'utf8')) as { result?: unknown };
      if (!Array.isArray(data.result)) continue;
      result.push(v8Coverage(data.result as unknown[]));
    } catch {
      // A file a process was still writing, or not coverage: nothing from it.
    }
  }
  return result;
}

/** V8's `takePreciseCoverage` result as the preload sends it: functions that ran, per app script. */
export function v8Coverage(scripts: readonly unknown[]): RawServerCoverage {
  const out: { url: string; ran: [number, number][] }[] = [];
  const loaded: string[] = [];
  for (const item of scripts) {
    if (typeof item !== 'object' || item === null) continue;
    const script = item as { url?: unknown; functions?: unknown };
    if (typeof script.url !== 'string' || !script.url.startsWith('file://')) continue;
    if (script.url.includes('/node_modules/') || !Array.isArray(script.functions)) continue;
    const ran: [number, number][] = [];
    for (const fn of script.functions as { ranges?: unknown }[]) {
      const range = Array.isArray(fn.ranges)
        ? (fn.ranges[0] as { startOffset?: unknown; endOffset?: unknown; count?: unknown })
        : undefined;
      if (
        range !== undefined &&
        typeof range.startOffset === 'number' &&
        typeof range.endOffset === 'number' &&
        typeof range.count === 'number' &&
        range.count > 0
      ) {
        ran.push([range.startOffset, range.endOffset]);
      }
    }
    if (ran.length > 0) out.push({ url: script.url, ran });
    else loaded.push(script.url);
  }
  return { pid: 0, scripts: out, loaded };
}

function sortRanges(ranges: LineRange[]): LineRange[] {
  return ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
}
