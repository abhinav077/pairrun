/**
 * History as a second signal (spec §13 H1–H4). Each pairrun comment's hidden
 * data line keeps every timing result's change and interval. Read back over
 * the PRs merged before this one, they add up: a metric that crept up a few
 * percent per PR, never enough to block any of them, shows as a sum whose
 * interval is clear of zero. It never changes a verdict or the status.
 */

import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';

/** One timing result as the data line keeps it (H1): flow, metric, shift and its 95% interval. */
export interface TimingEntry {
  readonly f: string;
  readonly m: string;
  readonly s: number;
  readonly lo: number;
  readonly hi: number;
  /** The metric's floor (D1), on the difference scale: only in the results page's list (G10d). */
  readonly fl?: number;
}

/** One merged PR's entries. */
export interface MergedResult {
  readonly pr: number;
  readonly timing: readonly TimingEntry[];
}

/** One flow and metric, added up over the merged PRs that measured it (H3). */
export interface HistoryRow {
  readonly flow: string;
  readonly metric: string;
  readonly scale: 'log' | 'diff';
  /** Merged PRs with a result for it. */
  readonly prs: number;
  /** The sum of their shifts, and its 95% interval, on the difference scale. */
  readonly sum: number;
  readonly low: number;
  readonly high: number;
  /** This PR's own shift. */
  readonly thisPr: number;
  /** The interval is clear of zero on the worse side and the sum is at least the floor. */
  readonly creep: boolean;
}

/** The weekly release check's latest result (J3c), from its tracking issue. */
export interface ReleaseCheck {
  /** When the issue was last updated (ISO). */
  readonly date: string;
  readonly base: string;
  readonly head: string;
  readonly outcome: string;
  readonly regressions: number;
  readonly warnings: number;
  readonly url: string;
}

export interface HistorySignal {
  /** Merged PRs looked at, and those whose pairrun comment had timing data. */
  readonly looked: number;
  readonly withData: number;
  readonly rows: readonly HistoryRow[];
  readonly release?: ReleaseCheck;
}

/** Merged PRs needed before a flow and metric's sum is shown. */
export const MIN_HISTORY_PRS = 3;
const Z = 1.96;

/** The data line's `timing` (H1): every timing result, 4 decimals. */
export function timingEntries(analysis: ComparisonAnalysis): TimingEntry[] {
  const round = (x: number): number => Math.round(x * 1e4) / 1e4;
  return timings(analysis).map((r) => ({
    f: r.flow,
    m: r.metric,
    s: round(r.shift),
    lo: round(r.interval.low),
    hi: round(r.interval.high),
  }));
}

/** The same with each metric's floor, for the results page: it has no PR of its own to take it from. */
export function flooredEntries(analysis: ComparisonAnalysis): TimingEntry[] {
  const floors = timings(analysis).map((r) => r.floor ?? r.delta);
  return timingEntries(analysis).map((entry, i) => {
    const floor = floors[i];
    return floor === undefined || !Number.isFinite(floor) ? entry : { ...entry, fl: floor };
  });
}

function timings(analysis: ComparisonAnalysis): TimingResult[] {
  return analysis.results.filter(
    (r): r is TimingResult => r.kind === 'timing' && Number.isFinite(r.shift),
  );
}

/**
 * Adds up the merged PRs' results for each flow and metric this PR measured (H3): the sum of
 * shifts, with an interval from their standard errors, each read off its 95% interval. A
 * merged PR that didn't run the flow counts as no change.
 */
export function historyRows(
  analysis: ComparisonAnalysis,
  merged: readonly MergedResult[],
): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const r of analysis.results) {
    if (r.kind !== 'timing') continue;
    const entries = merged.flatMap((m) => {
      const e = m.timing.find((t) => t.f === r.flow && t.m === r.metric);
      return e !== undefined && [e.s, e.lo, e.hi].every(Number.isFinite) && e.hi >= e.lo ? [e] : [];
    });
    if (entries.length < MIN_HISTORY_PRS) continue;
    const sum = entries.reduce((total, e) => total + e.s, 0);
    const variance = entries.reduce((total, e) => total + ((e.hi - e.lo) / (2 * Z)) ** 2, 0);
    const half = Z * Math.sqrt(variance);
    const floor = r.floor ?? r.delta;
    rows.push({
      flow: r.flow,
      metric: r.metric,
      scale: r.scale === 'diff' ? 'diff' : 'log',
      prs: entries.length,
      sum,
      low: sum - half,
      high: sum + half,
      thisPr: r.shift,
      creep: sum - half > 0 && sum >= floor,
    });
  }
  return rows;
}

/** A change on the difference scale as the comment shows it: `+8.1%`, or `+0.012` for CLS. */
function change(x: number, scale: 'log' | 'diff'): string {
  if (scale === 'diff') return `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(3)}`;
  const percent = (Math.exp(x) - 1) * 100;
  return `${percent >= 0 ? '+' : '−'}${Math.abs(percent).toFixed(1)}%`;
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

function day(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** Creep lines above the table; the others are marked 📈 in it. */
export const MAX_CREEP_LINES = 3;

/** The comment's history lines (H4): creep, the last release check, and the folded table. */
export function historyLines(history: HistorySignal, escape: (text: string) => string): string[] {
  const lines: string[] = [];
  // The surest first (highest low end); the rest are in the table.
  const creeps = history.rows.filter((r) => r.creep).sort((a, b) => b.low - a.low);
  for (const row of creeps.slice(0, MAX_CREEP_LINES)) {
    lines.push(
      `📈 **Slow creep:** \`${escape(row.flow)}\` ${row.metric} ${change(row.sum, row.scale)} over the last ${plural(row.prs, 'merged PR')} together (95%: ${change(row.low, row.scale)} to ${change(row.high, row.scale)}); this PR: ${change(row.thisPr, row.scale)}.`,
      '',
    );
  }
  if (creeps.length > 0) {
    const more = creeps.length - MAX_CREEP_LINES;
    lines.push(
      `${more > 0 ? `📈 …and ${String(more)} more in the History table below. ` : ''}*Slow creep is a second signal, from merged PRs' results added up: it doesn't change the verdict.*`,
      '',
    );
  }
  const release = history.release;
  if (release !== undefined) {
    const found =
      release.regressions > 0
        ? `⛔ ${plural(release.regressions, 'regression')}`
        : release.warnings > 0
          ? `⚠️ ${plural(release.warnings, 'warning')}`
          : release.outcome === 'pass'
            ? '✅ nothing found'
            : release.outcome === 'error'
              ? 'the check failed'
              : '❔ inconclusive';
    lines.push(
      `🏷️ Last release check (${day(release.date)}): \`${escape(release.head)}\` vs \`${escape(release.base)}\`: ${found} · [tracking issue](${release.url})`,
      '',
    );
  }
  if (history.rows.length > 0) {
    lines.push(
      `<details><summary>History: ${plural(history.withData, 'merged PR')} with results, added up</summary>`,
      '',
      '| Flow | Metric | PRs | Together | 95% interval | This PR |',
      '|---|---|---|---|---|---|',
      ...history.rows.map(
        (r) =>
          `| ${r.creep ? '📈 ' : ''}${escape(r.flow)} | ${r.metric} | ${String(r.prs)} | ${change(r.sum, r.scale)} | ${change(r.low, r.scale)} to ${change(r.high, r.scale)} | ${change(r.thisPr, r.scale)} |`,
      ),
      '',
      'Each merged PR was measured on its own machine against its own base; their changes are added up as independent. A PR that skipped a flow counts as no change.',
      '</details>',
      '',
    );
  }
  return lines;
}
