/**
 * Each problem a comparison found, as one plain line, most serious first:
 * the terminal's last lines (`summaryLine`) and the line notes on GitHub
 * (G12) both read them.
 */

import {
  systemName,
  type Cause,
  type ComparisonAnalysis,
  type Finding,
  type TimingResult,
} from '@pairrun/analysis';
import { logShiftToPercent } from '@pairrun/stats';

export interface Problem {
  /** `regression` blocks (⛔); `warning` doesn't (⚠️). */
  readonly verdict: 'regression' | 'warning';
  /** One line without the icon, e.g. `LCP regression in "home page": +302 ms (+1,078%)`. */
  readonly text: string;
  /** The changed line it most likely came from (F2, F6), when known. */
  readonly cause?: Cause;
  /**
   * What it is, the same from one push to the next (spec §13 G7a): `timing|<flow>|<metric>`,
   * `finding|<type>|<flow>|<step>|<errorKind>|<system>|<subject>`, `failed|<flow>`,
   * `memory|<flow>`, `load-latency`, `load-errors`, or `app` for the PR's app failing (never dismissed).
   */
  readonly key: string;
  /** The word a dismissal can name: `lcp`, `n-plus-one`, `flow-failed`, `memory`… (G7a). */
  readonly kind: string;
}

/**
 * Regressions first (timing, then findings), then warnings (timing, findings,
 * flows that failed in the PR, memory). The PR's app failing is one regression.
 */
export function problems(analysis: ComparisonAnalysis): Problem[] {
  if (analysis.appFailure !== undefined) {
    return [
      {
        verdict: 'regression',
        key: 'app',
        kind: 'app',
        text: `The PR's app failed (${analysis.appFailure.stage}): ${analysis.appFailure.message}`,
      },
    ];
  }
  // Only LCP and CLS block (⛔); FCP and TTFB getting worse is a warning (⚠️)
  // and doesn't change the outcome or the exit code.
  const worse = (blocking: boolean): Problem[] =>
    analysis.results.flatMap((r) => {
      // Blocking metrics that got worse are regressions; the others are warnings (E4).
      const verdict = blocking ? 'regression' : 'warning';
      if (r.kind !== 'timing' || r.verdict !== verdict || r.blocking !== blocking) return [];
      const name = blocking ? `${r.metric} regression` : `${r.metric} got slower`;
      const cause = r.cause === undefined ? {} : { cause: r.cause };
      const id = { key: `timing|${r.flow}|${r.metric}`, kind: metricKind(r.metric) };
      if (r.scale === 'diff') {
        return [
          { verdict, text: `${name} in "${r.flow}": +${r.shift.toFixed(3)}`, ...id, ...cause },
        ];
      }
      const ms = Math.round(r.base * (Math.exp(r.shift) - 1));
      const pct = Math.round(logShiftToPercent(r.shift)).toLocaleString('en-US');
      return [
        {
          verdict,
          text: `${name} in "${r.flow}": +${ms.toLocaleString('en-US')} ms (+${pct}%)`,
          ...id,
          ...cause,
        },
      ];
    });
  const found = (verdict: Problem['verdict']): Problem[] =>
    analysis.findings
      .filter((f) => f.verdict === verdict)
      .map((f) => ({
        verdict,
        text: findingText(f),
        key: findingKey(f),
        kind: f.type,
        ...(f.cause === undefined ? {} : { cause: f.cause }),
      }));
  const failedInPr: Problem[] = analysis.flowIssues.flatMap((issue) =>
    issue.kind === 'failed-in-pr'
      ? [
          {
            verdict: 'warning' as const,
            key: `failed|${issue.flow}`,
            kind: 'flow-failed',
            text: `"${issue.flow}" failed in the PR${issue.failure === undefined ? '' : `: ${shorten(issue.failure.message, 200)}`}`,
          },
        ]
      : [],
  );
  const memory: Problem[] = (
    [
      [analysis.memory, 'memory', 'Memory growth'],
      [analysis.serverMemory, 'server-memory', 'Server memory growth'],
    ] as const
  ).flatMap(([result, kind, words]) =>
    result?.verdict === 'warning'
      ? [
          {
            verdict: 'warning' as const,
            key: `${kind}|${result.flow}`,
            kind,
            text: `${words} in "${result.flow}": ${signedMb(result.pr)} per loop (base ${signedMb(result.base)})`,
            ...(result.cause === undefined ? {} : { cause: result.cause }),
          },
        ]
      : [],
  );
  // §13 D5: slower under load, and failing more under load; each dismissable on its own.
  const load: Problem[] = [];
  const l = analysis.load;
  if (l?.verdict === 'warning' && l.dismissed?.includes('load-latency') !== true) {
    const pct = Math.round(logShiftToPercent(l.shift)).toLocaleString('en-US');
    load.push({
      verdict: 'warning',
      key: 'load-latency',
      kind: 'load-latency',
      text: `Slower under load (${String(l.connections)} connections): p95 ${ms(l.base.p95)} → ${ms(l.pr.p95)} (+${pct}%)`,
      ...(l.cause === undefined ? {} : { cause: l.cause }),
    });
  }
  if (l?.failures === 'warning' && l.dismissed?.includes('load-errors') !== true) {
    load.push({
      verdict: 'warning',
      key: 'load-errors',
      kind: 'load-errors',
      text: `More failed requests under load: ${failedWords(l.pr.failed, l.pr.requests)} (base ${failedWords(l.base.failed, l.base.requests)})`,
      ...(l.cause === undefined ? {} : { cause: l.cause }),
    });
  }
  return [
    ...worse(true),
    ...found('regression'),
    ...worse(false),
    ...found('warning'),
    ...failedInPr,
    ...memory,
    ...load,
  ];
}

/** `12 ms`, `1.2 ms`. */
function ms(value: number): string {
  return `${value >= 10 ? Math.round(value).toLocaleString('en-US') : value.toFixed(1)} ms`;
}

/** `41 of 3,200 failed`. */
function failedWords(failed: number, requests: number): string {
  return `${failed.toLocaleString('en-US')} of ${requests.toLocaleString('en-US')} failed`;
}

/** A timing metric's kind in ids (G7a): lower case, words joined by `-` (`main-thread-cpu`). */
export function metricKind(metric: string): string {
  return metric
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** A finding's key (G7a): what it is, without its numbers, which change from run to run. */
export function findingKey(f: Finding): string {
  return ['finding', f.type, f.flow, f.step, f.errorKind ?? '', f.system ?? '', f.subject].join(
    '|',
  );
}

/** The icon the comment and the terminal show for a verdict. */
export function problemIcon(problem: Problem): string {
  return problem.verdict === 'regression' ? '⛔' : '⚠️';
}

/** One plain line for the terminal, e.g. `⛔ LCP regression in "home page": +302 ms (+1,078%)`. */
export function summaryLine(analysis: ComparisonAnalysis): string {
  if (analysis.notRun !== undefined) {
    const files = analysis.notRun.files;
    const shown =
      files.slice(0, 5).join(', ') +
      (files.length > 5 ? `, and ${String(files.length - 5)} more` : '');
    return analysis.notRun.reason === 'ignored'
      ? `➖ Skipped: this PR only changes files pairrun.yml's ignore lists (${shown}).`
      : `➖ Not covered: no flow loads the files this PR changed (${shown}). Nothing was measured; add a flow that visits the page that uses them.`;
  }
  const all = problems(analysis);
  const lines = all.map((p) => `${problemIcon(p)} ${p.text}`);
  if (analysis.appFailure !== undefined || all.some((p) => p.verdict === 'regression')) {
    return lines.join('\n');
  }
  if (analysis.mode === 'quick' && analysis.outcome === 'pass') {
    return [
      ...lines,
      `✅ Pass${lines.length > 0 ? ' (warnings only)' : ''}. Quick mode: counts only, timing not measured.`,
    ].join('\n');
  }
  if (analysis.outcome === 'inconclusive') {
    return [
      ...lines,
      analysis.results.length === 0
        ? '❔ Inconclusive: no flow could be compared on both sides.'
        : '❔ Inconclusive: not enough evidence either way (see the table above).',
    ].join('\n');
  }
  const catches = analysis.results.flatMap((r) =>
    r.kind === 'timing' && r.metric === 'LCP'
      ? [`LCP ${logShiftToPercent(shownDelta(r)).toFixed(1)}% in "${r.flow}"`]
      : [],
  );
  return [
    ...lines,
    `✅ Pass. Smallest change this run could catch: ${catches.join(', ') || 'see the table above'}.`,
  ].join('\n');
}

/**
 * The smallest change the verdict answers for: Δ, or on a ✅ or ❔ the wider margin a pass had
 * to stay below, when there is one (§13 E11l, E4b).
 */
export function shownDelta(result: TimingResult): number {
  const passing = result.verdict === 'pass' || result.verdict === 'inconclusive';
  if (!passing) return result.delta;
  if (result.smallUsed === true && result.smallDelta !== undefined) return result.smallDelta;
  return result.passDelta ?? result.delta;
}

/** `+1.0 MB`, `−0.2 MB`, `±0.0 MB`, as the comment writes them. */
function signedMb(mb: number): string {
  const rounded = Math.round(mb * 10) / 10;
  const sign = rounded === 0 ? '±' : rounded < 0 ? '−' : '+';
  return `${sign}${Math.abs(rounded).toFixed(1)} MB`;
}

/** `N+1 API calls in "browse · open shop": GET /api/ratings/:id (1× → 24×)`. */
function findingText(finding: Finding): string {
  const where = finding.step === '' ? finding.flow : `${finding.flow} · ${finding.step}`;
  const what = {
    'n-plus-one': 'N+1 API calls',
    'duplicate-request': 'Duplicate request',
    'new-request': 'New request',
    'more-requests': 'More requests',
    'removed-request': 'Removed request',
    'fewer-requests': 'Fewer requests',
    'transfer-size': 'Larger download',
    uncompressed: 'Response not compressed',
    'lost-caching': `Lost ${finding.header ?? 'caching'} header`,
    'new-domain': 'New third-party domain',
    'render-blocking': 'Large render-blocking file',
    'query-n-plus-one': 'N+1 queries',
    'more-queries': 'More queries',
    'server-n-plus-one': 'N+1 server calls',
    'more-server-calls': 'More server calls',
    'slow-query': 'Slower query',
    'new-error': {
      exception: 'New uncaught exception',
      rejection: 'New unhandled promise rejection',
      console: 'New console error',
      http: 'New failed response',
      'failed-request': 'New failed request',
    }[finding.errorKind ?? 'console'],
  }[finding.type];
  const change =
    finding.type === 'new-error' ||
    finding.type === 'new-domain' ||
    (finding.type === 'render-blocking' && finding.base === '—')
      ? ` (${finding.pr})`
      : finding.type === 'slow-query'
        ? ` (${finding.base} → ${finding.pr}${finding.plan === undefined ? '' : `; ${finding.plan.text}`})`
        : ` (${finding.base} → ${finding.pr})`;
  const subject =
    finding.type === 'transfer-size' ||
    finding.type === 'more-queries' ||
    finding.type === 'more-server-calls'
      ? ''
      : finding.type === 'query-n-plus-one' || finding.type === 'slow-query'
        ? `: ${shortenMiddle(finding.subject, 200)}`
        : `: ${shorten(finding.subject, 200)}`;
  const named = finding.system === undefined ? what : `${what} (${systemName(finding.system)})`;
  return `${named} in "${where}"${subject}${change}`;
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * A long query cut in the middle, keeping its last 40 characters: the end of a
 * long query's shape is its FROM and WHERE part, or the `#hash` that tells it
 * from other long queries. Cut at the end, two such queries would read the same.
 */
function shortenMiddle(text: string, max: number): string {
  const tail = 40;
  return text.length > max ? `${text.slice(0, max - tail - 3)} … ${text.slice(-tail)}` : text;
}
