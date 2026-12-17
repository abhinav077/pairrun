/**
 * Choosing a comparison's flows before anything is checked out (spec B6b–B6e), and writing the
 * coverage file of the commit a run measured (B6). The rules are in selection.ts; this file
 * reads pairrun.yml, git and the coverage folder for them.
 */

import { posix } from 'node:path';

import type { PairrunConfig } from '@pairrun/config';

import {
  buildCoverage,
  coverageFileName,
  mergeCoverage,
  parseCoverage,
  pickCoverage,
  readCoverages,
  writeCoverage,
  type CoverageFile,
} from './coverage.js';
import { matchesAny } from './glob.js';
import type { RunRecord } from './run-loop.js';
import { mergeServerCoverage, type ServerCoverage } from './server-coverage.js';
import {
  changedFiles,
  changedHunks,
  gitImportSource,
  isAncestor,
  trackedFiles,
} from './selection-git.js';
import { selectFlows, selectionRuns, type FlowSelection, type UnknownWhy } from './selection.js';

export interface PlanInput {
  readonly root: string;
  /** The merge base. */
  readonly base: string;
  readonly pr: string;
  readonly config: PairrunConfig;
  /** pairrun.yml's folder from the repository's top; `.` at the top. */
  readonly appPath: string;
  /** Where coverage files are kept. */
  readonly coverageDir: string;
  /** `--all-flows`, A/A, or base has no pairrun.yml yet: every flow runs. */
  readonly off: boolean;
}

export interface FlowPlan {
  readonly selection: FlowSelection;
  /** The coverage file used, if any (to merge into the one this run writes). */
  readonly coverage?: CoverageFile;
  /** One line for the log. */
  readonly line: string;
}

/** Decides which flows run (B6b–B6e). Never throws: on any failure every flow runs. */
export async function planFlows(input: PlanInput): Promise<FlowPlan> {
  if (input.off || input.base === input.pr) {
    return { selection: { reason: 'off' }, line: '' };
  }
  try {
    const ignore = ignorePatterns(input.config, input.appPath);
    // `ignore` looks at the PR's own changes: a docs-only PR is skipped even when the
    // coverage is older than its merge base.
    const own = await changedFiles(input.root, input.base, input.pr);
    const flows = flowFiles(input.config, input.appPath);
    if (own.length > 0 && own.every((change) => ignoredChange(change, ignore, flows))) {
      const selection: FlowSelection = {
        reason: 'ignored',
        files: own.map((change) => change.path),
      };
      return { selection, line: describe(selection) };
    }
    const coverage = await pickCoverage(readCoverages(input.coverageDir), input.base, (commit) =>
      isAncestor(input.root, commit, input.base),
    );
    const changes =
      coverage === undefined || coverage.commit === input.base
        ? own
        : await changedFiles(input.root, coverage.commit, input.pr);
    const selection = await selectFlows({
      changes,
      ignore,
      coverage,
      flowFiles: flows,
      source: gitImportSource(input.root, input.pr),
      ...(coverage?.server === undefined
        ? {}
        : {
            hunks: (path: string) => changedHunks(input.root, coverage.commit, input.pr, path),
          }),
    });
    return {
      selection,
      ...(coverage === undefined ? {} : { coverage }),
      line: describe(selection),
    };
  } catch (error) {
    return {
      selection: { reason: 'no-coverage' },
      line: `every flow runs: couldn't work out which flows this PR reaches (${firstLine(error)})`,
    };
  }
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0] ?? text;
}

/** `ignore`'s patterns as they apply from the top: each also inside pairrun.yml's folder. */
export function ignorePatterns(config: Pick<PairrunConfig, 'ignore'>, appPath: string): string[] {
  const inApp =
    appPath === '.' || appPath === '' ? [] : config.ignore.map((p) => posix.join(appPath, p));
  return [...config.ignore, ...inApp];
}

/** Repository paths of the flow files and `auth.setup`. */
export function flowFiles(
  config: Pick<PairrunConfig, 'flows' | 'auth'>,
  appPath: string,
): string[] {
  const files = config.flows.flatMap((entry) => (entry.kind === 'file' ? [entry.file] : []));
  if (config.auth !== undefined) files.push(config.auth.setup);
  return files.map((file) => posix.normalize(posix.join(appPath, file)));
}

/** Whether every path of a change matches `ignore`; a flow file never does (see selectFlows). */
function ignoredChange(
  change: { readonly path: string; readonly oldPath?: string },
  ignore: readonly string[],
  flows: readonly string[],
): boolean {
  return [change.path, change.oldPath ?? change.path].every(
    (path) => !flows.includes(path) && matchesAny(path, ignore),
  );
}

/** The flows to run, of those loaded. All of them when the selection would leave none. */
export function chooseFlows<T extends { readonly name: string }>(
  selection: FlowSelection,
  flows: readonly T[],
): { readonly run: readonly T[]; readonly notRun: readonly T[] } {
  const run = flows.filter((flow) => selectionRuns(selection, flow.name));
  if (run.length === 0) return { run: flows, notRun: [] };
  return { run, notRun: flows.filter((flow) => !run.includes(flow)) };
}

const WHY: Record<UnknownWhy, string> = {
  'not-in-coverage': "isn't in the browser coverage (server code, styles, config or a new file)",
  'server-importer': 'is also imported by server code',
  'too-many-importers': "has importers pairrun couldn't follow",
  'server-module-level': 'runs when the module loads, or ran in no flow',
  'server-build': 'ran during the build',
};

/** Why every flow ran, for the log and the comment's details. */
export function unknownReason(selection: FlowSelection): string | undefined {
  if (selection.reason !== 'all-unknown') return undefined;
  const { why, via, line } = selection.unknown;
  const path =
    line === undefined ? selection.unknown.path : `${selection.unknown.path}:${String(line)}`;
  const more =
    selection.unknownCount > 1 ? ` (and ${String(selection.unknownCount - 1)} more)` : '';
  return `\`${path}\` ${WHY[why]}${via === undefined ? '' : ` (\`${via}\`)`}${more}, so every flow ran`;
}

function describe(selection: FlowSelection): string {
  const shown = (files: readonly string[]): string =>
    files.slice(0, 3).join(', ') +
    (files.length > 3 ? `, and ${String(files.length - 3)} more` : '');
  switch (selection.reason) {
    case 'ignored':
      return `this PR only changes files pairrun.yml's ignore lists (${shown(selection.files)}): nothing to measure`;
    case 'not-covered':
      return `no flow loads the files this PR changed (${shown(selection.files)}): not covered, nothing to measure`;
    case 'all-unknown':
      return (unknownReason(selection) ?? '').replace(/`/g, '');
    case 'selected':
      return `coverage from ${selection.coverageFrom.slice(0, 7)}: the changes reach ${selection.reached.length === 0 ? 'no recorded flow' : selection.reached.join(', ')}`;
    case 'no-coverage':
      return 'every flow runs: no coverage yet for this merge base (pairrun warm, or a full run of it, records one)';
    case 'off':
      return '';
  }
}

export interface RecordInput {
  readonly root: string;
  /** The commit base's runs measured. */
  readonly commit: string;
  readonly appPath: string;
  readonly coverageDir: string;
  /** Every flow loaded, run or not. */
  readonly allFlows: readonly string[];
  /** Base's diagnostic runs (and any others; only base's diagnostic runs count). */
  readonly runs: readonly RunRecord[];
  /** The build's shipped sources (shippedSources), empty for Compose builds. */
  readonly shipped: readonly string[];
  /** The coverage file this run used, merged in when it's of the same commit. */
  readonly earlier?: CoverageFile;
  /**
   * What base's build ran (B6h); undefined when the build was restored, and then the build
   * coverage of an earlier file of the same commit is used, if there is one.
   */
  readonly build?: ServerCoverage;
  readonly now: Date;
}

/**
 * Writes the coverage file of the commit base's runs measured (B6). Only flows whose
 * diagnostic runs on base all passed and recorded evidence count. Returns the file written,
 * or undefined when no flow could be recorded.
 */
export async function recordCoverage(input: RecordInput): Promise<string | undefined> {
  const byFlow = new Map<
    string,
    { ok: boolean; loaded: Set<string>; server: ServerCoverage[]; serverOk: boolean }
  >();
  for (const run of input.runs) {
    if (run.side !== 'base' || run.kind !== 'diagnostic') continue;
    let entry = byFlow.get(run.flow);
    if (entry === undefined) {
      entry = { ok: true, loaded: new Set(), server: [], serverOk: true };
      byFlow.set(run.flow, entry);
    }
    if (run.failure !== undefined || run.evidence === undefined) {
      entry.ok = false;
      continue;
    }
    for (const file of run.evidence.loaded) entry.loaded.add(file);
    // B6h: a flow is in the server section only when every one of its runs had coverage.
    if (run.serverCoverage === undefined) entry.serverOk = false;
    else entry.server.push(run.serverCoverage);
  }
  const ok = [...byFlow].filter(([, entry]) => entry.ok);
  const loaded = new Map(ok.map(([flow, entry]) => [flow, [...entry.loaded]]));
  if (loaded.size === 0) return undefined;
  const serverFlows = new Map(
    ok
      .filter(([, entry]) => entry.serverOk && entry.server.length > 0)
      .map(([flow, entry]) => [flow, mergeServerCoverage(entry.server)]),
  );
  const earlierBuild =
    input.earlier?.commit === input.commit
      ? input.earlier.server?.build
      : parseCoverage(coverageFileName(input.coverageDir, input.commit))?.server?.build;
  // Without what the build ran, a server line can't be judged: no server section then.
  const withServer =
    serverFlows.size > 0 && (input.build !== undefined || earlierBuild !== undefined);
  const allServer = mergeServerCoverage([
    ...serverFlows.values(),
    ...(input.build === undefined ? [] : [input.build]),
  ]);
  const fresh = buildCoverage({
    commit: input.commit,
    now: input.now,
    appDir: input.appPath === '.' ? '' : input.appPath,
    tracked: await trackedFiles(input.root, input.commit),
    allFlows: input.allFlows,
    shipped: input.shipped,
    loaded,
    ...(withServer
      ? {
          server: {
            loaded: allServer.loaded,
            build: input.build?.ran ?? {},
            flows: new Map([...serverFlows].map(([flow, coverage]) => [flow, coverage.ran])),
          },
        }
      : {}),
  });
  const merged = mergeCoverage(fresh, input.earlier);
  const file =
    withServer &&
    input.build === undefined &&
    earlierBuild !== undefined &&
    merged.server !== undefined
      ? { ...merged, server: { ...merged.server, build: earlierBuild } }
      : merged;
  return writeCoverage(input.coverageDir, file);
}

/**
 * Whether a comparison's base runs can stand for the base commit's coverage: the flows came
 * from the PR (B7), so not when the PR changed pairrun.yml, a flow file, `auth.setup` or
 * anything else in their folders (helpers they import).
 */
export async function baseRunsFitBase(
  root: string,
  base: string,
  pr: string,
  config: Pick<PairrunConfig, 'flows' | 'auth'>,
  configPath: string,
): Promise<boolean> {
  if (base === pr) return true;
  const appPath = posix.dirname(configPath);
  const folders = new Set(flowFiles(config, appPath).map((file) => posix.dirname(file)));
  const changes = await changedFiles(root, base, pr);
  return !changes.some((change) =>
    [change.path, change.oldPath ?? change.path].some(
      (path) =>
        path === configPath ||
        [...folders].some((folder) => folder === '.' || path.startsWith(`${folder}/`)),
    ),
  );
}
