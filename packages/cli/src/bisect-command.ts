/**
 * `pairrun bisect` (spec §13 F7): which commit of the PR introduced each ⛔. The search itself is
 * @pairrun/analysis's BisectSearch; here each step is a small comparison (`compareRefs` with
 * `bisect`) of one commit against its merge base, and its runs become verdicts.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseReport } from '@pairrun/action';
import {
  BISECT_CHECKPOINTS,
  BisectSearch,
  judgeShift,
  MAX_BISECT_COMMITS,
  pairedDifferences,
  SLOW_QUERY_MIN_PAIRS,
  slowQueryFindings,
  type Bisection,
  type BisectStep,
  type BisectTarget,
  type ComparedShape,
  type ComparisonAnalysis,
  type NothingToBisect,
  type SampleRun,
  type StepVerdict,
} from '@pairrun/analysis';
import { bisectTargets, findingKey, nothingToBisect, type CommentContext } from '@pairrun/report';
import {
  AppStageError,
  bisectPlan,
  compareRefs,
  QUICK_RUNS,
  type BisectPlan,
  type ComparisonResult,
  type RunMode,
  type RunRecord,
  type StudySettings,
} from '@pairrun/runner';

import { ConfigError } from './config-error.js';
import { analyzeRuns, sampleRuns } from './run-analysis.js';

export const BISECT_USAGE = `Usage: pairrun bisect --base <ref> [--pr <ref>] [--from <result>] [options]

Finds the commit that introduced a blocking regression. It compares the two
commits as "pairrun compare" does, then measures a few of the commits between
them against the merge base, by binary search: only the flows that regressed,
with as few pairs as settle it. About 3 of 6 commits, 7 of 100.

  --base <ref>       the branch to compare against, e.g. main
  --pr <ref>         the newest commit (default HEAD)
  --from <result>    start from a result pairrun saved (its folder, like
                     .pairrun/compare-…, or its report.json) instead of
                     comparing first. It must be of the same two commits
  --build-cache <dir>
                     keep base's build and the last 3 commits' builds here, and
                     reuse them next time (plain commands only)
  --time-budget <minutes>
                     don't start a step that wouldn't end inside this

Merge commits aren't measured, and a commit that doesn't build or start is
skipped; the answer says so when it matters. Every other option of
"pairrun compare" works too, and the exit code is the comparison's.`;

/** Before the first step, how long one may take when nothing is known: a build and 8 pairs. */
const UNKNOWN_STEP_MS = 4 * 60_000;

export interface BisectSettings {
  readonly cwd: string;
  readonly base: string;
  readonly pr: string;
  readonly configFile: string;
  readonly secrets: Readonly<Record<string, string>>;
  /** The result's folder: each step's runs are saved in `bisect/` there. */
  readonly outDir: string;
  readonly privateRepo: boolean;
  readonly study: StudySettings;
  readonly thirdParty?: 'block' | 'replay';
  readonly buildCache?: string;
  /** No step starts that wouldn't end by then, in ms since 1970 (F7f). */
  readonly deadline?: number;
  readonly log: (line: string) => void;
  /** Progress per run, for a step's plan. */
  readonly onRun?: (plan: {
    readonly mode: RunMode;
    readonly pairs: number;
  }) => (run: RunRecord) => void;
  readonly signal?: AbortSignal;
}

/** What a result gets on top: the PR's number of commits on a ⛔, and the bisection when asked. */
export interface BisectExtra {
  readonly prCommits?: number;
  readonly bisection?: Bisection;
}

/**
 * After a comparison: with a ⛔, how many commits the PR has (so the comment can offer to
 * bisect), and the bisection itself when it's `wanted`. Never throws, except when stopped with
 * Ctrl-C: the comparison's own result must not be lost.
 */
export async function bisectResult(
  options: BisectSettings & {
    readonly analysis: ComparisonAnalysis;
    /** The PR sets pairrun up, or pairrun guessed the setup: nothing earlier to compare with. */
    readonly setup: boolean;
    readonly wanted: boolean;
    readonly firstStepMs?: number;
  },
): Promise<BisectExtra> {
  const { analysis, setup, wanted, log } = options;
  const targets = bisectTargets(analysis);
  const nothing = (why: NothingToBisect, commits = 0): BisectExtra => {
    if (!wanted) return commits > 0 ? { prCommits: commits } : {};
    log(`pairrun: not bisected: ${nothingToBisect(why)}`);
    return { bisection: { commits, nothing: why, steps: [], answers: [], durationMs: 0 } };
  };
  if (targets.length === 0) return nothing('no-regression');
  if (setup) return nothing('setup');
  let plan: BisectPlan;
  try {
    plan = await bisectPlan({ ...options, maxCommits: MAX_BISECT_COMMITS });
  } catch (error) {
    log(`pairrun: note: couldn't list the PR's commits: ${message(error)}`);
    return wanted
      ? { bisection: { commits: 0, steps: [], answers: [], stopped: 'error', durationMs: 0 } }
      : {};
  }
  const commits = plan.commits.length;
  if (commits <= 1) return nothing('one-commit', commits);
  if (commits > MAX_BISECT_COMMITS) return nothing('too-many-commits', commits);
  if (!wanted) return { prCommits: commits };
  return { prCommits: commits, bisection: await search(options, plan, targets) };
}

/** Reads a saved result (I2b), checks it's of the same two commits, and bisects it. */
export async function bisectFrom(
  from: string,
  settings: BisectSettings,
): Promise<{ readonly analysis: ComparisonAnalysis; readonly context: CommentContext }> {
  const file = existsSync(from) && statSync(from).isDirectory() ? join(from, 'report.json') : from;
  if (!existsSync(file)) {
    throw new ConfigError(
      `--from: there is no ${file}. Give a result folder like .pairrun/compare-…`,
    );
  }
  const parsed = parseReport(readFileSync(file));
  if (!parsed.ok) throw new ConfigError(`--from: can't use ${file}: ${parsed.reason}`);
  const { report } = parsed;
  if (report.kind !== 'result' || report.context.compared.kind !== 'commits') {
    throw new ConfigError(`--from: ${file} isn't the result of comparing two commits`);
  }
  const { base, pr } = report.context.compared;
  const setup = report.configFrom === 'pr' || report.context.guess !== undefined;
  if (setup) {
    // Neither commit may have a pairrun.yml to read: say why there's nothing to do instead.
    const extra = await bisectResult({
      ...settings,
      analysis: report.analysis,
      setup,
      wanted: true,
    });
    return { analysis: report.analysis, context: { ...report.context, ...extra } };
  }
  const plan = await bisectPlan({ ...settings, maxCommits: 0 });
  if (base.sha !== plan.baseSha || pr.sha !== plan.headSha) {
    throw new ConfigError(
      `--from: ${file} compares ${base.sha.slice(0, 7)} and ${pr.sha.slice(0, 7)}, but --base and --pr are ${plan.baseSha.slice(0, 7)} and ${plan.headSha.slice(0, 7)}`,
    );
  }
  const extra = await bisectResult({
    ...settings,
    analysis: report.analysis,
    setup,
    wanted: true,
  });
  return { analysis: report.analysis, context: { ...report.context, ...extra } };
}

async function search(
  options: BisectSettings & { readonly firstStepMs?: number },
  plan: BisectPlan,
  targets: readonly BisectTarget[],
): Promise<Bisection> {
  const { log, signal } = options;
  const started = Date.now();
  const finder = new BisectSearch(plan.commits, targets);
  const steps: BisectStep[] = [];
  const total = plan.commits.length;
  // The first guess, then the slowest commit measured so far, as if it took every pair.
  let longest = options.firstStepMs ?? UNKNOWN_STEP_MS;
  let measured = 0;
  let stopped: Bisection['stopped'];
  // Base's build is worth keeping between steps even when nothing is kept afterwards.
  const scratch =
    options.buildCache === undefined && plan.config.app.mode === 'commands'
      ? mkdtempSync(join(tmpdir(), 'pairrun-bisect-'))
      : undefined;
  const buildCache = options.buildCache ?? scratch;
  log(
    `pairrun: bisecting ${String(total)} commits for ${String(targets.length)} ${targets.length === 1 ? 'regression' : 'regressions'}, about ${String(finder.stepsLeft)} to measure`,
  );
  try {
    for (let next = finder.next(); next !== undefined; next = finder.next()) {
      if (options.deadline !== undefined && Date.now() + longest > options.deadline) {
        log('pairrun: the next commit would not fit in the time budget, stopping the search');
        stopped = 'time';
        break;
      }
      const { index } = next;
      const commit = plan.commits[index - 1];
      if (commit === undefined) break;
      const began = Date.now();
      log(
        `pairrun: bisect step ${String(steps.length + 1)}: commit ${String(index)} of ${String(total)}, ${commit.sha.slice(0, 7)} ${commit.subject}`,
      );
      const about = { index, sha: commit.sha, subject: commit.subject };
      const outcome = await measure(
        options,
        plan,
        commit.sha,
        next.targets,
        index,
        buildCache,
      ).catch((error: unknown) => {
        if (signal?.aborted === true) throw error;
        // Before a merge of the target branch a commit has an older base, which may not run.
        const olderBase = plan.commits.slice(index).some((c) => c.kind === 'merge');
        if (error instanceof AppStageError && olderBase) return { skipped: error.stage };
        log(`pairrun: the search stopped on an error: ${message(error)}`);
        return undefined;
      });
      const durationMs = Date.now() - began;
      if (outcome === undefined) {
        stopped = 'error';
        break;
      }
      if ('skipped' in outcome) {
        finder.skip(index, outcome.skipped);
        steps.push({ ...about, skipped: outcome.skipped, durationMs, results: [] });
        log(`pairrun: commit ${String(index)} is skipped: it failed (${outcome.skipped})`);
        continue;
      }
      const most = durationMs * outcome.couldTake;
      longest = measured++ === 0 ? most : Math.max(longest, most);
      finder.record(index, outcome.results);
      steps.push({ ...about, pairs: outcome.pairs, durationMs, results: outcome.results });
      for (const result of outcome.results) {
        const name = targets.find((t) => t.key === result.key)?.name ?? result.key;
        log(`pairrun: commit ${String(index)}: ${name}: ${result.verdict}`);
      }
    }
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
  const answers = finder.answers();
  if (stopped === undefined && answers.some((a) => a.range?.why === 'stopped')) stopped = 'steps';
  return {
    commits: total,
    steps,
    answers,
    ...(stopped === undefined ? {} : { stopped }),
    durationMs: Date.now() - started,
  };
}

type Measured =
  | { readonly skipped: Exclude<BisectStep['skipped'], undefined> }
  | {
      readonly pairs: number;
      /** How many times longer a step with every pair could take, at most. */
      readonly couldTake: number;
      readonly results: readonly StepVerdict[];
    };

/** One step (F7d): the commit against its merge base, on the targets' flows. */
async function measure(
  options: BisectSettings,
  plan: BisectPlan,
  sha: string,
  targets: readonly BisectTarget[],
  index: number,
  buildCache: string | undefined,
): Promise<Measured> {
  // Counts need no timing. A slower query is judged on its time per execution: full mode.
  const quick = targets.every((t) => t.finding !== undefined && t.finding !== 'slow-query');
  const mode: RunMode = quick ? 'quick' : 'full';
  const at = BISECT_CHECKPOINTS[options.privateRepo ? 'private' : 'public'];
  const last = at.at(-1) ?? 0;
  const dir = join(options.outDir, 'bisect', `${String(index)}-${sha.slice(0, 7)}`);
  const judge = (result: ComparisonResult, final: boolean) =>
    stepVerdicts(result, targets, { seed: `${plan.baseSha} ${sha}`, mode, final });
  const result = await compareRefs({
    cwd: options.cwd,
    base: plan.baseSha,
    pr: sha,
    configFile: options.configFile,
    secrets: options.secrets,
    defaultPairs: last,
    mode,
    ...(quick
      ? {}
      : {
          checkpoints: {
            at,
            decide: (soFar) => {
              const open = judge(soFar, false).filter((v) => v.verdict === undefined);
              return open.length === 0
                ? { stop: true, reason: 'all-decided' }
                : { stop: false, undecided: open.map((v) => v.key) };
            },
          },
        }),
    outDir: dir,
    memory: false,
    load: false,
    study: options.study,
    ...(options.thirdParty === undefined ? {} : { thirdParty: options.thirdParty }),
    ...(buildCache === undefined ? {} : { buildCache }),
    bisect: {
      config: plan.config,
      flowsFrom: plan.headSha,
      flows: [...new Set(targets.map((t) => t.flow))],
    },
    log: options.log,
    ...(options.onRun === undefined
      ? {}
      : { onRun: options.onRun({ mode, pairs: quick ? QUICK_RUNS : last }) }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.kind === 'pr-failed') return { skipped: result.stage };
  if (result.kind !== 'compared') throw new Error('nothing was measured');
  const { comparison } = result;
  const results = judge(comparison, true).map(({ key, verdict, shift }): StepVerdict => ({
    key,
    verdict: verdict ?? 'unclear',
    ...(shift === undefined ? {} : { shift }),
  }));
  // Every number in the comment can be traced to its runs, as with result.json.
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'result.json'),
    `${JSON.stringify({ base: result.base, pr: result.pr, pairs: comparison.pairs, results, flows: comparison.flows, speedChecks: comparison.speedChecks, runs: comparison.runs }, null, 2)}\n`,
  );
  const couldTake = quick ? 1 : Math.max(1, last / Math.max(1, comparison.pairs));
  return { pairs: comparison.pairs, couldTake, results };
}

/**
 * What a step's runs say about each target (F7e). `verdict` is undefined while more pairs could
 * still decide; never at the last checkpoint (`final`).
 */
export function stepVerdicts(
  result: ComparisonResult,
  targets: readonly BisectTarget[],
  how: { readonly seed: string; readonly mode: RunMode; readonly final: boolean },
): (Omit<StepVerdict, 'verdict'> & { readonly verdict: StepVerdict['verdict'] | undefined })[] {
  const { analysis, dropPairs } = analyzeRuns(result, how.seed, how.mode);
  const samples = sampleRuns(result);
  const found = new Set(
    analysis.findings.filter((f) => f.verdict !== 'info').map((f) => findingKey(f)),
  );
  return targets.map((target) => {
    const { key, timing } = target;
    if (result.flows.find((f) => f.name === target.flow)?.status !== 'measured') {
      return { key, verdict: 'skipped' as const };
    }
    if (timing === undefined) {
      if (found.has(key)) return { key, verdict: 'bad' as const };
      if (!couldSee(target, result)) return { key, verdict: 'unclear' as const };
      if (target.finding !== 'slow-query') return { key, verdict: 'good' as const };
      return { key, verdict: notSlower(target, samples, dropPairs, how) };
    }
    const differences = pairedDifferences(samples, target.flow, timing.metric, dropPairs);
    const shift = analysis.results.find(
      (r) => r.kind === 'timing' && r.flow === target.flow && r.metric === timing.metric,
    );
    return {
      key,
      verdict: judgeShift(differences, timing.shift, how.final),
      ...(shift?.kind === 'timing' ? { shift: shift.shift } : {}),
    };
  });
}

/**
 * A slower query that wasn't found is `good` only when it's clearly not slower enough, or the
 * commit doesn't run it: 8 pairs often can't prove what the PR's own 20 to 40 did, and a wrong
 * "good" would blame a later commit. Undefined while more pairs could tell.
 */
function notSlower(
  target: BisectTarget,
  samples: readonly SampleRun[],
  dropPairs: readonly { readonly flow: string; readonly pair: number }[],
  how: { readonly seed: string; readonly final: boolean },
): 'good' | 'unclear' | undefined {
  const { flow } = target;
  const dropped = new Set(dropPairs.filter((d) => d.flow === flow).map((d) => d.pair));
  const of = (side: 'base' | 'pr'): Map<number, SampleRun['metrics']> =>
    new Map(
      samples
        .filter((s) => s.flow === flow && s.side === side && !dropped.has(s.pair))
        .filter((s) => s.metrics.queries !== undefined)
        .map((s) => [s.pair, s.metrics]),
    );
  const [base, pr] = [of('base'), of('pr')];
  const pairs = [...base.keys()].filter((pair) => pr.has(pair)).sort((a, b) => a - b);
  const pick = (side: typeof base) => pairs.flatMap((pair) => side.get(pair) ?? []);
  const unsure = how.final ? 'unclear' : undefined;
  if (pairs.length < SLOW_QUERY_MIN_PAIRS) return unsure;
  const shapes: ComparedShape[] = [];
  slowQueryFindings(flow, pick(base), pick(pr), {
    seed: how.seed,
    onShape: (shape) => shapes.push(shape),
  });
  const own = shapes.filter(
    (s) =>
      findingKey({ type: 'slow-query', flow, verdict: 'warning', base: '', pr: '', ...s }) ===
      target.key,
  );
  return own.every((s) => s.clear || (how.final && s.small)) ? 'good' : unsure;
}

/** Whether a finding that isn't there could have been seen: the probe it needs worked on both sides. */
function couldSee(target: BisectTarget, result: ComparisonResult): boolean {
  const type = target.finding ?? '';
  const needs = type.includes('quer')
    ? 'queries'
    : /^server-|server-calls$/.test(type)
      ? 'spans'
      : undefined;
  return (['base', 'pr'] as const).every((side) =>
    result.runs.some(
      (run) =>
        run.kind === 'timing' &&
        run.flow === target.flow &&
        run.side === side &&
        run.metrics !== undefined &&
        (needs === undefined || run.metrics[needs] !== undefined),
    ),
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
