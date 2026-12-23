/**
 * Finding the cause (spec F2, F6, F9): ties each finding to a line the PR
 * changed, using what the PR's diagnostic runs recorded (stacks, the code that
 * ran in each step, the LCP element), and labels how sure that is:
 *
 * - **in your diff**: the stack's own line (the one that sent the request,
 *   threw, or logged) is in a changed hunk, or the request's address is written
 *   in a changed line;
 * - **called from your diff**: a frame further down the stack is;
 * - **likely**: nothing on the way passes through a changed line, but a changed
 *   line is in a file on the stack, ran in the step, or (database queries, the
 *   LCP picture) uses the same words.
 *
 * "In a changed hunk" means within HUNK_LINES of a line the PR added or changed,
 * git's own context: the line that throws is often just after the one edited.
 * One cause per finding, the most certain one.
 *
 * Dependency bumps (F10) come in between: a bumped package on the finding's stack comes
 * after the own-code causes in or called from the diff and before the "likely" ones; a
 * bumped package whose code loaded in the step comes after those; and in a PR that changes
 * nothing but package.json and lockfiles (Dependabot, Renovate), anything still without a
 * cause gets the bump list.
 */

import type {
  CpuProfileSummary,
  ErrorKind,
  FunctionRef,
  HandlerTime,
  LcpElement,
  LineRanges,
  RunEvidence,
  RunQueries,
  SourceFrame,
  StepEvidence,
} from '@pairrun/probes';

import type { ComparisonAnalysis, TimingResult } from './analyze-comparison.js';
import { isManifest, type Bump } from './bumps.js';
import { baseLineOf, type ChangedFile, type PrDiff } from './diff.js';
import { slowerHandlers } from './handlers.js';
import type { MemoryResult } from './memory.js';
import type { Finding } from './network-findings.js';
import { compareCpu, type ToBase } from './profiles.js';

export type CauseLabel = 'in-diff' | 'called-from-diff' | 'likely';

export const CAUSE_LABELS: Readonly<Record<CauseLabel, string>> = {
  'in-diff': 'in your diff',
  'called-from-diff': 'called from your diff',
  likely: 'likely',
};

/** A frame within this many lines of a changed line is "in your diff" (git's context). */
export const HUNK_LINES = 3;
/** A hunk must share this many distinct words with a finding to be "likely" by words alone. */
export const MIN_SHARED_WORDS = 2;

export interface Cause {
  /** The changed file, from the repository's top folder. */
  readonly file: string;
  /** The changed line (1-based, in the PR's version). */
  readonly line: number;
  readonly label: CauseLabel;
  /** How it was found. */
  readonly how:
    'stack' | 'url' | 'ran' | 'words' | 'package' | 'index' | 'allocation' | 'profile' | 'handler';
  /** The dependency bump it is (F10): the line is the one the bump is tied to. */
  readonly package?: CausePackage;
  /** Where the browser saw it, when that's another line: the frame that sent or threw. */
  readonly seen?: { readonly file: string; readonly line: number };
}

/** A bumped package named as a cause (F10). */
export interface CausePackage {
  readonly name: string;
  /** Base's versions; empty for a package the PR added. */
  readonly from: readonly string[];
  readonly to: readonly string[];
  /** How many other packages the PR bumped, when the cause stands for the whole list. */
  readonly others?: number;
}

/** The PR's and base's diagnostic runs of one flow. */
export interface FlowEvidence {
  readonly flow: string;
  readonly base: readonly RunEvidence[];
  readonly pr: readonly RunEvidence[];
  /**
   * Each run's database queries (any kind of run), with the stacks the query-source preload
   * gave them (F1b): where a database finding's queries came from.
   */
  readonly queries?: { readonly base: readonly RunQueries[]; readonly pr: readonly RunQueries[] };
  /**
   * Each run's outgoing server calls (spec §13 D6e), as queries keyed by the call's key, with
   * the stacks pairrun's preload or the app's spans gave them.
   */
  readonly calls?: { readonly base: readonly RunQueries[]; readonly pr: readonly RunQueries[] };
  /** The server's coverage in the PR's diagnostic runs (B6h): source → lines that ran (§13 D5). */
  readonly serverRan?: readonly Readonly<Record<string, LineRanges>>[];
  /** The server files those runs loaded, ran or not (B6h), for §13 D5's last resort. */
  readonly serverLoaded?: readonly string[];
  /** The server's CPU profile in each diagnostic run (§13 F3); the browser's is in each run's evidence. */
  readonly serverCpu?: {
    readonly base: readonly CpuProfileSummary[];
    readonly pr: readonly CpuProfileSummary[];
  };
  /** Each run's request handlers, from the app's own spans (§13 D6g). */
  readonly handlers?: {
    readonly base: readonly (readonly HandlerTime[])[];
    readonly pr: readonly (readonly HandlerTime[])[];
  };
}

/** F9 for one flow: what got slower, seen side by side. */
export interface FlowDiagnostics {
  readonly flow: string;
  readonly lcp: { readonly base?: LcpElement; readonly pr?: LcpElement };
  /** Each step's screenshot from the first diagnostic run of each side. */
  readonly screenshots: readonly {
    readonly step: string;
    readonly base?: string;
    readonly pr?: string;
  }[];
}

export interface CauseInput {
  /** The PR's diff. Without one (two URLs), only the diagnostics are added. */
  readonly diff?: PrDiff;
  /** The app's folder (pairrun.yml's), from the repository's top folder; `''` at the top. */
  readonly appDir?: string;
  readonly evidence: readonly FlowEvidence[];
  /**
   * Every front-end source file the PR's build ships with a source map (source paths, as
   * in the evidence). Changed ones that no flow loaded make the "not covered" note.
   */
  readonly frontEndFiles?: readonly string[];
  /** The packages the PR bumped (F10, from its lockfiles), each tied to a changed line. */
  readonly bumps?: readonly Bump[];
  /** True for a path `ignore:` leaves out; such files don't stop a PR being "only bumps". */
  readonly ignored?: (path: string) => boolean;
}

/** Adds causes, F9's diagnostics and the "not covered" note to an analysis. */
export function attachCauses(given: ComparisonAnalysis, input: CauseInput): ComparisonAnalysis {
  const diagnostics = input.evidence.map(flowDiagnostics);
  const { diff } = input;
  const analysis = withHandlers(withProfiles(given, input), input);
  if (diff === undefined) return { ...analysis, diagnostics };
  const finder = new CauseFinder(diff, input.appDir ?? '');
  const bumps = new BumpCauses(input.bumps ?? [], diff, input.ignored);
  const byFlow = new Map(input.evidence.map((e) => [e.flow, e]));
  const evidenceOf = (flow: string): readonly RunEvidence[] => byFlow.get(flow)?.pr ?? [];
  // Own code in or called from the diff, then a bump on the stack, then own code "likely",
  // then a bump that loaded, then (only bumps changed) the bump list.
  const decide = (
    own: Cause | undefined,
    stacks: readonly PackageStack[],
    runs: readonly RunEvidence[],
    step: string | undefined,
  ): Cause | undefined => {
    if (own !== undefined && own.label !== 'likely') return own;
    return bumps.onStack(stacks) ?? own ?? bumps.loaded(runs, step) ?? bumps.fallback();
  };

  const findings = analysis.findings.map((finding) => {
    if (finding.verdict === 'info') return finding;
    const runs = evidenceOf(finding.flow);
    const evidence = byFlow.get(finding.flow);
    // The server-call findings read their calls the way query findings read queries.
    const queries =
      finding.type === 'server-n-plus-one' || finding.type === 'more-server-calls'
        ? evidence?.calls
        : evidence?.queries;
    const cause = decide(
      finder.forFinding(finding, runs, queries) ??
        finder.fromRoute(finding.route, evidence?.handlers?.pr ?? []),
      packageStacks(finding, runs, queries),
      runs,
      finding.step,
    );
    return cause === undefined ? finding : { ...finding, cause };
  });
  const timed = analysis.results.map((result) => {
    if (result.kind !== 'timing') return result;
    if (result.verdict !== 'regression' && result.verdict !== 'warning') return result;
    const cause = decide(
      finder.forTiming(result, byFlow.get(result.flow)),
      [],
      evidenceOf(result.flow),
      undefined,
    );
    return cause === undefined ? result : { ...result, cause };
  });
  // A slower page with no line of its own gets the line that made the server slower in its flow.
  const results = timed.map((result) => {
    if (result.kind !== 'timing' || result.cause !== undefined) return result;
    if (!PAGE_METRICS.includes(result.metric)) return result;
    if (result.verdict !== 'regression' && result.verdict !== 'warning') return result;
    const server = timed.find(
      (other) =>
        other.kind === 'timing' && other.flow === result.flow && other.metric === 'Server CPU',
    );
    if (server?.kind !== 'timing' || server.cause?.how !== 'profile') return result;
    return { ...result, cause: { ...server.cause, label: 'likely' as const } };
  });
  let memory: MemoryResult | undefined = analysis.memory;
  if (memory?.verdict === 'warning') {
    const runs = evidenceOf(memory.flow);
    // §13 F4: what allocated the memory that stays, and the closures holding it, first.
    const own =
      finder.fromFunctions(leakStacks(memory), 'allocation') ?? finder.fromRan(runs, undefined);
    const cause = decide(own, [], runs, undefined);
    if (cause !== undefined) memory = { ...memory, cause };
  }
  // §13 D5: under load, a changed line naming a slower endpoint, else one the server ran in
  // the flows whose calls were loaded. Never a guess from the browser's coverage.
  let load = analysis.load;
  if (load !== undefined && (load.verdict === 'warning' || load.failures === 'warning')) {
    const flows = new Set(load.flows ?? []);
    const loaded = input.evidence.filter((e) => flows.has(e.flow));
    // A setting read once at start (a pool size, a cache limit) never runs during a run, so a
    // changed line in a server file the flows loaded comes last.
    const cause =
      finder.fromLiteral(load.slower.flatMap((e) => urlLiterals(e.endpoint))) ??
      finder.fromRanMaps(loaded.flatMap((e) => e.serverRan ?? [])) ??
      finder.fromLoaded(loaded.flatMap((e) => e.serverLoaded ?? []));
    if (cause !== undefined) load = { ...load, cause };
  }
  let serverMemory: MemoryResult | undefined = analysis.serverMemory;
  if (serverMemory?.verdict === 'warning') {
    const cause = finder.fromFunctions(leakStacks(serverMemory), 'allocation');
    if (cause !== undefined) serverMemory = { ...serverMemory, cause };
  }
  const notCovered = notCoveredFiles(diff, input.appDir ?? '', input.evidence, input.frontEndFiles);
  return {
    ...analysis,
    findings,
    results,
    ...(memory === undefined ? {} : { memory }),
    ...(serverMemory === undefined ? {} : { serverMemory }),
    ...(load === undefined ? {} : { load }),
    diagnostics,
    ...(notCovered.length === 0 ? {} : { notCovered }),
  };
}

const CPU_METRICS: readonly string[] = ['Main-thread CPU', 'Server CPU'];
/** What the user waits for: a slower server shows in all of them. */
const PAGE_METRICS: readonly string[] = ['LCP', 'FCP', 'TTFB'];
/** What a slower request handler shows in (D6g). */
const HANDLER_METRICS: readonly string[] = [...PAGE_METRICS, 'Server CPU'];

/** Worse in any way: a regression, a warning, or unclear but slower. */
function worse(result: TimingResult): boolean {
  if (result.verdict === 'regression' || result.verdict === 'warning') return true;
  return result.verdict === 'inconclusive' && result.shift > 0;
}

/** §13 D6g: each worse page or server time gets the request handlers that got slower. */
function withHandlers(analysis: ComparisonAnalysis, input: CauseInput): ComparisonAnalysis {
  const slower = new Map(
    input.evidence.flatMap(({ flow, handlers }) =>
      handlers === undefined ? [] : [[flow, slowerHandlers(handlers.base, handlers.pr)] as const],
    ),
  );
  const results = analysis.results.map((result) => {
    if (result.kind !== 'timing' || !HANDLER_METRICS.includes(result.metric) || !worse(result)) {
      return result;
    }
    const handlers = slower.get(result.flow) ?? [];
    return handlers.length === 0 ? result : { ...result, handlers };
  });
  return { ...analysis, results };
}

/** §13 F3: each worse CPU result gets the functions that got slower in its flow. */
function withProfiles(analysis: ComparisonAnalysis, input: CauseInput): ComparisonAnalysis {
  const byFlow = new Map(input.evidence.map((e) => [e.flow, e]));
  const { diff } = input;
  const toBase: ToBase | undefined =
    diff === undefined
      ? undefined
      : (file, line) => {
          const changed = resolveFile(diff, file, input.appDir ?? '');
          return { file, line: changed === undefined ? line : baseLineOf(changed, line) };
        };
  const results = analysis.results.map((result) => {
    if (result.kind !== 'timing' || !CPU_METRICS.includes(result.metric) || !worse(result)) {
      return result;
    }
    const evidence = byFlow.get(result.flow);
    if (evidence === undefined) return result;
    const profile =
      result.metric === 'Main-thread CPU'
        ? compareCpu(
            'browser',
            evidence.base.flatMap((run) => (run.cpu === undefined ? [] : [run.cpu])),
            evidence.pr.flatMap((run) => (run.cpu === undefined ? [] : [run.cpu])),
            toBase,
          )
        : compareCpu(
            'server',
            evidence.serverCpu?.base ?? [],
            evidence.serverCpu?.pr ?? [],
            toBase,
          );
    return profile === undefined || profile.slower.length === 0 ? result : { ...result, profile };
  });
  return { ...analysis, results };
}

/** A memory result's stacks for F6: each grown site's, then each closure holding a grown group. */
function leakStacks(memory: MemoryResult): FunctionRef[][] {
  const leak = memory.leak;
  if (leak === undefined) return [];
  const closures = leak.kept.flatMap((group) =>
    (group.path ?? []).flatMap((step) =>
      step.kind === 'closure' && step.source !== undefined
        ? [[{ file: step.source.file, line: step.source.line, fn: step.name }]]
        : [],
    ),
  );
  return [...leak.sites.map((site) => [...site.stack]), ...closures];
}

function flowDiagnostics(evidence: FlowEvidence): FlowDiagnostics {
  const base = evidence.base[0];
  const pr = evidence.pr[0];
  const steps: string[] = [];
  for (const run of [base, pr]) {
    for (const step of run?.steps ?? []) if (!steps.includes(step.step)) steps.push(step.step);
  }
  const shot = (run: RunEvidence | undefined, step: string): string | undefined =>
    run?.steps.find((s) => s.step === step)?.screenshot;
  const baseLcp = evidence.base.find((run) => run.lcp !== undefined)?.lcp;
  const prLcp = evidence.pr.find((run) => run.lcp !== undefined)?.lcp;
  return {
    flow: evidence.flow,
    lcp: {
      ...(baseLcp === undefined ? {} : { base: baseLcp }),
      ...(prLcp === undefined ? {} : { pr: prLcp }),
    },
    screenshots: steps.flatMap((step) => {
      const b = shot(base, step);
      const p = shot(pr, step);
      if (b === undefined && p === undefined) return [];
      return [
        { step, ...(b === undefined ? {} : { base: b }), ...(p === undefined ? {} : { pr: p }) },
      ];
    }),
  };
}

/** Changed front-end files the PR's build ships but no flow loaded. Paths from the diff. */
function notCoveredFiles(
  diff: PrDiff,
  appDir: string,
  evidence: readonly FlowEvidence[],
  frontEndFiles: readonly string[] | undefined,
): string[] {
  if (frontEndFiles === undefined) return [];
  const loaded = new Set<string>();
  for (const flow of evidence) {
    for (const run of flow.pr) for (const file of run.loaded) loaded.add(file);
  }
  const shipped = frontEndFiles.map((file) => resolveFile(diff, file, appDir)?.path);
  const ran = [...loaded].map((file) => resolveFile(diff, file, appDir)?.path);
  return diff.files
    .filter((file) => file.status !== 'deleted')
    .map((file) => file.path)
    .filter((path) => shipped.includes(path) && !ran.includes(path));
}

/**
 * The stacks of the PR runs' queries in a step whose shape `wanted` accepts (F1c): one per
 * run and shape, in the order `wanted`'s shapes appear. Empty without the preload.
 */
function queryStacks(
  queries: FlowEvidence['queries'],
  step: string,
  wanted: (sql: string) => boolean,
): SourceFrame[][] {
  return (queries?.pr ?? []).flatMap((run) =>
    stepOfQueries(run, step).flatMap((query) =>
      wanted(query.sql) && query.stack !== undefined && query.stack.length > 0
        ? [query.stack, ...(query.otherStacks ?? [])].map((frames) => [...frames])
        : [],
    ),
  );
}

/**
 * The shapes the PR ran more of in a step than base ever did (every PR run more than every
 * base run), the most grown first: what a "more queries" finding is made of.
 */
function grownShapes(queries: FlowEvidence['queries'], step: string): string[] {
  if (queries === undefined || queries.pr.length === 0) return [];
  const counts = (runs: readonly RunQueries[], sql: string): number[] =>
    runs.map((run) => stepOfQueries(run, step).find((q) => q.sql === sql)?.count ?? 0);
  const shapes = new Set(queries.pr.flatMap((run) => stepOfQueries(run, step).map((q) => q.sql)));
  return [...shapes]
    .map((sql) => ({
      sql,
      grew: Math.min(...counts(queries.pr, sql)) - Math.max(0, ...counts(queries.base, sql)),
    }))
    .filter((shape) => shape.grew > 0)
    .sort((a, b) => b.grew - a.grew || (a.sql < b.sql ? -1 : 1))
    .map((shape) => shape.sql);
}

/** A run's queries of one step; the whole flow's when the run couldn't tell its steps apart. */
function stepOfQueries(run: RunQueries, step: string): RunQueries['steps'][number]['queries'] {
  if (run.perFlow === true) return run.steps.flatMap((s) => s.queries);
  return run.steps.find((s) => s.step === step)?.queries ?? [];
}

/** The npm packages on one stack, innermost first; `first` when the innermost frame is theirs. */
interface PackageStack {
  readonly packages: readonly string[];
  readonly first: boolean;
}

/**
 * The stacks of what a finding is about, as packages (F10): the requests' initiators, the
 * errors' stacks, the queries' `pairrun_packages`. A query's first package is the code that
 * called the database driver, so it counts as the innermost frame.
 */
function packageStacks(
  finding: Finding,
  runs: readonly RunEvidence[],
  queries: FlowEvidence['queries'],
): PackageStack[] {
  const steps = stepsOf(runs, finding.step);
  const ofRequests = (match: (r: StepEvidence['requests'][number]) => boolean): PackageStack[] =>
    steps.flatMap((s) =>
      s.requests.flatMap((r) =>
        match(r) && r.packages !== undefined
          ? [{ packages: r.packages, first: r.packageFirst === true }]
          : [],
      ),
    );
  const ofQueries = (wanted: (sql: string) => boolean): PackageStack[] =>
    (queries?.pr ?? []).flatMap((run) =>
      stepOfQueries(run, finding.step).flatMap((query) =>
        wanted(query.sql) && query.packages !== undefined && query.packages.length > 0
          ? [{ packages: query.packages, first: true }]
          : [],
      ),
    );
  switch (finding.type) {
    case 'query-n-plus-one':
    case 'server-n-plus-one':
    case 'slow-query':
      return ofQueries((sql) => sql === finding.subject);
    case 'more-queries':
    case 'more-server-calls': {
      const grown = grownShapes(queries, finding.step);
      return ofQueries((sql) => grown.includes(sql));
    }
    case 'new-error': {
      const kind = finding.errorKind ?? 'console';
      if (kind === 'http' || kind === 'failed-request') {
        const key = requestKeyIn(finding.subject);
        return key === undefined ? [] : ofRequests((r) => r.key === key);
      }
      return matchingErrors(steps, kind, finding.subject).flatMap((e) =>
        e.packages === undefined ? [] : [{ packages: e.packages, first: e.packageFirst === true }],
      );
    }
    case 'new-domain':
      return ofRequests((r) => r.host === finding.subject);
    case 'transfer-size':
      return [];
    default:
      return ofRequests((r) => r.key === finding.subject);
  }
}

/** Causes from the PR's dependency bumps (F10). */
/** A line that drops an index: SQL, Drizzle/knex-style calls, Rails and Alembic migrations. */
const DROP_INDEX = /\bdrop\s+index\b|\bdropIndex\b|\bremove_index\b|\bdrop_index\b/i;

/** True when `name` is in `text` as a whole word (quotes and dots around it are fine). */
function containsWord(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`).test(text);
}

class BumpCauses {
  readonly #byName: ReadonlyMap<string, Bump>;
  /** Direct dependencies first, then by name: the order a choice between bumps follows. */
  readonly #ordered: readonly Bump[];
  readonly #onlyBumps: boolean;

  constructor(bumps: readonly Bump[], diff: PrDiff, ignored?: (path: string) => boolean) {
    this.#byName = new Map(bumps.map((bump) => [bump.name, bump]));
    this.#ordered = [...bumps].sort(
      (a, b) => Number(b.direct) - Number(a.direct) || (a.name < b.name ? -1 : 1),
    );
    const counted = diff.files.filter((file) => ignored?.(file.path) !== true);
    this.#onlyBumps =
      bumps.length > 0 && counted.length > 0 && counted.every((file) => isManifest(file.path));
  }

  /**
   * A bumped package on a stack: in your diff when the innermost frame is its code, called
   * from your diff when it's further down. The first stack with one in the innermost place
   * wins; else the first stack with one at all.
   */
  onStack(stacks: readonly PackageStack[]): Cause | undefined {
    let further: Cause | undefined;
    for (const stack of stacks) {
      for (const [index, name] of stack.packages.entries()) {
        const bump = this.#byName.get(name);
        if (bump === undefined) continue;
        if (index === 0 && stack.first) return causeOf(bump, 'in-diff');
        further ??= causeOf(bump, 'called-from-diff');
        break;
      }
    }
    return further;
  }

  /** Likely: a bumped package whose code loaded in the step (every step when undefined). */
  loaded(runs: readonly RunEvidence[], step: string | undefined): Cause | undefined {
    if (this.#ordered.length === 0) return undefined;
    const names = new Set(stepsOf(runs, step).flatMap((s) => s.packages ?? []));
    const bump = this.#ordered.find((b) => names.has(b.name));
    return bump === undefined ? undefined : causeOf(bump, 'likely');
  }

  /**
   * Likely, in a PR that changes only package.json files and lockfiles: the one bump, or
   * the first direct one with how many others there are.
   */
  fallback(): Cause | undefined {
    if (!this.#onlyBumps) return undefined;
    const bump = this.#ordered[0];
    if (bump === undefined) return undefined;
    return causeOf(bump, 'likely', this.#ordered.length - 1);
  }
}

function causeOf(bump: Bump, label: CauseLabel, others = 0): Cause {
  return {
    file: bump.file,
    line: bump.line,
    label,
    how: 'package',
    package: {
      name: bump.name,
      from: bump.from,
      to: bump.to,
      ...(others > 0 ? { others } : {}),
    },
  };
}

/** Merges the runs' evidence of one step (every step when `step` is undefined). */
function stepsOf(runs: readonly RunEvidence[], step: string | undefined): StepEvidence[] {
  return runs.flatMap((run) => run.steps.filter((s) => step === undefined || s.step === step));
}

class CauseFinder {
  readonly #diff: PrDiff;
  readonly #appDir: string;
  readonly #files: readonly ChangedFile[];

  constructor(diff: PrDiff, appDir: string) {
    this.#diff = diff;
    this.#appDir = appDir;
    this.#files = diff.files.filter((file) => file.status !== 'deleted');
  }

  forFinding(
    finding: Finding,
    runs: readonly RunEvidence[],
    queries?: FlowEvidence['queries'],
  ): Cause | undefined {
    const steps = stepsOf(runs, finding.step);
    switch (finding.type) {
      case 'query-n-plus-one': {
        // F1b: the stacks the preload gave the queries, then words, as before.
        const stacks = queryStacks(queries, finding.step, (sql) => sql === finding.subject);
        return this.fromStacks(stacks) ?? this.fromWords(finding.subject);
      }
      case 'slow-query': {
        // D3.4: a new full scan points at the line that dropped the index first, then the
        // queries' own stacks (F1c), as for an N+1.
        const stacks = queryStacks(queries, finding.step, (sql) => sql === finding.subject);
        return (
          this.#droppedIndex(finding) ?? this.fromStacks(stacks) ?? this.fromWords(finding.subject)
        );
      }
      case 'server-n-plus-one': {
        // D6e: the calls' stacks, then the call's path in the diff's words.
        const stacks = queryStacks(queries, finding.step, (key) => key === finding.subject);
        return this.fromStacks(stacks) ?? this.fromWords(finding.subject);
      }
      case 'more-queries':
      case 'more-server-calls': {
        const grown = grownShapes(queries, finding.step);
        return this.fromStacks(queryStacks(queries, finding.step, (sql) => grown.includes(sql)));
      }
      case 'new-error': {
        const kind = finding.errorKind ?? 'console';
        if (kind === 'http' || kind === 'failed-request') {
          const key = requestKeyIn(finding.subject);
          return key === undefined
            ? this.fromRan(runs, finding.step)
            : this.#request(key, undefined, steps, runs, finding.step);
        }
        const stacks = matchingErrors(steps, kind, finding.subject).flatMap((e) => e.stacks);
        return this.fromStacks(stacks) ?? this.fromRan(runs, finding.step);
      }
      case 'new-domain':
        return this.#request(undefined, finding.subject, steps, runs, finding.step);
      case 'transfer-size':
        return this.fromRan(runs, finding.step);
      default:
        return this.#request(finding.subject, undefined, steps, runs, finding.step);
    }
  }

  forTiming(result: TimingResult, evidence: FlowEvidence | undefined): Cause | undefined {
    const runs = evidence?.pr ?? [];
    if (result.metric === 'LCP') {
      const element = runs.find((run) => run.lcp !== undefined)?.lcp;
      const url = element?.url;
      if (url !== undefined) {
        const path = URL.parse(url)?.pathname ?? url;
        const cause = this.fromLiteral([path]) ?? this.fromWords(path);
        if (cause !== undefined) return cause;
      }
    }
    // §13 F3: the functions that got slower, and their callers.
    const slower = result.profile?.slower ?? [];
    if (slower.length > 0) {
      const cause = this.fromFunctions(
        slower.map((fn) => [fn, ...fn.callers]),
        'profile',
      );
      if (cause !== undefined) return cause;
    }
    // §13 D6g: the slower request handlers the app's own spans name, one at a time: the one with
    // the most extra time comes first, even when a change is closer to a smaller one.
    for (const { file, line, fn } of result.handlers ?? []) {
      if (file === undefined || line === undefined) continue;
      const cause = this.fromFunctions([[{ file, line, fn: fn ?? '' }]], 'handler');
      if (cause !== undefined) return cause;
    }
    if (result.metric === 'TTFB' || result.metric === 'Server CPU') return undefined;
    return this.fromRan(runs, undefined);
  }

  /**
   * Stacks of the app's functions, innermost first (§13 F3, F4). In your diff: the innermost
   * function holds a changed line (within its lines, or within HUNK_LINES of its first line
   * when its end isn't known). Called from your diff: another function on the stack does.
   * Likely: a changed line in a file on a stack, the nearest to the function.
   */
  fromFunctions(
    stacks: readonly (readonly FunctionRef[])[],
    how: 'allocation' | 'profile' | 'handler',
  ): Cause | undefined {
    let calledFrom: Cause | undefined;
    for (const stack of stacks) {
      for (const [index, ref] of stack.entries()) {
        const file = resolveFile(this.#diff, ref.file, this.#appDir);
        if (file === undefined) continue;
        const line = changeWithin(file, ref);
        if (line === undefined) continue;
        const cause: Cause = {
          file: file.path,
          line,
          label: index === 0 ? 'in-diff' : 'called-from-diff',
          how,
          ...(line === ref.line ? {} : { seen: { file: file.path, line: ref.line } }),
        };
        if (index === 0) return cause;
        calledFrom ??= cause;
        break;
      }
    }
    if (calledFrom !== undefined) return calledFrom;
    for (const stack of stacks) {
      for (const ref of stack) {
        const file = resolveFile(this.#diff, ref.file, this.#appDir);
        if (file === undefined) continue;
        const line = changeNear(file, ref.line, Infinity);
        if (line === undefined) continue;
        return {
          file: file.path,
          line,
          label: 'likely',
          how,
          seen: { file: file.path, line: ref.line },
        };
      }
    }
    return undefined;
  }

  /**
   * Likely: a changed line in the file of the handler that answers `route`, the nearest to it.
   * For a query sent far from the change, such as an ORM's, which waits for the template.
   */
  fromRoute(
    route: string | undefined,
    runs: readonly (readonly HandlerTime[])[],
  ): Cause | undefined {
    // A finding's route can have the names of its parameters: "GET /hosts?per_page".
    const path = route?.split('?')[0];
    const handler = runs.flat().find((h) => h.route === path && h.source !== undefined);
    if (handler?.source === undefined) return undefined;
    const cause = this.fromFunctions([[{ ...handler.source, fn: handler.fn ?? '' }]], 'handler');
    return cause === undefined ? undefined : { ...cause, label: 'likely' };
  }

  /**
   * D3.4: for a slower query whose plan has a new full scan, an added line that drops an index
   * (SQL `DROP INDEX`, `dropIndex`, `remove_index`, `drop_index`), naming the index base used,
   * or failing that the table now scanned in full.
   */
  #droppedIndex(finding: Finding): Cause | undefined {
    const scans = finding.plan?.newFullScans ?? [];
    if (scans.length === 0) return undefined;
    const indexes = scans.flatMap((scan) =>
      [...scan.was.matchAll(/index `([^`]+)`/g)].flatMap((m) => (m[1] === undefined ? [] : [m[1]])),
    );
    const tables = scans.map((scan) => scan.relation.split('.').at(-1) ?? scan.relation);
    const drops: { file: string; line: number; text: string }[] = [];
    for (const file of this.#files) {
      for (const added of file.added) {
        if (DROP_INDEX.test(added.text)) drops.push({ file: file.path, ...added });
      }
    }
    const naming = (names: readonly string[]) =>
      drops.find((drop) => names.some((name) => containsWord(drop.text, name)));
    const found = naming(indexes) ?? naming(tables);
    return found === undefined
      ? undefined
      : { file: found.file, line: found.line, label: 'in-diff', how: 'index' };
  }

  /** A request finding: who sent it, then where its address is written, then what ran. */
  #request(
    key: string | undefined,
    host: string | undefined,
    steps: readonly StepEvidence[],
    runs: readonly RunEvidence[],
    step: string,
  ): Cause | undefined {
    const requests = steps.flatMap((s) =>
      s.requests.filter((r) => (key !== undefined ? r.key === key : r.host === host)),
    );
    const stacks = requests.map((r) => r.frames).filter((frames) => frames.length > 0);
    const literals = host !== undefined ? [host] : key === undefined ? [] : urlLiterals(key);
    return (
      this.fromStacks(stacks, { likely: false }) ??
      this.fromLiteral(literals) ??
      this.fromStacks(stacks) ??
      this.fromRan(runs, step)
    );
  }

  /**
   * In your diff: the innermost frame of a stack is in a changed hunk. Called from your
   * diff: another frame of it is. Likely (unless `likely: false`): a changed line in a file
   * on a stack, the nearest one to the frame.
   */
  fromStacks(
    stacks: readonly (readonly SourceFrame[])[],
    options: { readonly likely?: boolean } = {},
  ): Cause | undefined {
    let calledFrom: Cause | undefined;
    for (const frames of stacks) {
      for (const [index, frame] of frames.entries()) {
        const file = resolveFile(this.#diff, frame.file, this.#appDir);
        if (file === undefined) continue;
        const line = changeNear(file, frame.line, HUNK_LINES);
        if (line === undefined) continue;
        const cause: Cause = {
          file: file.path,
          line,
          label: index === 0 ? 'in-diff' : 'called-from-diff',
          how: 'stack',
          ...(line === frame.line ? {} : { seen: { file: file.path, line: frame.line } }),
        };
        if (index === 0) return cause;
        calledFrom ??= cause;
        break;
      }
    }
    if (calledFrom !== undefined || options.likely === false) return calledFrom;
    for (const frames of stacks) {
      for (const frame of frames) {
        const file = resolveFile(this.#diff, frame.file, this.#appDir);
        if (file === undefined) continue;
        const line = changeNear(file, frame.line, Infinity);
        if (line === undefined) continue;
        return {
          file: file.path,
          line,
          label: 'likely',
          how: 'stack',
          seen: { file: file.path, line: frame.line },
        };
      }
    }
    return undefined;
  }

  /** In your diff: a changed line has the request's address (or host) written in it. */
  fromLiteral(literals: readonly string[]): Cause | undefined {
    const usable = literals.filter((text) => text.length >= 4);
    if (usable.length === 0) return undefined;
    for (const file of this.#files) {
      for (const added of file.added) {
        if (usable.some((text) => added.text.includes(text))) {
          return { file: file.path, line: added.line, label: 'in-diff', how: 'url' };
        }
      }
    }
    return undefined;
  }

  /**
   * Likely: the hunk sharing the most words with `text` (a query's shape, a picture's
   * address), at least MIN_SHARED_WORDS; within it, the changed line sharing the most.
   */
  fromWords(text: string): Cause | undefined {
    const wanted = words(text);
    if (wanted.size === 0) return undefined;
    let best:
      | {
          file: ChangedFile;
          score: number;
          own: number;
          lines: readonly { line: number; text: string }[];
        }
      | undefined;
    for (const file of this.#files) {
      for (const hunk of file.hunks) {
        const changed = hunk.lines.filter(
          (l) => file.added.some((a) => a.line === l.line) || file.deletedAt.includes(l.line),
        );
        if (changed.length === 0) continue;
        const score = shared(wanted, words(hunk.lines.map((l) => l.text).join('\n')));
        // A tie (comments and imports nearby often share words) goes to the hunk whose
        // changed lines themselves share the most.
        const own = shared(wanted, words(changed.map((l) => l.text).join('\n')));
        if (
          score >= MIN_SHARED_WORDS &&
          (best === undefined || score > best.score || (score === best.score && own > best.own))
        ) {
          best = { file, score, own, lines: changed };
        }
      }
    }
    if (best === undefined) return undefined;
    const { file } = best;
    // Changed lines first, then where a deletion was; the one sharing the most words wins.
    const ranked = [...best.lines].sort((a, b) => {
      const addedA = file.added.some((l) => l.line === a.line) ? 1 : 0;
      const addedB = file.added.some((l) => l.line === b.line) ? 1 : 0;
      return (
        addedB - addedA ||
        shared(wanted, words(b.text)) - shared(wanted, words(a.text)) ||
        a.line - b.line
      );
    });
    const line = ranked[0]?.line;
    return line === undefined
      ? undefined
      : { file: file.path, line, label: 'likely', how: 'words' };
  }

  /** Likely: a changed line that ran in the step (every step when `step` is undefined). */
  fromRan(runs: readonly RunEvidence[], step: string | undefined): Cause | undefined {
    return this.fromRanMaps(stepsOf(runs, step).map((evidence) => evidence.ran));
  }

  /** Likely: the first added line of a changed file among `sources` (server files that loaded). */
  fromLoaded(sources: readonly string[]): Cause | undefined {
    const changed = new Set(
      sources.flatMap((source) => {
        const file = resolveFile(this.#diff, source, this.#appDir);
        return file === undefined ? [] : [file.path];
      }),
    );
    for (const file of this.#files) {
      if (!changed.has(file.path)) continue;
      const line = file.added[0]?.line ?? file.deletedAt[0];
      if (line !== undefined) return { file: file.path, line, label: 'likely', how: 'ran' };
    }
    return undefined;
  }

  /** Likely: a changed line that ran, from coverage maps (source → line ranges). */
  fromRanMaps(maps: readonly Readonly<Record<string, LineRanges>>[]): Cause | undefined {
    const ran = new Map<string, LineRanges[]>();
    for (const map of maps) {
      for (const [source, ranges] of Object.entries(map)) {
        const file = resolveFile(this.#diff, source, this.#appDir);
        if (file === undefined) continue;
        ran.set(file.path, [...(ran.get(file.path) ?? []), ranges]);
      }
    }
    const didRun = (path: string, line: number): boolean =>
      (ran.get(path) ?? []).some((ranges) => inRanges(ranges, line));
    for (const file of this.#files) {
      const added = file.added.find((l) => didRun(file.path, l.line));
      if (added !== undefined)
        return { file: file.path, line: added.line, label: 'likely', how: 'ran' };
    }
    for (const file of this.#files) {
      const at = file.deletedAt.find(
        (line) => didRun(file.path, line) || didRun(file.path, line - 1),
      );
      if (at !== undefined) return { file: file.path, line: at, label: 'likely', how: 'ran' };
    }
    return undefined;
  }
}

/** The changed file a source path names, if the PR changed it. Exact path first, then by its ending. */
export function resolveFile(diff: PrDiff, source: string, appDir: string): ChangedFile | undefined {
  const files = diff.files.filter((file) => file.status !== 'deleted');
  const clean = source.replace(/^\.?\/+/, '');
  const inApp = appDir === '' ? clean : `${appDir.replace(/\/+$/, '')}/${clean}`;
  const exact =
    files.find((file) => file.path === inApp) ?? files.find((file) => file.path === clean);
  if (exact !== undefined) return exact;
  const byEnding = files.filter(
    (file) => file.path.endsWith(`/${clean}`) || clean.endsWith(`/${file.path}`),
  );
  // The longest match is the most specific.
  const longest = byEnding.sort((a, b) => b.path.length - a.path.length)[0];
  if (longest !== undefined) return longest;
  // A map whose sources were resolved against its own address (`_next/src/a.ts`): the file
  // and its folder must match, and only one changed file may.
  const tail = (path: string): string => path.split('/').slice(-2).join('/');
  if (!clean.includes('/')) return undefined;
  const byTail = files.filter((file) => file.path.includes('/') && tail(file.path) === tail(clean));
  return byTail.length === 1 ? byTail[0] : undefined;
}

/** The changed line nearest `line`, within `window` lines; a deletion's place if no changed line is. */
export function changeNear(file: ChangedFile, line: number, window: number): number | undefined {
  let best: number | undefined;
  // A blank line says nothing, so it's named only when nothing else was added nearby.
  const written = file.added.filter((l) => l.text.trim() !== '').map((l) => l.line);
  for (const candidates of [written, file.added.map((l) => l.line), file.deletedAt]) {
    for (const candidate of candidates) {
      const distance = Math.abs(candidate - line);
      if (distance > window) continue;
      if (best === undefined || distance < Math.abs(best - line)) best = candidate;
    }
    if (best !== undefined) return best;
  }
  return undefined;
}

/**
 * The first changed line inside a function: within its lines, or within HUNK_LINES of its first
 * line when its end isn't known. A deletion's place counts when no added line is inside.
 */
export function changeWithin(file: ChangedFile, ref: FunctionRef): number | undefined {
  if (ref.lines === undefined) return changeNear(file, ref.line, HUNK_LINES);
  const [first, last] = ref.lines;
  for (const candidates of [file.added.map((l) => l.line), file.deletedAt]) {
    const inside = candidates.filter((line) => line >= first && line <= last);
    if (inside.length > 0) return Math.min(...inside);
  }
  return undefined;
}

function inRanges(ranges: LineRanges, line: number): boolean {
  return ranges.some(([first, last]) => line >= first && line <= last);
}

/** `GET /api/cart` → `/api/cart`; `500 GET /api/cart` → the same. */
function requestKeyIn(text: string): string | undefined {
  const match = /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+)/.exec(text);
  return match === null ? undefined : `${match[1] ?? ''} ${match[2] ?? ''}`;
}

/**
 * The parts of a request key's address that could be written in code: the path's pieces
 * between placeholders (`/api/orders/:id/items` → `/api/orders/`, `/items`), without the query.
 */
export function urlLiterals(key: string): string[] {
  const address = key.slice(key.indexOf(' ') + 1);
  const path = address.split('?')[0] ?? '';
  const withoutHost = path.replace(/^[a-z]+:\/\/[^/]+/i, '');
  return withoutHost
    .split(/:[a-z]+/i)
    .map((piece) => piece.replace(/\/+$/, ''))
    .filter((piece) => piece.length >= 4 && piece !== '/');
}

/** Errors of this kind in these steps whose message matches; the only one of its kind if none does. */
function matchingErrors(
  steps: readonly StepEvidence[],
  kind: ErrorKind,
  message: string,
): readonly StepEvidence['errors'][number][] {
  const ofKind = steps.flatMap((s) => s.errors.filter((e) => e.kind === kind));
  const exact = ofKind.filter((e) => e.message === message);
  if (exact.length > 0) return exact;
  const start = message.slice(0, 40);
  const close = ofKind.filter(
    (e) => e.message.startsWith(start) || message.startsWith(e.message.slice(0, 40)),
  );
  if (close.length > 0) return close;
  const distinct = new Set(ofKind.map((e) => e.message));
  return distinct.size === 1 ? ofKind : [];
}

/** Words too common in code, SQL or addresses to say anything. */
const COMMON = new Set(
  (
    'select from where and not null true false count avg sum min max order group limit offset ' +
    'join left right inner outer on as by asc desc distinct insert into values update set delete ' +
    'returning return const let var function async await import export default http https www ' +
    'com png jpg jpeg gif svg webp avif css html json api get post put patch the new this for ' +
    'if else type interface from with null undefined src lib app index page use static next'
  ).split(' '),
);

/** Lowercase words of an identifier, a path or SQL: `heroImageUrl` → hero, image, url. */
export function words(text: string): Set<string> {
  const result = new Set<string>();
  const pieces = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  for (const piece of pieces) {
    // A plural and its singular are the same word here: images / image.
    const word =
      piece.length > 4 && piece.endsWith('s') && !piece.endsWith('ss') ? piece.slice(0, -1) : piece;
    if (word.length < 3 || /^\d+$/.test(word) || COMMON.has(word)) continue;
    result.add(word);
  }
  return result;
}

function shared(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const word of a) if (b.has(word)) count++;
  return count;
}
