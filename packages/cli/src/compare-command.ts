/**
 * `pairrun compare`: compares two versions of an app, prints the comment,
 * saves every sample, and sets the exit code (spec J7). Two ways:
 *
 * - `--base <ref> [--pr <ref>]` (J1): two commits of this repository. pairrun
 *   builds, starts and seeds both, as pairrun.yml says, and runs them side by
 *   side on this machine.
 * - `--base-url <url> --pr-url <url> --flow <file>` (J4): two copies of the
 *   app someone else started.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import {
  analyzeComparison,
  appFailureAnalysis,
  attachCauses,
  DEFAULT_PAIRS,
  median,
  parseDiff,
  totalQueries,
  type ComparisonAnalysis,
  type Finding,
  type FlowEvidence,
  type Outcome,
  type PrDiff,
  type SampleRun,
  type TimingMetricName,
} from '@pairrun/analysis';
import type { ThresholdFloors } from '@pairrun/config';
import { formatComment, type CommentContext } from '@pairrun/report';
import {
  compareRefs,
  compareUrls,
  flagOffSpeed,
  MEMORY_LOOPS,
  MEMORY_RUNS,
  parseStudy,
  QUICK_RUNS,
  studyLabel,
  type ComparisonResult,
  type MemoryRunRecord,
  type RunMode,
  type RunRecord,
  type StudySettings,
} from '@pairrun/runner';
import { logShiftToPercent } from '@pairrun/stats';

/** Exit codes (spec J7), plus the usual 130 for a run stopped with Ctrl-C. */
export const EXIT = {
  pass: 0,
  regression: 1,
  inconclusive: 2,
  error: 3,
  config: 4,
  interrupted: 130,
} as const;

export const RESULT_SCHEMA = 1;
/** From the noise study (M5); see @pairrun/analysis's defaults. */
export { DEFAULT_PAIRS };

export class ConfigError extends Error {
  override name = 'ConfigError';
}

interface CommonArgs {
  /** `--pairs`, when given. Default: DEFAULT_PAIRS, or QUICK_RUNS in quick mode. */
  readonly pairs?: number;
  /** `--quick` or `--full`, when given. Two commits otherwise follow pairrun.yml's `run.mode`. */
  readonly runMode?: RunMode;
  readonly json: boolean;
  readonly outDir: string;
  /** `--no-memory`: skip the memory check (D4.1). */
  readonly memory: boolean;
}

/** Two running copies of the app (J4). */
export interface UrlArgs extends CommonArgs {
  readonly mode: 'urls';
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly flowFile: string;
  /** Other sites the pages may still reach (C12), lowercased: `--allow`, which can be repeated. */
  readonly allow: readonly string[];
}

/** Two commits of this repository, built and run by pairrun (J1). */
export interface RefArgs extends CommonArgs {
  readonly mode: 'refs';
  readonly base: string;
  readonly pr: string;
  readonly configFile: string;
  /** Keep the two checkouts afterwards. */
  readonly keep: boolean;
  /** The noise study's switches (`--study`); DEFAULT_STUDY when not given. */
  readonly study: StudySettings;
}

export type CompareArgs = UrlArgs | RefArgs;

export const COMPARE_USAGE = `Usage: pairrun compare --base <ref> [--pr <ref>] [options]
       pairrun compare --base-url <url> --pr-url <url> --flow <file> [options]

Compares two versions of your app in alternating pairs and prints the verdict.

Two commits (builds, starts and seeds both, as pairrun.yml says):
  --base <ref>       the branch to compare against, e.g. main; base is where
                     the PR split off it (their merge base)
  --pr <ref>         the commit to check (default HEAD; commit your changes first)
  --config <file>    pairrun.yml's path (default pairrun.yml)
  --keep             keep the two checkouts in pairrun's cache folder afterwards
  --study <settings> for the noise study only: turn pairrun's noise techniques
                     off or change them, e.g. pause=off,block=dns,cpuset=on,
                     ramdisk=on,healthchecks=quiet (saved in result.json)

Two running apps (someone else started them):
  --base-url <url>   the base version of the app
  --pr-url <url>     the PR version of the app
  --flow <file>      a Playwright test file; each test(...) is one flow
  --allow <host>     let pages reach this other site, e.g. fonts.googleapis.com
                     or *.example.com; repeat it for more (every other site
                     gets an empty answer). With --base, use network.allow in
                     pairrun.yml instead

Options:
  --quick            quick mode: ${String(QUICK_RUNS)} runs per side, counts only (requests, errors,
                     bytes, new domains); no timing verdicts. Takes minutes
  --full             a full run, even if pairrun.yml says run.mode: quick
  --pairs <n>        number of base/PR pairs (default ${String(DEFAULT_PAIRS)}; with --quick, runs
                     per side, 1 to ${String(QUICK_RUNS)}, default ${String(QUICK_RUNS)})
  --no-memory        skip the memory check: after a full run, pairrun loops one
                     flow ${String(MEMORY_LOOPS)} times in one page, ${String(MEMORY_RUNS)} runs per side, to catch
                     memory that keeps growing (warns only)
  --out <dir>        where results are saved (default .pairrun)
  --json             print the result as JSON instead of the comment
  -h, --help         show this help

Exit codes: 0 pass (or warnings only), 1 blocking regression, 2 inconclusive,
3 pairrun error, 4 bad options, 130 stopped with Ctrl-C.`;

export function parseCompareArgs(argv: readonly string[]): CompareArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        base: { type: 'string' },
        pr: { type: 'string' },
        config: { type: 'string' },
        keep: { type: 'boolean' },
        study: { type: 'string' },
        'base-url': { type: 'string' },
        'pr-url': { type: 'string' },
        flow: { type: 'string' },
        allow: { type: 'string', multiple: true },
        pairs: { type: 'string' },
        quick: { type: 'boolean' },
        full: { type: 'boolean' },
        out: { type: 'string' },
        json: { type: 'boolean' },
        'no-memory': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const v = parsed.values;
  if (v.help === true) return 'help';

  if (v.quick === true && v.full === true) {
    throw new ConfigError('Use either --quick or --full, not both');
  }
  const runMode: RunMode | undefined =
    v.quick === true ? 'quick' : v.full === true ? 'full' : undefined;
  const pairs = v.pairs === undefined ? undefined : Number(v.pairs);
  if (pairs !== undefined) {
    if (runMode === 'quick') {
      if (!Number.isInteger(pairs) || pairs < 1 || pairs > QUICK_RUNS) {
        throw new ConfigError(
          `With --quick, --pairs is the runs per side: a whole number from 1 to ${String(QUICK_RUNS)}, got "${v.pairs ?? ''}"`,
        );
      }
    } else {
      // With --base and neither --quick nor --full, pairrun.yml may still say quick, where 1
      // run per side is fine: the runner checks once it has read the file.
      const least = runMode === 'full' || v['base-url'] !== undefined ? 2 : 1;
      if (!Number.isInteger(pairs) || pairs < least || pairs > 1000) {
        throw new ConfigError(
          `--pairs must be a whole number from ${String(least)} to 1000, got "${v.pairs ?? ''}"`,
        );
      }
    }
  }
  const common = {
    ...(pairs === undefined ? {} : { pairs }),
    ...(runMode === undefined ? {} : { runMode }),
    json: v.json === true,
    outDir: v.out ?? '.pairrun',
    memory: v['no-memory'] !== true,
  };

  const urlFlags = (['base-url', 'pr-url', 'flow'] as const).filter((k) => v[k] !== undefined);
  const refFlags = (['base', 'pr', 'config', 'keep', 'study'] as const).filter(
    (k) => v[k] !== undefined,
  );
  if (urlFlags.length > 0 && refFlags.length > 0) {
    throw new ConfigError(
      `Use either --base (two commits) or --base-url, --pr-url and --flow (two running apps), not both: got --${refFlags[0] ?? ''} and --${urlFlags[0] ?? ''}`,
    );
  }
  if (urlFlags.length > 0) {
    const missing = (['base-url', 'pr-url', 'flow'] as const).filter((k) => v[k] === undefined);
    if (missing.length > 0) {
      throw new ConfigError(`Missing ${missing.map((k) => `--${k}`).join(', ')}`);
    }
    return {
      mode: 'urls',
      ...common,
      baseUrl: checkUrl('--base-url', v['base-url'] ?? ''),
      prUrl: checkUrl('--pr-url', v['pr-url'] ?? ''),
      flowFile: v.flow ?? '',
      allow: (v.allow ?? []).map(checkHost),
    };
  }
  if (v.allow !== undefined) {
    throw new ConfigError(
      '--allow is for --base-url and --pr-url. With --base, list the hosts under network.allow in pairrun.yml',
    );
  }
  if (v.base === undefined) {
    throw new ConfigError(
      'Missing --base: the branch to compare against, e.g. "pairrun compare --base main"',
    );
  }
  return {
    mode: 'refs',
    ...common,
    base: v.base,
    pr: v.pr ?? 'HEAD',
    configFile: v.config ?? 'pairrun.yml',
    keep: v.keep === true,
    study: studySettings(v.study),
  };
}

function studySettings(text: string | undefined): StudySettings {
  try {
    return parseStudy(text ?? '');
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
}

/** The same host names pairrun.yml's network.allow takes: example.com or *.example.com. */
const HOST_PATTERN = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;

function checkHost(value: string): string {
  const host = value.toLowerCase();
  if (HOST_PATTERN.test(host)) return host;
  throw new ConfigError(
    `--allow takes a host name like example.com or *.example.com (no https://, port or path), got "${value}"`,
  );
}

function checkUrl(flag: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${flag} is not a URL: "${value}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${flag} must be an http or https URL: "${value}"`);
  }
  return url.href;
}

export interface CompareIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/**
 * Runs the comparison and prints the result. `signal` stops it early (Ctrl-C):
 * everything is cleaned up, then the promise rejects.
 */
export async function runCompare(
  args: CompareArgs,
  io: CompareIo,
  signal?: AbortSignal,
): Promise<number> {
  return args.mode === 'urls' ? runUrls(args, io, signal) : runRefs(args, io, signal);
}

async function runUrls(args: UrlArgs, io: CompareIo, signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  // The browser gets the URLs as given, a user name and password included;
  // everything printed or saved shows them without (spec J4).
  const baseUrl = hideCredentials(args.baseUrl);
  const prUrl = hideCredentials(args.prUrl);
  const runMode = args.runMode ?? 'full';
  const pairs = args.pairs ?? (runMode === 'quick' ? QUICK_RUNS : DEFAULT_PAIRS);
  io.stderr(
    `pairrun: ${runMode === 'quick' ? `quick mode, ${String(pairs)} runs per side` : `${String(pairs)} pairs`}, base ${baseUrl} vs PR ${prUrl}\n`,
  );
  const result = await compareUrls({
    baseUrl: args.baseUrl,
    prUrl: args.prUrl,
    flowFile: args.flowFile,
    pairs,
    mode: runMode,
    allow: args.allow,
    outDir: dir,
    onRun: progress(io, () => ({ mode: runMode, pairs })),
    memory: args.memory,
    onMemoryRun: memoryProgress(io),
    ...(signal === undefined ? {} : { signal }),
  });
  const analyzed = analyzeRuns(result, `${args.baseUrl} ${args.prUrl}`, runMode);
  const { dropPairs } = analyzed;
  // Two URLs have no diff: only what got slower (F9) is added, no causes.
  const analysis = attachCauses(analyzed.analysis, { evidence: evidenceByFlow(result.runs) });
  const durationMs = Date.now() - started;
  const json = {
    schema: RESULT_SCHEMA,
    mode: 'urls',
    runMode,
    baseUrl,
    prUrl,
    flowFile: args.flowFile,
    pairs: result.pairs,
    browser: result.browser,
    durationMs,
    ...analysisJson(analysis),
    ...comparisonJson(result, dropPairs),
  };
  const rawPath = saveResult(dir, json);
  const context: CommentContext = {
    pairs: result.pairs,
    browser: result.browser,
    durationMs,
    rawPath,
    compared: { kind: 'urls', baseUrl, prUrl },
    blockedHosts: blockedHosts(result.runs),
  };
  return print(args, io, analysis, context, json);
}

async function runRefs(args: RefArgs, io: CompareIo, signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  // Known once pairrun.yml is read: it may say run.mode: quick.
  let plan: { mode: RunMode; pairs: number } = {
    mode: args.runMode ?? 'full',
    pairs: args.pairs ?? DEFAULT_PAIRS,
  };
  const result = await compareRefs({
    cwd: process.cwd(),
    base: args.base,
    pr: args.pr,
    configFile: args.configFile,
    ...(args.pairs === undefined ? {} : { pairs: args.pairs }),
    defaultPairs: DEFAULT_PAIRS,
    ...(args.runMode === undefined ? {} : { mode: args.runMode }),
    onPlan: (planned) => {
      plan = planned;
    },
    outDir: dir,
    keepWorktrees: args.keep,
    study: args.study,
    log: (line) => {
      io.stderr(`${line}\n`);
    },
    onRun: progress(io, () => plan),
    memory: args.memory,
    onMemoryRun: memoryProgress(io),
    ...(signal === undefined ? {} : { signal }),
  });
  const durationMs = Date.now() - started;
  const compared = {
    kind: 'commits',
    base: { ref: result.base.ref, sha: result.base.sha },
    pr: { ref: result.pr.ref, sha: result.pr.sha },
    startMode: result.config.app.mode,
    machine: result.machine,
  } as const;
  const setup = {
    schema: RESULT_SCHEMA,
    mode: 'refs',
    runMode: result.mode,
    base: result.base,
    pr: result.pr,
    config: { path: result.configPath, from: result.configFrom },
    startMode: result.config.app.mode,
    machine: result.machine,
    buildMs: result.buildMs,
    study: { label: studyLabel(result.study), ...result.study },
  };

  if (result.kind === 'pr-failed') {
    const analysis = appFailureAnalysis({ stage: result.stage, message: result.message });
    const json = { ...setup, pairs: result.pairs, durationMs, ...analysisJson(analysis) };
    const rawPath = saveResult(dir, json);
    const context: CommentContext = {
      pairs: result.pairs,
      browser: '',
      durationMs,
      rawPath,
      compared,
    };
    return print(args, io, analysis, context, json);
  }

  const { comparison } = result;
  const analyzed = analyzeRuns(
    comparison,
    `${result.base.sha} ${result.pr.sha}`,
    result.mode,
    floorsFrom(result.config.thresholds),
  );
  const { dropPairs } = analyzed;
  const diff = result.diff === undefined ? undefined : parseDiff(result.diff);
  const analysis = attachCauses(withProbeNote(analyzed.analysis, result.databaseProbe), {
    ...(diff === undefined ? {} : { diff }),
    appDir: result.appDir,
    evidence: evidenceByFlow(comparison.runs),
    ...(result.frontEndFiles === undefined ? {} : { frontEndFiles: result.frontEndFiles }),
  });
  const resets = comparison.runs.flatMap((run) =>
    run.kind === 'timing' && run.resetMs !== undefined ? [run.resetMs] : [],
  );
  const medianResetMs = resets.length === 0 ? undefined : median(resets);
  const json = {
    ...setup,
    pairs: comparison.pairs,
    browser: result.browser,
    durationMs,
    ...(medianResetMs === undefined ? {} : { medianResetMs }),
    ...analysisJson(analysis),
    ...(diff === undefined ? {} : { changedFiles: changedFilesJson(diff) }),
    ...comparisonJson(comparison, dropPairs),
  };
  const rawPath = saveResult(dir, json);
  const context: CommentContext = {
    pairs: comparison.pairs,
    browser: result.browser,
    durationMs,
    rawPath,
    compared: { ...compared, ...(medianResetMs === undefined ? {} : { medianResetMs }) },
    blockedHosts: blockedHosts(comparison.runs),
  };
  return print(args, io, analysis, context, json);
}

/**
 * The analysis, with a note when the app has a database but its queries
 * couldn't be counted (D3): the comment then has no database rows, and without
 * the note nothing would say why. `probe` is undefined when the app has no
 * database; then, and when the probe is on, the analysis is returned as it is.
 */
export function withProbeNote(
  analysis: ComparisonAnalysis,
  probe: { readonly on: boolean; readonly reason?: string } | undefined,
): ComparisonAnalysis {
  if (probe === undefined || probe.on) return analysis;
  return {
    ...analysis,
    notes: [
      ...analysis.notes,
      `Database queries weren't counted${probe.reason === undefined ? '.' : `: ${probe.reason}`}`,
    ],
  };
}

/**
 * Leaves out the pairs whose CPU speed check was off (C13), then analyses the
 * timing runs that have numbers. Warm-ups and diagnostic runs never count (C4, C11).
 */
function analyzeRuns(
  result: ComparisonResult,
  seed: string,
  runMode: RunMode,
  floors?: Partial<Record<TimingMetricName, number>>,
): {
  readonly analysis: ComparisonAnalysis;
  readonly dropPairs: readonly { readonly flow: string; readonly pair: number }[];
} {
  // Counts don't depend on the machine's speed, so quick mode leaves no pair out.
  const flagged =
    runMode === 'quick' ? [] : flagOffSpeed(result.speedChecks.map((check) => check.ms));
  const dropPairs = result.speedChecks
    .filter((_, index) => flagged[index] === true)
    .map(({ flow, pair }) => ({ flow, pair }));
  const samples: SampleRun[] = result.runs.flatMap((run) =>
    run.kind === 'timing' && run.metrics !== undefined
      ? [
          {
            flow: run.flow,
            side: run.side,
            pair: run.pair,
            sequence: run.sequence,
            metrics: run.metrics,
          },
        ]
      : [],
  );
  const analysis = analyzeComparison(samples, {
    seed,
    flows: result.flows,
    dropPairs,
    mode: runMode,
    ...(result.memory === undefined ? {} : { memory: result.memory }),
    ...(floors === undefined ? {} : { floors }),
  });
  return { analysis, dropPairs };
}

/** pairrun.yml's `thresholds` (lowercase names) as the analysis's floors. */
function floorsFrom(thresholds: ThresholdFloors): Partial<Record<TimingMetricName, number>> {
  const floors: Partial<Record<TimingMetricName, number>> = {};
  if (thresholds.lcp !== undefined) floors.LCP = thresholds.lcp;
  if (thresholds.cls !== undefined) floors.CLS = thresholds.cls;
  if (thresholds.fcp !== undefined) floors.FCP = thresholds.fcp;
  if (thresholds.ttfb !== undefined) floors.TTFB = thresholds.ttfb;
  return floors;
}

/** Every other site any run's pages asked for (C12), sorted. */
function blockedHosts(runs: readonly RunRecord[]): string[] {
  return [...new Set(runs.flatMap((run) => run.blockedHosts))].sort();
}

/** The analysis as it is saved in result.json and printed by `--json`. */
export function analysisJson(analysis: ComparisonAnalysis): Record<string, unknown> {
  return {
    outcome: analysis.outcome,
    ...(analysis.appFailure === undefined ? {} : { appFailure: analysis.appFailure }),
    results: analysis.results,
    findings: analysis.findings,
    links: analysis.links,
    flowIssues: analysis.flowIssues,
    ...(analysis.memory === undefined ? {} : { memory: analysis.memory }),
    skipped: analysis.skipped,
    notes: analysis.notes,
    ...(analysis.diagnostics === undefined ? {} : { diagnostics: analysis.diagnostics }),
    ...(analysis.notCovered === undefined ? {} : { notCovered: analysis.notCovered }),
  };
}

/** Each flow's evidence for the cause finder (F2): its runs that recorded some, per side. */
export function evidenceByFlow(runs: readonly RunRecord[]): FlowEvidence[] {
  const flows = new Map<string, { base: RunRecord['evidence'][]; pr: RunRecord['evidence'][] }>();
  for (const run of runs) {
    if (run.evidence === undefined) continue;
    let entry = flows.get(run.flow);
    if (entry === undefined) flows.set(run.flow, (entry = { base: [], pr: [] }));
    entry[run.side].push(run.evidence);
  }
  return [...flows].map(([flow, { base, pr }]) => ({
    flow,
    base: base.filter((e) => e !== undefined),
    pr: pr.filter((e) => e !== undefined),
  }));
}

/** The PR's changed lines, saved in result.json so every cause can be checked (F6). */
function changedFilesJson(diff: PrDiff): unknown[] {
  return diff.files.map((file) => ({
    path: file.path,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    status: file.status,
    lines: file.added.map((line) => line.line),
    ...(file.deletedAt.length === 0 ? {} : { deletedAt: file.deletedAt }),
  }));
}

function comparisonJson(
  result: ComparisonResult,
  dropPairs: readonly { readonly flow: string; readonly pair: number }[],
): Record<string, unknown> {
  return {
    startTime: result.startTime,
    flows: result.flows,
    speedChecks: result.speedChecks,
    droppedPairs: dropPairs,
    runs: result.runs,
    // Every memory run's heap readings (D4.1), so the growth per loop can be traced.
    ...(result.memory === undefined ? {} : { memoryRuns: result.memory }),
  };
}

function print(
  args: CompareArgs,
  io: CompareIo,
  analysis: ComparisonAnalysis,
  context: CommentContext,
  json: unknown,
): number {
  if (args.json) {
    io.stdout(`${hideCredentials(JSON.stringify(json, null, 2))}\n`);
  } else {
    io.stdout(hideCredentials(formatComment(analysis, context)));
    io.stdout(`\n${hideCredentials(summaryLine(analysis))}\n`);
  }
  return exitCodeFor(analysis.outcome);
}

/** A progress line per run, on stderr, so `--json` output stays clean. */
function progress(
  io: CompareIo,
  plan: () => { readonly mode: RunMode; readonly pairs: number },
): (run: RunRecord) => void {
  return (run) => {
    const { mode, pairs } = plan();
    const label =
      run.kind === 'warm-up'
        ? 'warm-up'
        : run.kind === 'diagnostic'
          ? `diagnostic ${String(run.pair + 1)}`
          : `${mode === 'quick' ? 'run' : 'pair'} ${String(run.pair + 1)}/${String(pairs)}`;
    const lcp = run.metrics?.lcp;
    const measured =
      mode === 'quick'
        ? `${String(run.metrics?.requests ?? 0)} requests${queriesWords(run.metrics?.queries)}`
        : `LCP ${lcp === undefined ? '—' : `${String(Math.round(lcp))} ms`}`;
    const outcome =
      run.failure === undefined
        ? measured
        : `failed: ${shorten(hideCredentials(run.failure.message), 100)}`;
    const reset = run.resetMs === undefined ? '' : ` · reset ${String(Math.round(run.resetMs))} ms`;
    io.stderr(
      `  [${String(run.sequence + 1).padStart(3)}] ${run.flow} · ${label} · ${run.side.padEnd(4)} ${outcome}${reset}\n`,
    );
  };
}

/** A progress line per memory run (D4.1): the heap after each loop, in MB. */
function memoryProgress(io: CompareIo): (run: MemoryRunRecord) => void {
  return (run) => {
    const heap = run.heapMb.map((mb) => mb.toFixed(1)).join(' ');
    const outcome =
      run.notLooped !== undefined
        ? `stopped: ${shorten(run.notLooped, 120)}`
        : run.failure !== undefined
          ? `failed: ${shorten(hideCredentials(run.failure.message), 100)}`
          : `heap ${heap} MB`;
    io.stderr(
      `  [${String(run.sequence + 1).padStart(3)}] ${run.flow} · memory ${String(run.pair + 1)}/${String(MEMORY_RUNS)} · ${run.side.padEnd(4)} ${outcome}\n`,
    );
  };
}

/** `, 12 queries` for the progress line, when the run recorded its database queries (D3). */
function queriesWords(queries: Parameters<typeof totalQueries>[0] | undefined): string {
  if (queries === undefined) return '';
  const total = totalQueries(queries);
  return `, ${String(total)} ${total === 1 ? 'query' : 'queries'}`;
}

export function exitCodeFor(outcome: Outcome): number {
  return EXIT[outcome];
}

/** One plain line for the terminal, e.g. `⛔ LCP regression in "home page": +302 ms (+1,078%)`. */
export function summaryLine(analysis: ComparisonAnalysis): string {
  if (analysis.appFailure !== undefined) {
    return `⛔ The PR's app failed (${analysis.appFailure.stage}): ${analysis.appFailure.message}`;
  }
  const failedInPr = analysis.flowIssues.flatMap((issue) =>
    issue.kind === 'failed-in-pr'
      ? [
          `⚠️ "${issue.flow}" failed in the PR${issue.failure === undefined ? '' : `: ${shorten(issue.failure.message, 200)}`}`,
        ]
      : [],
  );
  // Only LCP and CLS block (⛔); FCP and TTFB getting worse is a warning (⚠️)
  // and doesn't change the outcome or the exit code.
  const worse = (blocking: boolean): string[] =>
    analysis.results.flatMap((r) => {
      // Blocking metrics that got worse are regressions; the others are warnings (E4).
      const worseVerdict = blocking ? 'regression' : 'warning';
      if (r.kind !== 'timing' || r.verdict !== worseVerdict || r.blocking !== blocking) return [];
      const icon = blocking ? '⛔' : '⚠️';
      const name = blocking ? `${r.metric} regression` : `${r.metric} got slower`;
      if (r.scale === 'diff') return [`${icon} ${name} in "${r.flow}": +${r.shift.toFixed(3)}`];
      const ms = Math.round(r.base * (Math.exp(r.shift) - 1));
      const pct = Math.round(logShiftToPercent(r.shift)).toLocaleString('en-US');
      return [`${icon} ${name} in "${r.flow}": +${ms.toLocaleString('en-US')} ms (+${pct}%)`];
    });
  const found = (verdict: Finding['verdict']): string[] =>
    analysis.findings.filter((f) => f.verdict === verdict).map(findingLine);
  const regressions = [...worse(true), ...found('regression')];
  const warnings = [...worse(false), ...found('warning'), ...failedInPr, ...memoryLine(analysis)];
  if (regressions.length > 0) return [...regressions, ...warnings].join('\n');
  if (analysis.mode === 'quick' && analysis.outcome === 'pass') {
    return [
      ...warnings,
      `✅ Pass${warnings.length > 0 ? ' (warnings only)' : ''}. Quick mode: counts only, timing not measured.`,
    ].join('\n');
  }
  if (analysis.outcome === 'inconclusive') {
    return [
      ...warnings,
      analysis.results.length === 0
        ? '❔ Inconclusive: no flow could be compared on both sides.'
        : '❔ Inconclusive: not enough evidence either way (see the table above).',
    ].join('\n');
  }
  const catches = analysis.results.flatMap((r) =>
    r.kind === 'timing' && r.metric === 'LCP'
      ? [`LCP ${logShiftToPercent(r.delta).toFixed(1)}% in "${r.flow}"`]
      : [],
  );
  return [
    ...warnings,
    `✅ Pass. Smallest change this run could catch: ${catches.join(', ') || 'see the table above'}.`,
  ].join('\n');
}

/** `⚠️ Memory growth in "browse": +1.0 MB per loop (base ±0.0 MB)`, when memory warns (D4.1). */
function memoryLine(analysis: ComparisonAnalysis): string[] {
  const memory = analysis.memory;
  if (memory?.verdict !== 'warning') return [];
  return [
    `⚠️ Memory growth in "${memory.flow}": ${signedMb(memory.pr)} per loop (base ${signedMb(memory.base)})`,
  ];
}

/** `+1.0 MB`, `−0.2 MB`, `±0.0 MB`, as the comment writes them. */
function signedMb(mb: number): string {
  const rounded = Math.round(mb * 10) / 10;
  const sign = rounded === 0 ? '±' : rounded < 0 ? '−' : '+';
  return `${sign}${Math.abs(rounded).toFixed(1)} MB`;
}

/** `⛔ N+1 API calls in "browse · open shop": GET /api/ratings/:id (1× → 24×)`. */
function findingLine(finding: Finding): string {
  const icon = finding.verdict === 'regression' ? '⛔' : '⚠️';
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
    'query-n-plus-one': 'N+1 queries',
    'more-queries': 'More queries',
    'new-error': {
      exception: 'New uncaught exception',
      rejection: 'New unhandled promise rejection',
      console: 'New console error',
      http: 'New failed response',
      'failed-request': 'New failed request',
    }[finding.errorKind ?? 'console'],
  }[finding.type];
  const change =
    finding.type === 'new-error' || finding.type === 'new-domain'
      ? ` (${finding.pr})`
      : ` (${finding.base} → ${finding.pr})`;
  const subject =
    finding.type === 'transfer-size' || finding.type === 'more-queries'
      ? ''
      : finding.type === 'query-n-plus-one'
        ? `: ${shortenMiddle(finding.subject, 200)}`
        : `: ${shorten(finding.subject, 200)}`;
  return `${icon} ${what} in "${where}"${subject}${change}`;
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

/**
 * The folder for this comparison's files, e.g. `.pairrun/compare-2026-12-08T14-05-00-123-9f3a01c2`:
 * the time to the millisecond and a random part, so two comparisons started at
 * once never share it. It's created when the first file is saved, so a
 * comparison that stops at a bad option leaves nothing behind.
 */
export function resultDir(outDir: string): string {
  const stamp = new Date().toISOString().replaceAll(':', '-').replace('.', '-').replace(/Z$/, '');
  return join(outDir, `compare-${stamp}-${randomBytes(4).toString('hex')}`);
}

/**
 * The user name and password of every URL in `text` (`https://ci:s3cret@host`)
 * hidden as `***`, so they don't reach the log, result.json or the comment.
 */
export function hideCredentials(text: string): string {
  return text.replace(URL_CREDENTIALS, '$1***@');
}

/** `scheme://` and the user name and password after it, up to the `@`. */
const URL_CREDENTIALS = /\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#@"'`]+@/gi;

/** Saves every sample and the analysis, so every printed number can be traced (working rule 4). */
function saveResult(dir: string, json: unknown): string {
  const file = join(dir, 'result.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${hideCredentials(JSON.stringify(json, null, 2))}\n`);
  return relative(process.cwd(), file) || file;
}
