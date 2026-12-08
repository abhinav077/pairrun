/**
 * What the PR changed in the database (spec D3), from the queries each run's
 * steps ran, counted per shape (a query's text with the values stripped).
 * As for the network (network-findings.ts) there are no statistics here: a
 * finding is reported only when it holds in **every** PR run against **every**
 * base run, so one odd run on either side never makes a finding.
 *
 * - N+1 queries (D3.2): one query shape run 5 or more times in a step, where
 *   base ran it at most once, and the step ran more queries in all. Blocks.
 * - More queries (D3.1): a step ran at least 5 more queries, or 20% more, not
 *   counting the ones an N+1 finding in that step already reports. Warns.
 *
 * If a step marker was missing from the database log in any run, that run's
 * queries can't be filed under steps, so the whole flow is compared as one.
 */

import type { QueryCount, RunMetrics, RunQueries, StepQueries } from '@pairrun/probes';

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
}

/** The database findings of one flow, from the runs both sides completed. */
export function queryFindings(
  flow: string,
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): QueryFindings {
  // Results saved before M7, or an app without a database, have no queries: nothing to compare.
  const baseQueries = queriesOf(base);
  const prQueries = queriesOf(pr);
  if (baseQueries === undefined || prQueries === undefined) return { findings: [], perFlow: false };

  // One run without step markers means no run's steps can be lined up with it.
  const perFlow = [...baseQueries, ...prQueries].some((queries) => queries.perFlow === true);
  const stepsOf = (queries: RunQueries): readonly StepQueries[] =>
    perFlow ? [wholeFlow(queries)] : queries.steps;
  const baseRuns = baseQueries.map(stepsOf);
  const prRuns = prQueries.map(stepsOf);

  const findings: Finding[] = [];
  for (const step of stepNames([...baseRuns, ...prRuns])) {
    findings.push(
      ...stepFindings(
        flow,
        step,
        baseRuns.map((steps) => stepOf(steps, step)),
        prRuns.map((steps) => stepOf(steps, step)),
      ),
    );
  }
  return { findings, perFlow };
}

/** How many queries a run made in all. */
export function totalQueries(queries: RunQueries): number {
  return queries.steps.reduce((sum, step) => sum + countOf(step.queries), 0);
}

/** Each run's queries, or undefined when there are no runs or one of them has none recorded. */
function queriesOf(runs: readonly RunMetrics[]): RunQueries[] | undefined {
  const queries = runs.flatMap((run) => (run.queries === undefined ? [] : [run.queries]));
  return runs.length > 0 && queries.length === runs.length ? queries : undefined;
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
  const bySql = new Map<string, Merged>();
  for (const step of queries.steps) {
    for (const query of step.queries) {
      const entry: Merged = bySql.get(query.sql) ?? { count: 0, ms: 0, routes: new Set() };
      bySql.set(query.sql, entry);
      entry.count += query.count;
      entry.ms += query.ms;
      entry.routes.add(query.route);
    }
  }
  const merged = [...bySql.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([sql, entry]): QueryCount => {
      const [route] = entry.routes;
      return {
        sql,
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

function stepFindings(
  flow: string,
  step: string,
  base: readonly StepQueries[],
  pr: readonly StepQueries[],
): Finding[] {
  const find = (side: readonly StepQueries[], sql: string): (QueryCount | undefined)[] =>
    side.map((s) => s.queries.find((q) => q.sql === sql));
  const shapes = [...new Set([...base, ...pr].flatMap((s) => s.queries.map((q) => q.sql)))].sort();
  const findings: Finding[] = [];

  // How many more queries the step ran in all: the PR's quietest run against base's busiest.
  const grewBy =
    Math.min(...pr.map((s) => countOf(s.queries))) -
    Math.max(...base.map((s) => countOf(s.queries)));

  const nPlusOne = new Set<string>();
  for (const sql of shapes) {
    const b = find(base, sql);
    const p = find(pr, sql);
    const baseCounts = b.map((q) => q?.count ?? 0);
    const prCounts = p.map((q) => q?.count ?? 0);
    // A PR that only rewrites a query that already ran many times (another column, another
    // ORDER BY) makes a "new" shape that runs 5 or more times where base never ran it, without
    // adding a single query. That isn't an N+1, so the step's total must have grown as well:
    // by at least the 4 queries that turning 1 into 5 adds.
    if (
      Math.min(...prCounts) < N_PLUS_ONE_MIN ||
      Math.max(...baseCounts) > N_PLUS_ONE_BASE ||
      grewBy < N_PLUS_ONE_MIN - 1
    ) {
      continue;
    }
    nPlusOne.add(sql);
    const baseMs = b.map((q) => q?.ms ?? 0);
    const prMs = p.map((q) => q?.ms ?? 0);
    const route = agreedRoute(p);
    findings.push({
      type: 'query-n-plus-one',
      flow,
      step,
      verdict: 'regression',
      subject: sql,
      base: describe(baseCounts, baseMs),
      pr: describe(prCounts, prMs),
      ...(route === undefined ? {} : { route }),
      ...extra(baseCounts, prCounts, baseMs, prMs),
    });
  }

  // Query count (D3.1), without the shapes reported just above: they'd be counted twice.
  const rest = (s: StepQueries): QueryCount[] => s.queries.filter((q) => !nPlusOne.has(q.sql));
  const baseCounts = base.map((s) => countOf(rest(s)));
  const prCounts = pr.map((s) => countOf(rest(s)));
  const more = Math.min(...prCounts) - Math.max(...baseCounts);
  if (
    more >= 1 &&
    (more >= QUERY_COUNT_MIN || more >= QUERY_COUNT_SHARE * Math.max(...baseCounts))
  ) {
    // The step's own time, less the time of the shapes left out.
    const restMs = (s: StepQueries): number =>
      Math.max(0, s.ms - s.queries.reduce((sum, q) => (nPlusOne.has(q.sql) ? sum + q.ms : sum), 0));
    const baseMs = base.map(restMs);
    const prMs = pr.map(restMs);
    const route = agreedRoute(pr.flatMap(rest));
    findings.push({
      type: 'more-queries',
      flow,
      step,
      verdict: 'warning',
      subject: 'Database queries',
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
    extraMs: Math.max(0, Math.round((median(prMs) - median(baseMs)) * 10) / 10),
  };
}
