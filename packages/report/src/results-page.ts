/**
 * The results page's index (spec §13 G10d): every PR's results and the
 * main-branch trend, as one static page. Everything on it that came from a PR
 * (titles, flow names, problems) is written as text, and the page's
 * Content-Security-Policy allows no scripts.
 */

import {
  MIN_HISTORY_PRS,
  type MergedResult,
  type ReleaseCheck,
  type TimingEntry,
} from './history.js';
import { attr, page, text } from './html.js';

/** One measure run on the page: what `entries.json` keeps of it. */
export interface PageEntry {
  /** The measure run's id: its page is `runs/<run>/`. */
  readonly run: number;
  readonly pr: number;
  readonly title: string;
  readonly sha: string;
  /** When it was added (ISO). */
  readonly date: string;
  readonly outcome: 'pass' | 'regression' | 'inconclusive' | 'not-run';
  readonly regressions: number;
  readonly warnings: number;
  /** The first problems, most serious first, as plain lines. */
  readonly problems: readonly string[];
  /** Its timing results, for the trend: kept for each PR's newest measured run only. */
  readonly timing?: readonly TimingEntry[];
}

export interface ResultsPageInput {
  /** `owner/name`. */
  readonly repo: string;
  /** e.g. `https://github.com`. */
  readonly serverUrl: string;
  readonly entries: readonly PageEntry[];
  /** Merged PRs' timing results, newest merged first. */
  readonly merged: readonly MergedResult[];
  readonly release?: ReleaseCheck;
}

/** One flow and metric's changes added up, PR by PR, oldest first. */
export interface TrendSeries {
  readonly flow: string;
  readonly metric: string;
  readonly scale: 'log' | 'diff';
  /** The newest result's floor: a smaller sum is never called creep (H3). */
  readonly floor: number;
  readonly points: readonly {
    readonly pr: number;
    readonly shift: number;
    readonly sum: number;
    readonly low: number;
    readonly high: number;
  }[];
}

const Z = 1.96;

/** The trend's series, for each flow and metric that 3 or more merged PRs measured. */
export function trendSeries(merged: readonly MergedResult[]): TrendSeries[] {
  const series = new Map<string, { series: TrendSeries; variance: number }>();
  for (const { pr, timing } of [...merged].reverse()) {
    for (const e of timing) {
      if (![e.s, e.lo, e.hi].every(Number.isFinite) || e.hi < e.lo) continue;
      const key = `${e.f}\u0000${e.m}`;
      const sofar = series.get(key);
      const points = sofar?.series.points ?? [];
      const variance = (sofar?.variance ?? 0) + ((e.hi - e.lo) / (2 * Z)) ** 2;
      const sum = (points.at(-1)?.sum ?? 0) + e.s;
      const half = Z * Math.sqrt(variance);
      series.set(key, {
        variance,
        series: {
          flow: e.f,
          metric: e.m,
          scale: e.m === 'CLS' ? 'diff' : 'log',
          floor: e.fl ?? sofar?.series.floor ?? 0,
          points: [...points, { pr, shift: e.s, sum, low: sum - half, high: sum + half }],
        },
      });
    }
  }
  return [...series.values()]
    .map((s) => s.series)
    .filter((s) => s.points.length >= MIN_HISTORY_PRS)
    .sort((a, b) => Number(crept(b)) - Number(crept(a)) || a.flow.localeCompare(b.flow));
}

/** Creep as the comment calls it (H3): the interval is above zero, and the sum reaches the floor. */
function crept(series: TrendSeries): boolean {
  const last = series.points.at(-1);
  return last !== undefined && last.low > 0 && last.sum >= series.floor;
}

export function resultsPage(input: ResultsPageInput): string {
  const repoUrl = `${input.serverUrl}/${input.repo}`;
  const trend = trendSeries(input.merged);
  // A metric that never moved (most often CLS) is only in the table.
  const moved = trend.filter((s) => s.points.some((p) => p.shift !== 0));
  const body = `<h1>pairrun results</h1>
<p class="legend"><a href="${attr(repoUrl)}">${text(input.repo)}</a> · each pull request against the commit it branched from</p>
<h2>Pull requests</h2>
${pullRequests(input.entries, repoUrl)}
<h2>Main branch</h2>
${releaseLine(input.release)}
${
  trend.length === 0
    ? `<p>The trend starts once ${String(MIN_HISTORY_PRS)} merged pull requests have measured the same flow.</p>`
    : `<p class="legend">Each merged pull request's change, added up. The band is the 95% interval. 📈 (first) marks a flow that probably got slower, even if no single pull request was big enough to block: the band ends above zero and the sum is big enough to matter. It's an estimate, and with many charts one can be marked by chance.</p>
<div class="charts">${moved.map(trendChart).join('')}</div>
${trendTable(trend)}`
}`;
  return page(`pairrun results · ${input.repo}`, body, STYLE);
}

const OUTCOMES: Readonly<Record<PageEntry['outcome'], string>> = {
  regression: '⛔ Regression',
  pass: '✅ Pass',
  inconclusive: '❔ Inconclusive',
  'not-run': '➖ Not measured',
};

function verdict(entry: PageEntry): string {
  return entry.outcome !== 'regression' && entry.warnings > 0
    ? `⚠️ ${String(entry.warnings)} warning${entry.warnings === 1 ? '' : 's'}`
    : OUTCOMES[entry.outcome];
}

function pullRequests(entries: readonly PageEntry[], repoUrl: string): string {
  if (entries.length === 0) return '<p>No results yet.</p>';
  const byPr = new Map<number, PageEntry[]>();
  for (const entry of [...entries].sort((a, b) => b.date.localeCompare(a.date))) {
    byPr.set(entry.pr, [...(byPr.get(entry.pr) ?? []), entry]);
  }
  const rows = [...byPr].map(([pr, [latest, ...older]]) => {
    if (latest === undefined) return '';
    const problems = latest.problems.map((p) => `<li>${text(p)}</li>`).join('');
    const folded =
      older.length === 0
        ? ''
        : `<details><summary>${String(older.length)} earlier</summary><ul>${older
            .map(
              (e) =>
                `<li>${runLink(e, `${day(e.date)}, ${e.sha.slice(0, 7)}`)}: ${verdict(e)}</li>`,
            )
            .join('')}</ul></details>`;
    return `<tr><td><a href="${attr(repoUrl)}/pull/${String(pr)}">#${String(pr)}</a> ${text(latest.title)}</td>
<td class="verdict">${verdict(latest)}</td>
<td>${problems === '' ? '' : `<ul>${problems}</ul>`}${folded}</td>
<td class="verdict">${runLink(latest, day(latest.date))}<br><code>${text(latest.sha.slice(0, 7))}</code></td></tr>`;
  });
  return `<div class="wide"><table><thead><tr><th>Pull request</th><th>Result</th><th>What it found</th><th>Report</th></tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div>`;
}

function runLink(entry: PageEntry, words: string): string {
  return `<a href="runs/${String(entry.run)}/">${text(words)}</a>`;
}

function releaseLine(release: ReleaseCheck | undefined): string {
  if (release === undefined) return '';
  const result =
    release.regressions > 0
      ? `⛔ ${String(release.regressions)} slower`
      : release.warnings > 0
        ? `⚠️ ${String(release.warnings)} to look at`
        : release.outcome === 'pass'
          ? '✅ no slowdown'
          : '❔ no clear answer';
  return `<p>Last release check (${text(day(release.date))}): <code>${text(release.head)}</code> against <code>${text(release.base)}</code>, <a href="${attr(release.url)}">${result}</a>.</p>`;
}

function trendTable(trend: readonly TrendSeries[]): string {
  const rows = trend.flatMap((s) =>
    s.points.map(
      (p) =>
        `<tr><td>${text(s.flow)}</td><td>${text(s.metric)}</td><td>#${String(p.pr)}</td><td>${change(p.shift, s.scale)}</td><td>${change(p.sum, s.scale)}</td><td>${change(p.low, s.scale)} … ${change(p.high, s.scale)}</td></tr>`,
    ),
  );
  return `<details><summary>The same as a table</summary><div class="wide"><table><thead><tr><th>Flow</th><th>Metric</th><th>Merged PR</th><th>Its change</th><th>Added up</th><th>95% interval</th></tr></thead><tbody>${rows.join('\n')}</tbody></table></div></details>`;
}

/** One series: the running sum as a line, its interval as a band, a zero line, the last value. */
function trendChart(series: TrendSeries): string {
  const { points, scale } = series;
  const width = 320;
  const height = 160;
  const pad = { left: 48, right: 12, top: 26, bottom: 20 };
  const low = Math.min(0, ...points.map((p) => p.low));
  const high = Math.max(0, ...points.map((p) => p.high));
  const span = high - low || 1;
  const x = (i: number): number =>
    pad.left + (i / Math.max(1, points.length - 1)) * (width - pad.left - pad.right);
  const y = (v: number): number =>
    pad.top + (1 - (v - low) / span) * (height - pad.top - pad.bottom);
  const at = (i: number, v: number): string => `${x(i).toFixed(1)},${y(v).toFixed(1)}`;
  const band = [
    ...points.map((p, i) => at(i, p.high)),
    ...points.map((p, i) => at(i, p.low)).reverse(),
  ].join(' ');
  const line = points.map((p, i) => at(i, p.sum)).join(' ');
  const dots = points
    .map(
      (p, i) =>
        `<circle cx="${x(i).toFixed(1)}" cy="${y(p.sum).toFixed(1)}" r="4" class="dot"/><circle cx="${x(i).toFixed(1)}" cy="${y(p.sum).toFixed(1)}" r="12" fill="transparent"><title>#${String(p.pr)}: ${change(p.shift, scale)}, ${change(p.sum, scale)} added up</title></circle>`,
    )
    .join('');
  const last = points.at(-1);
  const name = `${series.flow} · ${series.metric}`;
  const total = last === undefined ? '' : change(last.sum, scale);
  const label = (v: number, anchor: number): string =>
    `<text x="${String(pad.left - 6)}" y="${(y(v) + anchor).toFixed(1)}" text-anchor="end">${change(v, scale)}</text>`;
  // The top and bottom labels give way to zero's when they'd overlap it.
  const ends = [high, low].filter((v) => Math.abs(y(v) - y(0)) >= 12).map((v) => label(v, 3));
  return `<figure><figcaption>${crept(series) ? '📈 ' : ''}<strong>${text(name)}</strong> ${total} over ${String(points.length)} PRs</figcaption>
<svg viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${attr(`${name}: ${total} over ${String(points.length)} merged pull requests`)}">
<polygon points="${band}" class="band"/>
<line x1="${String(pad.left)}" y1="${y(0).toFixed(1)}" x2="${String(width - pad.right)}" y2="${y(0).toFixed(1)}" class="zero"/>
${label(0, 3)}${ends.join('')}
<polyline points="${line}" class="line"/>${dots}
<text x="${String(pad.left)}" y="${String(height - 4)}">#${String(points[0]?.pr ?? '')}</text>
<text x="${String(width - pad.right)}" y="${String(height - 4)}" text-anchor="end">#${String(last?.pr ?? '')}</text>
</svg></figure>`;
}

function change(x: number, scale: 'log' | 'diff'): string {
  const value = scale === 'diff' ? x : (Math.exp(x) - 1) * 100;
  const digits = Math.abs(value).toFixed(scale === 'diff' ? 3 : 1);
  const sign = Number(digits) === 0 ? '' : value > 0 ? '+' : '−';
  return `${sign}${digits}${scale === 'diff' ? '' : '%'}`;
}

function day(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      });
}

const STYLE = `
a { color: var(--link); }
.wide { overflow-x: auto; }
td { vertical-align: top; } td ul { margin: 0; padding-left: 18px; }
.verdict { white-space: nowrap; }
svg { border: 0; }
.band { fill: var(--accent); opacity: .16; }
.line { fill: none; stroke: var(--accent); stroke-width: 2; stroke-linejoin: round; }
.dot { fill: var(--accent); stroke: var(--bg); stroke-width: 2; }
.zero { stroke: var(--muted); stroke-width: 1; }
figcaption strong { color: var(--fg); }
`;
