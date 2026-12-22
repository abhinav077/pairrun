/**
 * A comparison split over several machines (spec §13 E11): each machine saves what its share
 * returned as part.json, and `pairrun combine` pools the parts into one comparison.
 *
 * The pooled result has the same shape as one machine's, so everything after it (verdicts,
 * causes, comment, report.json) is the code one machine uses. Pair numbers and the order of
 * the runs go on from one machine to the next, and each run says which machine it's from.
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, posix } from 'node:path';

import type { Bump } from '@pairrun/analysis';
import type { SetupHelp } from '@pairrun/report';
import {
  FLAKY_SHARE,
  MAX_MACHINES,
  type CompareRefsResult,
  type ComparisonResult,
  type FlowReport,
  type MachineShare,
  type Side,
} from '@pairrun/runner';

import { ConfigError } from './config-error.js';

export const PART_FILE = 'part.json';
const PART_SCHEMA = 1;

/** What a machine's comparison returned. Lockfiles are read there: they're too big to save. */
export type SavedRefsResult = CompareRefsResult & { readonly bumps?: readonly Bump[] };

export interface MachinePart {
  readonly schema: number;
  readonly kind: 'part';
  readonly share: MachineShare;
  /** The machine's results folder: file paths in the result start with it. */
  readonly dir: string;
  readonly durationMs: number;
  /** `--pairs` was given. */
  readonly pairsFixed?: boolean;
  readonly result?: SavedRefsResult;
  /** pairrun stopped before it had a result. */
  readonly error?: {
    readonly message: string;
    readonly exitCode: number;
    readonly setup?: SetupHelp;
  };
}

export function savePart(
  dir: string,
  part: Omit<MachinePart, 'schema' | 'kind' | 'dir'>,
  clean: (text: string) => string,
): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, PART_FILE);
  const whole: MachinePart = { schema: PART_SCHEMA, kind: 'part', dir, ...part };
  writeFileSync(file, `${clean(JSON.stringify(whole))}\n`);
  return file;
}

export interface FoundPart {
  readonly part: MachinePart;
  /** The folder its part.json is in now. */
  readonly folder: string;
}

/** The parts in `folder`: its own part.json, or one in each of its folders. By machine. */
export function readParts(folder: string): FoundPart[] {
  if (!existsSync(folder)) return [];
  const folders = [
    folder,
    ...readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(folder, entry.name))
      .sort(),
  ].filter((at) => existsSync(join(at, PART_FILE)));
  const parts = folders.map((at): FoundPart => ({ folder: at, part: readPart(at) }));
  const machines = new Set(parts.map(({ part }) => part.share.index));
  const splits = new Set(parts.map(({ part }) => part.share.of));
  if (machines.size < parts.length || splits.size > 1) {
    throw new ConfigError(
      `${folder} has parts of more than one comparison: every part must be a different machine of the same split`,
    );
  }
  return parts.sort((a, b) => a.part.share.index - b.part.share.index);
}

function readPart(folder: string): MachinePart {
  const file = join(folder, PART_FILE);
  let part: Partial<MachinePart> | null;
  try {
    part = JSON.parse(readFileSync(file, 'utf8')) as Partial<MachinePart> | null;
  } catch (error) {
    throw new ConfigError(
      `Can't read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const { share } = part ?? {};
  const whole = (value: unknown): value is number => Number.isInteger(value);
  if (
    part?.schema !== PART_SCHEMA ||
    part.kind !== 'part' ||
    !whole(share?.index) ||
    !whole(share.of) ||
    share.of > MAX_MACHINES ||
    share.index < 1 ||
    share.index > share.of ||
    typeof part.dir !== 'string' ||
    typeof part.durationMs !== 'number' ||
    (part.result === undefined && part.error === undefined)
  ) {
    throw new ConfigError(`${file} isn't a part this pairrun wrote`);
  }
  return part as MachinePart;
}

/** One machine whose pairs are in the pooled result. */
export interface UsedMachine {
  readonly machine: number;
  readonly pairs: number;
  readonly cpuModel: string;
  readonly durationMs: number;
}

export interface PooledRefs {
  readonly result: SavedRefsResult;
  /** Missing when one machine had it all: quick mode, or nothing to run. */
  readonly machines?: { readonly of: number; readonly used: readonly UsedMachine[] };
  readonly durationMs: number;
  /** What the comment must say about machines that aren't in the result. */
  readonly notes: readonly string[];
  /** Machines where the PR's app failed while it ran on others: makes the run inconclusive. */
  readonly skipped: readonly string[];
}

type Compared = Extract<SavedRefsResult, { kind: 'compared' }>;
type Failed = Extract<SavedRefsResult, { kind: 'pr-failed' }>;

/**
 * One result from the machines' parts (E11d, E11g), or the error to report when no machine
 * has one. `dir` is the combined results folder, where the parts' files go.
 */
export function poolParts(
  found: readonly FoundPart[],
  dir: string,
): PooledRefs | { readonly error: NonNullable<MachinePart['error']> } {
  const first = found[0];
  if (first === undefined) {
    throw new Error('no machine left a result, so there is nothing to combine');
  }
  const { of } = first.part.share;
  const have = found.flatMap(({ part, folder }) =>
    part.result === undefined
      ? []
      : [{ index: part.share.index, part, folder, result: part.result }],
  );
  const commits = new Set(have.map(({ result }) => `${result.base.sha} ${result.pr.sha}`));
  if (commits.size > 1) {
    throw new ConfigError('The parts compare different commits, so they can’t be pooled');
  }
  const compared = have.flatMap((entry) =>
    entry.result.kind === 'compared' ? [{ ...entry, result: entry.result }] : [],
  );
  const failed = have.flatMap((entry) =>
    entry.result.kind === 'pr-failed' ? [{ ...entry, result: entry.result }] : [],
  );
  const durationMs = Math.max(...found.map(({ part }) => part.durationMs));
  const alone = (result: SavedRefsResult): PooledRefs => ({
    result,
    durationMs,
    notes: [],
    skipped: [],
  });

  const primary = compared[0];
  if (primary === undefined) {
    // The PR's app failed wherever it was tried, or there was nothing to run.
    const only = failed[0]?.result ?? have.find((e) => e.result.kind === 'not-run')?.result;
    if (only !== undefined) return alone(only);
    const error = found.find(({ part }) => part.error !== undefined)?.part.error;
    if (error !== undefined) return { error };
    throw new Error('the machine that does quick mode left no result');
  }

  const moved = compared.map(({ index, part, folder, result }) => {
    const target = join(dir, `machine-${String(index)}`);
    copyFiles(folder, target);
    return { index, part, result: relocate(result, part.dir, target) };
  });
  // Quick mode: the first machine did everything, and the others had nothing to do.
  if (primary.result.mode === 'quick') return alone(moved[0]?.result ?? primary.result);

  const used = moved.map(({ index, part, result }): UsedMachine => ({
    machine: index,
    pairs: result.comparison.pairs,
    cpuModel: result.machine.cpuModel,
    durationMs: part.durationMs,
  }));
  const pairs = used.reduce((sum, machine) => sum + machine.pairs, 0);
  return {
    result: poolResults(moved),
    machines: { of, used },
    durationMs,
    notes: lostNotes(of, used, failed, pairs),
    skipped: failed.map(
      ({ index, result }) =>
        `every flow on machine ${String(index)}: ${failedWords(result)}, though it ran on ${used.length === 1 ? 'another machine' : 'the others'}`,
    ),
  };
}

function failedWords(result: Failed): string {
  return `the PR's app failed there (${result.stage}: ${result.message.split('\n')[0] ?? ''})`;
}

/** "2 of 4 machines didn't finish (2 and 3), so …" (E11g). */
function lostNotes(
  of: number,
  used: readonly UsedMachine[],
  failed: readonly { readonly index: number }[],
  pairs: number,
): string[] {
  const known = new Set([...used.map((m) => m.machine), ...failed.map((f) => f.index)]);
  const lost = Array.from({ length: of }, (_, i) => i + 1).filter((index) => !known.has(index));
  if (lost.length === 0) return [];
  const which =
    lost.length === 1
      ? `Machine ${String(lost[0])} of ${String(of)} gave no result`
      : `Machines ${lost.slice(0, -1).join(', ')} and ${String(lost.at(-1))} of ${String(of)} gave no result`;
  return [
    `${which} (its job's log says why), so this compares ${String(pairs)} pairs from ${used.length === 1 ? 'one machine' : `${String(used.length)} machines`}.`,
  ];
}

interface Moved {
  readonly index: number;
  readonly result: Compared;
}

/** The parts' results as one. Settings and texts come from the lowest machine that has them. */
function poolResults(parts: readonly Moved[]): Compared {
  const [primary] = parts;
  if (primary === undefined) throw new Error('no parts to pool');
  const results = parts.map((part) => part.result);
  const pick = <T>(get: (result: Compared) => T | undefined): T | undefined =>
    results.map(get).find((value) => value !== undefined);
  // Off only when it was off everywhere: pairs without queries are left out one by one (D3).
  const probe = (get: (result: Compared) => Compared['databaseProbe']) =>
    results.map(get).find((value) => value?.on === true) ?? pick(get);
  const databaseProbe = probe((r) => r.databaseProbe);
  const otelProbe = probe((r) => r.otelProbe);
  const diff = pick((r) => r.diff);
  const bumps = pick((r) => r.bumps);
  const frontEndFiles = pick((r) => r.frontEndFiles);
  const ran = [...new Set(results.flatMap((r) => r.selection?.ran ?? []))];
  const { selection } = primary.result;
  const rest: Compared = { ...primary.result };
  return {
    ...rest,
    pairs: results.reduce((sum, r) => sum + r.pairs, 0),
    ...(selection === undefined
      ? {}
      : {
          selection: {
            ...selection,
            ran,
            notRun: selection.notRun.filter((flow) => !ran.includes(flow)),
          },
        }),
    comparison: poolComparisons(
      parts.map(({ index, result }) => ({ machine: index, comparison: result.comparison })),
    ),
    ...(databaseProbe === undefined ? {} : { databaseProbe }),
    ...(otelProbe === undefined ? {} : { otelProbe }),
    ...(diff === undefined ? {} : { diff }),
    ...(bumps === undefined ? {} : { bumps }),
    ...(frontEndFiles === undefined ? {} : { frontEndFiles }),
  };
}

/** The machines' runs as one comparison: pair numbers and run order continue (E11d, E11e). */
export function poolComparisons(
  parts: readonly { readonly machine: number; readonly comparison: ComparisonResult }[],
): ComparisonResult {
  let pairs = 0;
  let sequence = 0;
  const runs: ComparisonResult['runs'][number][] = [];
  const speedChecks: ComparisonResult['speedChecks'][number][] = [];
  for (const { machine, comparison } of parts) {
    const pairOffset = pairs;
    const sequenceOffset = sequence;
    for (const run of comparison.runs) {
      runs.push({
        ...run,
        machine,
        // Warm-ups are pair −1, and diagnostic runs have their own count.
        pair: run.kind === 'timing' ? run.pair + pairOffset : run.pair,
        sequence: run.sequence + sequenceOffset,
      });
    }
    for (const check of comparison.speedChecks) {
      speedChecks.push({ ...check, machine, pair: check.pair + pairOffset });
    }
    pairs += comparison.pairs;
    sequence += Math.max(0, ...comparison.runs.map((run) => run.sequence + 1));
  }
  const all = parts.map((part) => part.comparison);
  const memory = all.find((c) => c.memory !== undefined)?.memory;
  const load = all.find((c) => c.load !== undefined)?.load;
  const queryPlans = poolPlans(all);
  const replay = poolReplay(all);
  return {
    flows: poolFlows(all),
    pairs,
    runs,
    speedChecks,
    startTime: Math.min(...all.map((c) => c.startTime)),
    ...(memory === undefined ? {} : { memory }),
    ...(load === undefined ? {} : { load }),
    ...(queryPlans === undefined ? {} : { queryPlans }),
    ...(replay === undefined ? {} : { replay }),
  };
}

/** Each shape's two plans, from the first machine that read both. */
function poolPlans(all: readonly ComparisonResult[]): ComparisonResult['queryPlans'] {
  const plans = all.flatMap((c) => (c.queryPlans === undefined ? [] : [c.queryPlans]));
  if (plans.length === 0) return undefined;
  const base = new Map<string, (typeof plans)[number]['base'][string]>();
  const pr = new Map<string, (typeof plans)[number]['pr'][string]>();
  for (const both of plans) {
    for (const [key, plan] of Object.entries(both.pr)) {
      const other = both.base[key];
      if (other === undefined || base.has(key)) continue;
      base.set(key, other);
      pr.set(key, plan);
    }
  }
  return { base: Object.fromEntries(base), pr: Object.fromEntries(pr) };
}

function poolReplay(all: readonly ComparisonResult[]): ComparisonResult['replay'] {
  const summaries = all.flatMap((c) => (c.replay === undefined ? [] : [c.replay]));
  if (summaries.length === 0) return undefined;
  type Host = (typeof summaries)[number]['hosts'][number];
  const hosts = new Map<string, Host>();
  for (const host of summaries.flatMap((summary) => summary.hosts)) {
    const sofar = hosts.get(host.host);
    hosts.set(
      host.host,
      sofar === undefined
        ? host
        : {
            ...sofar,
            recorded: sofar.recorded + host.recorded,
            replayed: sofar.replayed + host.replayed,
            missed: sofar.missed + host.missed,
          },
    );
  }
  return {
    hosts: [...hosts.values()],
    notes: [...new Set(summaries.flatMap((summary) => summary.notes))],
  };
}

/** Runs of a warm-up that failed: it's tried twice (C4). */
const WARM_UP_TRIES = 2;

/**
 * Each flow over all machines (E11e): failures are added up before the 10% rule. A flow that
 * was measured on some machines and couldn't run on another is flaky; its failed warm-up then
 * counts as two failed runs, so the comment can say what happened.
 */
function poolFlows(all: readonly ComparisonResult[]): FlowReport[] {
  const names = [...new Set(all.flatMap((c) => c.flows.map((flow) => flow.name)))];
  return names.map((name) => {
    const own = all.flatMap((c) =>
      c.flows.filter((flow) => flow.name === name).map((flow) => ({ flow, pairs: c.pairs })),
    );
    const statuses = new Set(own.map(({ flow }) => flow.status));
    const [only] = statuses;
    const ran = (status: FlowReport['status']): boolean =>
      status === 'measured' || status === 'flaky';
    const mixed = statuses.size > 1 && [...statuses].some((status) => !ran(status));
    const extra = (flow: FlowReport, side: Side): number =>
      mixed && warmUpFailed(flow.status, side) ? WARM_UP_TRIES : 0;
    const total = (side: Side, of: 'runs' | 'failures'): number =>
      own.reduce((sum, { flow }) => sum + flow[of][side] + extra(flow, side), 0);
    const runs = { base: total('base', 'runs'), pr: total('pr', 'runs') };
    const failures = { base: total('base', 'failures'), pr: total('pr', 'failures') };
    const planned = own.reduce((sum, { pairs }) => sum + pairs, 0);
    const tooMany = Math.max(failures.base, failures.pr) > planned * FLAKY_SHARE;
    const status: FlowReport['status'] =
      only !== undefined && !ran(only) && statuses.size === 1
        ? only
        : mixed || tooMany
          ? 'flaky'
          : 'measured';
    const failure = (
      side: Side,
      key: 'firstFailure' | 'firstTimingFailure',
    ): FlowReport['firstFailure'][Side] =>
      own.map(({ flow }) => flow[key][side]).find((f) => f !== undefined);
    const firsts = (key: 'firstFailure' | 'firstTimingFailure'): FlowReport['firstFailure'] => {
      const base = failure('base', key) ?? (mixed ? failure('base', 'firstFailure') : undefined);
      const pr = failure('pr', key) ?? (mixed ? failure('pr', 'firstFailure') : undefined);
      return { ...(base === undefined ? {} : { base }), ...(pr === undefined ? {} : { pr }) };
    };
    return {
      name,
      status,
      runs,
      failures,
      firstFailure: firsts('firstFailure'),
      firstTimingFailure: firsts('firstTimingFailure'),
    };
  });
}

function warmUpFailed(status: FlowReport['status'], side: Side): boolean {
  if (status === 'broken') return true;
  return status === (side === 'pr' ? 'failed-in-pr' : 'new-ui');
}

/** A machine's files, next to the combined result. Links are left out: they could point anywhere. */
function copyFiles(from: string, to: string): void {
  cpSync(from, to, {
    recursive: true,
    filter: (source) => !lstatSync(source).isSymbolicLink() && !source.endsWith(`/${PART_FILE}`),
  });
}

/** `value` with every path that starts with the machine's own folder moved to `to`. */
function relocate<T>(value: T, from: string, to: string): T {
  if (typeof value === 'string') {
    if (!value.startsWith(`${from}/`)) return value;
    const rest = posix.normalize(value.slice(from.length + 1));
    return (rest.startsWith('..') ? '' : join(to, rest)) as T;
  }
  if (Array.isArray(value)) return value.map((item: unknown) => relocate(item, from, to)) as T;
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, relocate<unknown>(item, from, to)]),
    ) as T;
  }
  return value;
}
