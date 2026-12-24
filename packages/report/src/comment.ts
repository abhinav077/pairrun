/**
 * The comment (spec G2–G5), as Markdown. For now it's printed in the terminal;
 * later the Action posts the same text on the PR.
 */

import {
  CAUSE_LABELS,
  causePackageText,
  QUERY_COUNT_MIN,
  QUERY_COUNT_SHARE,
  SLOW_QUERY_MIN_EXTRA_MS,
  SLOW_QUERY_RATIO,
  SMALL_LCP_MS,
  systemName,
  type AppFailure,
  type Bisection,
  type Cause,
  type ComparisonAnalysis,
  type CountResult,
  type CrossProbeLink,
  type Finding,
  type FlowDiagnostics,
  type FlowIssue,
  type GrownGroup,
  type LoadResult,
  type MemoryResult,
  type MetricResult,
  type NotRun,
  type TimingResult,
  MAX_BISECT_COMMITS,
} from '@pairrun/analysis';
import { logShiftToPercent } from '@pairrun/stats';

import { bisectDetails, bisectLines } from './bisect.js';
import { problemId, type Dismissal } from './dismiss.js';
import { escape, escapeCode } from './escape.js';
import { historyLines, timingEntries, type HistorySignal } from './history.js';
import { findingKey, metricKind, problems, shownDelta } from './problems.js';
import { guessDetails, guessLines, missingLines, type GuessContext } from './setup.js';

export const COMMENT_MARKER = '<!-- pairrun -->';
/** At most this many rows in the visible table (G3). */
export const MAX_VISIBLE_ROWS = 10;
/** A flow's error is cut to this many characters in the table. */
const MAX_ERROR_CHARS = 160;
/** Of a long query's text, this many characters are kept from its end (see shortenMiddle). */
const QUERY_TAIL_CHARS = 40;

export interface CommentContext {
  readonly pairs: number;
  /** Where a run with checkpoints stopped, and why (E7b, G2b). Missing for a fixed count. */
  readonly stop?: RunStop;
  /** The pair count was fixed with `--pairs` (G2b: "25 pairs (fixed with --pairs)"). */
  readonly pairsFixed?: boolean;
  /** `--time-budget`, in minutes, when one was set (G2b names it when the run stopped for it). */
  readonly timeBudgetMinutes?: number;
  readonly browser: string;
  readonly durationMs: number;
  /** Where the raw samples were saved, if they were. */
  readonly rawPath?: string;
  /** What was compared: two URLs someone else started, or two commits pairrun built. */
  readonly compared: ComparedUrls | ComparedCommits;
  /** Other sites the pages asked for, answered with an empty 204 on both sides (C12). */
  readonly blockedHosts?: readonly string[];
  /**
   * §13 C7: other sites recorded in the warm-ups and replayed to both sides, per host. Missing
   * when they were blocked.
   */
  readonly replay?: {
    readonly hosts: readonly {
      readonly host: string;
      readonly recorded: number;
      readonly replayed: number;
      readonly missed: number;
    }[];
  };
  /**
   * G6c: the repo's calibration (`calibration:` next to `noise:`): its date, age in days, and
   * whether the flows or the app setup changed after it. Missing without one.
   */
  readonly calibration?: {
    readonly date: string;
    readonly ageDays: number;
    readonly setupChanged: boolean;
  };
  /** §13 E11: the machines the pairs were split over. Missing for one machine. */
  readonly machines?: {
    /** How many were asked for. */
    readonly of: number;
    /** The ones whose pairs are in the result. */
    readonly used: readonly {
      readonly machine: number;
      readonly pairs: number;
      readonly cpuModel: string;
      readonly durationMs?: number;
    }[];
  };
  /** B6f: which flows ran and why, when pairrun chose them from the PR's changes. */
  readonly selection?: CommentSelection;
  /** D6f: the spans each side's runs had. Missing when no side had a receiver. */
  readonly otel?: OtelContext;
  /** How many query shapes got a plan from both sides (spec §13 D3.4). */
  readonly queryPlans?: { readonly shapes: number };
  /** The setup pairrun worked out, when the repository has no pairrun.yml (spec §13 A7). */
  readonly guess?: GuessContext;
  /** How many commits the PR has along its own history, on a ⛔ (spec §13 F7a: offers to bisect). */
  readonly prCommits?: number;
  /** Which commit introduced each ⛔, when someone asked (spec §13 F7). */
  readonly bisection?: Bisection;
  /** Added by the report workflow (G1, G6, I3): how the result is used on the PR. */
  readonly github?: GithubContext;
  /** Problems dismissed with `/pairrun dismiss` (spec §13 G7b), already out of the analysis. */
  readonly dismissed?: readonly Dismissal[];
  /** Merged PRs' results added up, and the last release check (spec §13 H4). Report workflow only. */
  readonly history?: HistorySignal;
}

/** One side's spans over its measured runs (spec §13 D6f). */
export interface SideOtel {
  readonly spans: number;
  /** Databases seen in spans, sorted. */
  readonly systems: readonly string[];
  readonly calls: boolean;
  /** Whose spans were kept: the app's own, pairrun's preload, or some of each. */
  readonly from?: 'app' | 'pairrun' | 'both';
}

export interface OtelContext {
  readonly base: SideOtel;
  readonly pr: SideOtel;
}

/** Which flows ran (B6f). */
export interface CommentSelection {
  readonly reason: 'off' | 'no-coverage' | 'all-unknown' | 'selected' | 'not-covered' | 'ignored';
  /** The commit whose coverage was used. */
  readonly coverageFrom?: string;
  readonly ran: readonly string[];
  readonly notRun: readonly string[];
  /** The coverage used had server coverage (B6h). */
  readonly server?: true;
  /** For `all-unknown`: the first change pairrun couldn't vouch for, and how many there were. */
  readonly unknown?: {
    readonly path: string;
    readonly why:
      | 'not-in-coverage'
      | 'server-importer'
      | 'too-many-importers'
      | 'server-module-level'
      | 'server-build';
    /** For `server-importer`: the file that isn't browser code. */
    readonly via?: string;
    /** For the server reasons (B6h): the changed line. */
    readonly line?: number;
    readonly count: number;
  };
}

const UNKNOWN_WORDS: Record<NonNullable<CommentSelection['unknown']>['why'], string> = {
  'not-in-coverage': "isn't in the browser coverage (server code, styles, config or a new file)",
  'server-importer': 'is also imported by server code',
  'too-many-importers': "has importers pairrun couldn't follow",
  'server-module-level': 'runs when the module loads, or ran in no flow',
  'server-build': 'ran during the build',
};

/** The runner's StopInfo (E7b), as the comment needs it. */
export interface RunStop {
  readonly reason:
    | 'all-decided'
    | 'regression-found'
    | 'noise-too-high'
    | 'last-checkpoint'
    | 'time-cap'
    | 'nothing-to-decide';
  readonly checkedAt: readonly number[];
  readonly checkpoints: readonly number[];
  readonly undecided: readonly string[];
}

export interface GithubContext {
  /** pairrun.yml's `blocking` on the default branch (G6). */
  readonly blocking: boolean;
  /** The measure run's page: its summary and raw files. */
  readonly runUrl?: string;
  /** The measure run's runner minutes, and on a private repo their approximate cost (I3). */
  readonly minutes?: number;
  readonly costUsd?: number;
  /** The PR that adds pairrun (G15): measured with its own pairrun.yml, in quick mode. */
  readonly firstPr?: boolean;
  /** The PR that adds pairrun.yml, with pairrun's workflows already there (spec §13 G15b). */
  readonly addsConfig?: boolean;
  /**
   * Comment commands (spec §13 G8): the access they need, or `off`. When set (and not `off`),
   * problems get an id column and the comment says how to dismiss one.
   */
  readonly commands?: 'write' | 'maintain' | 'admin' | 'off';
  /** The weekly release check's tracking issue (spec §13 J3c): ids, but nothing to dismiss. */
  readonly trend?: boolean;
}

export interface ComparedUrls {
  readonly kind: 'urls';
  readonly baseUrl: string;
  readonly prUrl: string;
}

export interface ComparedCommits {
  readonly kind: 'commits';
  /** `ref` as given (e.g. `main`); `sha` is the commit compared, the merge base for base. */
  readonly base: { readonly ref: string; readonly sha: string };
  readonly pr: { readonly ref: string; readonly sha: string };
  readonly startMode: 'commands' | 'compose';
  readonly machine: {
    readonly cpuModel: string;
    readonly vcpus: number;
    readonly runner: 'local' | 'github-hosted' | 'self-hosted' | 'ci';
  };
  /** The median time to reset the database before a run (C5), if the app has one. */
  readonly medianResetMs?: number;
}

interface Row {
  readonly icon: string;
  readonly order: number;
  readonly cells: readonly string[];
  /** The problem's key (G7a), for a ⛔/⚠️ row that can be dismissed. */
  readonly key?: string;
  readonly kind?: string;
}

/** The hidden data line pairrun's comment ends with (spec §13 G7c), read by `pairrun dismissals`. */
export const DATA_MARKER = '<!-- pairrun:data ';

/** A problem's id in the table: `` `lcp-3fa2c1` ``, or empty for a row that has none. */
function idCell(row: Row): string {
  return row.key === undefined || row.kind === undefined
    ? ''
    : `\`${problemId({ key: row.key, kind: row.kind })}\``;
}

export function formatComment(analysis: ComparisonAnalysis, context: CommentContext): string {
  const visible: Row[] = [];
  const passed: Row[] = [];
  for (const result of analysis.results) {
    const row = visibleRow(result);
    if (row) visible.push(row);
    else passed.push(passedRow(result, analysis.findings));
  }
  for (const finding of analysis.findings) visible.push(findingRow(finding));
  // Memory growth (D4.1, D4.3) only warns: a warning is shown, anything else is folded away.
  for (const [memory, place] of memoryResults(analysis)) {
    const row = memoryRow(memory, place);
    if (memory.verdict === 'warning') visible.push(row);
    else passed.push(row);
  }
  for (const issue of analysis.flowIssues) {
    const row = flowIssueRow(issue);
    if (row) visible.push(row);
  }
  // The load run (§13 D5) only warns, like memory.
  if (analysis.load !== undefined) {
    const rows = loadRows(analysis.load);
    visible.push(...rows.visible);
    passed.push(...rows.passed);
  }
  visible.sort((a, b) => a.order - b.order);

  const dismissed = context.dismissed ?? [];
  const commands =
    context.github !== undefined &&
    context.github.firstPr !== true &&
    context.github.trend !== true &&
    context.github.commands !== undefined &&
    context.github.commands !== 'off'
      ? context.github.commands
      : undefined;
  const withIds = commands !== undefined || context.github?.trend === true;
  const lines: string[] = [COMMENT_MARKER, `## ${headline(analysis, dismissed.length)}`, ''];
  if (context.github?.firstPr === true) {
    lines.push(
      context.guess === undefined
        ? "**This PR sets pairrun up.** pairrun's workflows aren't on the default branch yet, so this run used the PR's own `pairrun.yml`, in quick mode, and posted this comment itself. From the next PR on, pairrun measures as usual."
        : "**This PR sets pairrun up.** pairrun's workflows aren't on the default branch yet, so this run posted this comment itself.",
      '',
    );
  }
  if (context.github?.addsConfig === true) {
    lines.push(
      "**This PR adds `pairrun.yml`.** This run used the PR's own copy and never blocks. Once it's merged, PRs are measured the way it says.",
      '',
    );
  }
  if (context.guess !== undefined) lines.push(...guessLines(context.guess), '');
  if (analysis.mode === 'quick' && analysis.appFailure === undefined) {
    const counted = hasQueries(analysis)
      ? 'Requests, errors and database queries'
      : 'Requests and errors';
    lines.push(
      `**Quick mode: counts only, timing not measured.** ${counted} were counted; page speed needs a full run.`,
      '',
    );
  }
  if (analysis.appFailure !== undefined) {
    lines.push(...appFailureLines(analysis.appFailure, context), '');
  }
  if (analysis.appFailure?.missing !== undefined) {
    lines.push(
      ...missingLines({
        missing: analysis.appFailure.missing,
        guessed: context.guess !== undefined,
      }),
      '',
    );
  }
  if (analysis.notRun !== undefined) lines.push(notRunLine(analysis.notRun), '');
  if (visible.length > 0) {
    lines.push(
      withIds
        ? '| | Flow · step | Metric | Base | PR | Change | Verdict | ID |'
        : '| | Flow · step | Metric | Base | PR | Change | Verdict |',
    );
    lines.push(withIds ? '|---|---|---|---|---|---|---|---|' : '|---|---|---|---|---|---|---|');
    for (const row of visible.slice(0, MAX_VISIBLE_ROWS)) {
      const cells = withIds ? [row.icon, ...row.cells, idCell(row)] : [row.icon, ...row.cells];
      lines.push(`| ${cells.join(' | ')} |`);
    }
    if (visible.length > MAX_VISIBLE_ROWS) {
      lines.push('', `…and ${String(visible.length - MAX_VISIBLE_ROWS)} more in the raw results.`);
    }
    lines.push('');
    if (commands !== undefined && visible.some((row) => row.key !== undefined)) {
      lines.push(
        `Not a real problem? Comment \`/pairrun dismiss <id> <why>\` (people with ${commands} access; \`/pairrun help\` lists the commands).`,
        '',
      );
    }
  }
  if (dismissed.length > 0) lines.push(...dismissedLines(dismissed), '');
  // Where each regression and warning came from (F2, F6), most serious first.
  const causes = causeLines(analysis);
  if (causes.length > 0) lines.push(...causes, '');
  // F7g: which commit it came with, or how to ask.
  if (context.bisection !== undefined) {
    const ids = new Set(dismissed.map((d) => d.id));
    for (const line of bisectLines(context.bisection, ids)) lines.push(line, '');
  } else if (
    commands !== undefined &&
    (context.prCommits ?? 0) > 1 &&
    (context.prCommits ?? 0) <= MAX_BISECT_COMMITS &&
    analysis.appFailure === undefined &&
    problems(analysis).some((p) => p.verdict === 'regression')
  ) {
    lines.push(
      `This PR has ${String(context.prCommits)} commits: comment \`/pairrun bisect\` to find the one that did it.`,
      '',
    );
  }
  // H4: a second signal from the merged PRs' results and the last release check.
  if (context.history !== undefined) lines.push(...historyLines(context.history, escape));
  const remarks = [
    ...lcpLines(analysis),
    ...leakLines(analysis),
    ...slowerLines(analysis),
    ...handlerLines(analysis),
    ...loadLines(analysis),
    ...analysis.links.map(linkLine),
    ...(nothingMeasured(analysis)
      ? ['❔ No flow could be compared on both sides, so nothing was measured.']
      : []),
    ...analysis.skipped.map((note) => `❔ Not measured: ${escape(note)}`),
    ...analysis.flowIssues.flatMap((issue) => {
      const line = notComparedLine(issue);
      return line === undefined ? [] : [line];
    }),
    ...analysis.notes.map((note) => `ℹ️ ${escape(note)}`),
    ...calibrationLines(analysis, context.calibration),
  ];
  for (const remark of remarks) lines.push(remark, '');

  if (passed.length > 0) {
    lines.push(
      `<details><summary>${String(passed.length)} passed · smallest change this run could catch</summary>`,
      '',
      '| | Flow · step | Metric | Change | Could catch |',
      '|---|---|---|---|---|',
      ...passed.map((row) => `| ${[row.icon, ...row.cells].join(' | ')} |`),
      ...notCoveredLines(analysis, true),
      '</details>',
      '',
    );
  } else if ((analysis.notCovered ?? []).length > 0) {
    lines.push(
      '<details><summary>Changed files no flow loaded</summary>',
      ...notCoveredLines(analysis, false),
      '</details>',
      '',
    );
  }
  const shots = screenshotLines(analysis);
  if (shots.length > 0) {
    lines.push(
      '<details><summary>Screenshots of the slower flows</summary>',
      '',
      'In the results folder, next to result.json:',
      '',
      ...shots,
      '</details>',
      '',
    );
  }

  if (context.guess !== undefined) lines.push(...guessDetails(context.guess), '');
  if (context.bisection !== undefined) {
    const details = bisectDetails(context.bisection);
    if (details.length > 0) lines.push(...details, '');
  }

  lines.push(
    '<details><summary>How this was measured</summary>',
    '',
    ...measuredLines(analysis, context),
    ...smallChangeLines(analysis),
    '</details>',
  );
  if (context.github !== undefined) lines.push('', dataLine(analysis, context));
  return `${lines.join('\n')}\n`;
}

/** "**Dismissed** (2):" and one line per problem, with who dismissed it and why (G7b). */
function dismissedLines(dismissed: readonly Dismissal[]): string[] {
  return [
    `**Dismissed** (${String(dismissed.length)}):`,
    '',
    ...dismissed.map((d) => {
      const icon = d.verdict === 'regression' ? '⛔' : '⚠️';
      const why = d.reason === undefined ? '' : `: ${escape(d.reason)}`;
      return `- ${icon} ${escape(d.text)} · \`${d.id}\` · dismissed by @${escapeLogin(d.by)}${why}`;
    }),
  ];
}

/** A GitHub login as given: letters, digits and `-` (bots add `[bot]`); anything else dropped. */
function escapeLogin(login: string): string {
  return login.replace(/[^A-Za-z0-9-[\]]/g, '');
}

/**
 * The hidden data line (G7c): the problems shown and those dismissed, as JSON that can't end
 * the HTML comment it sits in or read as Markdown (written as \u escapes inside its strings).
 */
function dataLine(analysis: ComparisonAnalysis, context: CommentContext): string {
  const shown = problems(analysis).filter((p) => p.key !== 'app');
  const data = {
    v: 1,
    ...(context.compared.kind === 'commits' ? { sha: context.compared.pr.sha } : {}),
    outcome: analysis.outcome,
    mode: analysis.mode,
    problems: shown.map((p) => ({ id: problemId(p), kind: p.kind, verdict: p.verdict })),
    dismissed: (context.dismissed ?? []).map((d) => ({
      id: d.id,
      kind: d.kind,
      verdict: d.verdict,
      by: d.by,
    })),
    // H1: each timing result's change and interval, read back as history by later PRs.
    timing: timingEntries(analysis),
  };
  return `${DATA_MARKER}${escapeJsonStrings(JSON.stringify(data))} -->`;
}

/**
 * Writes the characters that could end the HTML comment or read as Markdown, links or mentions
 * as `\\u` escapes, inside JSON strings only: numbers keep their minus sign, and JSON.parse
 * reads the escapes back.
 */
export function escapeJsonStrings(json: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const c = json.charAt(i);
    if (inString && c === '\\') {
      out += c + json.charAt(i + 1);
      i += 1;
    } else if (c === '"') {
      inString = !inString;
      out += c;
    } else if (inString && /[<>&\-[\]()@`*_!#|~]/.test(c)) {
      out += `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
    } else {
      out += c;
    }
  }
  return out;
}

/** At most this many cause lines; the rest are in the raw results. */
const MAX_CAUSES = 10;

/**
 * One line per regression or warning with a cause (F6), regressions first:
 * "📍 **browse · home** · Duplicate request `GET /api/cart` → `src/components/CartLink.tsx:12` *(likely)*, seen at line 41".
 */
function causeLines(analysis: ComparisonAnalysis): string[] {
  const entries: { order: number; where: string; what: string; cause: Cause }[] = [];
  // A slow server shows in several of a flow's times: they share one line when their cause is the same.
  const timed = new Map<string, { order: number; where: string; what: string; cause: Cause }>();
  for (const result of analysis.results) {
    if (result.kind !== 'timing' || result.cause === undefined) continue;
    const { cause } = result;
    const order = result.verdict === 'regression' ? 0 : 1;
    const key = [result.flow, cause.file, cause.line, cause.package?.name ?? ''].join('\u0000');
    const sofar = timed.get(key);
    if (sofar === undefined) {
      const what = `${result.metric} ${formatChange(result)}`;
      timed.set(key, { order, where: result.flow, what, cause });
    } else {
      sofar.order = Math.min(sofar.order, order);
      sofar.what += `, ${result.metric}`;
      // The most certain of them speaks for all.
      if (sofar.cause.label === 'likely' && cause.label !== 'likely') sofar.cause = cause;
    }
  }
  entries.push(...timed.values());
  for (const finding of analysis.findings) {
    if (finding.cause === undefined) continue;
    const [, label] = FINDING_WORDS[finding.type];
    const what =
      finding.errorKind === undefined ? withSystem(label, finding) : ERROR_WORDS[finding.errorKind];
    const subject =
      finding.type === 'transfer-size' ||
      finding.type === 'more-queries' ||
      finding.type === 'more-server-calls'
        ? ''
        : ` \`${escapeCode(shorten(finding.subject))}\``;
    entries.push({
      order: finding.verdict === 'regression' ? 0 : 1,
      where: finding.step === '' ? finding.flow : `${finding.flow} · ${finding.step}`,
      what: `${what}${subject}`,
      cause: finding.cause,
    });
  }
  for (const [memory, place] of memoryResults(analysis)) {
    if (memory.cause === undefined) continue;
    entries.push({ order: 1, where: memory.flow, what: MEMORY_WORDS[place], cause: memory.cause });
  }
  const load = analysis.load;
  if (load?.cause !== undefined && loadWarnings(load) > 0) {
    entries.push({ order: 1, where: 'API', what: 'Under load', cause: load.cause });
  }
  entries.sort((a, b) => a.order - b.order);
  const lines = entries.slice(0, MAX_CAUSES).map(({ where, what, cause }) => {
    const seen =
      cause.seen === undefined
        ? ''
        : `, ${cause.how === 'stack' ? 'seen at' : 'near'} line ${String(cause.seen.line)}`;
    const bump =
      cause.package === undefined ? '' : `: **${escape(causePackageText(cause.package))}**`;
    return `📍 **${escape(where)}** · ${what} → \`${escapeCode(cause.file)}:${String(cause.line)}\` *(${CAUSE_LABELS[cause.label]})*${bump}${seen}`;
  });
  if (entries.length > MAX_CAUSES) {
    lines.push(`…and ${String(entries.length - MAX_CAUSES)} more causes in the raw results.`);
  }
  return lines;
}

/** For each flow whose LCP got slower: the element and picture on each side (F9). */
function lcpLines(analysis: ComparisonAnalysis): string[] {
  const slower = new Set(
    analysis.results
      .filter(
        (r) =>
          r.kind === 'timing' &&
          r.metric === 'LCP' &&
          (r.verdict === 'regression' || r.verdict === 'warning'),
      )
      .map((r) => r.flow),
  );
  return (analysis.diagnostics ?? []).flatMap((flow: FlowDiagnostics) => {
    if (!slower.has(flow.flow)) return [];
    const { base, pr } = flow.lcp;
    if (pr === undefined) return [];
    const picture = (url: string | undefined): string =>
      url === undefined ? '' : ` · \`${escapeCode(shorten(URL.parse(url)?.pathname ?? url))}\``;
    const was =
      base === undefined
        ? ''
        : base.selector === pr.selector && base.url === pr.url
          ? ' (the same on base)'
          : ` (base: \`${escapeCode(base.selector)}\`${picture(base.url)})`;
    return [
      `🖼️ **${escape(flow.flow)}:** LCP element \`${escapeCode(pr.selector || '(none)')}\`${picture(pr.url)}${was}`,
    ];
  });
}

/** The "no flow loaded these files" note (spec 7): a note, not a verdict. */
function notCoveredLines(analysis: ComparisonAnalysis, inPassed: boolean): string[] {
  const files = analysis.notCovered ?? [];
  if (files.length === 0) return [];
  const shown = files.slice(0, 10).map((file) => `\`${escapeCode(file)}\``);
  const more = files.length > 10 ? `, and ${String(files.length - 10)} more` : '';
  return ['', `${inPassed ? 'Changed files ' : ''}no flow loaded: ${shown.join(', ')}${more}`];
}

/** Base and PR screenshots of each step of the flows that got slower (F9), as saved files. */
function screenshotLines(analysis: ComparisonAnalysis): string[] {
  const slower = new Set(
    analysis.results
      .filter((r) => r.kind === 'timing' && (r.verdict === 'regression' || r.verdict === 'warning'))
      .map((r) => r.flow),
  );
  return (analysis.diagnostics ?? []).flatMap((flow) => {
    if (!slower.has(flow.flow)) return [];
    return flow.screenshots.map((shot) => {
      const where = shot.step === '' ? flow.flow : `${flow.flow} · ${shot.step}`;
      // Saved in the results folder's diagnostics/, next to result.json.
      const file = (path: string | undefined): string =>
        path === undefined ? '—' : `\`${escapeCode(path.split(/[\\/]/).slice(-2).join('/'))}\``;
      return `- ${escape(where)}: base ${file(shot.base)}, PR ${file(shot.pr)}`;
    });
  });
}

/** Some flow's database queries were counted on both sides (D3). */
function hasQueries(analysis: ComparisonAnalysis): boolean {
  return analysis.results.some((r) => r.kind === 'count' && r.metric === 'Queries');
}

/**
 * The cross-probe sentence (F5):
 * "🔗 **browse · open shop:** LCP +310 ms; this step's database queries took 270 ms longer (41 more queries)."
 *
 * It says what is measured: how much longer the step's queries took in all.
 * That can include queries base already ran that got slower, so it doesn't
 * claim the extra queries alone took that long.
 */
function linkLine(link: CrossProbeLink): string {
  const where = link.step === '' ? link.flow : `${link.flow} · ${link.step}`;
  // A slower query (D3.3) adds time without adding queries.
  const queries =
    link.extraQueries === 0
      ? 'the same queries, slower'
      : `${link.extraQueries.toLocaleString('en-US')} more ${link.extraQueries === 1 ? 'query' : 'queries'}`;
  return `🔗 **${escape(where)}:** ${link.metric} ${signed(link.shiftMs)} ms; this step's database queries took ${Math.round(link.extraMs).toLocaleString('en-US')} ms longer (${queries}).`;
}

/** No result at all, and the run is inconclusive: every flow was skipped, broken or left out. */
function nothingMeasured(analysis: ComparisonAnalysis): boolean {
  return (
    analysis.appFailure === undefined &&
    analysis.results.length === 0 &&
    analysis.outcome === 'inconclusive'
  );
}

/** Shown files, at most 10. */
function fileList(files: readonly string[]): string {
  const shown = files.slice(0, 10).map((file) => `\`${escapeCode(file)}\``);
  const more = files.length > 10 ? `, and ${String(files.length - 10)} more` : '';
  return `${shown.join(', ')}${more}`;
}

/** The comparison had nothing to run (B6e). */
function notRunLine(notRun: NotRun): string {
  return notRun.reason === 'ignored'
    ? `➖ **Skipped:** this PR only changes files \`ignore\` lists in pairrun.yml (${fileList(notRun.files)}), so nothing was built or measured.`
    : `➖ **Not covered:** no flow loads the files this PR changed: ${fileList(notRun.files)}. pairrun didn't measure it; add a flow that visits the page that uses it.`;
}

function headline(analysis: ComparisonAnalysis, dismissed: number): string {
  if (analysis.notRun !== undefined) {
    return analysis.notRun.reason === 'ignored'
      ? 'pairrun · ➖ skipped: only ignored files changed'
      : 'pairrun · ➖ not covered';
  }
  if (analysis.appFailure !== undefined) {
    return `pairrun · ⛔ the PR's app ${stageWords(analysis.appFailure.stage)}`;
  }
  const count = (pred: (r: MetricResult) => boolean): number =>
    analysis.results.filter(pred).length;
  const issues = (verdict: FlowIssue['verdict']): number =>
    analysis.flowIssues.filter((i) => i.verdict === verdict).length;
  const findings = (verdict: Finding['verdict']): number =>
    analysis.findings.filter((f) => f.verdict === verdict).length;
  const regressions = count((r) => r.verdict === 'regression') + findings('regression');
  const memories = memoryResults(analysis).map(([memory]) => memory.verdict);
  const memoryCount = (verdict: MemoryResult['verdict']): number =>
    memories.filter((v) => v === verdict).length;
  const warnings =
    count((r) => r.verdict === 'warning') +
    issues('warning') +
    findings('warning') +
    memoryCount('warning') +
    (analysis.load === undefined ? 0 : loadWarnings(analysis.load));
  const unsure =
    count((r) => r.verdict === 'inconclusive') + analysis.skipped.length + issues('inconclusive');
  // A memory check that couldn't decide is in the folded list, but not counted: it never blocks.
  const passed =
    count((r) => r.verdict === 'pass' || r.verdict === 'improvement') +
    memoryCount('pass') +
    (analysis.load?.verdict === 'pass' ? 1 : 0);
  const parts = [analysis.mode === 'quick' ? 'pairrun (quick)' : 'pairrun'];
  if (regressions > 0) parts.push(`⛔ ${plural(regressions, 'regression')}`);
  if (warnings > 0) parts.push(`⚠️ ${plural(warnings, 'warning')}`);
  if (dismissed > 0) parts.push(`🔕 ${String(dismissed)} dismissed`);
  if (nothingMeasured(analysis)) {
    parts.push('❔ nothing measured');
    return parts.join(' · ');
  }
  if (unsure > 0) parts.push(`❔ ${String(unsure)} inconclusive`);
  parts.push(`✅ ${String(passed)} passed`);
  return parts.join(' · ');
}

/** "failed to build", "failed to start"… after "the PR's app". */
function stageWords(stage: AppFailure['stage']): string {
  switch (stage) {
    case 'build':
      return 'failed to build';
    case 'start':
      return 'failed to start';
    case 'seed':
      return 'failed to seed its database';
    case 'login':
      return "couldn't log in (auth.setup)";
    case 'run':
      return 'stopped working during the runs';
  }
}

function appFailureLines(failure: AppFailure, context: CommentContext): string[] {
  const base =
    context.compared.kind === 'commits'
      ? `Base (\`${escapeCode(context.compared.base.ref)}\`) did fine`
      : 'Base did fine';
  return [
    `**The PR's app ${stageWords(failure.stage)}**, so nothing was measured. ${base}, so it's the PR.`,
    '',
    `> ${escape(failure.message)}`,
    '',
    "The app's last log lines are in the run log. They never go into comments: they can hold secrets.",
  ];
}

/** A row for the visible table, or undefined if the result goes under "passed". */
function visibleRow(result: MetricResult): Row | undefined {
  if (result.kind === 'count') {
    if (result.verdict === 'pass') return undefined;
    return {
      icon: '⚠️',
      order: 1,
      cells: [
        escape(result.flow),
        result.metric,
        String(result.base ?? '—'),
        String(result.pr ?? '—'),
        `${signed((result.pr ?? 0) - (result.base ?? 0))} (every run)`,
        `${result.metric} changed`,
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
  const id =
    result.verdict === 'inconclusive'
      ? {}
      : { key: `timing|${result.flow}|${result.metric}`, kind: metricKind(result.metric) };
  return {
    icon: m.icon,
    order: m.order,
    ...id,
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

/** What each kind of finding is called in the Metric and Verdict columns. */
const FINDING_WORDS: Readonly<Record<Finding['type'], readonly [string, string]>> = {
  'n-plus-one': ['API calls', 'N+1 API calls'],
  'duplicate-request': ['Requests', 'Duplicate request'],
  'new-request': ['Requests', 'New request'],
  'more-requests': ['Requests', 'More requests'],
  'removed-request': ['Requests', 'Removed request'],
  'fewer-requests': ['Requests', 'Fewer requests'],
  'transfer-size': ['Transfer size', 'Larger download'],
  uncompressed: ['Compression', 'Not compressed'],
  'lost-caching': ['Caching', 'Lost caching header'],
  'new-domain': ['Third parties', 'New third-party domain'],
  'render-blocking': ['First paint', 'Large render-blocking file'],
  'new-error': ['Errors', 'New error'],
  'query-n-plus-one': ['Database', 'N+1 queries'],
  'more-queries': ['Database', 'More queries'],
  'server-n-plus-one': ['Server calls', 'N+1 server calls'],
  'more-server-calls': ['Server calls', 'More server calls'],
  'slow-query': ['Database', 'Slower query'],
};

/** A slower query's plan change (D3.4): " · full scan on `reviews` (was index `…`)". */
function planPart(finding: Finding): string {
  if (finding.plan === undefined) return '';
  // The text marks names with backticks: those parts become code, the rest plain text.
  const parts = finding.plan.text
    .split('`')
    .map((part, i) => (i % 2 === 1 ? `\`${escapeCode(part)}\`` : escape(part)));
  return ` · ${parts.join('')}`;
}

/** `40×`, `1.6×`: how many times slower per execution (D3.3). */
export function slowerText(slower: number): string {
  return `${String(slower >= 10 ? Math.round(slower) : Math.round(slower * 10) / 10)}×`;
}

/** `N+1 queries (MySQL)` for a finding from another database's spans (D3.5). */
function withSystem(label: string, finding: Finding): string {
  return finding.system === undefined ? label : `${label} (${systemName(finding.system)})`;
}

const ERROR_WORDS = {
  exception: 'New uncaught exception',
  rejection: 'New unhandled promise rejection',
  console: 'New console error',
  http: 'New failed response',
  'failed-request': 'New failed request',
} as const;

/** A network, error (D2) or database (D3) finding: ⛔ if it blocks, ⚠️ if it warns, ℹ️ if it's only worth knowing. */
function findingRow(finding: Finding): Row {
  const [metric, label] = FINDING_WORDS[finding.type];
  const meta = {
    regression: { icon: '⛔', order: 0 },
    warning: { icon: '⚠️', order: 1 },
    info: { icon: 'ℹ️', order: 3 },
  }[finding.verdict];
  // A database finding also says which request its queries ran during, when that's known (F1).
  const during = finding.route === undefined ? '' : ` · during \`${escapeCode(finding.route)}\``;
  const subject =
    finding.type === 'transfer-size'
      ? '—'
      : finding.type === 'more-queries'
        ? `+${plural(finding.extraQueries ?? 0, 'query', 'queries')}${during}`
        : finding.type === 'more-server-calls'
          ? `+${plural(finding.extraQueries ?? 0, 'call')}${during}`
          : finding.type === 'query-n-plus-one' || finding.type === 'slow-query'
            ? `\`${escapeCode(shortenMiddle(finding.subject)) || '(empty statement)'}\`${during}${planPart(finding)}`
            : `\`${escapeCode(shorten(finding.subject))}\`${during}`;
  return {
    icon: meta.icon,
    order: meta.order,
    ...(finding.verdict === 'info' ? {} : { key: findingKey(finding), kind: finding.type }),
    cells: [
      escape(finding.step === '' ? finding.flow : `${finding.flow} · ${finding.step}`),
      metric,
      escape(finding.base),
      escape(
        finding.slower === undefined ? finding.pr : `${finding.pr} (${slowerText(finding.slower)})`,
      ),
      subject,
      finding.errorKind === undefined ? withSystem(label, finding) : ERROR_WORDS[finding.errorKind],
    ],
  };
}

/**
 * A flow that failed in the PR (⚠️) or is flaky (❔) gets a table row, with the
 * error (spec B). Flows that aren't compared get a line under the table instead.
 */
function flowIssueRow(issue: FlowIssue): Row | undefined {
  const error =
    issue.failure === undefined ? '—' : `\`${escapeCode(shorten(issue.failure.message))}\``;
  const screenshot =
    issue.failure?.screenshot === undefined
      ? ''
      : `<br>screenshot: \`${escapeCode(issue.failure.screenshot)}\``;
  if (issue.kind === 'failed-in-pr') {
    const how =
      issue.runs.pr === 0
        ? 'at the warm-up, twice'
        : `${String(issue.failures.pr)} of ${String(issue.runs.pr)} runs`;
    return {
      icon: '⚠️',
      order: 1,
      key: `failed|${issue.flow}`,
      kind: 'flow-failed',
      cells: [
        escape(issue.flow),
        'Flow',
        'passes',
        `fails: ${error}`,
        `${how}${screenshot}`,
        'Failed in the PR',
      ],
    };
  }
  if (issue.kind === 'flaky') {
    const side = (s: 'base' | 'pr'): string =>
      `${String(issue.failures[s])} of ${String(issue.runs[s])} runs failed`;
    return {
      icon: '❔',
      order: 2,
      cells: [
        escape(issue.flow),
        'Flow',
        side('base'),
        side('pr'),
        `${error}${screenshot}`,
        'Flaky flow',
      ],
    };
  }
  return undefined;
}

/** The line for a flow that isn't compared: new UI, or broken on both sides. */
function notComparedLine(issue: FlowIssue): string | undefined {
  const error =
    issue.failure === undefined ? '' : ` Error: \`${escapeCode(shorten(issue.failure.message))}\``;
  if (issue.kind === 'new-ui') {
    return `⏭️ New UI: "${escape(issue.flow)}" doesn't run on base, so it wasn't compared.${error}`;
  }
  if (issue.kind === 'broken') {
    return `⏭️ Skipped: "${escape(issue.flow)}" fails on both sides (flow broken).${error}`;
  }
  return undefined;
}

type MemoryPlaceName = 'browser' | 'server';

const MEMORY_WORDS: Record<MemoryPlaceName, string> = {
  browser: 'Memory growth',
  server: 'Server memory growth',
};

/** The browser's memory result (D4.1) and the server's (D4.3), those that ran. */
function memoryResults(analysis: ComparisonAnalysis): [MemoryResult, MemoryPlaceName][] {
  const results: [MemoryResult, MemoryPlaceName][] = [];
  if (analysis.memory !== undefined) results.push([analysis.memory, 'browser']);
  if (analysis.serverMemory !== undefined) results.push([analysis.serverMemory, 'server']);
  return results;
}

/** Under each memory warning, what stayed and where it was made (F4, D4.2): at most 3 lines. */
function leakLines(analysis: ComparisonAnalysis): string[] {
  return memoryResults(analysis).flatMap(([memory, place]) => {
    if (memory.verdict !== 'warning' || memory.leak === undefined) return [];
    const where = `🧠 **${escape(memory.flow)}** · ${MEMORY_WORDS[place]}:`;
    const lines = [
      ...memory.leak.sites.map(
        (site) =>
          `${where} allocated at ${functionWords(site)}, ${sizeWords(site.pr - site.base, true)} kept`,
      ),
      ...memory.leak.kept.map((group) => `${where} ${keptWords(group)}`),
    ].slice(0, MAX_LEAK_LINES);
    return [...lines, ...memory.leak.notes.map((note) => `ℹ️ ${escape(note)}`)];
  });
}

/**
 * The load run's rows (§13 D5): "Under load" with its p95s, ⚠️ in the table or a folded ✅/❔
 * row; a failures row only when it warns. A dismissed warning is folded like a pass.
 */
function loadRows(load: LoadResult): { visible: Row[]; passed: Row[] } {
  const where = `API · ${plural(load.endpoints, 'endpoint')}`;
  const metric = `Under load (${String(load.connections)} connections)`;
  const pct = (shift: number): string => {
    const value = Math.round(logShiftToPercent(shift));
    return `${value >= 0 ? '+' : '−'}${Math.abs(value).toLocaleString('en-US')}%`;
  };
  const change = `${pct(load.shift)} (${pct(load.interval.low)} … ${pct(load.interval.high)})`;
  const visible: Row[] = [];
  const passed: Row[] = [];
  const dismissed = load.dismissed ?? [];
  if (load.verdict === 'warning' && !dismissed.includes('load-latency')) {
    visible.push({
      icon: '⚠️',
      order: 1,
      key: 'load-latency',
      kind: 'load-latency',
      cells: [
        where,
        `${metric} p95`,
        msWords(load.base.p95),
        msWords(load.pr.p95),
        change,
        'Slower under load (warns only)',
      ],
    });
  } else {
    passed.push({
      icon: load.verdict === 'inconclusive' ? '❔' : '✅',
      order: 0,
      cells: [
        where,
        `${metric} p95`,
        `${change}; base ${msWords(load.base.p95)}, PR ${msWords(load.pr.p95)}${load.verdict === 'inconclusive' ? ', unclear (warns only, so it never blocks)' : ''}`,
        `${pct(load.delta)} and 5 ms`,
      ],
    });
  }
  if (load.failures === 'warning' && !dismissed.includes('load-errors')) {
    const share = (failed: number, requests: number): string =>
      `${failed.toLocaleString('en-US')} of ${requests.toLocaleString('en-US')}`;
    visible.push({
      icon: '⚠️',
      order: 1,
      key: 'load-errors',
      kind: 'load-errors',
      cells: [
        where,
        `${metric} failed requests`,
        share(load.base.failed, load.base.requests),
        share(load.pr.failed, load.pr.requests),
        `${String(load.pr.failed - load.base.failed)} more`,
        'More failures under load (warns only)',
      ],
    });
  }
  return { visible, passed };
}

/** The load run's warnings still standing (§13 D5): latency and failures, minus dismissed ones. */
function loadWarnings(load: LoadResult): number {
  const dismissed = load.dismissed ?? [];
  return (
    (load.verdict === 'warning' && !dismissed.includes('load-latency') ? 1 : 0) +
    (load.failures === 'warning' && !dismissed.includes('load-errors') ? 1 : 0)
  );
}

/** Under a load warning, the endpoints that got slowest (§13 D5), at most 3. */
function loadLines(analysis: ComparisonAnalysis): string[] {
  const load = analysis.load;
  if (load === undefined || loadWarnings(load) === 0) return [];
  return load.slower.map(
    (e) =>
      `🏋️ **Under load:** \`${escapeCode(e.endpoint)}\` ${msWords(e.base)} → ${msWords(e.pr)} (×${(e.pr / Math.max(e.base, 0.01)).toFixed(1)})`,
  );
}

/** At most this many grown sites and kept groups are shown under a memory warning. */
const MAX_LEAK_LINES = 3;

/** "kept 2,400 × `Object` (+0.9 MB), held by `Window` → … → `onResize` (ProductGallery.tsx:36)". */
function keptWords(group: GrownGroup): string {
  const count = (group.pr.count - group.base.count).toLocaleString('en-US');
  const kept = `kept ${count} × \`${escapeCode(group.name)}\` (${sizeWords(group.pr.bytes - group.base.bytes, true)})`;
  if (group.path === undefined || group.path.length === 0) return kept;
  const steps = group.path.map((step) => {
    if (step.kind === 'gap') return '…';
    const at =
      step.source === undefined
        ? ''
        : ` (${escape(baseName(step.source.file))}:${String(step.source.line)})`;
    return `\`${escapeCode(step.name)}\`${at}`;
  });
  return `${kept}, held by ${steps.join(' → ')}`;
}

/** Under each worse CPU result, the functions that got slower (F3): at most 3 lines. */
function slowerLines(analysis: ComparisonAnalysis): string[] {
  return analysis.results.flatMap((result) => {
    if (result.kind !== 'timing' || result.profile === undefined) return [];
    return result.profile.slower
      .slice(0, MAX_SLOWER_LINES)
      .map(
        (fn) =>
          `🐢 **${escape(result.flow)}** · ${result.metric}: slower: ${functionWords(fn)} ${msWords(fn.base)} → ${msWords(fn.pr)}`,
      );
  });
}

/** The request handlers that got slower (§13 D6g), each once per flow, however many metrics show it. */
function handlerLines(analysis: ComparisonAnalysis): string[] {
  const lines = analysis.results.flatMap((result) => {
    if (result.kind !== 'timing' || result.handlers === undefined) return [];
    return result.handlers.map(({ route, fn, file, line, base, pr }) => {
      const place =
        file === undefined || line === undefined
          ? ''
          : ` (${fn === undefined ? '' : `\`${escapeCode(fn)}\`, `}\`${escapeCode(file)}:${String(line)}\`)`;
      return `🐢 **${escape(result.flow)}** · slower on the server: \`${escapeCode(route)}\`${place} ${msWords(base)} → ${msWords(pr)}`;
    });
  });
  return [...new Set(lines)];
}

/** At most this many slower functions are shown under a CPU result. */
const MAX_SLOWER_LINES = 3;

/** "`sortProducts` (`src/lib/catalog.ts:12`)", or "an anonymous function (…)". */
function functionWords(ref: {
  readonly file: string;
  readonly line: number;
  readonly fn: string;
}): string {
  const name = ref.fn === '' ? 'an anonymous function' : `\`${escapeCode(ref.fn)}\``;
  return `${name} (\`${escapeCode(ref.file)}:${String(ref.line)}\`)`;
}

/** "3 ms", "84 ms", "1.2 s". */
function msWords(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${String(Math.round(ms))} ms`;
}

/** "2.4 MB", "0.9 MB" or "80 KB" (under 0.1 MB); with a sign when asked. */
function sizeWords(bytes: number, sign = false): string {
  const plus = sign && bytes >= 0 ? '+' : '';
  return Math.abs(bytes) >= 0.1 * 1024 * 1024
    ? `${plus}${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${plus}${String(Math.round(bytes / 1024))} KB`;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

/**
 * Memory growth (D4.1, D4.3): ⚠️ in the table when the PR grows more, otherwise a folded row,
 * ✅ or ❔. Its cells fit either table: the visible one has Base, PR, Change and Verdict, the
 * folded one only Change and Could catch, so a folded row says both sides in its Change.
 */
function memoryRow(memory: MemoryResult, place: MemoryPlaceName = 'browser'): Row {
  const metric = MEMORY_WORDS[place];
  const kind = place === 'browser' ? 'memory' : 'server-memory';
  const perLoop = (mb: number): string => `${signedMb(mb)} MB/loop`;
  const range = `${signed(memory.interval.low, 1)} … ${signed(memory.interval.high, 1)}`;
  const change = `${perLoop(memory.shift)} (${range})`;
  const couldCatch = `${memory.delta.toFixed(1)} MB/loop`;
  if (memory.verdict === 'warning') {
    return {
      icon: '⚠️',
      order: 1,
      key: `${kind}|${memory.flow}`,
      kind,
      cells: [
        escape(memory.flow),
        metric,
        perLoop(memory.base),
        perLoop(memory.pr),
        change,
        `${metric} (warns only)`,
      ],
    };
  }
  return {
    icon: memory.verdict === 'pass' ? '✅' : '❔',
    order: 0,
    cells: [
      escape(memory.flow),
      metric,
      `${change}; base ${perLoop(memory.base)}, PR ${perLoop(memory.pr)}${memory.verdict === 'inconclusive' ? ', unclear (warns only, so it never blocks)' : ''}`,
      couldCatch,
    ],
  };
}

/** `+1.0`, `−0.2`, `±0.0`: MB to one decimal. */
function signedMb(mb: number): string {
  return signed(mb, 1);
}

function passedRow(result: MetricResult, findings: readonly Finding[]): Row {
  if (result.kind === 'count') return countPassedRow(result, findings);
  return {
    icon: result.verdict === 'improvement' ? '🟢' : '✅',
    order: 0,
    cells: [escape(result.flow), result.metric, formatChange(result), formatDelta(result)],
  };
}

/**
 * The folded row for a flow's requests or database queries in all.
 *
 * The two differ in what a changed count means. A changed number of requests
 * always has a row in the table above (a finding, or the count's own warning).
 * A changed number of queries may have none: a database finding needs 5 more
 * queries or 20% more in one step, so 12 → 14 is simply below the limit, and
 * the row must not point at a table row that isn't there.
 */
function countPassedRow(result: CountResult, findings: readonly Finding[]): Row {
  const n = (value: number): string => value.toLocaleString('en-US');
  const span = ([min, max]: readonly [number, number]): string =>
    min === max ? n(min) : `${n(min)}–${n(max)}`;
  const explaining: readonly Finding['type'][] =
    result.metric === 'Queries'
      ? ['query-n-plus-one', 'more-queries']
      : result.metric === 'Server calls'
        ? ['server-n-plus-one', 'more-server-calls']
        : [];
  const explained =
    explaining.length === 0 ||
    findings.some((f) => f.flow === result.flow && explaining.includes(f.type));
  const change =
    result.base === undefined || result.pr === undefined
      ? `${span(result.baseRange)} → ${span(result.prRange)}, varies between runs`
      : result.base === result.pr
        ? `${n(result.pr)}, unchanged (every run)`
        : `${n(result.base)} → ${n(result.pr)}${
            explained
              ? ' (see the table above)'
              : result.pr > result.base
                ? ', below the limit'
                : ', fewer (every run)'
          }`;
  const couldCatch =
    result.metric === 'Queries'
      ? `+${String(QUERY_COUNT_MIN)} queries or +${String(Math.round(QUERY_COUNT_SHARE * 100))}% in a step, in every run`
      : result.metric === 'Server calls'
        ? `+${String(QUERY_COUNT_MIN)} calls or +${String(Math.round(QUERY_COUNT_SHARE * 100))}% in a step, in every run`
        : 'any change in every run';
  return {
    icon: '✅',
    order: 0,
    cells: [escape(result.flow), `${result.metric} in all`, change, couldCatch],
  };
}

/** The "How this was measured" lines: how the runs went, what was compared, where. */
function measuredLines(analysis: ComparisonAnalysis, context: CommentContext): string[] {
  const { compared } = context;
  const lines: string[] = [];
  const where =
    compared.kind !== 'commits'
      ? ''
      : context.machines === undefined
        ? ` on one machine (${machineWords(compared.machine)})`
        : ` on ${machinesWords(context.machines, compared.machine)}`;
  if (analysis.notRun !== undefined) {
    lines.push(
      analysis.notRun.reason === 'ignored'
        ? "Nothing was built or run: every changed file matches pairrun.yml's `ignore`."
        : `Nothing was built or run: the browser coverage${coverageFrom(context)} shows no flow loading any changed file, and no server code imports them.`,
    );
  } else if (nothingMeasured(analysis)) {
    lines.push(
      `Planned: ${String(context.pairs)} ${analysis.mode === 'quick' ? 'runs per side' : 'pairs'}, alternating (base, PR, PR, base…)${where}, but no flow could be compared on both sides. Browser: ${escape(context.browser)}.`,
    );
  } else if (analysis.appFailure === undefined) {
    const runs =
      analysis.mode === 'quick'
        ? `${plural(context.pairs, 'run')} per side`
        : `${String(context.pairs)} pairs${
            context.stop === undefined && context.pairsFixed === true
              ? ' (fixed with --pairs)'
              : context.machines !== undefined
                ? ''
                : stopWords(context.stop, context.durationMs, context.timeBudgetMinutes)
          }`;
    lines.push(
      `${runs}, alternating (base, PR, PR, base…)${where}, one warm-up per side thrown away, fresh browser context every run. Browser: ${escape(context.browser)}.`,
    );
  }
  if (analysis.notRun === undefined) lines.push(...selectionLines(context));
  if (compared.kind === 'urls') {
    lines.push(
      `Two URLs: base \`${escapeCode(compared.baseUrl)}\`, PR \`${escapeCode(compared.prUrl)}\`. They may not run on the same machine, so expect more noise than a full run.`,
    );
  } else {
    const start = compared.startMode === 'compose' ? 'Docker Compose' : 'plain commands';
    const reset =
      compared.medianResetMs === undefined
        ? ''
        : ` Before each run the database was reset from its seeded copy (median ${String(Math.round(compared.medianResetMs))} ms).`;
    const commits = `Base: \`${escapeCode(compared.base.ref)}\` at merge base \`${escapeCode(compared.base.sha.slice(0, 7))}\`; PR: \`${escapeCode(compared.pr.ref)}\` at \`${escapeCode(compared.pr.sha.slice(0, 7))}\`.`;
    lines.push(
      analysis.notRun === undefined
        ? `${commits} Started with ${start}; the side not being measured was paused.${reset}`
        : commits,
    );
  }
  const blocked = context.blockedHosts ?? [];
  const ran = analysis.appFailure === undefined && analysis.notRun === undefined;
  const spans = ran ? otelLine(context.otel) : undefined;
  if (spans !== undefined) lines.push(spans);
  const replayed = ran ? replayLine(context.replay) : undefined;
  if (replayed !== undefined) lines.push(replayed);
  if (blocked.length > 0 && ran) {
    const shown = blocked.slice(0, 5).map((host) => `\`${escapeCode(host)}\``);
    const more = blocked.length > 5 ? `, and ${String(blocked.length - 5)} more` : '';
    lines.push(
      `Third parties blocked on both sides: ${plural(blocked.length, 'domain')} (${shown.join(', ')}${more}).`,
    );
  }
  if (ran && !nothingMeasured(analysis)) {
    if (analysis.mode !== 'quick') {
      lines.push(
        'Paired Wilcoxon + Hodges-Lehmann with a bootstrap interval; Holm-corrected for LCP and CLS, Benjamini-Hochberg for the rest.',
      );
    }
    lines.push(
      'Requests and errors are exact counts per flow step (each step waits until the network is quiet). A finding is reported only if it shows in every PR run and in no base run; a new error, in at least half of the PR runs and no base run.',
    );
  }
  if (analysis.memory !== undefined) {
    lines.push(
      `Memory: "${escape(analysis.memory.flow)}" looped 6 times in one page (back to its start page through the app's own links), ${plural(analysis.memory.pairs, 'run')} per side; after each loop, garbage collection, then the JS heap. Growth per loop is the slope over loops 2–6; it warns when the PR grows more than base, significantly and by at least 0.5 MB per loop, and never blocks.`,
    );
  }
  if (analysis.serverMemory !== undefined) {
    const same = analysis.memory !== undefined;
    lines.push(
      same
        ? "Server memory: after each of those loops the app's Node processes also collected garbage and reported their heap, compared the same way."
        : `Server memory: "${escape(analysis.serverMemory.flow)}" looped 6 times (back to its start page through the app's own links), ${plural(analysis.serverMemory.pairs, 'run')} per side; after each loop the app's Node processes collected garbage and reported their heap. Growth per loop is the slope over loops 2–6; it warns when the PR grows more than base, significantly and by at least 0.5 MB per loop, and never blocks.`,
    );
  }
  if (analysis.load !== undefined) {
    const load = analysis.load;
    lines.push(
      `Under load: ${plural(load.endpoints, 'API endpoint')} (the calls both sides' pages made with fetch or XHR), sent by ${String(load.connections)} connections at once in ${String(load.seconds)}-second bursts, base and PR taking turns with the other paused, ${plural(load.pairs, 'pair')} after a warm-up burst each. The p95 latency is compared per pair; it warns when the PR is slower, significantly and by at least 20% and 5 ms, or fails more requests, and never blocks: on a shared machine, load numbers mostly measure the machine.`,
    );
  }
  const evidence = memoryResults(analysis).filter(([memory]) => memory.leak !== undefined);
  if (evidence.length > 0) {
    const snapshots = evidence.some(([, place]) => place === 'browser')
      ? "; in the browser, two heap snapshots (after loops 2 and 6) show what's holding the objects made in between"
      : '';
    lines.push(
      `Growth was suspected, so one more memory run per side (an evidence run, not used for the verdict) recorded where the memory that stayed was allocated (V8's sampling heap profiler, loops 2–6)${snapshots}. A site counts when the PR keeps at least 256 KB more; a kind of object, at least 4 more and 64 KB more.`,
    );
  }
  if (ran && analysis.mode !== 'quick' && (analysis.diagnostics ?? []).length > 0) {
    lines.push(
      "The diagnostic runs also recorded CPU profiles (a sample every 250 µs, browser and Node server). A function counts as slower when both PR runs spent more time in it than both base runs, by at least 5 ms and 20%; it explains a CPU result but never decides one. Those runs record coverage too, which keeps V8 from optimizing, so a function's times there are larger than in the timed runs: compare base's with the PR's.",
    );
  }
  if (hasQueries(analysis)) {
    lines.push(
      `Database queries are counted per flow step ${queriesFrom(ran ? context.otel : undefined)}; a query's shape is its text with the values stripped. The time after a count (\`24× · 14 ms\`) is how long those queries kept the page waiting: each query's own time plus the wait until the next one, up to 10 ms.`,
    );
    if (analysis.mode !== 'quick') {
      const plans = context.queryPlans?.shapes ?? 0;
      lines.push(
        `A query is slower when its time per execution is at least ${String(Math.round((SLOW_QUERY_RATIO - 1) * 100))}% longer over the pairs (the interval's lower end) and costs at least ${String(SLOW_QUERY_MIN_EXTRA_MS)} ms more per run; that warns, and blocks when Postgres's plan for it has a new full scan.${plans > 0 ? ` Query plans from Postgres's \`EXPLAIN\` (never run) for ${plural(plans, 'query shape')}; only table, index and scan names are kept.` : ''}`,
      );
    }
  }
  const github = context.github;
  if (github !== undefined) {
    lines.push(
      github.blocking
        ? 'Blocking: a regression (⛔) fails the `pairrun` check.'
        : "Warn-only: a regression (⛔) is reported but doesn't fail the `pairrun` check. Run-to-run noise on this repo isn't calibrated yet; pairrun's README says how.",
    );
  }
  const took = [`Took ${formatDuration(context.durationMs)}`];
  if (github?.minutes !== undefined) {
    const cost =
      github.costUsd === undefined ? '' : `, about $${github.costUsd.toFixed(2)} on a private repo`;
    took.push(`${plural(github.minutes, 'runner minute')}${cost}`);
  }
  if (context.rawPath !== undefined) took.push(`raw samples: \`${escapeCode(context.rawPath)}\``);
  if (github?.runUrl !== undefined) {
    took.push(`[summary and raw files](${github.runUrl})`, 'Re-run from the Actions tab');
  }
  lines.push(took.join(' · '));
  return lines;
}

/** " (from `a1b2c3d`)" when the context says which commit's coverage was used. */
function coverageFrom(context: CommentContext): string {
  const commit = context.selection?.coverageFrom;
  return commit === undefined ? '' : ` (from \`${escapeCode(commit.slice(0, 7))}\`)`;
}

/**
 * Which flows ran (B6f): "Ran 1 of 4 flows (login): …" when some were left out, or why every
 * flow ran when a change could reach any of them.
 */
function selectionLines(context: CommentContext): string[] {
  const selection = context.selection;
  if (selection === undefined) return [];
  if (selection.notRun.length > 0) {
    const total = selection.ran.length + selection.notRun.length;
    const names = selection.ran.map((name) => escape(name)).join(', ');
    return [
      `Ran ${String(selection.ran.length)} of ${plural(total, 'flow')} (${names}): the others (${selection.notRun.map((name) => escape(name)).join(', ')}) don't ${selection.server === true ? 'run' : 'load'} anything this PR changed (${selection.server === true ? 'browser and server coverage' : 'browser coverage'}${coverageFrom(context)}).`,
    ];
  }
  const unknown = selection.unknown;
  if (unknown !== undefined) {
    const via = unknown.via === undefined ? '' : ` (\`${escapeCode(unknown.via)}\`)`;
    const more = unknown.count > 1 ? ` (and ${String(unknown.count - 1)} more)` : '';
    return [
      `All flows ran: \`${escapeCode(unknown.line === undefined ? unknown.path : `${unknown.path}:${String(unknown.line)}`)}\` ${UNKNOWN_WORDS[unknown.why]}${via}${more}, so any flow could be affected.`,
    ];
  }
  if (selection.reason === 'no-coverage') {
    return [
      "All flows ran: there's no flow coverage for this merge base yet (the warm workflow on the default branch records it).",
    ];
  }
  return [];
}

/** "this machine, 8 vCPUs, AMD Ryzen 7 5800H". */
function machineWords(machine: ComparedCommits['machine']): string {
  const { runner, vcpus } = machinePlace(machine);
  return `${runner}, ${vcpus}, ${escape(machine.cpuModel)}`;
}

function machinePlace(machine: ComparedCommits['machine']): {
  readonly runner: string;
  readonly vcpus: string;
} {
  const runner = {
    local: 'this machine',
    'github-hosted': 'GitHub-hosted',
    'self-hosted': 'self-hosted',
    ci: 'CI',
  }[machine.runner];
  return { runner, vcpus: plural(machine.vcpus, 'vCPU') };
}

/**
 * "4 machines at once, both runs of a pair always on the same one (10, 10, 10 and 10 pairs;
 * GitHub-hosted, 4 vCPUs; 3 × AMD EPYC 7763, 1 × Intel Xeon)".
 */
function machinesWords(
  machines: NonNullable<CommentContext['machines']>,
  first: ComparedCommits['machine'],
): string {
  const { used } = machines;
  const models = new Map<string, number>();
  for (const { cpuModel } of used) models.set(cpuModel, (models.get(cpuModel) ?? 0) + 1);
  const cpus = [...models].map(([model, n]) => `${String(n)} × ${escape(model)}`).join(', ');
  const pairs = used.map((machine) => String(machine.pairs));
  const each =
    new Set(pairs).size === 1
      ? `${pairs[0] ?? '0'} pairs each`
      : `${pairs.slice(0, -1).join(', ')} and ${pairs.at(-1) ?? ''} pairs`;
  const { runner, vcpus } = machinePlace(first);
  return `${used.length === 1 ? 'one machine' : `${String(used.length)} machines at once`}, both runs of a pair always on the same one (${each}; ${runner}, ${vcpus}; ${cpus})${used.length === 1 ? '' : ', every second machine starting with the PR'}`;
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

/**
 * Why a full run did the pairs it did (G2b): " (checked at 20: every blocking metric decided)".
 * Empty for a fixed count (`--pairs`) or results saved before M15. `budgetMinutes` is
 * `--time-budget`, named when the run stopped to stay inside it.
 */
export function stopWords(
  stop: RunStop | undefined,
  durationMs: number,
  budgetMinutes?: number,
): string {
  if (stop === undefined) return '';
  const at = `checked at ${joinList(stop.checkedAt.map(String))}`;
  const earlier = stop.checkedAt.slice(0, -1).map(String);
  const why = {
    'all-decided': 'every blocking metric decided',
    'regression-found': 'a blocking regression found, so more pairs could only add detail',
    'noise-too-high': "too noisy today, more pairs wouldn't decide",
    'last-checkpoint':
      earlier.length === 0 ? 'the most pairs it runs' : `still unclear at ${joinList(earlier)}`,
    'time-cap':
      budgetMinutes === undefined
        ? `stopped there to stay within the time budget (this run took ${String(Math.round(durationMs / 60_000))} min)`
        : `stopped to stay within the ${String(budgetMinutes)}-minute time budget`,
    'nothing-to-decide': 'no blocking metric to decide',
  }[stop.reason];
  return ` (${at}: ${why})`;
}

function joinList(items: readonly string[]): string {
  return items.length <= 1
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

/** G6: say when Δ came from the repo's calibration rather than this run's own pairs. */
function calibrationLines(
  analysis: ComparisonAnalysis,
  status: CommentContext['calibration'],
): string[] {
  const timings = analysis.results.filter((r): r is TimingResult => r.kind === 'timing');
  const calibrated = timings.filter(
    (r) => r.deltaFrom === 'calibration' && shownDelta(r) === r.delta,
  ).length;
  const which =
    calibrated === timings.length ? 'every' : `${String(calibrated)} of ${String(timings.length)}`;
  const lines =
    calibrated === 0
      ? []
      : [
          `ℹ️ The smallest change that could be caught comes from this repo's calibration (\`noise\` in pairrun.yml) for ${which} timing result${which === 'every' ? '' : 's'}.`,
        ];
  // G6c: say when the calibration may no longer fit.
  if (status !== undefined) {
    const again = 'run the calibration workflow again (or `pairrun calibrate-report --write`).';
    if (status.setupChanged) {
      lines.push(
        `⚠️ The flows or the app setup changed after this repo's calibration (${status.date}), so it may no longer fit: ${again}`,
      );
    }
    if (status.ageDays > OLD_CALIBRATION_DAYS) {
      lines.push(
        `⚠️ This repo's calibration is ${String(status.ageDays)} days old (${status.date}), so the app or GitHub's machines may have changed since: ${again}`,
      );
    }
  }
  return lines;
}

/** §13 E4b: which fast pages passed, or could have, on the margin in ms. */
function smallChangeLines(analysis: ComparisonAnalysis): string[] {
  const flows = analysis.results.flatMap((r) =>
    r.kind === 'timing' && r.smallUsed === true && r.verdict === 'pass'
      ? [`"${escape(r.flow)}"`]
      : [],
  );
  if (flows.length === 0) return [];
  return [
    `LCP in ${joinList(flows)} passed because, even at worst, it got less than ${String(SMALL_LCP_MS)} ms slower and nothing suggests it did. On pages this fast, a few percent is less than the noise.`,
  ];
}

/** G6c: a calibration older than this many days gets a note in the comment. */
export const OLD_CALIBRATION_DAYS = 30;

/** That change in the metric's own terms: "5%", "0.02", or "16.0% (8 ms)" on a fast page. */
export function formatDelta(result: TimingResult): string {
  const delta = shownDelta(result);
  if (result.scale === 'diff') return delta.toFixed(3);
  const percent = `${logShiftToPercent(delta).toFixed(1)}%`;
  return delta === result.smallDelta ? `${percent} (${String(SMALL_LCP_MS)} ms)` : percent;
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

/**
 * §13 C7: "Other sites replayed: 2 hosts, 41 requests (recorded once in the warm-up runs; the
 * same answers to both sides). Not recorded, so they failed: `ads.example` (3 requests)."
 */
export function replayLine(replay: CommentContext['replay']): string | undefined {
  if (replay === undefined) return undefined;
  const answered = replay.hosts.filter((h) => h.replayed > 0);
  const requests = answered.reduce((sum, h) => sum + h.replayed, 0);
  const head =
    answered.length === 0
      ? 'Other sites were to be replayed, but no page asked for one that had been recorded.'
      : `Other sites replayed: ${plural(answered.length, 'host')}, ${plural(requests, 'request')} (recorded once in the warm-up runs; the same answers to both sides).`;
  const missed = replay.hosts.filter((h) => h.missed > 0);
  if (missed.length === 0) return head;
  const shown = missed
    .slice(0, 5)
    .map((h) => `\`${escapeCode(h.host)}\` (${plural(h.missed, 'request')})`);
  const more = missed.length > 5 ? `, and ${String(missed.length - 5)} more` : '';
  return `${head} Not recorded, so they failed on both sides: ${shown.join(', ')}${more}.`;
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${String(n)} ${n === 1 ? word : many}`;
}

function shorten(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

/**
 * A long query cut in the middle, not at the end. A query's shape that was cut
 * for length ends in a `#hash` that tells it from other long queries, and for
 * most long queries the end is the FROM and WHERE part, which says what the
 * query is. Cutting the end off would show two such queries as the same text.
 */
function shortenMiddle(text: string): string {
  if (text.length <= MAX_ERROR_CHARS) return text;
  return `${text.slice(0, MAX_ERROR_CHARS - QUERY_TAIL_CHARS - 3)} … ${text.slice(-QUERY_TAIL_CHARS)}`;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} s`;
  return `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`;
}

/**
 * Where the database queries were counted from (D6): Postgres's statement log, the server
 * spans (Postgres spans count only when the log was off), or both.
 */
function queriesFrom(otel: OtelContext | undefined): string {
  const systems = new Set(otel === undefined ? [] : [...otel.base.systems, ...otel.pr.systems]);
  if (systems.size === 0) return "from Postgres's statement log";
  if (systems.has('postgresql')) return 'from the server spans above';
  return "from the server spans above (and from Postgres's statement log for a Postgres database)";
}

/**
 * "Server spans: SQLite queries and outgoing calls from OpenTelemetry (pairrun's Node
 * preload)." (D6f), or undefined when neither side's spans gave anything.
 */
function otelLine(otel: OtelContext | undefined): string | undefined {
  if (otel === undefined) return undefined;
  const systems = [...new Set([...otel.base.systems, ...otel.pr.systems])];
  const calls = otel.base.calls || otel.pr.calls;
  if (systems.length === 0 && !calls) return undefined;
  const parts = [
    ...(systems.length === 0 ? [] : [`${systems.map(systemName).join(', ')} queries`]),
    ...(calls ? ['outgoing calls'] : []),
  ];
  const from = new Set([otel.base.from, otel.pr.from].filter((f) => f !== undefined));
  const source =
    from.size === 1 && from.has('app')
      ? "the app's own OpenTelemetry"
      : from.size === 1 && from.has('pairrun')
        ? "pairrun's Node preload"
        : "the app's own OpenTelemetry and pairrun's Node preload";
  return `Server spans: ${parts.join(' and ')} from OpenTelemetry (${source}).`;
}
