/**
 * `pairrun-report.html` (spec J8): one self-contained file with the comment,
 * a chart of every timing run per flow and metric, and the screenshots. No
 * scripts and nothing loaded from elsewhere: a strict Content-Security-Policy
 * allows only inline styles and `data:` images.
 */

import { marked } from 'marked';

/** What the report needs of one run: the fields result.json saves for it. */
export interface HtmlRun {
  readonly flow: string;
  readonly side: 'base' | 'pr';
  readonly kind: string;
  readonly pair: number;
  readonly metrics?: Readonly<Partial<Record<HtmlMetric, number>>>;
}

export type HtmlMetric =
  'lcp' | 'fcp' | 'ttfb' | 'cls' | 'mainThreadCpu' | 'serverCpu' | 'requests';

export interface HtmlScreenshot {
  /** Shown under the picture, like "checkout › pay · PR". */
  readonly label: string;
  /** A `data:image/png;base64,…` URL. */
  readonly src: string;
}

export interface HtmlReportInput {
  readonly title: string;
  /** The comment, as Markdown. */
  readonly comment: string;
  readonly runs: readonly HtmlRun[];
  readonly screenshots: readonly HtmlScreenshot[];
}

const METRICS: readonly { key: HtmlMetric; name: string; unit: string }[] = [
  { key: 'lcp', name: 'LCP', unit: 'ms' },
  { key: 'fcp', name: 'FCP', unit: 'ms' },
  { key: 'ttfb', name: 'TTFB', unit: 'ms' },
  { key: 'cls', name: 'CLS', unit: '' },
  { key: 'mainThreadCpu', name: 'Main-thread CPU', unit: 'ms' },
  { key: 'serverCpu', name: 'Server CPU', unit: 'ms' },
];

const COLORS = { base: '#2a6fdb', pr: '#e0781f' } as const;

export function htmlReport(input: HtmlReportInput): string {
  const timing = input.runs.filter((run) => run.kind === 'timing' && run.metrics !== undefined);
  const flows = [...new Set(timing.map((run) => run.flow))];
  const charts = flows
    .map((flow) => {
      const runs = timing.filter((run) => run.flow === flow);
      const svgs = METRICS.map((metric) => chart(runs, metric)).filter((svg) => svg !== '');
      return svgs.length === 0
        ? ''
        : `<section><h2>${text(flow)}</h2><div class="charts">${svgs.join('')}</div></section>`;
    })
    .join('');
  const shots = input.screenshots
    .map(
      (shot) =>
        `<figure><img src="${attr(shot.src)}" alt="${attr(shot.label)}"><figcaption>${text(shot.label)}</figcaption></figure>`,
    )
    .join('');
  const comment = marked.parse(safeMarkdown(input.comment), { async: false });
  const body = `<article class="comment">${comment}</article>
${charts === '' ? '' : `<h1>Every run</h1><p class="legend"><span class="base">● base</span> <span class="pr">● PR</span> · one dot per timing run, lines join each pair</p>${charts}`}
${shots === '' ? '' : `<h1>Screenshots</h1><div class="shots">${shots}</div>`}`;
  return page(input.title, body);
}

/** A page of pairrun's: its style, and a policy that allows no scripts and nothing from elsewhere. */
export function page(title: string, body: string, style = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(title)}</title>
<style>${STYLE}${style}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

/** The plain tags the comment uses for its folds and line breaks, with no attributes. */
const ALLOWED_TAG = /^<\/?(details|summary|br|sub|sup|b|i|code)\s*\/?>/i;

/**
 * The comment, ready for marked: the hidden marker removed, and every `<` that
 * doesn't start one of the few plain tags the comment itself writes turned into
 * text. formatComment escapes flow names and messages already; this keeps a
 * slip there from becoming markup in a page someone opens.
 */
function safeMarkdown(markdown: string): string {
  const withoutMarker = markdown.replace(/<!--[\s\S]*?-->/g, '');
  let out = '';
  for (let i = 0; i < withoutMarker.length; i++) {
    const char = withoutMarker[i] ?? '';
    if (char === '<' && !ALLOWED_TAG.test(withoutMarker.slice(i, i + 16))) out += '&lt;';
    else out += char;
  }
  return out;
}

/** A dot chart of one metric: x is the pair, y the value; a line joins each pair's two runs. */
function chart(runs: readonly HtmlRun[], metric: (typeof METRICS)[number]): string {
  const points = runs.flatMap((run) => {
    const value = run.metrics?.[metric.key];
    return value === undefined ? [] : [{ side: run.side, pair: run.pair, value }];
  });
  if (points.length === 0) return '';
  const width = 320;
  const height = 160;
  const pad = { left: 44, right: 8, top: 22, bottom: 20 };
  const pairs = Math.max(...points.map((p) => p.pair)) + 1;
  const values = points.map((p) => p.value);
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (high === low) {
    high += Math.abs(high) * 0.05 + (metric.key === 'cls' ? 0.01 : 1);
    low -= Math.abs(low) * 0.05;
  }
  const x = (pair: number): number =>
    pad.left + ((pair + 0.5) / pairs) * (width - pad.left - pad.right);
  const y = (value: number): number =>
    pad.top + (1 - (value - low) / (high - low)) * (height - pad.top - pad.bottom);
  const lines: string[] = [];
  for (let pair = 0; pair < pairs; pair++) {
    const base = points.find((p) => p.pair === pair && p.side === 'base');
    const pr = points.find((p) => p.pair === pair && p.side === 'pr');
    if (base !== undefined && pr !== undefined) {
      lines.push(
        `<line x1="${n(x(pair))}" y1="${n(y(base.value))}" x2="${n(x(pair))}" y2="${n(y(pr.value))}" stroke="#bbb"/>`,
      );
    }
  }
  const dots = points.map(
    (p) =>
      `<circle cx="${n(x(p.pair))}" cy="${n(y(p.value))}" r="2.6" fill="${COLORS[p.side]}"><title>${p.side} · pair ${String(p.pair + 1)} · ${format(p.value, metric.unit)}</title></circle>`,
  );
  const axis = [high, (high + low) / 2, low].map(
    (value) =>
      `<text x="${String(pad.left - 4)}" y="${n(y(value) + 3)}" text-anchor="end">${text(format(value, metric.unit))}</text>`,
  );
  return `<svg viewBox="0 0 ${String(width)} ${String(height)}" role="img" aria-label="${attr(metric.name)}">
<text x="${String(pad.left)}" y="14" class="title">${text(metric.name)}</text>
<line x1="${String(pad.left)}" y1="${String(pad.top)}" x2="${String(pad.left)}" y2="${String(height - pad.bottom)}" stroke="#ddd"/>
${axis.join('')}${lines.join('')}${dots.join('')}
<text x="${String(width - pad.right)}" y="${String(height - 4)}" text-anchor="end">pairs 1–${String(pairs)}</text>
</svg>`;
}

function format(value: number, unit: string): string {
  if (unit === '') return value.toFixed(3);
  return `${value >= 100 ? Math.round(value).toString() : value.toFixed(1)} ${unit}`;
}

const n = (value: number): string => value.toFixed(1);

export function text(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function attr(value: string): string {
  return text(value).replace(/"/g, '&quot;');
}

const STYLE = `
:root { color-scheme: light dark; --fg: #1f2328; --muted: #656d76; --line: #d0d7de; --bg: #fff; --link: #0969da; --accent: #2a6fdb; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #8d96a0; --line: #30363d; --bg: #0d1117; --link: #4493f8; --accent: #4a8bf0; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 24px; }
h1 { font-size: 20px; margin: 40px 0 8px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
h2 { font-size: 16px; margin: 24px 0 8px; }
table { border-collapse: collapse; margin: 8px 0; }
th, td { border: 1px solid var(--line); padding: 4px 10px; text-align: left; }
code { font-size: 13px; }
details { margin: 8px 0; }
.legend { color: var(--muted); }
.legend .base { color: ${COLORS.base}; } .legend .pr { color: ${COLORS.pr}; }
.charts { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
svg { width: 100%; height: auto; border: 1px solid var(--line); border-radius: 6px; font-size: 10px; fill: var(--muted); }
svg .title { font-size: 12px; font-weight: 600; fill: var(--fg); }
.shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
figure { margin: 0; } img { width: 100%; border: 1px solid var(--line); border-radius: 6px; }
figcaption { color: var(--muted); font-size: 13px; }
`;
