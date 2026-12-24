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
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { reportPartToGithub, reportToGithub, saveReport } from '@pairrun/action';
import {
  appFailureAnalysis,
  attachCauses,
  checkpointDecision,
  CHECKPOINTS,
  DEFAULT_PAIRS,
  dependencyBumps,
  leakSuspected,
  noiseTooHighNote,
  median,
  notRunAnalysis,
  parseDiff,
  totalQueries,
  type Bump,
  type AnalyzeComparisonOptions,
  type Bisection,
  type ComparisonAnalysis,
  type FlowEvidence,
  type NothingToBisect,
  type Outcome,
  type PrDiff,
  type TimingMetricName,
} from '@pairrun/analysis';
import {
  DEFAULT_LOAD,
  type NoiseLevels,
  type NoiseMetric,
  type ThresholdFloors,
} from '@pairrun/config';
import type { CpuProfileSummary, RunQueries, HandlerTime, RunServerCalls } from '@pairrun/probes';
import {
  formatComment,
  htmlReport,
  summaryLine,
  type CommentContext,
  type CommentSelection,
  type GuessContext,
  type HtmlRun,
  type OtelContext,
  type SideOtel,
  type HtmlScreenshot,
} from '@pairrun/report';
import {
  AppStageError,
  compareRefs,
  compareUrls,
  ignorePatterns,
  matchesAny,
  MEMORY_LOOPS,
  MEMORY_RUNS,
  MAX_MACHINES,
  parseMachineShare,
  parseStudy,
  QUICK_RUNS,
  studyLabel,
  takeSecrets,
  type CheckpointChoice,
  type CheckpointEvent,
  type CompareRefsResult,
  type ComparisonResult,
  type GuessedSetup,
  type MachineShare,
  type BurstResult,
  type MemoryRunRecord,
  type RunMode,
  type RunRecord,
  type SelectionSummary,
  type StudySettings,
} from '@pairrun/runner';
import { percentToLogShift } from '@pairrun/stats';

import { ConfigError, isUsageError } from './config-error.js';
import { guessSetup } from './init/guess.js';
import { bisectFrom, bisectResult } from './bisect-command.js';
import { savePart, type PooledRefs, type SavedRefsResult } from './machine-parts.js';
import { analyzeRuns } from './run-analysis.js';
import { rememberSetup, setupHelpOf } from './setup-help.js';

export { analyzeRuns };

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

export { ConfigError };

interface CommonArgs {
  /** `--pairs`, when given. Default: DEFAULT_PAIRS, or QUICK_RUNS in quick mode. */
  readonly pairs?: number;
  /** `--quick` or `--full`, when given. Two commits otherwise follow pairrun.yml's `run.mode`. */
  readonly runMode?: RunMode;
  readonly json: boolean;
  readonly outDir: string;
  /** `--no-memory`: skip the memory check (D4.1). */
  readonly memory: boolean;
  /** `--github`: line notes, the summary page and step outputs on GitHub Actions (G12). */
  readonly github: boolean;
  /** `--time-budget`, in minutes (E7d): a full run stops at the checkpoint that keeps it inside. */
  readonly timeBudgetMinutes?: number;
  /** `--private`: the repository is private, so its checkpoints are 16 and 24 (E7e). */
  readonly privateRepo: boolean;
  /**
   * `--load` (true) or `--no-load` (false): the load run (spec §13 D5). Left out: pairrun.yml's
   * `load` with two commits, none with two URLs.
   */
  readonly load?: boolean;
  /** `--third-party`: block or replay other sites (spec §13 C7). Default: pairrun.yml's, or block. */
  readonly thirdParty?: 'block' | 'replay';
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
  /** `--build-cache <dir>`: save base's build there and reuse it while the merge base stays (C1). */
  readonly buildCache?: string;
  /** `--coverage-cache <dir>`: where flow coverage is kept between runs (B6). */
  readonly coverageCache?: string;
  /** `--all-flows`: run every flow, whatever the PR changed (B6g). */
  readonly allFlows: boolean;
  /**
   * `--bisect`, or `pairrun bisect` (spec §13 F7): after a ⛔, find the commit. `from`: a saved
   * result to start from instead of measuring again.
   */
  readonly bisect?: { readonly from?: string };
  /** `--config-from`: whose pairrun.yml (§13 J3a). `pr` only for comparisons you trust. */
  readonly configFrom: 'base' | 'pr';
  /**
   * `--machine 2/4`: run one machine's share of the pairs and save it for `pairrun combine`
   * (spec §13 E11), without a comment.
   */
  readonly machine?: MachineShare;
}

export type CompareArgs = UrlArgs | RefArgs;

export const COMPARE_USAGE = `Usage: pairrun compare --base <ref> [--pr <ref>] [options]
       pairrun compare --base-url <url> --pr-url <url> --flow <file> [options]

Compares two versions of your app in alternating pairs and prints the verdict.

Two commits (builds, starts and seeds both, as pairrun.yml says):
  --base <ref>       the branch to compare against, e.g. main; base is where
                     the PR split off it (their merge base)
  --pr <ref>         the commit to check (default HEAD; commit your changes first)
  --config <file>    pairrun.yml's path (default pairrun.yml). With no such file in
                     either commit, pairrun works a setup out from the app's
                     files and opens up to 5 of its pages, in quick mode
  --keep             keep the two checkouts in pairrun's cache folder afterwards
  --build-cache <dir>
                     save base's build in this folder, and reuse it next time
                     while the merge base and pairrun.yml's app settings stay
                     the same (plain commands only; the Action keeps the folder)
  --all-flows        run every flow, even those the PR's changes can't reach
  --config-from <base|pr>
                     whose pairrun.yml to use (default base, so a PR can't
                     change how it's judged); pr for a comparison you trust,
                     like your last release against main
  --bisect           after a blocking regression, find the commit that introduced
                     it: measures a few of the PR's commits against base, only
                     the flows that regressed (same as "pairrun bisect")
  --coverage-cache <dir>
                     keep which files each flow loads in this folder (default:
                     pairrun's cache folder); pairrun runs only the flows a PR
                     reaches, and says "not covered" when it reaches none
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
  --pairs <n>        a fixed number of base/PR pairs (with --quick, runs per side,
                     1 to ${String(QUICK_RUNS)}, default ${String(QUICK_RUNS)}). Without it pairrun looks at the
                     results after ${listAnd(CHECKPOINTS.public)} pairs and stops as soon as every
                     blocking metric is decided
  --time-budget <minutes>
                     stop at the last checkpoint that keeps the whole run,
                     builds included, inside this many minutes
  --private          a private repository's machine: checkpoints at ${listAnd(CHECKPOINTS.private)}
                     pairs (the Action passes it)
  --no-memory        skip the memory check: after a full run, pairrun loops one
                     flow ${String(MEMORY_LOOPS)} times in one page, ${String(MEMORY_RUNS)} runs per side, to catch
                     memory that keeps growing (warns only)
  --load, --no-load  after a full run, load the API calls both sides' pages
                     made (fetch and XHR to the app) from 8 connections at
                     once, in paired 5-second bursts, and warn when the PR is
                     slower under load (pairrun.yml's load; warns only)
  --third-party <block|replay>
                     other sites: blocked (the default), or recorded once in
                     the warm-up runs and replayed to both sides, so a new
                     third-party script shows its cost (pairrun.yml's
                     network.third_party)
  --machine <i/n>    run only machine i's share of the pairs, of n machines (2 to
                     ${String(MAX_MACHINES)}), and save it for "pairrun combine", which gives the
                     result; there is then no early stop
  --out <dir>        where results are saved (default .pairrun)
  --json             print the result as JSON instead of the comment
  --github           on GitHub Actions: write the comment to the run's summary
                     page, add notes on the changed lines, and set the step's
                     outputs (the pairrun Action passes it)
  -h, --help         show this help

Exit codes: 0 pass (or warnings only), 1 blocking regression, 2 inconclusive,
3 pairrun error, 4 bad options, 130 stopped with Ctrl-C.`;

function thirdPartyArg(value: string | undefined): { thirdParty?: 'block' | 'replay' } {
  if (value === undefined) return {};
  if (value === 'block' || value === 'replay') return { thirdParty: value };
  throw new ConfigError(`--third-party must be block or replay, got "${value}"`);
}

function configFrom(value: string | undefined): 'base' | 'pr' {
  if (value === undefined || value === 'base' || value === 'pr') return value ?? 'base';
  throw new ConfigError(`--config-from must be base or pr, got "${value}"`);
}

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
        'build-cache': { type: 'string' },
        'coverage-cache': { type: 'string' },
        'all-flows': { type: 'boolean' },
        bisect: { type: 'boolean' },
        from: { type: 'string' },
        machine: { type: 'string' },
        'config-from': { type: 'string' },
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
        github: { type: 'boolean' },
        'time-budget': { type: 'string' },
        private: { type: 'boolean' },
        'third-party': { type: 'string' },
        load: { type: 'boolean' },
        'no-load': { type: 'boolean' },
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
  const budget = v['time-budget'] === undefined ? undefined : Number(v['time-budget']);
  if (budget !== undefined && !(Number.isFinite(budget) && budget > 0 && budget <= 24 * 60)) {
    throw new ConfigError(
      `--time-budget is in minutes: a number above 0, at most 1440, got "${v['time-budget'] ?? ''}"`,
    );
  }
  const common = {
    ...(pairs === undefined ? {} : { pairs }),
    ...(budget === undefined ? {} : { timeBudgetMinutes: budget }),
    privateRepo: v.private === true,
    ...(runMode === undefined ? {} : { runMode }),
    json: v.json === true,
    outDir: v.out ?? '.pairrun',
    memory: v['no-memory'] !== true,
    github: v.github === true,
    ...thirdPartyArg(v['third-party']),
    ...(v.load === true ? { load: true } : v['no-load'] === true ? { load: false } : {}),
  };
  if (v.load === true && v['no-load'] === true) {
    throw new ConfigError('Use either --load or --no-load, not both');
  }

  const urlFlags = (['base-url', 'pr-url', 'flow'] as const).filter((k) => v[k] !== undefined);
  const refFlags = (
    [
      'base',
      'pr',
      'config',
      'config-from',
      'keep',
      'study',
      'build-cache',
      'coverage-cache',
      'all-flows',
      'bisect',
      'from',
      'machine',
    ] as const
  ).filter((k) => v[k] !== undefined);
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
  if (v.from !== undefined && v.bisect !== true) {
    throw new ConfigError('--from is for "pairrun bisect": the saved result to start from');
  }
  const machine = v.machine === undefined ? undefined : parseMachineShare(v.machine);
  if (v.machine !== undefined && machine === undefined) {
    throw new ConfigError(
      `--machine is this machine and how many there are, like 2/4 (at most ${String(MAX_MACHINES)}), got "${v.machine}"`,
    );
  }
  if (machine !== undefined && v.bisect === true) {
    throw new ConfigError('--bisect works on one machine: leave out --machine');
  }
  return {
    mode: 'refs',
    ...common,
    ...(machine === undefined ? {} : { machine }),
    ...(v.bisect === true ? { bisect: v.from === undefined ? {} : { from: v.from } } : {}),
    base: v.base,
    pr: v.pr ?? 'HEAD',
    configFile: v.config ?? 'pairrun.yml',
    keep: v.keep === true,
    study: studySettings(v.study),
    ...(v['build-cache'] === undefined ? {} : { buildCache: v['build-cache'] }),
    ...(v['coverage-cache'] === undefined ? {} : { coverageCache: v['coverage-cache'] }),
    allFlows: v['all-flows'] === true,
    configFrom: configFrom(v['config-from']),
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
  /** GitHub's variables for `--github`; process.env when not given. */
  readonly env?: NodeJS.ProcessEnv;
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
  if (args.mode === 'urls') return runUrls(args, io, signal);
  if (args.machine !== undefined) return runPart(args, args.machine, io, signal);
  return args.bisect?.from === undefined
    ? runRefs(args, io, signal)
    : bisectSaved(args, args.bisect.from, io, signal);
}

async function runUrls(args: UrlArgs, io: CompareIo, signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  // The browser gets the URLs as given, a user name and password included;
  // everything printed or saved shows them without (spec J4).
  const baseUrl = hideCredentials(args.baseUrl);
  const prUrl = hideCredentials(args.prUrl);
  const runMode = args.runMode ?? 'full';
  const seed = `${args.baseUrl} ${args.prUrl}`;
  const checkpoints = runMode === 'full' ? checkpointPlan(args, started) : undefined;
  const pairs =
    args.pairs ?? (runMode === 'quick' ? QUICK_RUNS : (checkpoints?.at.at(-1) ?? DEFAULT_PAIRS));
  let plan = { mode: runMode, pairs: checkpoints?.at[0] ?? pairs };
  io.stderr(
    `pairrun: ${runMode === 'quick' ? `quick mode, ${String(pairs)} runs per side` : pairsWords(plan.pairs, checkpoints?.at)}, base ${baseUrl} vs PR ${prUrl}\n`,
  );
  const result = await compareUrls({
    baseUrl: args.baseUrl,
    prUrl: args.prUrl,
    flowFile: args.flowFile,
    pairs,
    mode: runMode,
    allow: args.allow,
    ...(args.thirdParty === undefined ? {} : { thirdParty: args.thirdParty }),
    ...(args.load === true && runMode !== 'quick' ? { load: DEFAULT_LOAD } : {}),
    outDir: dir,
    ...(checkpoints === undefined
      ? {}
      : {
          checkpoints: {
            ...checkpoints,
            decide: (soFar: ComparisonResult) =>
              decideAt(soFar, checkpoints.at, { seed, runMode: 'full' }),
            onCheckpoint: checkpointProgress(io, (next) => {
              plan = { ...plan, pairs: next };
            }),
          },
        }),
    onRun: progress(io, () => plan),
    memory: args.memory,
    onMemoryRun: memoryProgress(io),
    onLoadBurst: loadProgress(io),
    memoryEvidence: leakSuspected,
    ...(signal === undefined ? {} : { signal }),
  });
  const analyzed = analyzeRuns(result, seed, runMode, undefined, undefined, stoppedEarly(result));
  const { dropPairs } = analyzed;
  // Two URLs have no diff: only what got slower (F9) is added, no causes.
  const analysis = attachCauses(withStopNote(analyzed.analysis, result), {
    evidence: evidenceByFlow(result.runs),
  });
  const durationMs = Date.now() - started;
  const json = {
    schema: RESULT_SCHEMA,
    mode: 'urls',
    runMode,
    baseUrl,
    prUrl,
    flowFile: args.flowFile,
    pairs: result.pairs,
    ...(result.stop === undefined ? {} : { stop: result.stop }),
    browser: result.browser,
    durationMs,
    ...analysisJson(analysis),
    ...comparisonJson(result, dropPairs),
  };
  const rawPath = shownPath(args, saveResult(dir, json));
  const context: CommentContext = {
    pairs: result.pairs,
    ...(result.stop === undefined ? {} : { stop: result.stop }),
    browser: result.browser,
    durationMs,
    ...pairsContext(args),
    rawPath,
    compared: { kind: 'urls', baseUrl, prUrl },
    blockedHosts: blockedHosts(result.runs),
    ...(result.replay === undefined ? {} : { replay: { hosts: result.replay.hosts } }),
  };
  return print(args, io, analysis, context, json, dir);
}

async function runRefs(args: RefArgs, io: CompareIo, signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  const { result, secrets } = await measureRefs(args, io, dir, started, signal);
  return finishRefs(result, {
    args,
    io,
    dir,
    durationMs: Date.now() - started,
    bisect: (analysis) =>
      // F7: which commit did it, when asked (or run.bisect: auto). The result is saved already.
      bisectResult({
        ...bisectSettings(args, io, secrets, dir, started),
        analysis,
        setup: result.guessed !== undefined || result.configFrom === 'pr',
        wanted:
          (args.bisect !== undefined || result.config.run.bisect === 'auto') &&
          (args.bisect !== undefined || analysis.outcome === 'regression'),
        firstStepMs: (result.buildMs.pr ?? 0) + FIRST_STEP_MS,
        ...(signal === undefined ? {} : { signal }),
      }),
  });
}

/** One machine's share of a comparison (spec §13 E11): measured and saved, not judged. */
async function runPart(
  args: RefArgs,
  share: MachineShare,
  io: CompareIo,
  signal?: AbortSignal,
): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  const about = () => ({
    share,
    durationMs: Date.now() - started,
    ...(args.pairs === undefined ? {} : { pairsFixed: true }),
  });
  const save = (rest: Parameters<typeof savePart>[1] | object): void => {
    const file = savePart(dir, { ...about(), ...rest }, hideCredentials);
    io.stderr(`pairrun: saved ${relative(process.cwd(), file) || file}\n`);
  };
  const github = { env: io.env ?? process.env, log: io.stderr };
  try {
    const { result } = await measureRefs(args, io, dir, started, signal);
    save({ result: withBumps(result, io) });
  } catch (error) {
    if (signal?.aborted !== true) {
      const setup = setupHelpOf(error);
      save({
        error: {
          message: error instanceof Error ? error.message : String(error),
          exitCode: error instanceof ConfigError || isUsageError(error) ? EXIT.config : EXIT.error,
          ...(setup === undefined ? {} : { setup }),
        },
      });
      if (args.github) reportPartToGithub(dir, share, github);
    }
    throw error;
  }
  if (args.github) reportPartToGithub(dir, share, github, EXIT.pass);
  io.stdout(
    `Machine ${String(share.index)} of ${String(share.of)} is done. "pairrun combine" gives the result once all of them are.\n`,
  );
  return EXIT.pass;
}

/** The result with the package bumps worked out, and without the lockfiles they came from. */
function withBumps(result: CompareRefsResult, io: CompareIo): SavedRefsResult {
  if (result.kind !== 'compared' || result.lockfiles === undefined) return result;
  const { lockfiles, ...rest } = result;
  if (result.diff === undefined) return rest;
  return { ...rest, bumps: readBumps(lockfiles, parseDiff(result.diff), io) };
}

/** F10: the packages the PR bumped, from the lockfiles it changed. */
function readBumps(
  lockfiles: Parameters<typeof dependencyBumps>[0],
  diff: PrDiff,
  io: CompareIo,
): readonly Bump[] {
  const { bumps, unread } = dependencyBumps(lockfiles, diff);
  for (const path of unread) {
    io.stderr(`pairrun: note: couldn't read ${path}, so its package bumps aren't known\n`);
  }
  return bumps;
}

/** Builds and runs both commits, as the arguments say. */
async function measureRefs(
  args: RefArgs,
  io: CompareIo,
  dir: string,
  started: number,
  signal?: AbortSignal,
): Promise<{
  readonly result: CompareRefsResult;
  readonly secrets: Readonly<Record<string, string>>;
}> {
  // Known once pairrun.yml is read: it may say run.mode: quick.
  let plan: { mode: RunMode; pairs: number } = {
    mode: args.runMode ?? 'full',
    pairs: args.pairs ?? DEFAULT_PAIRS,
  };
  // I5: the repository's secrets, taken out of pairrun's own environment first.
  const secrets = takeSecrets(process.env);
  // Used only when the run turns out to be full (pairrun.yml may say quick).
  const checkpoints = checkpointPlan(args, started);
  let guess: GuessedSetup | undefined;
  let guessing = false;
  const result = await compareRefs({
    cwd: process.cwd(),
    secrets,
    base: args.base,
    pr: args.pr,
    configFile: args.configFile,
    ...(args.pairs === undefined ? {} : { pairs: args.pairs }),
    // Machines don't stop early (E11c), so together they run what the last checkpoint has.
    defaultPairs:
      args.machine === undefined ? DEFAULT_PAIRS : (checkpoints?.at.at(-1) ?? DEFAULT_PAIRS),
    ...(args.machine === undefined ? {} : { share: args.machine }),
    ...(args.runMode === undefined ? {} : { mode: args.runMode }),
    onPlan: (planned) => {
      plan = planned;
    },
    ...(checkpoints === undefined
      ? {}
      : {
          checkpoints: {
            ...checkpoints,
            decide: (soFar, { config, baseSha, prSha }) =>
              decideAt(soFar, checkpoints.at, {
                seed: `${baseSha} ${prSha}`,
                runMode: 'full',
                floors: floorsFrom(config.thresholds),
                noise: noiseFrom(config.noise),
              }),
            onCheckpoint: checkpointProgress(io, (next) => {
              plan = { ...plan, pairs: next };
            }),
          },
        }),
    outDir: dir,
    keepWorktrees: args.keep,
    study: args.study,
    ...(args.thirdParty === undefined ? {} : { thirdParty: args.thirdParty }),
    ...(args.load === undefined ? {} : { load: args.load }),
    ...(args.buildCache === undefined ? {} : { buildCache: args.buildCache }),
    ...(args.coverageCache === undefined ? {} : { coverageCache: args.coverageCache }),
    allFlows: args.allFlows,
    configFrom: args.configFrom,
    // A7: no pairrun.yml in either commit.
    guess: (input) => {
      guessing = true;
      return guessSetup(input);
    },
    onGuess: (guessed) => {
      guess = guessed;
    },
    log: (line) => {
      io.stderr(`${line}\n`);
    },
    onRun: progress(io, () => plan),
    memory: args.memory,
    onMemoryRun: memoryProgress(io),
    onLoadBurst: loadProgress(io),
    memoryEvidence: leakSuspected,
    ...(signal === undefined ? {} : { signal }),
  }).catch((error: unknown) => {
    // Both sides failed, or nothing could be guessed: what would fix it goes in the comment.
    const missing = error instanceof AppStageError ? error.missing : [];
    if (missing.length === 0 && !guessing) throw error;
    rememberSetup(error, {
      missing,
      guessed: guessing,
      ...(guess === undefined
        ? {}
        : {
            guess: guessContext(guess, args.configFile),
            ...(error instanceof AppStageError ? { example: guess.envExample } : {}),
          }),
    });
    throw error;
  });
  return { result, secrets };
}

/** What finishRefs needs besides the result. */
export interface FinishRefs {
  readonly args: PrintArgs & Pick<RefArgs, 'pairs' | 'timeBudgetMinutes' | 'bisect'>;
  readonly io: CompareIo;
  readonly dir: string;
  readonly durationMs: number;
  /** For a result pooled from several machines (§13 E11): which ones, and what to say about the rest. */
  readonly pooled?: Omit<PooledRefs, 'result' | 'durationMs'>;
  readonly bisect?: (analysis: ComparisonAnalysis) => Promise<{ readonly bisection?: Bisection }>;
}

/** Judges what was measured, saves it and prints it: the same for one machine and for several. */
export async function finishRefs(result: SavedRefsResult, how: FinishRefs): Promise<number> {
  const { args, io, dir, durationMs, pooled } = how;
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
    ...(result.guessed === undefined
      ? {}
      : { guessed: guessContext(result.guessed, result.configPath) }),
    startMode: result.config.app.mode,
    machine: result.machine,
    ...(pooled?.machines === undefined ? {} : { machines: pooled.machines }),
    buildMs: result.buildMs,
    ...(result.reusedBaseBuild === true ? { reusedBaseBuild: true } : {}),
    study: { label: studyLabel(result.study), ...result.study },
    ...(result.calibration === undefined ? {} : { calibration: result.calibration }),
    ...(result.selection === undefined ? {} : { selection: result.selection }),
  };
  const selection = commentSelection(result.selection);
  const guessed =
    result.guessed === undefined ? {} : { guess: guessContext(result.guessed, result.configPath) };

  if (result.kind === 'spare') {
    throw new Error('this machine had nothing to do: quick mode needs only the first one');
  }

  if (result.kind === 'not-run') {
    const analysis = notRunAnalysis({
      reason: result.selection.reason === 'ignored' ? 'ignored' : 'not-covered',
      files: result.selection.files ?? [],
    });
    const bisection = nothingFound(args, 'no-regression');
    const json = { ...setup, pairs: 0, durationMs, ...analysisJson(analysis), ...bisection };
    const rawPath = shownPath(args, saveResult(dir, json));
    const context: CommentContext = {
      pairs: 0,
      browser: '',
      durationMs,
      rawPath,
      compared,
      ...(selection === undefined ? {} : { selection }),
      ...(result.calibration === undefined ? {} : { calibration: result.calibration }),
      ...bisection,
    };
    return print(args, io, analysis, context, json, dir, result.configFrom);
  }

  if (result.kind === 'pr-failed') {
    const analysis = appFailureAnalysis({
      stage: result.stage,
      message: result.message,
      ...(result.missing === undefined ? {} : { missing: result.missing }),
    });
    const bisection = nothingFound(args, 'app-failed');
    const json = {
      ...setup,
      pairs: result.pairs,
      durationMs,
      ...analysisJson(analysis),
      ...bisection,
    };
    const rawPath = shownPath(args, saveResult(dir, json));
    const context: CommentContext = {
      pairs: result.pairs,
      browser: '',
      durationMs,
      rawPath,
      compared,
      ...guessed,
      ...(result.calibration === undefined ? {} : { calibration: result.calibration }),
      ...bisection,
    };
    return print(args, io, analysis, context, json, dir, result.configFrom);
  }

  const { comparison } = result;
  const analyzed = analyzeRuns(
    comparison,
    `${result.base.sha} ${result.pr.sha}`,
    result.mode,
    floorsFrom(result.config.thresholds),
    noiseFrom(result.config.noise),
    stoppedEarly(comparison),
  );
  const { dropPairs } = analyzed;
  const diff = result.diff === undefined ? undefined : parseDiff(result.diff);
  const withNotes = withStopNote(
    withOtelNote(
      withProbeNote(
        withMachines(analyzed.analysis, pooled),
        result.databaseProbe,
        spanSystems(comparison.runs),
      ),
      result.otelProbe,
    ),
    comparison,
  );
  // F10: the packages the PR bumped, from the lockfiles it changed.
  const bumps =
    result.bumps ??
    (diff === undefined || result.lockfiles === undefined
      ? []
      : readBumps(result.lockfiles, diff, io));
  const ignore = ignorePatterns(result.config, result.appDir);
  const analysis = attachCauses(withNotes, {
    ...(diff === undefined ? {} : { diff }),
    ...(bumps.length === 0 ? {} : { bumps }),
    ignored: (path) => matchesAny(path, ignore),
    appDir: result.appDir,
    evidence: evidenceByFlow(comparison.runs),
    ...(result.frontEndFiles === undefined ? {} : { frontEndFiles: result.frontEndFiles }),
  });
  const resets = comparison.runs.flatMap((run) =>
    run.kind === 'timing' && run.resetMs !== undefined ? [run.resetMs] : [],
  );
  const medianResetMs = resets.length === 0 ? undefined : median(resets);
  const otel = otelContext(comparison.runs);
  const json = {
    ...setup,
    ...(otel === undefined ? {} : { otel }),
    pairs: comparison.pairs,
    ...(comparison.stop === undefined ? {} : { stop: comparison.stop }),
    browser: result.browser,
    durationMs,
    ...(medianResetMs === undefined ? {} : { medianResetMs }),
    ...analysisJson(analysis),
    ...(diff === undefined ? {} : { changedFiles: changedFilesJson(diff) }),
    ...comparisonJson(comparison, dropPairs),
  };
  const rawPath = shownPath(args, saveResult(dir, json));
  const plannedShapes = Object.keys(comparison.queryPlans?.pr ?? {}).filter(
    (key) => comparison.queryPlans?.base[key] !== undefined,
  ).length;
  const context: CommentContext = {
    ...(otel === undefined ? {} : { otel }),
    ...guessed,
    ...(plannedShapes === 0 ? {} : { queryPlans: { shapes: plannedShapes } }),
    pairs: comparison.pairs,
    ...(comparison.stop === undefined ? {} : { stop: comparison.stop }),
    browser: result.browser,
    durationMs,
    ...pairsContext(args),
    rawPath,
    compared: { ...compared, ...(medianResetMs === undefined ? {} : { medianResetMs }) },
    blockedHosts: blockedHosts(comparison.runs),
    ...(pooled?.machines === undefined ? {} : { machines: pooled.machines }),
    ...(comparison.replay === undefined ? {} : { replay: { hosts: comparison.replay.hosts } }),
    ...(selection === undefined ? {} : { selection }),
    ...(result.calibration === undefined ? {} : { calibration: result.calibration }),
  };
  const extra = (await how.bisect?.(analysis)) ?? {};
  const full = { ...json, ...extra };
  if (extra.bisection !== undefined) saveResult(dir, full);
  return print(args, io, analysis, { ...context, ...extra }, full, dir, result.configFrom);
}

/** When a bisection was asked for and there is nothing to search (F7b). */
function nothingFound(
  args: Pick<RefArgs, 'bisect'>,
  nothing: NothingToBisect,
): { readonly bisection?: Bisection } {
  if (args.bisect === undefined) return {};
  return { bisection: { commits: 0, nothing, steps: [], answers: [], durationMs: 0 } };
}

/** The analysis with what the comment must say about machines that aren't in it (§13 E11g). */
export function withMachines(
  analysis: ComparisonAnalysis,
  pooled: Pick<PooledRefs, 'notes' | 'skipped'> | undefined,
): ComparisonAnalysis {
  if (pooled === undefined) return analysis;
  return {
    ...analysis,
    notes: [...pooled.notes, ...analysis.notes],
    skipped: [...analysis.skipped, ...pooled.skipped],
    outcome:
      pooled.skipped.length > 0 && analysis.outcome === 'pass' ? 'inconclusive' : analysis.outcome,
  };
}

/** What a step takes besides building the commit: two starts, two seeds, 8 pairs (F7f). */
const FIRST_STEP_MS = 90_000;

/** What every bisection needs, from the command's arguments. */
function bisectSettings(
  args: RefArgs,
  io: CompareIo,
  secrets: Readonly<Record<string, string>>,
  dir: string,
  started: number,
) {
  return {
    cwd: process.cwd(),
    base: args.base,
    pr: args.pr,
    configFile: args.configFile,
    secrets,
    outDir: dir,
    privateRepo: args.privateRepo,
    study: args.study,
    ...(args.thirdParty === undefined ? {} : { thirdParty: args.thirdParty }),
    ...(args.buildCache === undefined ? {} : { buildCache: args.buildCache }),
    ...(args.timeBudgetMinutes === undefined
      ? {}
      : { deadline: started + args.timeBudgetMinutes * 60_000 }),
    log: (line: string): void => {
      io.stderr(`${line}\n`);
    },
    onRun: (plan: { readonly mode: RunMode; readonly pairs: number }) => progress(io, () => plan),
  };
}

/** `pairrun bisect --from <result>` (F7, I2b): the search alone, for a result already there. */
async function bisectSaved(
  args: RefArgs,
  from: string,
  io: CompareIo,
  signal?: AbortSignal,
): Promise<number> {
  const started = Date.now();
  const dir = resultDir(args.outDir);
  const { analysis, context } = await bisectFrom(from, {
    ...bisectSettings(args, io, takeSecrets(process.env), dir, started),
    ...(signal === undefined ? {} : { signal }),
  });
  const json = {
    schema: RESULT_SCHEMA,
    mode: 'bisect',
    from,
    compared: context.compared,
    durationMs: Date.now() - started,
    ...analysisJson(analysis),
    bisection: context.bisection,
  };
  saveResult(dir, json);
  return print(args, io, analysis, context, json, dir, 'base');
}

/** A guessed setup (§13 A7), as the comment shows it. */
function guessContext(guess: GuessedSetup, path: string): GuessContext {
  return {
    path,
    text: guess.text,
    ...(guess.framework === undefined ? {} : { framework: guess.framework }),
    pages: guess.pages,
    newPages: guess.newPages,
    ...(guess.files[0] === undefined ? {} : { file: guess.files[0].path }),
  };
}

/**
 * The analysis, with a note when the app has a database but its queries
 * couldn't be counted (D3): the comment then has no database rows, and without
 * the note nothing would say why. `probe` is undefined when the app has no
 * database; then, and when the probe is on, the analysis is returned as it is.
 */
export function withProbeNote(
  analysis: ComparisonAnalysis,
  probe: { readonly on: boolean; readonly reason?: string; readonly spansOnly?: true } | undefined,
  /** The runs' queries came from OpenTelemetry spans instead (D6d). */
  fromSpans = false,
): ComparisonAnalysis {
  if (probe === undefined || probe.on || (probe.spansOnly === true && fromSpans)) return analysis;
  const none = probe.spansOnly === true ? ', and none arrived' : '';
  const reason = probe.reason === undefined ? '' : `: ${probe.reason}${none}`;
  return {
    ...analysis,
    notes: [
      ...analysis.notes,
      fromSpans
        ? `The database's log wasn't read${reason}. Its queries were counted from OpenTelemetry spans.`
        : `Database queries weren't counted${reason === '' ? '.' : reason}`,
    ],
  };
}

/** The analysis, with a note when a side's OpenTelemetry receiver couldn't start (D6f). */
export function withOtelNote(
  analysis: ComparisonAnalysis,
  probe: { readonly on: boolean; readonly reason?: string } | undefined,
): ComparisonAnalysis {
  if (probe === undefined || probe.on || probe.reason === undefined) return analysis;
  return {
    ...analysis,
    notes: [...analysis.notes, `Server spans weren't collected: ${probe.reason}`],
  };
}

/** Whether any measured run's queries came from a database's spans (D6d). */
function spanSystems(runs: readonly RunRecord[]): boolean {
  return runs.some(
    (run) => run.kind === 'timing' && Object.keys(run.metrics?.spans?.systems ?? {}).length > 0,
  );
}

/**
 * Each side's spans over its measured runs (D6f), or undefined when no run had a receiver.
 */
export function otelContext(runs: readonly RunRecord[]): OtelContext | undefined {
  const measured = runs.filter((run) => run.kind === 'timing' && run.metrics?.spans !== undefined);
  if (measured.length === 0) return undefined;
  const side = (name: 'base' | 'pr'): SideOtel => {
    const own = measured.filter((run) => run.side === name);
    const systems = new Set<string>();
    const from = new Set<'app' | 'pairrun'>();
    let spans = 0;
    let calls = false;
    for (const run of own) {
      const summary = run.metrics?.spans;
      if (summary === undefined) continue;
      spans += summary.count;
      for (const [system, source] of Object.entries(summary.systems)) {
        systems.add(system);
        from.add(source);
      }
      if (summary.calls !== undefined) {
        calls = true;
        from.add(summary.calls);
      }
    }
    return {
      spans,
      systems: [...systems].sort(),
      calls,
      ...(from.size === 0 ? {} : { from: from.size === 2 ? 'both' : [...from][0] }),
    };
  };
  return { base: side('base'), pr: side('pr') };
}

/**
 * The checkpoints of a full run whose number of pairs wasn't fixed (E7b, E8): public or private,
 * and the time budget's end (E7d). undefined with `--pairs`.
 */
export function checkpointPlan(
  args: Pick<CommonArgs, 'pairs' | 'privateRepo' | 'timeBudgetMinutes'>,
  started: number,
): { readonly at: readonly number[]; readonly deadline?: number } | undefined {
  if (args.pairs !== undefined) return undefined;
  const at = CHECKPOINTS[args.privateRepo ? 'private' : 'public'];
  return {
    at,
    ...(args.timeBudgetMinutes === undefined
      ? {}
      : { deadline: started + args.timeBudgetMinutes * 60_000 }),
  };
}

/**
 * The decision at a checkpoint (E7b): the pairs so far, analysed as the final analysis would
 * (same seed, thresholds and calibration, speed checks so far), with the interim rule before the
 * last checkpoint, then `checkpointDecision`.
 */
export function decideAt(
  soFar: ComparisonResult,
  at: readonly number[],
  how: {
    readonly seed: string;
    readonly runMode: RunMode;
    readonly floors?: Partial<Record<TimingMetricName, number>>;
    readonly noise?: AnalyzeComparisonOptions['noise'];
  },
): CheckpointChoice {
  // Interim before the last checkpoint; at the last one the normal rule, as in the final analysis.
  const interim = soFar.pairs < (at.at(-1) ?? soFar.pairs);
  const { analysis } = analyzeRuns(soFar, how.seed, how.runMode, how.floors, how.noise, interim);
  const decision = checkpointDecision(analysis, soFar.pairs, at);
  // At the last checkpoint the runner stops anyway and keeps only the undecided metrics.
  if (!decision.stop || decision.reason === 'last-checkpoint') {
    return { stop: false, undecided: decision.undecided };
  }
  return { stop: true, reason: decision.reason, undecided: decision.undecided };
}

/** True when a run with checkpoints stopped before its last one: its verdicts are interim (E7c). */
export function stoppedEarly(result: Pick<ComparisonResult, 'stop'>): boolean {
  return result.stop !== undefined && result.stop.reason !== 'last-checkpoint';
}

/** The analysis, with the "too noisy today" note when the run stopped for that (E7c). */
function withStopNote(
  analysis: ComparisonAnalysis,
  result: Pick<ComparisonResult, 'stop' | 'pairs'>,
): ComparisonAnalysis {
  const { stop } = result;
  if (stop?.reason !== 'noise-too-high' || stop.undecided.length === 0) return analysis;
  const last = stop.checkpoints.at(-1) ?? result.pairs;
  return {
    ...analysis,
    notes: [...analysis.notes, noiseTooHighNote(result.pairs, stop.undecided, last)],
  };
}

/** "20 pairs (30 or 40 if still unclear)", or "20 pairs" without more checkpoints. */
function pairsWords(first: number, at: readonly number[] | undefined): string {
  const more = (at ?? []).filter((n) => n > first).map(String);
  if (more.length === 0) return `${String(first)} pairs`;
  const or =
    more.length === 1 ? more[0] : `${more.slice(0, -1).join(', ')} or ${more.at(-1) ?? ''}`;
  return `${String(first)} pairs (${or ?? ''} if still unclear)`;
}

/** "20, 30 and 40". */
function listAnd(items: readonly number[]): string {
  const words = items.map(String);
  return words.length <= 1
    ? words.join('')
    : `${words.slice(0, -1).join(', ')} and ${words.at(-1) ?? ''}`;
}

/** A progress line per checkpoint (E7b); `goOn` gets the next checkpoint when the run goes on. */
function checkpointProgress(
  io: CompareIo,
  goOn: (next: number) => void,
): (event: CheckpointEvent) => void {
  return (event) => {
    const open = event.undecided.length;
    const still = `${String(open)} blocking metric${open === 1 ? '' : 's'} still open`;
    let line: string;
    if (event.next !== undefined) {
      goOn(event.next);
      line = `${still}, going on to ${String(event.next)}`;
    } else {
      line = {
        'all-decided': 'every blocking metric decided, stopping',
        'regression-found': `a blocking regression found (${still}), stopping`,
        'noise-too-high': `${still}, too noisy to decide even with more pairs, stopping`,
        'last-checkpoint': 'last checkpoint, stopping',
        'time-cap': `${still}, but more pairs wouldn't fit in the time budget, stopping`,
        'nothing-to-decide': 'no blocking metric to decide, stopping',
      }[event.reason ?? 'last-checkpoint'];
    }
    io.stderr(`pairrun: checkpoint ${String(event.pairs)} pairs: ${line}\n`);
  };
}

/** pairrun.yml's `thresholds` (lowercase names) as the analysis's floors. */
export function floorsFrom(thresholds: ThresholdFloors): Partial<Record<TimingMetricName, number>> {
  const floors: Partial<Record<TimingMetricName, number>> = {};
  if (thresholds.lcp !== undefined) floors.LCP = thresholds.lcp;
  if (thresholds.cls !== undefined) floors.CLS = thresholds.cls;
  if (thresholds.fcp !== undefined) floors.FCP = thresholds.fcp;
  if (thresholds.ttfb !== undefined) floors.TTFB = thresholds.ttfb;
  return floors;
}

/** pairrun.yml's `noise` (G6) on the analysis's difference scale: log shifts for times. */
export function noiseFrom(levels: NoiseLevels): AnalyzeComparisonOptions['noise'] {
  const names = {
    lcp: 'LCP',
    cls: 'CLS',
    fcp: 'FCP',
    ttfb: 'TTFB',
    main_thread_cpu: 'Main-thread CPU',
    server_cpu: 'Server CPU',
  } as const satisfies Record<NoiseMetric, TimingMetricName>;
  const noise: Record<string, Partial<Record<TimingMetricName, number>>> = {};
  for (const [flow, spreads] of Object.entries(levels)) {
    const metrics: Partial<Record<TimingMetricName, number>> = {};
    for (const [key, value] of Object.entries(spreads) as [NoiseMetric, number][]) {
      metrics[names[key]] = key === 'cls' ? value : percentToLogShift(value);
    }
    noise[flow] = metrics;
  }
  return noise;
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
    ...(analysis.serverMemory === undefined ? {} : { serverMemory: analysis.serverMemory }),
    ...(analysis.load === undefined ? {} : { load: analysis.load }),
    skipped: analysis.skipped,
    notes: analysis.notes,
    ...(analysis.diagnostics === undefined ? {} : { diagnostics: analysis.diagnostics }),
    ...(analysis.notCovered === undefined ? {} : { notCovered: analysis.notCovered }),
    ...(analysis.notRun === undefined ? {} : { notRun: analysis.notRun }),
  };
}

/** Each flow's evidence for the cause finder (F2): its runs that recorded some, per side. */
export function evidenceByFlow(runs: readonly RunRecord[]): FlowEvidence[] {
  interface Entry {
    readonly base: NonNullable<RunRecord['evidence']>[];
    readonly pr: NonNullable<RunRecord['evidence']>[];
    readonly queries: { readonly base: RunQueries[]; readonly pr: RunQueries[] };
    readonly calls: { readonly base: RunQueries[]; readonly pr: RunQueries[] };
    readonly serverCpu: { readonly base: CpuProfileSummary[]; readonly pr: CpuProfileSummary[] };
    readonly handlers: { readonly base: HandlerTime[][]; readonly pr: HandlerTime[][] };
    readonly serverRan: NonNullable<RunRecord['serverCoverage']>['ran'][];
    readonly serverLoaded: Set<string>;
  }
  const flows = new Map<string, Entry>();
  for (const run of runs) {
    const queries = run.failure === undefined ? run.metrics?.queries : undefined;
    const calls = run.failure === undefined ? run.metrics?.serverCalls : undefined;
    const handlers = run.failure === undefined ? run.metrics?.handlers : undefined;
    const serverProfile = run.failure === undefined ? run.serverProfile : undefined;
    const serverRan =
      run.failure === undefined && run.side === 'pr' ? run.serverCoverage?.ran : undefined;
    if (
      serverRan === undefined &&
      run.evidence === undefined &&
      queries === undefined &&
      calls === undefined &&
      handlers === undefined &&
      serverProfile === undefined
    )
      continue;
    let entry = flows.get(run.flow);
    if (entry === undefined) {
      entry = {
        base: [],
        pr: [],
        queries: { base: [], pr: [] },
        calls: { base: [], pr: [] },
        serverCpu: { base: [], pr: [] },
        handlers: { base: [], pr: [] },
        serverRan: [],
        serverLoaded: new Set(),
      };
      flows.set(run.flow, entry);
    }
    if (run.evidence !== undefined) entry[run.side].push(run.evidence);
    if (serverProfile !== undefined) entry.serverCpu[run.side].push(serverProfile);
    if (serverRan !== undefined) entry.serverRan.push(serverRan);
    if (serverRan !== undefined) {
      for (const source of run.serverCoverage?.loaded ?? []) entry.serverLoaded.add(source);
    }
    if (queries !== undefined) entry.queries[run.side].push(queries);
    if (calls !== undefined) entry.calls[run.side].push(callsAsQueries(calls));
    // Not the warm-ups: a first request compiles and connects.
    if (handlers !== undefined && run.pair >= 0) entry.handlers[run.side].push([...handlers]);
  }
  return [...flows].map(
    ([flow, { base, pr, queries, calls, serverCpu, handlers, serverRan, serverLoaded }]) => ({
      flow,
      base,
      pr,
      ...(queries.pr.length === 0 ? {} : { queries }),
      ...(calls.pr.length === 0 ? {} : { calls }),
      ...(serverCpu.pr.length === 0 || serverCpu.base.length === 0 ? {} : { serverCpu }),
      ...(handlers.pr.length === 0 || handlers.base.length === 0 ? {} : { handlers }),
      ...(serverRan.length === 0 ? {} : { serverRan }),
      ...(serverLoaded.size === 0 ? {} : { serverLoaded: [...serverLoaded].sort() }),
    }),
  );
}

/** A run's server calls in the shape of queries, with their stacks (for the cause finder). */
function callsAsQueries(calls: RunServerCalls): RunQueries {
  return {
    steps: calls.steps.map((step) => ({
      step: step.step,
      ms: step.ms,
      queries: step.calls.map(({ key, ...rest }) => ({ sql: key, ...rest })),
    })),
  };
}

/** Which flows ran (B6f), as the comment shows it; nothing when selection was off. */
export function commentSelection(
  selection: SelectionSummary | undefined,
): CommentSelection | undefined {
  if (selection === undefined || selection.reason === 'off') return undefined;
  return {
    reason: selection.reason,
    ...(selection.coverageFrom === undefined ? {} : { coverageFrom: selection.coverageFrom }),
    ran: selection.ran,
    notRun: selection.notRun,
    ...(selection.server === true ? { server: true as const } : {}),
    ...(selection.unknown === undefined ? {} : { unknown: selection.unknown }),
  };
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
    // D3.4: tables, indexes and scan kinds only; never a query's text or values.
    ...(result.queryPlans === undefined ? {} : { queryPlans: result.queryPlans }),
    // §13 D5: every burst's numbers; endpoints by key only (IDs and secrets replaced).
    ...(result.load === undefined ? {} : { loadRuns: result.load }),
    // §13 C7: counts per host; no bodies.
    ...(result.replay === undefined ? {} : { replay: result.replay }),
  };
}

/** Where the result goes. */
export type PrintArgs = Pick<CommonArgs, 'json' | 'github'>;

function print(
  args: PrintArgs,
  io: CompareIo,
  analysis: ComparisonAnalysis,
  context: CommentContext,
  json: unknown,
  dir: string,
  configFrom?: 'base' | 'pr',
): number {
  const comment = hideCredentials(formatComment(analysis, context));
  // Next to result.json, so the uploaded raw files have the comment too (I4).
  writeFileSync(join(dir, 'comment.md'), comment);
  writeHtml(dir, comment, analysis, json);
  // F7: `pairrun bisect --from` starts from this.
  if (context.compared.kind === 'commits') {
    saveReport(dir, analysis, context, configFrom);
  }
  const exitCode = exitCodeFor(analysis.outcome);
  if (args.json) {
    io.stdout(`${hideCredentials(JSON.stringify(json, null, 2))}\n`);
  } else {
    io.stdout(comment);
    io.stdout(`\n${hideCredentials(summaryLine(analysis))}\n`);
  }
  if (args.github) {
    reportToGithub(
      {
        analysis,
        comment,
        resultDir: dir,
        exitCode,
        context,
        ...(configFrom === undefined ? {} : { configFrom }),
      },
      { env: io.env ?? process.env, log: io.stderr },
    );
  }
  return exitCode;
}

/** Pictures in the HTML report: at most this many, each at most this big. */
const MAX_HTML_SCREENSHOTS = 40;
const MAX_SCREENSHOT_BYTES = 2_000_000;

/**
 * `pairrun-report.html` next to result.json (J8): the comment, a chart of every
 * timing run, and the screenshots, in one file that opens anywhere.
 */
function writeHtml(
  dir: string,
  comment: string,
  analysis: ComparisonAnalysis,
  json: unknown,
): void {
  const runs = (json as { runs?: readonly HtmlRun[] }).runs ?? [];
  const wanted: { label: string; path: string }[] = [];
  for (const flow of analysis.diagnostics ?? []) {
    for (const shot of flow.screenshots) {
      const step = shot.step === '' ? flow.flow : `${flow.flow} › ${shot.step}`;
      if (shot.base !== undefined) wanted.push({ label: `${step} · base`, path: shot.base });
      if (shot.pr !== undefined) wanted.push({ label: `${step} · PR`, path: shot.pr });
    }
  }
  for (const issue of analysis.flowIssues) {
    const path = issue.failure?.screenshot;
    if (path !== undefined) wanted.push({ label: `${issue.flow} · failed`, path });
  }
  const screenshots: HtmlScreenshot[] = [];
  for (const { label, path } of wanted.slice(0, MAX_HTML_SCREENSHOTS)) {
    try {
      const file = pictureIn(dir, path);
      if (file === undefined || statSync(file).size > MAX_SCREENSHOT_BYTES) continue;
      screenshots.push({
        label,
        src: `data:image/png;base64,${readFileSync(file).toString('base64')}`,
      });
    } catch {
      // A picture that wasn't saved is left out.
    }
  }
  writeFileSync(
    join(dir, 'pairrun-report.html'),
    htmlReport({ title: hideCredentials(summaryLine(analysis)), comment, runs, screenshots }),
  );
}

/**
 * A picture's file, when it's really inside the results folder. Anything else is left out: the
 * paths in a machine's part come from a job that ran the PR's code (§13 E11h).
 */
function pictureIn(dir: string, path: string): string | undefined {
  const root = realpathSync(dir);
  for (const candidate of [path, join(dir, path)]) {
    try {
      const file = realpathSync(candidate);
      const inside = relative(root, file);
      if (inside !== '' && !inside.startsWith('..') && !isAbsolute(inside)) return file;
    } catch {
      // Not there: try the next.
    }
  }
  return undefined;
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
          : run.browserNotLooped !== undefined
            ? `server only (the pages load whole)${serverHeapWords(run.serverHeapMb)}`
            : `heap ${heap} MB${serverHeapWords(run.serverHeapMb)}`;
    const which =
      run.evidence === true
        ? 'memory evidence'
        : `memory ${String(run.pair + 1)}/${String(MEMORY_RUNS)}`;
    io.stderr(
      `  [${String(run.sequence + 1).padStart(3)}] ${run.flow} · ${which} · ${run.side.padEnd(4)} ${outcome}\n`,
    );
  };
}

/** `  load · pr   3/8 · 1,204 requests, p50 4.1 ms, p95 9.8 ms, 0 failed` (§13 D5). */
function loadProgress(io: CompareIo): (burst: BurstResult) => void {
  return (burst) => {
    const which = burst.pair < 0 ? 'warm-up' : String(burst.pair + 1);
    const outcome =
      burst.failure !== undefined
        ? `couldn't run: ${shorten(hideCredentials(burst.failure), 100)}`
        : `${burst.requests.toLocaleString('en-US')} requests, p50 ${String(burst.p50)} ms, p95 ${String(burst.p95)} ms, ${String(burst.failed)} failed`;
    io.stderr(`  load · ${burst.side.padEnd(4)} ${which} · ${outcome}\n`);
  };
}

/** `, server 41.2 … 44.0 MB` for a memory run that read the server's heap (§13 D4.2). */
function serverHeapWords(readings: readonly number[] | undefined): string {
  if (readings === undefined || readings.length === 0) return '';
  const first = readings[0] ?? 0;
  const last = readings.at(-1) ?? first;
  return `, server ${first.toFixed(1)} … ${last.toFixed(1)} MB`;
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

/**
 * Where the comment says the raw samples are: the saved file, or with `--github`, the
 * uploaded artifact's name (I4), since the runner's own folder means nothing on the PR.
 */
function shownPath(args: PrintArgs, saved: string): string {
  return args.github ? 'result.json in the pairrun-results artifact' : saved;
}

/** Saves every sample and the analysis, so every printed number can be traced (working rule 4). */
function saveResult(dir: string, json: unknown): string {
  const file = join(dir, 'result.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${hideCredentials(JSON.stringify(json, null, 2))}\n`);
  return relative(process.cwd(), file) || file;
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** How the pair count was chosen, for the comment's "How this was measured" line (G2b). */
function pairsContext(
  args: Pick<CommonArgs, 'pairs' | 'timeBudgetMinutes'>,
): Pick<CommentContext, 'pairsFixed' | 'timeBudgetMinutes'> {
  return {
    ...(args.pairs === undefined ? {} : { pairsFixed: true }),
    ...(args.timeBudgetMinutes === undefined ? {} : { timeBudgetMinutes: args.timeBudgetMinutes }),
  };
}
