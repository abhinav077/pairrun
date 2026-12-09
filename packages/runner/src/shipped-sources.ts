/**
 * The front-end files a build ships (spec 7, "changed files no flow loaded"):
 * the app's own sources named in the source maps of its built browser code. A
 * changed file listed here that no flow loaded is worth a note.
 *
 * Read from the PR's checkout after its build, so only when the build writes
 * into it (plain commands; a Compose build stays in its image). Maps under a
 * `server` folder, and dependencies, are left out.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { isDependency, sourcePath } from '@pairrun/probes';

/** Folders never searched: dependencies, git's own, and caches. */
const SKIP = new Set(['node_modules', '.git', 'cache', '.cache', 'server']);
/** Enough for any real app; a folder with more is skipped at that point. */
const MAX_MAPS = 5_000;
const MAX_MAP_BYTES = 50 * 1024 * 1024;

/**
 * Source paths (cleaned like the evidence's: sourcePath()) of every map under `dir`. Empty
 * when there are none.
 */
export function shippedSources(dir: string): string[] {
  const found = new Set<string>();
  let maps = 0;
  const visit = (folder: string, depth: number): void => {
    if (depth > 12 || maps >= MAX_MAPS) return;
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name)) visit(path, depth + 1);
      } else if (entry.isFile() && /\.m?js\.map$/.test(entry.name)) {
        if (++maps > MAX_MAPS) return;
        for (const source of mapSources(path)) found.add(source);
      }
    }
  };
  visit(dir, 0);
  return [...found].sort();
}

function mapSources(path: string): string[] {
  try {
    if (statSync(path).size > MAX_MAP_BYTES) return [];
    const map = JSON.parse(readFileSync(path, 'utf8')) as {
      sources?: unknown;
      ignoreList?: unknown;
      sections?: { map?: { sources?: unknown; ignoreList?: unknown } }[];
    };
    const parts =
      map.sections === undefined ? [map] : map.sections.map((section) => section.map ?? {});
    return parts.flatMap((part) => {
      const sources = Array.isArray(part.sources) ? (part.sources as unknown[]) : [];
      const ignored = new Set(Array.isArray(part.ignoreList) ? (part.ignoreList as unknown[]) : []);
      return sources.flatMap((source, index) => {
        if (typeof source !== 'string' || ignored.has(index)) return [];
        const clean = sourcePath(source);
        return clean === '' || isDependency(clean) ? [] : [clean];
      });
    });
  } catch {
    return [];
  }
}
