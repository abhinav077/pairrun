/**
 * Which flows a PR can reach (spec B6c–B6e), from the coverage file of an earlier commit and
 * the files changed since. The rule that keeps it safe: a flow is left out only when no
 * changed file can reach it. A change pairrun can't vouch for (server code, styles, config,
 * lockfiles, new files, files the maps don't name) runs every flow.
 *
 * Reading git is left to the caller (selection-git.ts), so the rules here are plain to test.
 */

import type { CoverageFile } from './coverage.js';
import { matchesAny } from './glob.js';
import { judgeServerChange, type Hunk } from './server-selection.js';

/** One changed file, from `git diff --name-status -M`. */
export interface Change {
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'other';
  /** The path in the PR (for a deletion: the deleted path). */
  readonly path: string;
  /** The path before a rename or copy. */
  readonly oldPath?: string;
}

/** What the importer walk (B6d) needs to know about the PR's files. */
export interface ImportSource {
  /** Files of the PR that import `path` (repository paths), as git grep finds them. */
  importersOf(path: string): Promise<readonly string[]>;
  /** Whether the PR's version of the file starts with `'use client'`. */
  isClientBoundary(path: string): Promise<boolean>;
}

/** Why a change runs every flow. */
export type UnknownWhy =
  | 'not-in-coverage'
  | 'server-importer'
  | 'too-many-importers'
  | 'server-module-level'
  | 'server-build';

export interface UnknownChange {
  readonly path: string;
  readonly why: UnknownWhy;
  /** For `server-importer`: the importer that isn't browser code. */
  readonly via?: string;
  /** For the server reasons (B6h): the changed line pairrun couldn't vouch for. */
  readonly line?: number;
}

export type FlowSelection =
  /** Every flow runs: selection is off (A/A, two URLs, --all-flows), or there's no coverage. */
  | { readonly reason: 'off' | 'no-coverage' }
  /** Every flow runs: a change pairrun can't vouch for (the first one, and how many). */
  | {
      readonly reason: 'all-unknown';
      readonly coverageFrom: string;
      readonly unknown: UnknownChange;
      readonly unknownCount: number;
    }
  /**
   * Only some flows need to run: the ones the coverage lists that the changes reach. Flows
   * the coverage doesn't list (new, or failed when it was taken) run too.
   */
  | {
      readonly reason: 'selected';
      readonly coverageFrom: string;
      /** Recorded flows the changes reach. */
      readonly reached: readonly string[];
      /** Recorded flows the changes don't reach. */
      readonly notReached: readonly string[];
    }
  /** Nothing to run: every change is known and no flow loads any of them. */
  | {
      readonly reason: 'not-covered';
      readonly coverageFrom: string;
      readonly files: readonly string[];
    }
  /** Nothing to run: every change matches `ignore`. */
  | { readonly reason: 'ignored'; readonly files: readonly string[] };

/** Importers aren't followed past this many files: the change then counts as unknown. */
export const MAX_WALK = 200;

/** Files that never run inside the app, so they don't count as importers (B6d). */
export const NOT_APP_CODE = [
  '**/*.spec.*',
  '**/*.stories.*',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/*.d.ts',
];

export interface SelectionInput {
  readonly changes: readonly Change[];
  /** pairrun.yml's `ignore` patterns, from the repository's top. */
  readonly ignore: readonly string[];
  readonly coverage: CoverageFile | undefined;
  /** Repository paths of the flow files and `auth.setup`: never importers. */
  readonly flowFiles: readonly string[];
  readonly source: ImportSource;
  /**
   * A file's changed lines since the coverage's commit (B6h), for the coverage's server
   * section. Without it, server files are judged as before (B6c).
   */
  readonly hunks?: (path: string) => Promise<readonly Hunk[]>;
}

/** Decides which flows run (B6c–B6e). Never throws: a failure reading the PR means unknown. */
export async function selectFlows(input: SelectionInput): Promise<FlowSelection> {
  // A flow file never counts as ignored: the default `ignore` has `**/*.test.*`, the name of
  // many real test files used as flows (M16), and a changed flow changes what's measured.
  const ignored = (path: string): boolean =>
    !input.flowFiles.includes(path) && matchesAny(path, input.ignore);
  const relevant = input.changes.filter((change) => !pathsOf(change).every(ignored));
  if (input.changes.length > 0 && relevant.length === 0) {
    return { reason: 'ignored', files: input.changes.map((change) => change.path) };
  }
  const { coverage } = input;
  if (coverage === undefined) return { reason: 'no-coverage' };
  if (relevant.length === 0) return { reason: 'off' }; // Nothing changed: run as before.

  const shipped = new Set(coverage.shipped);
  const notImporter = (path: string): boolean =>
    input.flowFiles.includes(path) || ignored(path) || matchesAny(path, NOT_APP_CODE);
  const walker = new ImporterWalk(input.source, shipped, notImporter);

  const unknown: UnknownChange[] = [];
  const reachedFiles = new Set<string>();
  // B6h: server files judged by their changed lines, and the flows those lines reach.
  const { server } = coverage;
  const serverLoaded = new Set(server?.loaded ?? []);
  const serverReached = new Set<string>();
  let serverChanged = false;
  for (const change of relevant) {
    for (const path of pathsOf(change)) {
      if (ignored(path)) continue;
      // Browser coverage first (B6c, B6d): a shipped file that only browser code imports runs
      // where the browser coverage sees it (a 'use client' file renders on the server only on
      // pages that load it), so its flows are the ones that load it, whatever line changed.
      let notBrowserOnly: UnknownChange | undefined;
      if (shipped.has(path) && change.status !== 'added') {
        // A deleted file has no PR version to import it; its importers changed too.
        const walk =
          change.status !== 'deleted' && !(change.status === 'renamed' && path === change.oldPath);
        const found = walk
          ? await walker
              .check(path)
              .catch((): UnknownChange => ({ path, why: 'too-many-importers' }))
          : undefined;
        if (found === undefined) {
          reachedFiles.add(path);
          continue;
        }
        notBrowserOnly = found;
      }
      // B6h: server code, judged by its changed lines and the flows whose ranges hold them.
      if (
        server !== undefined &&
        input.hunks !== undefined &&
        change.status === 'modified' &&
        serverLoaded.has(path)
      ) {
        const hunks = await input.hunks(path).catch(() => undefined);
        if (hunks !== undefined) {
          const judged = judgeServerChange(path, hunks, server);
          if (judged.kind === 'unknown') {
            unknown.push({ path, why: judged.why, line: judged.line });
            continue;
          }
          serverChanged = true;
          for (const flow of judged.flows) serverReached.add(flow);
          // Shipped too: its browser side is the flows that load it.
          if (shipped.has(path)) reachedFiles.add(path);
          continue;
        }
      }
      unknown.push(notBrowserOnly ?? { path, why: 'not-in-coverage' });
    }
  }
  const first = unknown[0];
  if (first !== undefined) {
    return {
      reason: 'all-unknown',
      coverageFrom: coverage.commit,
      unknown: first,
      unknownCount: new Set(unknown.map((u) => u.path)).size,
    };
  }

  const recorded = Object.keys(coverage.flows).sort();
  const reached = recorded.filter(
    (flow) =>
      (coverage.flows[flow] ?? []).some((file) => reachedFiles.has(file)) ||
      serverReached.has(flow) ||
      // A flow without server coverage runs whenever a server file changed.
      (serverChanged && server?.flows[flow] === undefined),
  );
  const unrecorded = coverage.allFlows.filter((flow) => !recorded.includes(flow));
  if (reached.length === 0 && unrecorded.length === 0) {
    return {
      reason: 'not-covered',
      coverageFrom: coverage.commit,
      files: [...reachedFiles].sort(),
    };
  }
  return {
    reason: 'selected',
    coverageFrom: coverage.commit,
    reached,
    notReached: recorded.filter((flow) => !reached.includes(flow)),
  };
}

/**
 * Whether a flow runs under this selection. Flows the coverage didn't record (new ones, or
 * ones that failed when it was taken) always run.
 */
export function selectionRuns(selection: FlowSelection, flow: string): boolean {
  switch (selection.reason) {
    case 'selected':
      return !selection.notReached.includes(flow);
    case 'not-covered':
    case 'ignored':
      return false;
    default:
      return true;
  }
}

/** Both paths of a rename or copy; one path otherwise. */
function pathsOf(change: Change): string[] {
  return change.oldPath === undefined || change.oldPath === change.path
    ? [change.path]
    : [change.oldPath, change.path];
}

/**
 * The importer walk (B6d): up from a changed file through the files that import it. Reaching a
 * file that isn't browser code (not shipped) means the change can run on the server where the
 * browser coverage can't see it. A `'use client'` file is a boundary: the server renders it
 * only on pages that load it too, so the walk doesn't go past it.
 */
class ImporterWalk {
  readonly #source: ImportSource;
  readonly #shipped: ReadonlySet<string>;
  readonly #notImporter: (path: string) => boolean;
  readonly #importers = new Map<string, Promise<readonly string[]>>();
  readonly #boundary = new Map<string, Promise<boolean>>();

  constructor(
    source: ImportSource,
    shipped: ReadonlySet<string>,
    notImporter: (path: string) => boolean,
  ) {
    this.#source = source;
    this.#shipped = shipped;
    this.#notImporter = notImporter;
  }

  /** undefined when the file runs only where the browser coverage sees it. */
  async check(path: string): Promise<UnknownChange | undefined> {
    if (await this.#isBoundary(path)) return undefined;
    const seen = new Set<string>([path]);
    const queue = [path];
    while (queue.length > 0) {
      const file = queue.shift() ?? '';
      for (const importer of await this.#importersOf(file)) {
        if (seen.has(importer) || this.#notImporter(importer)) continue;
        seen.add(importer);
        if (seen.size > MAX_WALK) return { path, why: 'too-many-importers' };
        if (!this.#shipped.has(importer)) return { path, why: 'server-importer', via: importer };
        if (!(await this.#isBoundary(importer))) queue.push(importer);
      }
    }
    return undefined;
  }

  #importersOf(path: string): Promise<readonly string[]> {
    let found = this.#importers.get(path);
    if (found === undefined) {
      found = this.#source.importersOf(path);
      this.#importers.set(path, found);
    }
    return found;
  }

  #isBoundary(path: string): Promise<boolean> {
    let found = this.#boundary.get(path);
    if (found === undefined) {
      found = this.#source.isClientBoundary(path).catch(() => false);
      this.#boundary.set(path, found);
    }
    return found;
  }
}
