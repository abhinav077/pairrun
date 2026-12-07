/**
 * The comment (spec G2–G5), as Markdown. In M2 it's printed in the terminal;
 * later the Action posts the same text on the PR.
 */

import type {
  ComparisonAnalysis,
  CountResult,
  MetricResult,
  TimingResult,
} from '@pairrun/analysis';
import { logShiftToPercent } from '@pairrun/stats';

export const COMMENT_MARKER = '<!-- pairrun -->';
/** At most this many rows in the visible table (G3). */
export const MAX_VISIBLE_ROWS = 10;

export interface CommentContext {
  readonly pairs: number;
  readonly browser: string;
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly durationMs: number;
  /** Where the raw samples were saved, if they were. */
  readonly rawPath?: string;
}

interface Row {
  readonly icon: string;
  readonly order: number;
  readonly cells: readonly string[];
}

export function formatComment(analysis: ComparisonAnalysis, context: CommentContext): string {
  const visible: Row[] = [];
  const passed: Row[] = [];
  for (const result of analysis.results) {
    const row = visibleRow(result);
    if (row) visible.push(row);
    else passed.push(passedRow(result));
  }
  visible.sort((a, b) => a.order - b.order);

  const lines: string[] = [COMMENT_MARKER, `## ${headline(analysis)}`, ''];
  if (visible.length > 0) {
    lines.push('| | Flow · step | Metric | Base | PR | Change | Verdict |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const row of visible.slice(0, MAX_VISIBLE_ROWS)) {
      lines.push(`| ${[row.icon, ...row.cells].join(' | ')} |`);
    }
    if (visible.length > MAX_VISIBLE_ROWS) {
      lines.push('', `…and ${String(visible.length - MAX_VISIBLE_ROWS)} more in the raw results.`);
    }
    lines.push('');
  }
  for (const note of analysis.skipped) lines.push(`❔ Not measured: ${escape(note)}`);
  if (analysis.skipped.length > 0) lines.push('');

  if (passed.length > 0) {
    lines.push(
      `<details><summary>${String(passed.length)} passed · smallest change this run could catch</summary>`,
      '',
      '| | Flow · step | Metric | Change | Could catch |',
      '|---|---|---|---|---|',
      ...passed.map((row) => `| ${[row.icon, ...row.cells].join(' | ')} |`),
      '</details>',
      '',
    );
  }

  lines.push(
    '<details><summary>How this was measured</summary>',
    '',
    `${String(context.pairs)} pairs, alternating (base, PR, PR, base…), one warm-up per side thrown away, fresh browser context every run. Browser: ${escape(context.browser)}.`,
    `Two URLs: base \`${escape(context.baseUrl)}\`, PR \`${escape(context.prUrl)}\`. They may not run on the same machine, so expect more noise than a full run.`,
    'Paired Wilcoxon + Hodges-Lehmann with a bootstrap interval; Holm-corrected for LCP and CLS, Benjamini-Hochberg for the rest.',
    `Took ${formatDuration(context.durationMs)}${context.rawPath === undefined ? '' : ` · raw samples: \`${escape(context.rawPath)}\``}`,
    '</details>',
  );
  return `${lines.join('\n')}\n`;
}

function headline(analysis: ComparisonAnalysis): string {
  const count = (pred: (r: MetricResult) => boolean): number =>
    analysis.results.filter(pred).length;
  const regressions = count((r) => r.verdict === 'regression');
  const warnings = count((r) => r.verdict === 'warning');
  const unsure = count((r) => r.verdict === 'inconclusive') + analysis.skipped.length;
  const passed = count((r) => r.verdict === 'pass' || r.verdict === 'improvement');
  const parts = ['pairrun'];
  if (regressions > 0) parts.push(`⛔ ${plural(regressions, 'regression')}`);
  if (warnings > 0) parts.push(`⚠️ ${plural(warnings, 'warning')}`);
  if (unsure > 0) parts.push(`❔ ${String(unsure)} inconclusive`);
  parts.push(`✅ ${String(passed)} passed`);
  return parts.join(' · ');
}

/** A row for the visible table, or undefined if the result goes under "passed". */
function visibleRow(result: MetricResult): Row | undefined {
  if (result.kind === 'count') {
    if (result.verdict === 'pass') return undefined;
    const icon = result.verdict === 'warning' ? '⚠️' : '❔';
    const change =
      result.base === undefined || result.pr === undefined
        ? 'varies between runs'
        : `${signed(result.pr - result.base)} (every run)`;
    const what = [
      ...result.added.map((k) => `new \`${escape(k)}\``),
      ...result.removed.map((k) => `removed \`${escape(k)}\``),
    ];
    return {
      icon,
      order: result.verdict === 'warning' ? 1 : 2,
      cells: [
        escape(result.flow),
        'Requests',
        result.base === undefined ? '—' : String(result.base),
        result.pr === undefined ? '—' : String(result.pr),
        [change, ...what].join('<br>'),
        result.verdict === 'warning' ? 'Requests changed' : 'Inconclusive',
      ],
    };
  }
  const meta = {
    regression: { icon: '⛔', order: 0, label: 'Regression' },
    warning: { icon: '⚠️', order: 1, label: 'Slower' },
    inconclusive: { icon: '❔', order: 2, label: 'Inconclusive' },
  } as const;
  if (result.verdict === 'pass' || result.verdict === 'improvement') return undefined;
  const m = meta[result.verdict];
  return {
    icon: m.icon,
    order: m.order,
    cells: [
      escape(result.flow),
      result.metric,
      formatValue(result.base, result.unit),
      formatValue(result.pr, result.unit),
      formatChange(result),
      m.label,
    ],
  };
}

function passedRow(result: MetricResult): Row {
  if (result.kind === 'count') return countPassedRow(result);
  return {
    icon: result.verdict === 'improvement' ? '🟢' : '✅',
    order: 0,
    cells: [escape(result.flow), result.metric, formatChange(result), formatDelta(result)],
  };
}

function countPassedRow(result: CountResult): Row {
  return {
    icon: '✅',
    order: 0,
    cells: [
      escape(result.flow),
      'Requests',
      `${String(result.pr ?? '?')}, unchanged (every run)`,
      'any change',
    ],
  };
}

/** "+16% (+310 ms) (+11 … +22%)" for timings, "+0.050 (+0.031 … +0.070)" for CLS. */
export function formatChange(result: TimingResult): string {
  if (result.scale === 'diff') {
    const f = (v: number): string => signed(v, 3);
    return `${f(result.shift)} (${f(result.interval.low)} … ${f(result.interval.high)})`;
  }
  const pct = (v: number): string => `${signed(logShiftToPercent(v), 0)}%`;
  const absolute = result.base * (Math.exp(result.shift) - 1);
  const ms = result.unit === 'ms' ? ` (${signed(absolute, 0)} ms)` : '';
  return `${pct(result.shift)}${ms} (${pct(result.interval.low)} … ${pct(result.interval.high)})`;
}

/** Δ in the metric's own terms: "5%" or "0.02". */
export function formatDelta(result: TimingResult): string {
  if (result.scale === 'diff') return result.delta.toFixed(3);
  return `${logShiftToPercent(result.delta).toFixed(1)}%`;
}

export function formatValue(value: number, unit: 'ms' | 'score'): string {
  if (unit === 'score') return value.toFixed(3);
  return `${Math.round(value).toLocaleString('en-US')} ms`;
}

function signed(value: number, digits = 0): string {
  const rounded = Number(value.toFixed(digits));
  const text = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (rounded === 0) return `±${text}`;
  return `${rounded > 0 ? '+' : '−'}${text}`;
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} s`;
  return `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`;
}

/** Keep table cells and HTML intact: escape Markdown table pipes and HTML. */
export function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '\\|')
    .replaceAll('`', "'")
    .replaceAll('\n', ' ');
}
