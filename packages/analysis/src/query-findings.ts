/**
 * What the PR changed in the database (spec D3), from the queries each run's
 * steps ran, counted per shape (a query's text with the values stripped).
 * As for the network (network-findings.ts) there are no statistics here: a
 * finding is reported only when it holds in **every** PR run against **every**
 * base run, so one odd run on either side never makes a finding.
 *
 * - N+1 queries (D3.2): one query shape run 5 or more times in a step, where
 *   base ran it at most once, unless it only replaces a loop base already had
 *   (a rewritten query; see `nPlusOneShapes`). Blocks.
 * - More queries (D3.1): a step ran at least 5 more queries, or 20% more, not
 *   counting the ones an N+1 finding in that step already reports. Warns.
 *
 * Runs whose database log couldn't be read have no queries and are left out;
 * analyzeComparison passes only the pairs where both runs have them, and says
 * so in a note.
 *
 * If a step marker was missing from the database log in any run, that run's
 * queries can't be filed under steps, so the whole flow is compared as one.
 * No N+1 is raised then: "5 or more times in a step" can't be judged from a
 * whole flow's sums (a query added once to each of 5 steps would look like
 * one), so the extra queries can only show as "more queries", a warning.
 */

import type {
  QueryCount,
  RunMetrics,
  RunQueries,
  RunServerCalls,
  StepQueries,
} from '@pairrun/probes';

import { median } from './median.js';
import { N_PLUS_ONE_BASE, N_PLUS_ONE_MIN, times, type Finding } from './network-findings.js';

/** Query count (D3.1): a step must run at least this many more queries… */
export const QUERY_COUNT_MIN = 5;
/** …or at least this share more than base's largest count. */
export const QUERY_COUNT_SHARE = 0.2;

export interface QueryFindings {
  readonly findings: Finding[];
  /** Set when the queries were compared for the whole flow, not per step. */
  readonly perFlow: boolean;
  /**
   * Per step: how much longer all of the step's queries took in the PR, in ms (median PR run
   * minus median base run, never negative). Unlike the findings' own times, which are measured
   * per query shape and can overlap, this is measured once over the whole step, so it's the
   * most the database can have added to the step. The cross-probe sentence (F5) is capped by it.
   */
  readonly stepExtraMs: ReadonlyMap<string, number>;
  /**
   * Databases whose queries came from only one side's spans (D6d: an app that adds or removes
   * its instrumentation), so they weren't compared. Sorted.
   */
  readonly oneSided: readonly string[];
}

/** The two kinds of counted things: queries (D3) and the server's outgoing calls (D6e). */
interface Kind {
  readonly nPlusOne: 'query-n-plus-one' | 'server-n-plus-one';
  readonly more: 'more-queries' | 'more-server-calls';
  readonly subject: string;
}
const QUERIES: Kind = {
  nPlusOne: 'query-n-plus-one',
  more: 'more-queries',
  subject: 'Database queries',
};
const CALLS: Kind = {
  nPlusOne: 'server-n-plus-one',
  more: 'more-server-calls',
  subject: 'Server calls',
};

/** A shape's key: the database and the shape, so two databases' same text stay apart. */
function shapeKey(query: QueryCount): string {
  return `${query.system ?? ''}\u0000${query.sql}`;
}

/**
 * The database findings of one flow, from the runs both sides completed. Runs
 * without query data are left out; with none on a side, there are no findings.
 */
export function queryFindings(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): QueryFindings {
  // Results saved before M7, or an app without a database, have no queries: nothing to compare.
  // A database only one side's spans ever saw isn't compared (D6d).
  const oneSided = oneSidedSystems(base, pr);
  const keep = (runs: readonly RunMetrics[]): RunMetrics[] =>
    oneSided.length === 0 ? [...runs] : runs.map((run) => withoutSystems(run, oneSided));
  const baseQueries = queriesOf(keep(base));
  const prQueries = queriesOf(keep(pr));
  if (baseQueries === undefined || prQueries === undefined) {
    return { findings: [], perFlow: false, stepExtraMs: new Map(), oneSided };
  }

  // One run without step markers means no run's steps can be lined up with it.
  const perFlow = [...baseQueries, ...prQueries].some((queries) => queries.perFlow === true);
  const stepsOf = (queries: RunQueries): readonly StepQueries[] =>
    perFlow ? [wholeFlow(queries)] : queries.steps;
  const baseRuns = baseQueries.map(stepsOf);
  const prRuns = prQueries.map(stepsOf);

  const findings: Finding[] = [];
  const stepExtraMs = new Map<string, number>();
  for (const step of stepNames([...baseRuns, ...prRuns])) {
    const base = baseRuns.map((steps) => stepOf(steps, step));
    const pr = prRuns.map((steps) => stepOf(steps, step));
    findings.push(...stepFindings(flow, step, base, pr, perFlow, QUERIES));
    stepExtraMs.set(
      step,
      Math.max(0, tenth(median(pr.map((s) => s.ms)) - median(base.map((s) => s.ms)))),
    );
  }
  return { findings, perFlow, stepExtraMs, oneSided };
}

/**
 * The server's outgoing-call findings of one flow (spec §13 D6e): D3's rules on calls. Runs
 * without call data are left out; when only one side's runs ever had call spans, nothing is
 * compared (`oneSided`).
 */
export function callFindings(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): { readonly findings: Finding[]; readonly oneSided: boolean } {
  const seen = (runs: readonly RunMetrics[]): boolean =>
    runs.some((run) => run.spans?.calls !== undefined || run.serverCalls !== undefined);
  const baseSeen = seen(base);
  const prSeen = seen(pr);
  if (baseSeen !== prSeen) return { findings: [], oneSided: true };
  const asQueries = (runs: readonly RunMetrics[]): RunQueries[] =>
    runs.flatMap((run) => (run.serverCalls === undefined ? [] : [callsAsQueries(run.serverCalls)]));
  const baseRuns = asQueries(base);
  const prRuns = asQueries(pr);
  if (baseRuns.length === 0 || prRuns.length === 0) return { findings: [], oneSided: false };
  const findings: Finding[] = [];
  for (const step of stepNames([...baseRuns, ...prRuns].map((r) => r.steps))) {
    findings.push(
      ...stepFindings(
        flow,
        step,
        baseRuns.map((r) => stepOf(r.steps, step)),
        prRuns.map((r) => stepOf(r.steps, step)),
        false,
        CALLS,
      ),
    );
  }
  return { findings, oneSided: false };
}

/** Calls in the shape of queries, so the same rules count them. */
function callsAsQueries(calls: RunServerCalls): RunQueries {
  return {
    steps: calls.steps.map((step) => ({
      step: step.step,
      ms: step.ms,
      queries: step.calls.map((call) => ({
        sql: call.key,
        count: call.count,
        ms: call.ms,
        ...(call.route === undefined ? {} : { route: call.route }),
      })),
    })),
  };
}

/** How many outgoing calls a run made in all. */
export function totalCalls(calls: RunServerCalls): number {
  return calls.steps.reduce(
    (sum, step) => sum + step.calls.reduce((n, call) => n + call.count, 0),
    0,
  );
}

/** Databases (from spans) one side's runs saw and the other's never did. */
function oneSidedSystems(base: readonly RunMetrics[], pr: readonly RunMetrics[]): string[] {
  const seen = (runs: readonly RunMetrics[]): Set<string> => {
    const systems = new Set<string>();
    for (const run of runs) {
      for (const system of Object.keys(run.spans?.systems ?? {})) systems.add(system);
      for (const step of run.queries?.steps ?? []) {
        for (const query of step.queries) if (query.system !== undefined) systems.add(query.system);
      }
    }
    return systems;
  };
  const b = seen(base);
  const p = seen(pr);
  return [...new Set([...b, ...p])].filter((system) => b.has(system) !== p.has(system)).sort();
}

function withoutSystems(run: RunMetrics, systems: readonly string[]): RunMetrics {
  if (run.queries === undefined) return run;
  return {
    ...run,
    queries: {
      ...run.queries,
      steps: run.queries.steps.map((step) => ({
        ...step,
        queries: step.queries.filter((q) => q.system === undefined || !systems.includes(q.system)),
      })),
    },
  };
}

/** How many queries a run made in all. */
export function totalQueries(queries: RunQueries): number {
  return queries.steps.reduce((sum, step) => sum + countOf(step.queries), 0);
}

/**
 * The queries of the runs that recorded them, or undefined when no run did. A run has none
 * when its database log couldn't be read; one such run must not switch the whole flow's
 * database check off, so it's simply left out.
 */
function queriesOf(runs: readonly RunMetrics[]): RunQueries[] | undefined {
  const queries = runs.flatMap((run) => (run.queries === undefined ? [] : [run.queries]));
  return queries.length > 0 ? queries : undefined;
}

/**
 * All of a run's steps as one step, `''`: counts and times are added up per
 * query shape. A shape keeps its route only if every step agrees on it.
 */
function wholeFlow(queries: RunQueries): StepQueries {
  interface Merged {
    count: number;
    ms: number;
    readonly routes: Set<string | undefined>;
  }
  const bySql = new Map<string, Merged & { readonly sql: string; readonly system?: string }>();
  for (const step of queries.steps) {
    for (const query of step.queries) {
      const key = shapeKey(query);
      const entry = bySql.get(key) ?? {
        sql: query.sql,
        ...(query.system === undefined ? {} : { system: query.system }),
        count: 0,
        ms: 0,
        routes: new Set<string | undefined>(),
      };
      bySql.set(key, entry);
      entry.count += query.count;
      entry.ms += query.ms;
      entry.routes.add(query.route);
    }
  }
  const merged = [...bySql.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, entry]): QueryCount => {
      const [route] = entry.routes;
      return {
        sql: entry.sql,
        ...(entry.system === undefined ? {} : { system: entry.system }),
        count: entry.count,
        ms: entry.ms,
        ...(entry.routes.size === 1 && route !== undefined ? { route } : {}),
      };
    });
  return { step: '', queries: merged, ms: queries.steps.reduce((sum, step) => sum + step.ms, 0) };
}

/** Every step any run went through, in the order they first appear. */
function stepNames(runs: readonly (readonly StepQueries[])[]): string[] {
  const names: string[] = [];
  for (const steps of runs) {
    for (const step of steps) {
      if (!names.includes(step.step)) names.push(step.step);
    }
  }
  return names;
}

function stepOf(steps: readonly StepQueries[], step: string): StepQueries {
  return steps.find((s) => s.step === step) ?? { step, queries: [], ms: 0 };
}

/** A step's queries of one shape on each side: how often each run ran it. */
interface ShapeCounts {
  readonly sql: string;
  readonly base: readonly number[];
  readonly pr: readonly number[];
}

/**
 * The shapes of a step that are N+1 queries (D3.2).
 *
 * A **candidate** is a shape every PR run ran 5 or more times, where no base
 * run ran it more than once. That alone isn't enough: a PR that only rewrites
 * a query that already ran in a loop (another column, another ORDER BY) makes
 * a "new" shape that runs many times where base never ran it, without adding
 * a single query. So a candidate is **not** an N+1 when it merely replaces a
 * loop base already had:
 *
 * - `lost` is how many looped queries base ran that the PR no longer runs:
 *   over the shapes every base run ran 2 or more times, the smallest base
 *   count minus the largest PR count (when that's above 0).
 * - Each candidate `added` its smallest PR count minus its largest base count.
 *   The candidates are taken largest first. If `added - lost` is at least 4
 *   (what turning 1 query into 5 adds), the candidate is an N+1: it added a
 *   loop beyond anything base lost. Otherwise it's the rewrite of a lost
 *   loop, and `lost` is reduced by `added`, so one lost loop excuses one
 *   rewrite, not two.
 *
 * Only looped queries count as lost. Single queries the PR removed elsewhere
 * in the step never hide an N+1, and single queries it added never make one.
 *
 * When a rewritten loop and a really new loop run equally often, nothing
 * tells them apart, so the one finding may name either shape.
 */
function nPlusOneShapes(shapes: readonly ShapeCounts[]): Set<string> {
  let lost = 0;
  for (const shape of shapes) {
    const fewestBase = Math.min(...shape.base);
    if (fewestBase > N_PLUS_ONE_BASE) lost += Math.max(0, fewestBase - Math.max(...shape.pr));
  }
  const candidates = shapes
    .filter(
      (shape) =>
        Math.min(...shape.pr) >= N_PLUS_ONE_MIN && Math.max(...shape.base) <= N_PLUS_ONE_BASE,
    )
    .map((shape) => ({ sql: shape.sql, added: Math.min(...shape.pr) - Math.max(...shape.base) }))
    .sort((a, b) => b.added - a.added || (a.sql < b.sql ? -1 : 1));
  const found = new Set<string>();
  for (const { sql, added } of candidates) {
    if (added - lost >= N_PLUS_ONE_MIN - 1) found.add(sql);
    else lost = Math.max(0, lost - added);
  }
  return found;
}

function stepFindings(
  flow: string,
  step: string,
  base: readonly StepQueries[],
  pr: readonly StepQueries[],
  /** The step is a whole flow added up (a step marker was missing): no N+1 can be judged. */
  merged: boolean,
  kind: Kind,
): Finding[] {
  const find = (side: readonly StepQueries[], key: string): (QueryCount | undefined)[] =>
    side.map((s) => s.queries.find((q) => shapeKey(q) === key));
  const shapes = [...new Set([...base, ...pr].flatMap((s) => s.queries.map(shapeKey)))].sort();
  const findings: Finding[] = [];

  const nPlusOne = merged
    ? new Set<string>()
    : nPlusOneShapes(
        shapes.map((sql) => ({
          sql,
          base: find(base, sql).map((q) => q?.count ?? 0),
          pr: find(pr, sql).map((q) => q?.count ?? 0),
        })),
      );
  for (const key of shapes) {
    if (!nPlusOne.has(key)) continue;
    const b = find(base, key);
    const p = find(pr, key);
    const shape = p.find((q) => q !== undefined) ?? b.find((q) => q !== undefined);
    const baseCounts = b.map((q) => q?.count ?? 0);
    const prCounts = p.map((q) => q?.count ?? 0);
    const baseMs = b.map((q) => q?.ms ?? 0);
    const prMs = p.map((q) => q?.ms ?? 0);
    const route = agreedRoute(p);
    findings.push({
      type: kind.nPlusOne,
      flow,
      step,
      verdict: 'regression',
      subject: shape?.sql ?? key,
      ...(shape?.system === undefined ? {} : { system: shape.system }),
      base: describe(baseCounts, baseMs),
      pr: describe(prCounts, prMs),
      ...(route === undefined ? {} : { route }),
      ...extra(baseCounts, prCounts, baseMs, prMs),
    });
  }

  // Query count (D3.1), without the shapes reported just above: they'd be counted twice.
  const rest = (s: StepQueries): QueryCount[] =>
    s.queries.filter((q) => !nPlusOne.has(shapeKey(q)));
  const baseCounts = base.map((s) => countOf(rest(s)));
  const prCounts = pr.map((s) => countOf(rest(s)));
  const more = Math.min(...prCounts) - Math.max(...baseCounts);
  if (
    more >= 1 &&
    (more >= QUERY_COUNT_MIN || more >= QUERY_COUNT_SHARE * Math.max(...baseCounts))
  ) {
    // The step's own time, less the time of the shapes left out. Each shape's time runs from
    // its first query to its last, so two N+1 loops that take turns (ratings, then stock, per
    // product) each cover the other's queries, and subtracting both can take away more than
    // the step took. The remaining queries' own times are then the better figure.
    const restMs = (s: StepQueries): number => {
      const sum = (queries: readonly QueryCount[]): number =>
        queries.reduce((total, q) => total + q.ms, 0);
      const reported = sum(s.queries.filter((q) => nPlusOne.has(shapeKey(q))));
      const left = s.ms - reported;
      // The N+1 shapes overlapped the others, so their own times add up to more than the
      // step's: only then fall back to the remaining shapes' own times.
      return left >= 0 ? left : Math.min(s.ms, sum(rest(s)));
    };
    const baseMs = base.map(restMs);
    const prMs = pr.map(restMs);
    const route = agreedRoute(pr.flatMap(rest));
    findings.push({
      type: kind.more,
      flow,
      step,
      verdict: 'warning',
      subject: kind.subject,
      base: describe(baseCounts, baseMs),
      pr: describe(prCounts, prMs),
      ...(route === undefined ? {} : { route }),
      ...extra(baseCounts, prCounts, baseMs, prMs),
    });
  }
  return findings;
}

function countOf(queries: readonly QueryCount[]): number {
  return queries.reduce((sum, query) => sum + query.count, 0);
}

/** The one request all of these ran during, if every one of them names the same. */
function agreedRoute(queries: readonly (QueryCount | undefined)[]): string | undefined {
  const route = queries[0]?.route;
  return route !== undefined && queries.every((q) => q?.route === route) ? route : undefined;
}

/** `1×`, `2–3×`, and how long they took once that's 1 ms or more: `24× · 14 ms`. */
function describe(counts: readonly number[], ms: readonly number[]): string {
  const took = median(ms);
  const count = times(Math.min(...counts), Math.max(...counts));
  return took >= 1 ? `${count} · ${String(Math.round(took))} ms` : count;
}

/** How many more queries the PR's typical run made than base's, and how much longer they took. */
function extra(
  baseCounts: readonly number[],
  prCounts: readonly number[],
  baseMs: readonly number[],
  prMs: readonly number[],
): { readonly extraQueries: number; readonly extraMs: number } {
  return {
    extraQueries: Math.max(0, Math.round(median(prCounts) - median(baseCounts))),
    extraMs: Math.max(0, tenth(median(prMs) - median(baseMs))),
  };
}

function tenth(value: number): number {
  return Math.round(value * 10) / 10;
}
