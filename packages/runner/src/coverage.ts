/**
 * The coverage file (spec B6): for one commit, which of the repository's files each flow
 * loaded in the browser, and which files the build ships to the browser at all. `compare`
 * uses it to run only the flows a PR can reach (selection.ts); `warm` and every full
 * `compare` write it.
 *
 * Paths are repository paths, resolved when the file is written: a source path from the
 * maps that fits no tracked file, or several, is left out, so it can never count as known.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

import type { LineRange, ServerCoverage } from './server-coverage.js';

/** The coverage file's format. Schema 1 files (no server coverage) are still read; others aren't. */
export const COVERAGE_SCHEMA = 2;
/** Coverage files kept per folder, newest first. */
export const COVERAGE_FILES_KEPT = 5;

/** Per repository path, the lines of every server function that ran (B6h). */
export type FileRanges = Readonly<Record<string, readonly LineRange[]>>;

/** Which server functions ran (B6h), for plain-command Node apps. */
export interface ServerSection {
  /** Repository paths of every server file that was loaded. */
  readonly loaded: readonly string[];
  /** What ran during the build (pages rendered at build time). */
  readonly build: FileRanges;
  /** Per flow whose diagnostic runs all had server coverage. */
  readonly flows: Readonly<Record<string, FileRanges>>;
}

export interface CoverageFile {
  readonly schema: 1 | typeof COVERAGE_SCHEMA;
  /** The commit the flows ran on. */
  readonly commit: string;
  /** When it was written (ISO 8601). */
  readonly created: string;
  /** Every flow of the commit's flow files, recorded or not. */
  readonly allFlows: readonly string[];
  /** Repository paths of the app's own files the build ships to the browser. */
  readonly shipped: readonly string[];
  /** Per flow whose diagnostic runs passed: the repository paths it loaded. */
  readonly flows: Readonly<Record<string, readonly string[]>>;
  /** Server coverage (B6h); missing for schema 1 files, Compose apps, and when it wasn't sure. */
  readonly server?: ServerSection;
}

export interface CoverageInput {
  readonly commit: string;
  readonly now: Date;
  /** pairrun.yml's folder from the repository's top; `''` at the top. */
  readonly appDir: string;
  /** Every file the commit tracks (repository paths). */
  readonly tracked: readonly string[];
  readonly allFlows: readonly string[];
  /** Source paths from the build's client maps (shippedSources); empty for Compose builds. */
  readonly shipped: readonly string[];
  /** Per recorded flow, the source paths it loaded (the evidence's `loaded`). */
  readonly loaded: ReadonlyMap<string, readonly string[]>;
  /** Server coverage (B6h) in source paths, as ServerCoverageMapper gives them. */
  readonly server?: {
    readonly loaded: readonly string[];
    readonly build: ServerCoverage['ran'];
    readonly flows: ReadonlyMap<string, ServerCoverage['ran']>;
  };
}

/** Builds a coverage file, resolving the maps' source paths to tracked files. */
export function buildCoverage(input: CoverageInput): CoverageFile {
  const resolver = new SourceResolver(input.tracked, input.appDir);
  const flows: Record<string, string[]> = {};
  const shipped = new Set<string>();
  for (const path of input.shipped) {
    const file = resolver.resolve(path);
    if (file !== undefined) shipped.add(file);
  }
  for (const [flow, paths] of [...input.loaded].sort(([a], [b]) => a.localeCompare(b))) {
    const files = new Set<string>();
    for (const path of paths) {
      const file = resolver.resolve(path);
      if (file === undefined) continue;
      files.add(file);
      // Whatever a flow loaded ships, whether or not the maps on disk say so (Compose).
      shipped.add(file);
    }
    flows[flow] = [...files].sort();
  }
  const { server } = input;
  return {
    schema: COVERAGE_SCHEMA,
    commit: input.commit,
    created: input.now.toISOString(),
    allFlows: [...new Set(input.allFlows)].sort(),
    shipped: [...shipped].sort(),
    flows,
    ...(server === undefined
      ? {}
      : {
          server: {
            loaded: [
              ...new Set(server.loaded.flatMap((path) => resolver.resolve(path) ?? [])),
            ].sort(),
            build: resolveRanges(server.build, resolver),
            flows: Object.fromEntries(
              [...server.flows]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([flow, ran]) => [flow, resolveRanges(ran, resolver)]),
            ),
          },
        }),
  };
}

/** Source paths' ranges as repository paths'; a path no tracked file fits is left out. */
function resolveRanges(ran: ServerCoverage['ran'], resolver: SourceResolver): FileRanges {
  const out = new Map<string, Map<string, LineRange>>();
  for (const [source, ranges] of Object.entries(ran)) {
    const file = resolver.resolve(source);
    if (file === undefined) continue;
    let kept = out.get(file);
    if (kept === undefined) out.set(file, (kept = new Map<string, LineRange>()));
    for (const range of ranges) kept.set(`${String(range[0])}:${String(range[1])}`, range);
  }
  return Object.fromEntries(
    [...out]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, ranges]) => [
        file,
        [...ranges.values()].sort((a, b) => a[0] - b[0] || b[1] - a[1]),
      ]),
  );
}

/**
 * The new coverage with the flows an earlier file of the same commit recorded and this one
 * didn't (they weren't run this time). A file of another commit adds nothing.
 */
export function mergeCoverage(
  fresh: CoverageFile,
  earlier: CoverageFile | undefined,
): CoverageFile {
  if (earlier?.commit !== fresh.commit) return fresh;
  const flows: Record<string, readonly string[]> = { ...earlier.flows, ...fresh.flows };
  const server = mergeServer(fresh.server, earlier.server);
  return {
    ...fresh,
    allFlows: [...new Set([...fresh.allFlows, ...earlier.allFlows])].sort(),
    shipped: [...new Set([...fresh.shipped, ...earlier.shipped])].sort(),
    flows: Object.fromEntries(Object.entries(flows).sort(([a], [b]) => a.localeCompare(b))),
    ...(server === undefined ? {} : { server }),
  };
}

/** The same commit's server sections: the fresh build's, every flow either recorded. */
function mergeServer(
  fresh: ServerSection | undefined,
  earlier: ServerSection | undefined,
): ServerSection | undefined {
  if (fresh === undefined || earlier === undefined) return fresh ?? earlier;
  const flows = { ...earlier.flows, ...fresh.flows };
  return {
    loaded: [...new Set([...fresh.loaded, ...earlier.loaded])].sort(),
    build: fresh.build,
    flows: Object.fromEntries(Object.entries(flows).sort(([a], [b]) => a.localeCompare(b))),
  };
}

/** `coverage-<commit>.json` in `dir`. */
export function coverageFileName(dir: string, commit: string): string {
  return join(dir, `coverage-${commit}.json`);
}

/**
 * Writes the file (under a temporary name, then renamed, so a stopped run never leaves half
 * of one) and keeps the COVERAGE_FILES_KEPT newest in the folder.
 */
export function writeCoverage(dir: string, coverage: CoverageFile): string {
  mkdirSync(dir, { recursive: true });
  const file = coverageFileName(dir, coverage.commit);
  const draft = `${file}.${randomBytes(4).toString('hex')}.part`;
  try {
    writeFileSync(draft, `${JSON.stringify(coverage, null, 2)}\n`);
    renameSync(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
  const all = readCoverages(dir);
  for (const old of all.slice(COVERAGE_FILES_KEPT)) {
    rmSync(coverageFileName(dir, old.commit), { force: true });
  }
  return file;
}

/** The folder's usable coverage files, newest first. A missing folder has none. */
export function readCoverages(dir: string): CoverageFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: CoverageFile[] = [];
  for (const name of names) {
    if (!/^coverage-[0-9a-f]{7,64}\.json$/.test(name)) continue;
    const file = parseCoverage(join(dir, name));
    if (file !== undefined) files.push(file);
  }
  return files.sort((a, b) => b.created.localeCompare(a.created));
}

/**
 * The coverage to use for a merge base (B6b): its own, or else the newest whose commit is an
 * ancestor of it. undefined when there's none.
 */
export async function pickCoverage(
  files: readonly CoverageFile[],
  mergeBase: string,
  isAncestor: (commit: string) => Promise<boolean>,
): Promise<CoverageFile | undefined> {
  const own = files.find((file) => file.commit === mergeBase);
  if (own !== undefined) return own;
  for (const file of files) {
    if (await isAncestor(file.commit).catch(() => false)) return file;
  }
  return undefined;
}

/** A coverage file, checked; undefined when it can't be read or isn't one pairrun can use. */
export function parseCoverage(path: string): CoverageFile | undefined {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null) return undefined;
  const d = data as Record<string, unknown>;
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');
  if (
    (d['schema'] !== COVERAGE_SCHEMA && d['schema'] !== 1) ||
    typeof d['commit'] !== 'string' ||
    !/^[0-9a-f]{7,64}$/.test(d['commit']) ||
    typeof d['created'] !== 'string' ||
    !strings(d['allFlows']) ||
    !strings(d['shipped']) ||
    typeof d['flows'] !== 'object' ||
    d['flows'] === null ||
    !Object.values(d['flows']).every(strings)
  ) {
    return undefined;
  }
  // A schema 1 file has no server section; a broken one is dropped, never trusted.
  if (d['schema'] === 1 || (d['server'] !== undefined && !isServerSection(d['server']))) {
    const rest: Record<string, unknown> = { ...d };
    delete rest['server'];
    return rest as unknown as CoverageFile;
  }
  return data as CoverageFile;
}

function isServerSection(value: unknown): value is ServerSection {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const fileRanges = (ranges: unknown): boolean =>
    typeof ranges === 'object' &&
    ranges !== null &&
    !Array.isArray(ranges) &&
    Object.values(ranges).every(
      (list) =>
        Array.isArray(list) &&
        list.every(
          (range) =>
            Array.isArray(range) &&
            range.length === 2 &&
            range.every((n) => Number.isInteger(n) && (n as number) > 0) &&
            (range[0] as number) <= (range[1] as number),
        ),
    );
  return (
    Array.isArray(v['loaded']) &&
    v['loaded'].every((path) => typeof path === 'string') &&
    fileRanges(v['build']) &&
    typeof v['flows'] === 'object' &&
    v['flows'] !== null &&
    Object.values(v['flows']).every(fileRanges)
  );
}

/**
 * Turns a source path from the maps (cleaned by sourcePath(): `src/a.tsx`,
 * `examples/shop/src/a.tsx`) into the tracked file it names: inside pairrun.yml's folder,
 * then from the top, then the one tracked file that ends with it.
 */
export class SourceResolver {
  readonly #tracked: Set<string>;
  readonly #all: readonly string[];
  readonly #appDir: string;
  readonly #cache = new Map<string, string | undefined>();

  constructor(tracked: readonly string[], appDir: string) {
    this.#all = tracked;
    this.#tracked = new Set(tracked);
    this.#appDir = appDir === '.' ? '' : appDir;
  }

  resolve(source: string): string | undefined {
    if (this.#cache.has(source)) return this.#cache.get(source);
    const found = this.#find(source);
    this.#cache.set(source, found);
    return found;
  }

  #find(source: string): string | undefined {
    const clean = posix.normalize(source.replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
    if (clean === '' || clean === '.' || clean.startsWith('../') || clean.startsWith('/')) {
      return undefined;
    }
    if (this.#appDir !== '') {
      const inApp = posix.join(this.#appDir, clean);
      if (this.#tracked.has(inApp)) return inApp;
    }
    if (this.#tracked.has(clean)) return clean;
    const ending = `/${clean}`;
    let match: string | undefined;
    for (const file of this.#all) {
      if (!file.endsWith(ending)) continue;
      if (match !== undefined) return undefined; // Several fit: none is sure.
      match = file;
    }
    return match;
  }
}
