/**
 * Query plans (spec §13 D3.4): what Postgres says it would do for a query shape, boiled down to
 * which tables it reads and how (a full scan, or through which index), and the two sides'
 * plans compared.
 *
 * The plan is asked for with `EXPLAIN` (never `ANALYZE`, so the statement isn't run), from the
 * latest text the app sent for the shape. Only the summary is kept: no text, no values, no
 * filter conditions, which can all hold user data.
 */

import type { QueryCount, RunQueries } from './queries.js';

/** How one table is read in a plan. */
export interface PlanScan {
  /** The table (`Relation Name`), with its schema when the plan names one other than `public`. */
  readonly relation: string;
  /** `full`: every row is read (Seq Scan). `index`: through `index`. */
  readonly access: 'full' | 'index';
  readonly index?: string;
}

/** One shape's plan on one side. */
export interface PlanSummary {
  /** Unique, sorted by relation, then full before index, then index name. */
  readonly scans: readonly PlanScan[];
  /** The planner's estimated total cost of the whole statement. */
  readonly cost?: number;
}

/** Plans per side, keyed by planKey(). */
export interface QueryPlans {
  readonly base: Readonly<Record<string, PlanSummary>>;
  readonly pr: Readonly<Record<string, PlanSummary>>;
}

/** What changed from base's plan to the PR's, for one shape. */
export interface PlanChange {
  /** Tables the PR reads in full that base only reached through an index (blocks, D3.4). */
  readonly newFullScans: readonly { readonly relation: string; readonly was: string }[];
  /** Every other difference in the scans, as short text: "index `a` → `b` on `t`". */
  readonly other: readonly string[];
}

/** The key of a shape in QueryPlans: the same as the analysis groups shapes by. */
export function planKey(sql: string, system?: string): string {
  return `${system ?? ''}\u0000${sql}`;
}

/** The first word of a statement after any comments and spaces, lowercased. */
function firstWord(text: string): string {
  let rest = text;
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/');
      if (end === -1) return '';
      rest = rest.slice(end + 2);
    } else if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      if (end === -1) return '';
      rest = rest.slice(end + 1);
    } else if (rest.startsWith('(')) {
      rest = rest.slice(1);
    } else break;
  }
  return /^[a-z]+/i.exec(rest)?.[0].toLowerCase() ?? '';
}

const EXPLAINABLE = new Set(['select', 'with', 'insert', 'update', 'delete', 'values', 'table']);

/** True when a parameter placeholder (`$1`) is in the text, outside quotes and comments. */
export function hasParameters(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      if (end === -1) return false;
      i = end + 1;
    } else if (c === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      if (end === -1) return false;
      i = end + 1;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
    } else if (c === '$' && next !== undefined && /[0-9]/.test(next)) {
      // `$1`, not part of a name like `a$1` or a dollar-quoted `$tag$`.
      const before = text[i - 1];
      if (before === undefined || !/[A-Za-z0-9_$]/.test(before)) return true;
      i++;
    } else if (c === '$') {
      // A dollar-quoted string: $$…$$ or $tag$…$tag$.
      const tag = /^\$[A-Za-z_]*\$/.exec(text.slice(i))?.[0];
      if (tag === undefined) {
        i++;
        continue;
      }
      const end = text.indexOf(tag, i + tag.length);
      if (end === -1) return false;
      i = end + tag.length;
    } else i++;
  }
  return false;
}

/**
 * The EXPLAIN statement for a text the app sent, or undefined when it isn't one to explain
 * (not a select, insert, update or delete), or it has parameters and the server can't plan
 * without their values (`GENERIC_PLAN` needs Postgres 16).
 */
export function explainStatement(
  text: string,
  options: { readonly genericPlans: boolean },
): { readonly sql: string } | { readonly skip: 'not-a-query' | 'needs-postgres-16' } {
  if (!EXPLAINABLE.has(firstWord(text))) return { skip: 'not-a-query' };
  // A trailing semicolon would end the EXPLAIN; anything after it isn't one statement.
  const body = text.trim().replace(/;\s*$/, '');
  if (!hasParameters(body)) return { sql: `EXPLAIN (FORMAT JSON) ${body}` };
  if (!options.genericPlans) return { skip: 'needs-postgres-16' };
  return { sql: `EXPLAIN (FORMAT JSON, GENERIC_PLAN) ${body}` };
}

interface PlanNode {
  readonly 'Node Type'?: unknown;
  readonly 'Relation Name'?: unknown;
  readonly Schema?: unknown;
  readonly 'Index Name'?: unknown;
  readonly 'Total Cost'?: unknown;
  readonly Plans?: unknown;
}

function isNode(value: unknown): value is PlanNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The summary of `EXPLAIN (FORMAT JSON)`'s answer: the `QUERY PLAN` column's value, either
 * already parsed (pg parses `json`) or as text. undefined when it isn't a plan.
 */
export function planSummary(explained: unknown): PlanSummary | undefined {
  let value = explained;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  const top = Array.isArray(value) ? (value[0] as unknown) : value;
  if (!isNode(top) || !('Plan' in top)) return undefined;
  const root = (top as { Plan?: unknown }).Plan;
  if (!isNode(root)) return undefined;
  const scans: PlanScan[] = [];
  const visit = (node: PlanNode): void => {
    const type = typeof node['Node Type'] === 'string' ? node['Node Type'] : '';
    const children = Array.isArray(node.Plans) ? node.Plans.filter(isNode) : [];
    const relation = relationOf(node);
    if (relation !== undefined) {
      if (type === 'Seq Scan' || type === 'Parallel Seq Scan') {
        scans.push({ relation, access: 'full' });
      } else if (type === 'Index Scan' || type === 'Index Only Scan') {
        const index = typeof node['Index Name'] === 'string' ? node['Index Name'] : undefined;
        scans.push({ relation, access: 'index', ...(index === undefined ? {} : { index }) });
      } else if (type === 'Bitmap Heap Scan') {
        const indexes = children.flatMap(bitmapIndexNames);
        if (indexes.length === 0) scans.push({ relation, access: 'index' });
        for (const index of indexes) scans.push({ relation, access: 'index', index });
      }
    }
    for (const child of children) visit(child);
  };
  visit(root);
  const cost = root['Total Cost'];
  return {
    scans: unique(scans),
    ...(typeof cost === 'number' && Number.isFinite(cost) ? { cost } : {}),
  };
}

function relationOf(node: PlanNode): string | undefined {
  const name = node['Relation Name'];
  if (typeof name !== 'string') return undefined;
  const schema = node.Schema;
  return typeof schema === 'string' && schema !== 'public' ? `${schema}.${name}` : name;
}

/** The indexes under a bitmap scan: its Bitmap Index Scans, through BitmapAnd and BitmapOr. */
function bitmapIndexNames(node: PlanNode): string[] {
  if (node['Node Type'] === 'Bitmap Index Scan') {
    return typeof node['Index Name'] === 'string' ? [node['Index Name']] : [];
  }
  if (node['Node Type'] === 'BitmapAnd' || node['Node Type'] === 'BitmapOr') {
    const children = Array.isArray(node.Plans) ? node.Plans.filter(isNode) : [];
    return children.flatMap(bitmapIndexNames);
  }
  return [];
}

function scanKey(scan: PlanScan): string {
  return `${scan.relation}\u0000${scan.access === 'full' ? '0' : '1'}\u0000${scan.index ?? ''}`;
}

function unique(scans: readonly PlanScan[]): PlanScan[] {
  const byKey = new Map(scans.map((scan) => [scanKey(scan), scan]));
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, scan]) => scan);
}

/** How a table is read, in words: "full scan" or "index `name`". */
function accessText(scans: readonly PlanScan[]): string {
  return scans
    .map((scan) =>
      scan.access === 'full'
        ? 'full scan'
        : scan.index === undefined
          ? 'an index'
          : `index \`${scan.index}\``,
    )
    .join(' + ');
}

/**
 * Base's plan against the PR's (D3.4). A new full scan: a table the PR reads in full that base
 * read only through indexes. Anything else that differs in how a table is read is `other`.
 * Tables only one side reads (a changed query) are `other` too.
 */
export function comparePlans(base: PlanSummary, pr: PlanSummary): PlanChange {
  const relations = [...new Set([...base.scans, ...pr.scans].map((scan) => scan.relation))].sort();
  const newFullScans: { relation: string; was: string }[] = [];
  const other: string[] = [];
  for (const relation of relations) {
    const before = base.scans.filter((scan) => scan.relation === relation);
    const after = pr.scans.filter((scan) => scan.relation === relation);
    if (before.map(scanKey).join('\n') === after.map(scanKey).join('\n')) continue;
    const baseFull = before.some((scan) => scan.access === 'full');
    const prFull = after.some((scan) => scan.access === 'full');
    if (before.length > 0 && !baseFull && prFull) {
      newFullScans.push({ relation, was: accessText(before) });
    } else if (before.length === 0) {
      other.push(`\`${relation}\` read by ${accessText(after)} (base didn't read it)`);
    } else if (after.length === 0) {
      other.push(`\`${relation}\` no longer read (was ${accessText(before)})`);
    } else {
      other.push(`${accessText(before)} → ${accessText(after)} on \`${relation}\``);
    }
  }
  return { newFullScans, other };
}

/** At most this many shapes get a plan per comparison (D3.4). */
export const MAX_PLANNED_SHAPES = 10;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * The Postgres-log shapes worth an EXPLAIN on both sides (D3.4): in some flow step, the PR's
 * median time per execution is at least 1.5 × base's, and its median `execMs` at least 1 ms
 * more. Looser than D3.3's rule, which the analysis applies later with its statistics. Most
 * extra time first, at most `max`. Shapes from spans (with a system) are left out.
 */
export function planCandidates(
  flows: readonly {
    readonly base: readonly (RunQueries | undefined)[];
    readonly pr: readonly (RunQueries | undefined)[];
  }[],
  max = MAX_PLANNED_SHAPES,
): string[] {
  const extra = new Map<string, number>();
  for (const flow of flows) {
    const perSide = (runs: readonly (RunQueries | undefined)[]): Map<string, QueryCount[]> => {
      const byKey = new Map<string, QueryCount[]>();
      for (const run of runs) {
        if (run === undefined || run.perFlow === true) continue;
        for (const step of run.steps) {
          for (const query of step.queries) {
            if (query.system !== undefined || query.execMs === undefined || query.count === 0) {
              continue;
            }
            const key = `${step.step}\u0000${query.sql}`;
            const list = byKey.get(key);
            if (list === undefined) byKey.set(key, [query]);
            else list.push(query);
          }
        }
      }
      return byKey;
    };
    const base = perSide(flow.base);
    const pr = perSide(flow.pr);
    for (const [key, prQueries] of pr) {
      const baseQueries = base.get(key);
      if (baseQueries === undefined) continue;
      const each = (list: readonly QueryCount[]): number =>
        median(list.map((q) => Math.max(q.execMs ?? 0, 0.01) / q.count));
      const more =
        median(prQueries.map((q) => q.execMs ?? 0)) - median(baseQueries.map((q) => q.execMs ?? 0));
      if (each(prQueries) < 1.5 * each(baseQueries) || more < 1) continue;
      const sql = key.slice(key.indexOf('\u0000') + 1);
      extra.set(sql, Math.max(extra.get(sql) ?? 0, more));
    }
  }
  return [...extra.entries()]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, max)
    .map(([sql]) => sql);
}
