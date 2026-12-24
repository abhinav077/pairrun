/**
 * Comparing two commits (spec J1: `pairrun compare --base <ref> --pr <ref>`),
 * the whole job on one machine (C2):
 *
 * 1. Find the merge base of the two, and read pairrun.yml as it is there
 *    (A2). When base has none yet, as on the PR that adds pairrun, the PR's
 *    copy is used (G15).
 * 2. Check both commits out into worktrees in pairrun's cache folder, outside
 *    the repository (C1). The user's own folder and branches are never touched.
 * 3. Build both (the PR first), start both and seed both (A3, A4, A9). If the
 *    PR doesn't build, start or seed while base does, that's the result.
 * 4. Log in once per side with `auth.setup` and keep the browser state (B3),
 *    then copy each database to its template (A4).
 * 5. Run the PR's flows on both sides (B7), with the shared loop (run-loop.ts).
 * 6. Clean up: apps, containers, volumes, worktrees, also after a failure or Ctrl-C.
 */

import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  calibrationFingerprint,
  DEFAULT_LOAD,
  parseConfig,
  type PairrunConfig,
} from '@pairrun/config';
import { planCandidates, type RunQueries } from '@pairrun/probes';
import type { Browser, BrowserContext, Page } from '@playwright/test';

import {
  AppSide,
  AppStageError,
  pidFileOf,
  stopLeftoverApp,
  type DatabaseProbe,
  type Stage,
} from './app-side.js';
import { browserControlScript } from './browser-controls.js';
import { baseBuildFile, commitBuildFile, restoreBuild, saveBuild } from './build-cache.js';
import { launchBrowser } from './browser.js';
import { Cleanup } from './cleanup.js';
import { ComposeProject } from './compose.js';
import { withStepRecorder, type Flow, type StorageState } from './flow-api.js';
import {
  addWorktree,
  changedLockfiles,
  exportCommit,
  filesAtCommit,
  findRepo,
  mergeBase,
  prDiff,
  readFileAtCommit,
  removeWorktree,
  resolveCommit,
  shortSha,
} from './git.js';
import { loadFlowSources, loadFlows, type FlowSource } from './load-flows.js';
import { machineInfo, type MachineInfo } from './machine.js';
import {
  MEMORY_RUNS,
  type MemoryEvidenceWanted,
  type MemoryReport,
  type MemoryRunRecord,
} from './memory-loop.js';
import { scrubLine } from './processes.js';
import { shippedSources } from './shipped-sources.js';
import { baseRunsFitBase, chooseFlows, planFlows, recordCoverage } from './plan-flows.js';
import type { FlowSelection, UnknownWhy } from './selection.js';
import {
  DEFAULT_STUDY,
  cpuSplit,
  hostResolverRules,
  pinThisProcess,
  type BlockMode,
  type CpuSplit,
  type StudySettings,
} from './study.js';
import type { BurstResult } from './load.js';
import { replayChromeArgs, startReplayServer } from './replay.js';
import {
  catchStrayErrors,
  errorMessage,
  RANDOM_SEED,
  RUN_TIMEOUT_MS,
  keepOutOtherSites,
  QUICK_RUNS,
  runComparison,
  throwIfStopped,
  timeLimit,
  type CheckpointChoice,
  type CheckpointEvent,
  type ComparisonResult,
  type RunMode,
  type RunRecord,
  type Side,
  type StrayErrors,
} from './run-loop.js';
import { firstSide, machineDuties, pairsPerMachine, type MachineShare } from './machine-share.js';
import { prefixedSecrets, withSecrets } from './secrets.js';

/**
 * Something about how pairrun was asked to run is wrong: an unknown ref, no
 * pairrun.yml, another comparison already running. The CLI shows it as a
 * configuration problem (exit code 4).
 */
export class UsageError extends Error {
  override name = 'UsageError';
}

/** What a guess is made from (spec §13 A7): base's files on disk, and both commits' file names. */
export interface GuessInput {
  /** The folder pairrun.yml would be in, in a checkout of the merge base. */
  readonly dir: string;
  /** pairrun.yml's path, from the repository's top folder. */
  readonly configPath: string;
  /** Paths from that folder. */
  readonly baseFiles: readonly string[];
  readonly prFiles: readonly string[];
  /** The same folder in a checkout of the PR, made when it is asked for. */
  readonly prDir?: () => Promise<string>;
}

/** A setup worked out at run time, because neither commit has a pairrun.yml (spec §13 A7). */
export interface GuessedSetup {
  readonly config: PairrunConfig;
  /** The pairrun.yml it was parsed from. */
  readonly text: string;
  readonly framework?: string;
  readonly pages: readonly string[];
  /** Pages only the PR has. */
  readonly newPages: readonly string[];
  /** Variable names in the app's example environment. */
  readonly envExample: readonly string[];
  /** Files the setup needs that aren't in the repository, from the config's folder. */
  readonly files: readonly { readonly path: string; readonly text: string }[];
}

export interface CompareRefsOptions {
  /** Where pairrun was started. `configFile` is relative to it. */
  readonly cwd: string;
  /** The target branch (or any ref); the comparison uses its merge base with `pr`. */
  readonly base: string;
  readonly pr: string;
  /** pairrun.yml's path, relative to `cwd`. */
  readonly configFile: string;
  /**
   * Whose pairrun.yml to use (spec §13 J3a). Default `base` (G14: a PR can't change how it's
   * judged). `pr`: the PR commit's, for trusted comparisons such as the last release vs `main`.
   */
  readonly configFrom?: 'base' | 'pr';
  /** Pairs asked for (`--pairs`). Default: `defaultPairs`, or QUICK_RUNS in quick mode. */
  readonly pairs?: number;
  /** Pairs of a full run when `pairs` isn't given. */
  readonly defaultPairs: number;
  /** `--quick` or `--full`. Default: pairrun.yml's `run.mode`. */
  readonly mode?: RunMode;
  /** Where screenshots and traces go. */
  readonly outDir: string;
  /** Keep the worktrees afterwards (to look at the builds). */
  readonly keepWorktrees?: boolean;
  /** Abort to stop early (Ctrl-C): everything is cleaned up, then the promise rejects. */
  readonly signal?: AbortSignal;
  /** Progress lines for the terminal. */
  readonly log: (line: string) => void;
  readonly onRun?: (run: RunRecord) => void;
  /** Called after every memory run (D4.1). */
  readonly onMemoryRun?: (run: MemoryRunRecord) => void;
  /** Called after every load burst (§13 D5). */
  readonly onLoadBurst?: (burst: BurstResult) => void;
  /**
   * The memory check (D4.1) on the flow pairrun.yml marks `memory: true`, or the first flow
   * file's first flow. Full mode only. Default true; `--no-memory` turns it off.
   */
  readonly memory?: boolean;
  /** Where growth is suspected after the memory runs, an evidence run records what stays (§13 F4). */
  readonly memoryEvidence?: (report: MemoryReport) => MemoryEvidenceWanted;
  /**
   * Checkpoints (spec E7b): in a full run without a fixed `pairs`, the run looks at its results
   * after each of `at` and stops when `decide` says so. Ignored in quick mode and when `pairs`
   * is given (E8).
   */
  readonly checkpoints?: RefCheckpoints;
  /**
   * Called once the mode and the number of pairs are known (they can come from pairrun.yml).
   * With checkpoints, `pairs` is the first checkpoint.
   */
  readonly onPlan?: (plan: { readonly mode: RunMode; readonly pairs: number }) => void;
  /**
   * The apps' environment. Default: pairrun's own. `PAIRRUN_DOCKER_CACHE=gha` there turns on
   * Docker's build cache in GitHub Actions' cache for Compose builds (C1; the Action sets it).
   */
  readonly env?: NodeJS.ProcessEnv;
  /** Secret values by name (I5): both sides get the ones pairrun.yml's `app.secrets` names. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** The noise study's switches (study.ts). Default: DEFAULT_STUDY, what every comparison does. */
  readonly study?: StudySettings;
  /** Overrides `load` (spec §13 D5): `--load` (on, with pairrun.yml's settings or the defaults) or `--no-load`. */
  readonly load?: boolean;
  /** Overrides `network.third_party` (spec §13 C7): `--third-party`. */
  readonly thirdParty?: 'block' | 'replay';
  /**
   * A folder kept between runs (the Action's cache) where base's build is saved and reused
   * while the merge base and the app settings stay the same (C1). Plain commands only:
   * Compose builds reuse Docker's build cache instead.
   */
  readonly buildCache?: string;
  /**
   * Where coverage files are kept between runs (B6): the Action's cache. Default: a folder in
   * pairrun's work folder for the repository, so local runs reuse it too.
   */
  readonly coverageCache?: string;
  /** Run every flow, whatever the PR changed (`--all-flows`, B6g). Coverage is still written. */
  readonly allFlows?: boolean;
  /**
   * Works a setup out when neither commit has pairrun.yml (spec §13 A7); the run is then quick,
   * whatever `mode` says. Without it, a missing file is a UsageError.
   */
  readonly guess?: (input: GuessInput) => Promise<GuessedSetup>;
  /** Called with the guess before anything is built, so a failure later can show it. */
  readonly onGuess?: (guess: GuessedSetup) => void;
  /** This comparison is one step of a bisection: `pr` is one of a PR's commits (spec §13 F7d). */
  readonly bisect?: BisectStepOptions;
  /**
   * Run one machine's share of the pairs (spec §13 E11): no checkpoints, since the machines
   * can't see each other's pairs. In quick mode the first machine does everything.
   */
  readonly share?: MachineShare;
}

/**
 * What a bisection's step keeps fixed (F7d): the settings and flows of the result it explains,
 * whatever the commit measured has. It runs only the named flows, without diagnostic, memory or
 * load runs, reads no coverage, and saves the commit's build next to base's (F7h).
 */
export interface BisectStepOptions {
  readonly config: PairrunConfig;
  /** The commit whose flow files and `auth.setup` are used: the PR's head. */
  readonly flowsFrom: string;
  /** The names of the flows to run. */
  readonly flows: readonly string[];
}

/** Where a step puts the PR head's files, inside the commit's app folder: its flows find the app's packages from there. */
const BISECT_FLOWS_DIR = '.pairrun-flows';

/** Which flows ran and why (B6f), for the comment and the result. */
export interface SelectionSummary {
  readonly reason: FlowSelection['reason'];
  /** The commit whose coverage was used. */
  readonly coverageFrom?: string;
  readonly ran: readonly string[];
  readonly notRun: readonly string[];
  /** The coverage used had server coverage (B6h). */
  readonly server?: true;
  /** For `all-unknown`: the first change pairrun couldn't vouch for, and how many there were. */
  readonly unknown?: {
    readonly path: string;
    readonly why: UnknownWhy;
    readonly via?: string;
    /** For the server reasons (B6h): the changed line. */
    readonly line?: number;
    readonly count: number;
  };
  /** For `not-covered` and `ignored`: the changed files. */
  readonly files?: readonly string[];
}

/** The noise study's switches as this comparison applied them. */
export interface AppliedStudy extends StudySettings {
  /** The CPUs Chrome and the apps got, when `cpuset` was on and this machine allowed it. */
  readonly cpus?: CpuSplit;
}

export interface CommitInfo {
  /** The ref as given, e.g. `main`. */
  readonly ref: string;
  /** The commit compared. For base that's the merge base, not the ref's tip. */
  readonly sha: string;
}

export interface CompareRefsSetup {
  readonly base: CommitInfo & { readonly tip: string };
  readonly pr: CommitInfo;
  /** pairrun.yml's path in the repository, and which commit it was read from. */
  readonly configPath: string;
  readonly configFrom: 'base' | 'pr';
  readonly config: PairrunConfig;
  /** The setup pairrun worked out, when neither commit has pairrun.yml (§13 A7). */
  readonly guessed?: GuessedSetup;
  /** Full or quick (J6), and the pairs (quick: runs per side) that were planned. */
  readonly mode: RunMode;
  readonly pairs: number;
  readonly machine: MachineInfo;
  /** How long each side's build took, in ms. */
  readonly buildMs: Readonly<Partial<Record<Side, number>>>;
  /** Base's build came from an earlier comparison of the same merge base (C1); its buildMs is 0. */
  readonly reusedBaseBuild?: boolean;
  readonly study: AppliedStudy;
  /** G6c: how old the calibration is and whether the setup changed since; missing without one. */
  readonly calibration?: CalibrationStatus;
  /** B6f: which flows ran and why. */
  readonly selection?: SelectionSummary;
}

/** G6c: the calibration a comparison used, against the setup it measured. */
export interface CalibrationStatus {
  readonly date: string;
  readonly ageDays: number;
  /** The merge base's setup fingerprint differs from the calibration's (E9). */
  readonly setupChanged: boolean;
}

export type CompareRefsResult =
  | (CompareRefsSetup & {
      readonly kind: 'compared';
      readonly browser: string;
      readonly comparison: ComparisonResult;
      /**
       * What the PR changed: `git diff` from base to the PR (spec F6), for the cause finder.
       * Missing if git couldn't give it.
       */
      readonly diff?: string;
      /**
       * Each lockfile the PR changed, with its text at the merge base and at the PR (F10).
       * Missing when none changed. Kept in memory only, never saved: lockfiles are big.
       */
      readonly lockfiles?: readonly {
        readonly path: string;
        readonly base?: string;
        readonly pr?: string;
      }[];
      /** The app's folder (pairrun.yml's) from the repository's top folder; `''` at the top. */
      readonly appDir: string;
      /** The front-end files the PR's build ships (shippedSources); missing for Compose builds. */
      readonly frontEndFiles?: readonly string[];
      /**
       * Whether database queries were counted (D3): on only when they were on both sides,
       * else with the reason of the first side that was off. Missing when the app has no
       * database.
       */
      readonly databaseProbe?: DatabaseProbe;
      /**
       * Whether the OpenTelemetry receivers ran (D6f): off with the first side's reason when one
       * couldn't start. Missing when `app.otel: false`.
       */
      readonly otelProbe?: DatabaseProbe;
    })
  | (CompareRefsSetup & {
      /** Nothing to measure (B6e): the PR changes only ignored files, or files no flow loads. */
      readonly kind: 'not-run';
      readonly selection: SelectionSummary;
    })
  | (CompareRefsSetup & {
      /** Quick mode needs one machine, and this isn't the first (§13 E11a). */
      readonly kind: 'spare';
    })
  | (CompareRefsSetup & {
      /** The PR's app failed to build, start, seed or log in, while base did fine. */
      readonly kind: 'pr-failed';
      readonly stage: Stage;
      readonly message: string;
      /** Variables the PR's app says are missing (§13 A7b). */
      readonly missing?: readonly string[];
    });

export interface RefCheckpoints {
  readonly at: readonly number[];
  /**
   * `setup` has what the final analysis uses too: the config's thresholds and calibration, and
   * the two commits (the bootstrap's seed), so a checkpoint decides on the same verdicts.
   */
  readonly decide: (
    soFar: ComparisonResult,
    setup: { readonly config: PairrunConfig; readonly baseSha: string; readonly prSha: string },
  ) => CheckpointChoice;
  /** When the whole run must be over, in ms since 1970 (E7d). */
  readonly deadline?: number;
  readonly onCheckpoint?: (event: CheckpointEvent) => void;
}

export async function compareRefs(options: CompareRefsOptions): Promise<CompareRefsResult> {
  const { log, signal } = options;
  const env = options.env ?? process.env;
  const cleanup = new Cleanup(log);
  // Ctrl-C makes the stage in progress fail (its commands are killed, its waits
  // stop), and the `finally` below cleans up once nothing else runs. Cleaning
  // up from here, at the same time, would release the lock and delete the
  // worktrees while a stage still uses them, and miss what it makes after.
  const onAbort = (): void => {
    log('pairrun: stopping…');
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const checkAborted = (): void => {
    throwIfStopped(signal);
  };
  // Errors from flow code that nothing awaited, from the moment flows are
  // loaded: without this, one in `auth.setup` would end the process before cleanup.
  let strays: StrayErrors | undefined;

  try {
    // 1. The commits and the config.
    const repo = await findRepo(options.cwd).catch((error: unknown) => {
      throw new UsageError(errorMessage(error));
    });
    const prSha = await resolveRef(repo.root, options.pr);
    const tip = await resolveRef(repo.root, options.base);
    const baseSha = await mergeBase(repo.root, tip, prSha).catch((error: unknown) => {
      throw new UsageError(errorMessage(error));
    });
    const configPath = posix.normalize(posix.join(repo.prefix, toPosix(options.configFile)));
    const configChoice = options.configFrom ?? 'base';
    const { bisect } = options;
    const found =
      bisect === undefined
        ? await findConfig(repo.root, configPath, baseSha, prSha, configChoice)
        : { config: bisect.config, from: 'base' as const };
    // A7: no file anywhere. The guess comes from the merge base (G14).
    let guessed: GuessedSetup | undefined;
    let configured = found;
    if (configured === undefined) {
      guessed = await guessConfig(options, {
        root: repo.root,
        configPath,
        baseSha,
        prSha,
        tip,
        env,
      });
      configured = { config: guessed.config, from: 'base' };
    }
    const { config: mergeBaseConfig, from: configFrom } = configured;
    // G15: base has no pairrun.yml yet, so this is the PR that sets pairrun up.
    const firstPr = configFrom === 'pr' && configChoice === 'base';
    // G6b: a calibration made after the PR branched still counts.
    const { config, note: noiseNote } =
      bisect === undefined &&
      guessed === undefined &&
      configFrom === 'base' &&
      configChoice === 'base' &&
      tip !== baseSha
        ? noiseFromTip(
            mergeBaseConfig,
            await readFileAtCommit(repo.root, tip, configPath),
            configPath,
            options.base,
          )
        : { config: mergeBaseConfig };
    const appPath = posix.dirname(configPath);
    log(
      `pairrun: base ${options.base} → merge base ${shortSha(baseSha)}, PR ${options.pr} ${shortSha(prSha)}`,
    );
    if (guessed !== undefined) {
      log(
        `pairrun: no ${configPath} in either commit, so pairrun worked out a setup from base's files:`,
      );
      for (const line of guessed.text.trimEnd().split('\n')) log(`  │ ${line}`);
      for (const page of guessed.newPages) {
        log(`pairrun: note: only the PR has the page ${page}, so it isn't compared`);
      }
    }
    log(
      guessed !== undefined
        ? `pairrun: the app starts with ${config.app.mode === 'compose' ? 'Docker Compose' : 'plain commands'}`
        : `pairrun: ${configPath} from the ${configFrom === 'base' ? (configChoice === 'pr' ? 'base commit (the PR has none)' : 'base commit') : configChoice === 'pr' ? 'PR commit (--config-from pr)' : 'PR (base has none yet)'}; ` +
            `the app starts with ${config.app.mode === 'compose' ? 'Docker Compose' : 'plain commands'}`,
    );
    if (noiseNote !== undefined) log(`pairrun: ${noiseNote}`);
    if (bisect === undefined) for (const note of config.notes) log(`pairrun: note: ${note}`);
    // I5b: with no file to name them, only secrets marked for the app are passed on.
    const marked = guessed === undefined ? undefined : prefixedSecrets(options.secrets ?? {});
    const secrets = withSecrets(
      env,
      marked === undefined ? config.app.secrets : Object.keys(marked),
      marked ?? options.secrets ?? {},
    );
    if (marked !== undefined && Object.keys(marked).length > 0) {
      log(`pairrun: the app gets ${Object.keys(marked).join(', ')} from PAIRRUN_ENV_ secrets`);
    }
    for (const name of secrets.missing) {
      log(
        `pairrun: note: app.secrets names ${name}, but it isn't set; the app runs without it (fork PRs get no secrets)`,
      );
    }
    // A7: a guessed setup only counts, whatever was asked for.
    const mode: RunMode = guessed === undefined ? (options.mode ?? config.run.mode) : 'quick';
    if (guessed !== undefined && options.mode === 'full') {
      log(`pairrun: note: quick mode, not full: timing needs a ${configPath}`);
    }
    // E8: checkpoints only in a full run whose number of pairs wasn't fixed.
    const checkpoints =
      mode === 'full' && options.pairs === undefined && options.share === undefined
        ? options.checkpoints
        : undefined;
    const asked =
      guessed === undefined || options.pairs === undefined
        ? options.pairs
        : Math.min(options.pairs, QUICK_RUNS);
    const total =
      asked ??
      (mode === 'quick'
        ? QUICK_RUNS
        : (checkpoints?.at[checkpoints.at.length - 1] ?? options.defaultPairs));
    const share = mode === 'full' ? options.share : undefined;
    const pairs = share === undefined ? total : pairsPerMachine(total, share.of);
    if (mode === 'quick' && pairs > QUICK_RUNS) {
      throw new UsageError(
        `Quick mode does 1 to ${String(QUICK_RUNS)} runs per side, got ${String(pairs)} pairs` +
          (options.mode === undefined
            ? ` (run.mode is quick in ${configPath}; add --full for a full run)`
            : ''),
      );
    }
    if (mode === 'full' && pairs < 2) {
      throw new UsageError(`A full run needs at least 2 pairs, got ${String(pairs)}`);
    }
    options.onPlan?.({ mode, pairs: checkpoints?.at[0] ?? pairs });
    // The noise study's switches. A CPU split needs at least two CPUs and Linux's CPU folder.
    const settings = options.study ?? DEFAULT_STUDY;
    const split = settings.cpuset ? cpuSplit() : undefined;
    if (settings.cpuset && split === undefined) {
      log("pairrun: note: cpuset=on, but this machine's CPUs can't be split; running without it");
    }
    const study: AppliedStudy = { ...settings, ...(split === undefined ? {} : { cpus: split }) };
    const calibration =
      configFrom === 'base' && guessed === undefined && bisect === undefined
        ? await calibrationStatus(repo.root, baseSha, configPath, config, new Date())
        : undefined;
    const setup = {
      ...(calibration === undefined ? {} : { calibration }),
      study,
      base: { ref: options.base, sha: baseSha, tip },
      pr: { ref: options.pr, sha: prSha },
      configPath,
      configFrom,
      config,
      ...(guessed === undefined ? {} : { guessed }),
      mode,
      pairs,
      machine: machineInfo(env),
    };

    if (share !== undefined) {
      log(
        `pairrun: machine ${String(share.index)} of ${String(share.of)}: ${String(pairs)} of the ${String(pairs * share.of)} pairs`,
      );
    } else if ((options.share?.index ?? 1) > 1) {
      log('pairrun: quick mode needs one machine, and the first one does it: nothing to do here');
      return { ...setup, buildMs: {}, kind: 'spare' };
    }
    const duties = machineDuties(share);

    // pairrun's folder for this repository.
    const id = createHash('sha256').update(repo.root).digest('hex').slice(0, 8);
    const workDir = join(cacheRoot(env), `${slug(basename(repo.root))}-${id}`);
    const coverageDir =
      options.coverageCache === undefined
        ? join(workDir, 'coverage')
        : resolve(options.coverageCache);

    // B6: which flows this PR can reach, decided before anything is checked out.
    const plan = await planFlows({
      root: repo.root,
      base: baseSha,
      pr: prSha,
      config,
      appPath,
      coverageDir,
      off: options.allFlows === true || firstPr || guessed !== undefined || bisect !== undefined,
    });
    if (plan.line !== '') log(`pairrun: ${plan.line}`);
    const { selection } = plan;
    if (selection.reason === 'not-covered' || selection.reason === 'ignored') {
      return {
        ...setup,
        buildMs: {},
        kind: 'not-run',
        selection: {
          reason: selection.reason,
          ...(selection.reason === 'not-covered' ? { coverageFrom: selection.coverageFrom } : {}),
          ran: [],
          notRun: [...(plan.coverage?.allFlows ?? [])],
          files: selection.files,
        },
      };
    }

    // 2. The lock and the worktrees.
    mkdirSync(workDir, { recursive: true });
    cleanup.add('release the lock', takeLock(join(workDir, 'lock')));
    const sides = {} as Record<Side, AppSide>;
    // A7: the files a guessed setup needs, in a folder of pairrun's own.
    const guessedDir = join(workDir, 'guessed');
    if (guessed !== undefined && guessed.files.length > 0) {
      cleanup.add('remove the guessed setup', () => {
        rmSync(guessedDir, { recursive: true, force: true });
        return Promise.resolve();
      });
      for (const file of guessed.files) {
        mkdirSync(dirname(join(guessedDir, file.path)), { recursive: true });
        writeFileSync(join(guessedDir, file.path), file.text);
      }
    }
    // Base's build, saved by an earlier comparison with the same merge base (C1).
    const savedBuild =
      options.buildCache === undefined || config.app.mode !== 'commands'
        ? undefined
        : baseBuildFile(resolve(options.buildCache), baseSha, config.app, appPath, secrets.set);
    let reusedBaseBuild = false;
    // F7h: the commit's own build, when an earlier bisection measured it.
    const savedCommitBuild =
      bisect === undefined || options.buildCache === undefined || config.app.mode !== 'commands'
        ? undefined
        : commitBuildFile(resolve(options.buildCache), prSha, config.app, appPath, secrets.set);
    let reusedCommitBuild = false;
    for (const side of ['base', 'pr'] as const) {
      const worktree = join(workDir, side);
      const project = `pairrun-${id}-${side}`;
      await removeLeftovers(workDir, side, worktree, project, env, log);
      checkAborted();
      log(`pairrun: checking out ${side} (${shortSha(setup[side].sha)}) into ${worktree}`);
      await addWorktree(repo.root, worktree, setup[side].sha);
      if (options.keepWorktrees !== true) {
        cleanup.add(`remove the ${side} worktree`, () => removeWorktree(repo.root, worktree));
      }
      if (side === 'base' && savedBuild !== undefined) {
        reusedBaseBuild = await restoreBuild(savedBuild, worktree);
        if (reusedBaseBuild) log(`pairrun: reusing base's build from ${savedBuild}`);
      }
      if (side === 'pr' && savedCommitBuild !== undefined) {
        reusedCommitBuild = await restoreBuild(savedCommitBuild, worktree);
        if (reusedCommitBuild) log(`pairrun: reusing the build from ${savedCommitBuild}`);
      }
      sides[side] = new AppSide({
        side,
        // Marked secrets are the app's, whatever a guessed setup keeps away (`app.unset`).
        app: marked === undefined ? config.app : { ...config.app, secrets: Object.keys(marked) },
        appDir: join(worktree, appPath),
        sourceRoot: worktree,
        project,
        workDir,
        env: secrets.env,
        cleanup,
        log,
        ...(signal === undefined ? {} : { signal }),
        ...(env['PAIRRUN_DOCKER_CACHE'] === 'gha' ? { dockerCache: 'gha' as const } : {}),
        ...(guessed !== undefined
          ? { servicesFallbackDir: guessedDir }
          : side === 'base' && configFrom === 'pr'
            ? { servicesFallbackDir: join(workDir, 'pr', appPath) }
            : {}),
        // B6h: what base's build runs, for the coverage file full runs write.
        ...(side === 'base' && mode === 'full' && bisect === undefined && duties.diagnostics
          ? { buildCoverage: true }
          : {}),
        study: {
          pause: settings.pause,
          ...(split === undefined ? {} : { cpus: split.apps }),
          ramDisk: settings.ramDisk,
          quietHealthchecks: settings.healthchecks === 'quiet',
        },
      });
    }

    // 3. Build, start and seed. A PR failure is the result; a base failure is pairrun's error.
    const buildMs: Partial<Record<Side, number>> = {};
    const failed = (stage: Stage, error: AppStageError): CompareRefsResult => {
      // After Ctrl-C, a failure is most likely a stage being stopped: not a result.
      checkAborted();
      log(`pairrun: the PR's app failed (${stage}): ${error.message}`);
      printTail(log, error.tail);
      return {
        ...setup,
        buildMs,
        ...(reusedBaseBuild ? { reusedBaseBuild } : {}),
        kind: 'pr-failed',
        stage,
        message: error.message,
        ...(error.missing.length === 0 ? {} : { missing: error.missing }),
      };
    };

    log('pairrun: preparing both sides…');
    const prepared = await bothSides(sides, (side) => side.prepare(), log);
    if (prepared !== undefined) return failed('start', prepared);
    for (const warning of new Set([...sides.base.warnings, ...sides.pr.warnings])) {
      log(`pairrun: warning: ${warning}`);
    }
    checkAborted();

    let buildFailure: AppStageError | undefined;
    for (const side of ['pr', 'base'] as const) {
      checkAborted();
      log(`pairrun: building ${side}…`);
      const started = performance.now();
      if (side === 'base' && reusedBaseBuild) {
        log('pairrun: base was built by an earlier comparison of the same merge base');
        buildMs[side] = 0;
        continue;
      }
      if (side === 'pr' && reusedCommitBuild) {
        buildMs[side] = 0;
        continue;
      }
      try {
        await sides[side].build();
      } catch (error) {
        checkAborted(); // A build stopped by Ctrl-C didn't fail.
        if (!(error instanceof AppStageError)) throw error;
        if (side === 'base') throw withTail(error, log);
        buildFailure = error;
        log(`pairrun: the PR doesn't build; building base too, to be sure it's the PR`);
        continue;
      } finally {
        buildMs[side] = performance.now() - started;
      }
      log(`pairrun: built ${side} in ${seconds(buildMs[side])}`);
    }
    if (buildFailure !== undefined) return failed('build', buildFailure);
    // Saved before anything starts: a running app may write into its folder.
    if (savedBuild !== undefined && !reusedBaseBuild) {
      checkAborted();
      await saveBuild(savedBuild, join(workDir, 'base')).then(
        () => {
          log(`pairrun: saved base's build for the next comparison of this merge base`);
        },
        (error: unknown) => {
          log(`pairrun: note: couldn't save base's build: ${errorMessage(error)}`);
        },
      );
    }

    if (savedCommitBuild !== undefined && !reusedCommitBuild) {
      checkAborted();
      await saveBuild(savedCommitBuild, join(workDir, 'pr')).catch((error: unknown) => {
        log(`pairrun: note: couldn't save the commit's build: ${errorMessage(error)}`);
      });
    }

    const tryAgain = { log, aborted: () => signal?.aborted === true };
    log('pairrun: starting both apps…');
    const started = await bothSides(sides, (side) => startSide(side, tryAgain), log);
    if (started !== undefined) return failed('start', started);
    log(`pairrun: base at ${sides.base.url}, PR at ${sides.pr.url}`);
    const probesAtStart = { base: sides.base.databaseProbe, pr: sides.pr.databaseProbe };
    for (const note of probeNotes(probesAtStart)) log(note);
    checkAborted();

    if (config.app.seed !== undefined) log('pairrun: seeding both databases…');
    const seeded = await bothSides(sides, (side) => seedSide(side, tryAgain), log);
    if (seeded !== undefined) return failed('seed', seeded);
    checkAborted();

    // The flows come from the PR, for both sides (B7). Loaded only now: a flow
    // may import packages that the build installed.
    strays = catchStrayErrors();
    let flowsDir = join(workDir, 'pr', appPath);
    if (bisect !== undefined) {
      // F7d: the PR head's flows, on every commit.
      const head = join(flowsDir, BISECT_FLOWS_DIR);
      await exportCommit(repo.root, bisect.flowsFrom, head);
      flowsDir = join(head, appPath);
    }
    const loaded = await loadPrFlows(config, configPath, flowsDir, (stage) =>
      bisect === undefined
        ? loadFromDir(config, configPath, join(workDir, 'base', appPath), stage)
        : Promise.resolve([]),
    );
    if (loaded.kind === 'pr-failed') {
      return failed(
        loaded.stage,
        new AppStageError('pr', loaded.stage, loaded.message, await sides.pr.tail()),
      );
    }
    const { setupFlows } = loaded;
    const chosen = chooseFlows(selection, loaded.flows);
    const flows =
      bisect === undefined
        ? chosen.run
        : chosen.run.filter((flow) => bisect.flows.includes(flow.name));
    if (bisect !== undefined && flows.length === 0) {
      const names = bisect.flows.map((name) => `"${name}"`).join(', ');
      throw new UsageError(`No flow is called ${names}`);
    }
    const selectionSummary: SelectionSummary = {
      reason: selection.reason,
      ...('coverageFrom' in selection ? { coverageFrom: selection.coverageFrom } : {}),
      ran: flows.map((flow) => flow.name),
      notRun: chosen.notRun.map((flow) => flow.name),
      ...(plan.coverage?.server === undefined ? {} : { server: true as const }),
      ...(selection.reason === 'all-unknown'
        ? { unknown: { ...selection.unknown, count: selection.unknownCount } }
        : {}),
    };
    if (chosen.notRun.length > 0) {
      log(
        `pairrun: running ${String(flows.length)} of ${String(loaded.flows.length)} flows (${selectionSummary.ran.join(', ')}): the others don't ${selectionSummary.server === true ? 'run' : 'load'} anything this PR changed`,
      );
    }
    const memoryFlow =
      options.memory === false || mode === 'quick' || bisect !== undefined || !duties.memory
        ? undefined
        : pickMemoryFlow(config, join(workDir, 'pr', appPath), flows);
    checkAborted();

    // With cpuset, pairrun moves to the browser's CPUs first, so Chrome starts there too.
    if (split !== undefined && !pinThisProcess(split.browser)) {
      log("pairrun: note: taskset couldn't move pairrun and Chrome to their own CPUs");
    }
    // Other sites (C12): blocked by name, or with replay (§13 C7) their ports 443 and 80 sent to
    // the replay server, which records during the login and the warm-ups.
    const thirdParty = options.thirdParty ?? config.network.thirdParty;
    // The load run (§13 D5): pairrun.yml's, or --load / --no-load. Full mode only.
    const load =
      mode === 'quick' || options.load === false || bisect !== undefined || !duties.load
        ? undefined
        : (config.load ?? (options.load === true ? DEFAULT_LOAD : undefined));
    if (thirdParty === 'replay' && settings.block !== 'dns') {
      log(
        `pairrun: note: other sites are blocked, not replayed, with --study block=${settings.block}`,
      );
    }
    const replay =
      thirdParty === 'replay' && settings.block === 'dns' ? await startReplayServer() : undefined;
    if (replay !== undefined) {
      cleanup.add('stop the replay server', () => replay.close());
      replay.setRecording(true);
      log('pairrun: other sites: recorded in the warm-ups, then replayed to both sides');
    }
    const { browser, description } = await launchBrowser({
      handleSignals: false,
      ...(config.testIdAttribute === undefined ? {} : { testIdAttribute: config.testIdAttribute }),
      ...(replay !== undefined
        ? { args: replayChromeArgs(replay, config.network.allow) }
        : settings.block === 'dns'
          ? { args: [hostResolverRules(config.network.allow)] }
          : {}),
    });
    cleanup.add('close the browser', () => browser.close());

    // 4. Log in once per side (B3), then copy each database to its template (A4).
    const states: Partial<Record<Side, StorageState>> = {};
    if (setupFlows.length > 0) {
      for (const side of ['base', 'pr'] as const) {
        log(`pairrun: logging in on ${side} (${config.auth?.setup ?? ''})…`);
        try {
          states[side] = await logIn({
            browser,
            setupFlows,
            url: sides[side].url,
            allow: config.network.allow,
            block: settings.block,
            strays,
            log: (line) => {
              log(`pairrun: note: ${side}: ${line}`);
            },
            ...(signal === undefined ? {} : { signal }),
          });
        } catch (error) {
          checkAborted(); // A login stopped by Ctrl-C didn't fail.
          const failure = new AppStageError(
            side,
            'login',
            `auth.setup failed: ${errorMessage(error)}`,
            await sides[side].tail(),
          );
          if (side === 'base') throw withTail(failure, log);
          return failed('login', failure);
        }
      }
    }
    log('pairrun: saving each seeded database…');
    await Promise.all([sides.base.snapshot(), sides.pr.snapshot()]);
    checkAborted();

    // 5. The runs.
    const quick = mode === 'quick';
    // Per side: a warm-up, the pairs and, in a full run, 2 diagnostic runs.
    const firstPairs = checkpoints?.at[0] ?? pairs;
    const perFlow = 1 + firstPairs + (quick || bisect !== undefined || !duties.diagnostics ? 0 : 2);
    log(
      `pairrun: ${String(flows.length)} flows × ${String(firstPairs)} ${quick ? 'quick runs per side (counts only)' : 'pairs'}${checkpoints === undefined || checkpoints.at.length < 2 ? '' : ` (${listOr(checkpoints.at.slice(1))} if still unclear)`}, about ${String(flows.length * perFlow * 2)} runs${memoryFlow === undefined ? '' : `, then ${String(MEMORY_RUNS * 2)} memory runs of "${memoryFlow.name}"`}`,
    );
    let comparison: ComparisonResult;
    try {
      comparison = await runComparison({
        browser,
        flows,
        sides: { base: sides.base.target(states.base), pr: sides.pr.target(states.pr) },
        pairs,
        mode,
        firstSide: firstSide(share),
        allow: config.network.allow,
        block: settings.block,
        ...(replay === undefined ? {} : { replay }),
        ...(load === undefined ? {} : { load }),
        outDir: options.outDir,
        ...(bisect === undefined && duties.diagnostics
          ? {}
          : { diagnosticRuns: 0, evidence: false }),
        ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
        ...(checkpoints === undefined
          ? {}
          : {
              checkpoints: {
                at: checkpoints.at,
                decide: (soFar) => checkpoints.decide(soFar, { config, baseSha, prSha }),
                ...(checkpoints.deadline === undefined ? {} : { deadline: checkpoints.deadline }),
                ...(checkpoints.onCheckpoint === undefined
                  ? {}
                  : { onCheckpoint: checkpoints.onCheckpoint }),
              },
            }),
        ...(memoryFlow === undefined
          ? {}
          : {
              memory: {
                flow: memoryFlow,
                ...(options.memoryEvidence === undefined
                  ? {}
                  : { wantEvidence: options.memoryEvidence }),
              },
            }),
        ...(options.onMemoryRun === undefined ? {} : { onMemoryRun: options.onMemoryRun }),
        ...(options.onLoadBurst === undefined ? {} : { onLoadBurst: options.onLoadBurst }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      checkAborted();
      if (error instanceof AppStageError && error.side === 'pr') return failed('run', error);
      if (error instanceof AppStageError) throw withTail(error, log);
      throw error;
    }
    checkAborted();
    if (bisect !== undefined) {
      // A step only needs its runs: no plans, causes or coverage.
      return {
        ...setup,
        selection: selectionSummary,
        buildMs,
        ...(reusedBaseBuild ? { reusedBaseBuild } : {}),
        kind: 'compared',
        browser: description,
        comparison,
        appDir: appPath === '.' ? '' : appPath,
      };
    }
    // D3.4: the plans of the shapes that may have got slower, on both sides, while they're up.
    if (!quick) comparison = await withQueryPlans(comparison, sides, log);
    checkAborted();
    // Read again after the runs: a side stops counting queries part-way when its database's
    // log can no longer be read. That is said here too, so it isn't a silent gap in the report.
    const probes = { base: sides.base.databaseProbe, pr: sides.pr.databaseProbe };
    for (const note of probeNotes(probes, probesAtStart)) log(note);
    const databaseProbe = comparisonProbe(probes.base, probes.pr);
    const otelProbe = comparisonProbe(sides.base.otelProbe, sides.pr.otelProbe);
    // For the cause finder (F6), read before the worktrees go.
    const diff = await prDiff(repo.root, baseSha, prSha).catch(() => undefined);
    // F10: the lockfiles it changed, at both commits, for the dependency bumps.
    const lockfiles =
      diff === undefined
        ? undefined
        : await changedLockfiles(repo.root, baseSha, prSha).catch((error: unknown) => {
            log(`pairrun: note: couldn't read the changed lockfiles: ${errorMessage(error)}`);
            return undefined;
          });
    const shipped = shippedSources(join(workDir, 'pr', appPath));
    // B6: base's diagnostic runs are the merge base's coverage, for the next PR from it.
    if (
      mode === 'full' &&
      duties.diagnostics &&
      (await baseRunsFitBase(repo.root, baseSha, prSha, config, configPath).catch(() => false))
    ) {
      await recordCoverage({
        root: repo.root,
        commit: baseSha,
        appPath,
        coverageDir,
        allFlows: loaded.flows.map((flow) => flow.name),
        runs: comparison.runs,
        shipped: shippedSources(join(workDir, 'base', appPath)),
        ...(plan.coverage === undefined ? {} : { earlier: plan.coverage }),
        ...(sides.base.buildServerCoverage === undefined
          ? {}
          : { build: sides.base.buildServerCoverage }),
        now: new Date(),
      }).then(
        (file) => {
          if (file !== undefined) log(`pairrun: saved base's flow coverage to ${file}`);
        },
        (error: unknown) => {
          log(`pairrun: note: couldn't save base's flow coverage: ${errorMessage(error)}`);
        },
      );
    }
    return {
      ...setup,
      selection: selectionSummary,
      buildMs,
      ...(reusedBaseBuild ? { reusedBaseBuild } : {}),
      kind: 'compared',
      browser: description,
      comparison,
      ...(diff === undefined ? {} : { diff }),
      ...(lockfiles === undefined || lockfiles.length === 0 ? {} : { lockfiles }),
      appDir: appPath === '.' ? '' : appPath,
      ...(shipped.length === 0 ? {} : { frontEndFiles: shipped }),
      ...(databaseProbe === undefined ? {} : { databaseProbe }),
      ...(otelProbe === undefined ? {} : { otelProbe }),
    };
  } catch (error) {
    // After Ctrl-C, whatever failed was most likely stopped: say so, not that it broke.
    checkAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    log('pairrun: cleaning up…');
    try {
      await cleanup.runAll();
    } finally {
      strays?.remove();
    }
  }
}

/**
 * The comparison with the query plans of the shapes that may have got slower (spec §13 D3.4),
 * read on both sides at once after the last run. Unchanged when no shape qualifies or plans
 * are off. Notes go to the run log, never a query's text.
 */
async function withQueryPlans(
  comparison: ComparisonResult,
  sides: Readonly<Record<Side, AppSide>>,
  log: (line: string) => void,
): Promise<ComparisonResult> {
  for (const side of ['base', 'pr'] as const) {
    const failed = sides[side].analyzeFailed;
    if (failed !== undefined) {
      log(`pairrun: note: ANALYZE before the ${side} snapshot failed: ${failed}`);
    }
  }
  const byFlow = new Map<
    string,
    { base: (RunQueries | undefined)[]; pr: (RunQueries | undefined)[] }
  >();
  for (const run of comparison.runs) {
    if (run.kind !== 'timing') continue;
    const entry = byFlow.get(run.flow) ?? { base: [], pr: [] };
    entry[run.side].push(run.metrics?.queries);
    byFlow.set(run.flow, entry);
  }
  const shapes = planCandidates([...byFlow.values()]);
  if (shapes.length === 0) return comparison;
  log(
    `pairrun: reading the query plans of ${String(shapes.length)} query ${shapes.length === 1 ? 'shape' : 'shapes'} that may have got slower…`,
  );
  const [base, pr] = await Promise.all([sides.base.explain(shapes), sides.pr.explain(shapes)]);
  for (const [side, plans] of [
    ['base', base],
    ['pr', pr],
  ] as const) {
    for (const note of plans?.notes ?? []) log(`pairrun: note: ${side}: ${note}`);
  }
  if (base === undefined || pr === undefined) return comparison;
  return { ...comparison, queryPlans: { base: base.plans, pr: pr.plans } };
}

/**
 * The run-log lines about the database probe (D3): one for each side whose queries aren't
 * counted, with the reason. Without a line, a report with no database rows would have no
 * explanation anywhere. `before` is what an earlier call was given: a side that was already
 * off then isn't reported a second time.
 */
export function probeNotes(
  probes: Readonly<Record<Side, DatabaseProbe | undefined>>,
  before?: Readonly<Record<Side, DatabaseProbe | undefined>>,
): string[] {
  const notes: string[] = [];
  for (const side of ['base', 'pr'] as const) {
    const probe = probes[side];
    if (probe === undefined || probe.on || probe.spansOnly === true) continue;
    if (before?.[side]?.on === false) continue;
    notes.push(
      `pairrun: note: database queries are not counted on ${side}: ${probe.reason ?? "the database's log isn't being read"}`,
    );
  }
  return notes;
}

/**
 * The database probe of the comparison as a whole (D3). Queries are compared between the
 * sides, so it's only on when it's on for both; otherwise the first side that's off says why.
 * undefined when the app has no database.
 */
export function comparisonProbe(
  base: DatabaseProbe | undefined,
  pr: DatabaseProbe | undefined,
): DatabaseProbe | undefined {
  if (base === undefined || pr === undefined) return undefined;
  if (!base.on) return base;
  return pr;
}

/** What the second try needs of a side. */
type Startable = Pick<AppSide, 'side' | 'start' | 'seed' | 'startOver' | 'canSeedAgain'>;

interface TryAgain {
  readonly log: (line: string) => void;
  readonly aborted: () => boolean;
}

/**
 * Starts a side's app, and once more if that fails: a start that fails now and then would
 * otherwise blame the PR for it (7 of about 190 runs of one app, §13 M13's replays). An app that
 * really doesn't start fails twice.
 */
export async function startSide(side: Startable, again: TryAgain): Promise<void> {
  try {
    await side.start();
  } catch (error) {
    if (!(error instanceof AppStageError) || again.aborted()) throw error;
    noteSecondTry(side, "didn't start", error, again.log);
    await side.startOver('start');
  }
}

/** Seeds a side, and once more from an empty database if that fails, for the same reason. */
export async function seedSide(side: Startable, again: TryAgain): Promise<void> {
  try {
    await side.seed();
  } catch (error) {
    if (!(error instanceof AppStageError) || again.aborted() || !side.canSeedAgain) {
      throw error;
    }
    noteSecondTry(side, "couldn't be seeded", error, again.log);
    try {
      await side.startOver('seed');
      await side.seed();
    } catch (second) {
      // Not back up from nothing (a build that makes the tables, say): the first failure says more.
      if (second instanceof AppStageError && second.stage !== 'seed') throw error;
      throw second;
    }
  }
}

function noteSecondTry(
  side: Startable,
  what: string,
  error: AppStageError,
  log: (line: string) => void,
): void {
  log(
    `pairrun: ${side.side} ${what}: ${error.message.replace(/\.$/, '')}. Trying once more, in case that was chance…`,
  );
  printTail(log, error.tail);
}

/**
 * Runs one stage on both sides at once. A base failure is logged with its last
 * lines and thrown (pairrun's error); a PR failure is returned, since it's the comparison's result.
 */
async function bothSides(
  sides: Readonly<Record<Side, AppSide>>,
  stage: (side: AppSide) => Promise<void>,
  log: (line: string) => void,
): Promise<AppStageError | undefined> {
  const [base, pr] = await Promise.allSettled([stage(sides.base), stage(sides.pr)]);
  if (base.status === 'rejected') {
    throw base.reason instanceof AppStageError ? withTail(base.reason, log) : base.reason;
  }
  if (pr.status === 'fulfilled') return undefined;
  if (pr.reason instanceof AppStageError) return pr.reason;
  throw pr.reason;
}

export interface LogInArgs {
  readonly browser: Browser;
  readonly setupFlows: readonly Flow[];
  readonly url: string;
  readonly allow: readonly string[];
  readonly block: BlockMode;
  readonly strays: StrayErrors;
  /** For notes about what the saved state can't keep (IndexedDB that won't save, OPFS). */
  readonly log: (line: string) => void;
  readonly signal?: AbortSignal;
}

/**
 * Logs in with the setup flows in one fresh context and returns its browser
 * state (B3): cookies, localStorage and IndexedDB (B3b). Like a run, each setup
 * flow has a time limit, and an error from a call it didn't await fails it
 * instead of ending the process.
 */
export async function logIn(args: LogInArgs): Promise<StorageState> {
  const { browser, setupFlows, url, signal } = args;
  let interrupt: (error: unknown) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = reject;
  });
  interrupted.catch(() => undefined); // Only ever raced; never an error of its own.
  const release = args.strays.capture(interrupt);
  const onAbort = (): void => {
    interrupt(new Error('pairrun: stopped'));
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted === true) onAbort();
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ baseURL: url });
    context.setDefaultTimeout(30_000);
    await context.addInitScript({
      content: browserControlScript({ startTime: Date.now(), seed: RANDOM_SEED }),
    });
    await keepOutOtherSites(context, args.block, new URL(url).origin, args.allow);
    const page = await context.newPage();
    for (const flow of setupFlows) {
      const open = context;
      const limit = timeLimit(
        RUN_TIMEOUT_MS,
        `"${flow.name}" timed out after ${String(RUN_TIMEOUT_MS / 1000)} s`,
      );
      try {
        await Promise.race([
          withStepRecorder([], () => flow.body({ page, context: open, browser, baseURL: url })),
          limit.promise,
          interrupted,
        ]);
      } finally {
        limit.clear();
      }
    }
    const state = await Promise.race([savedState(context, args.log), interrupted]);
    if (await Promise.race([usesOpfs(page, url), interrupted])) {
      args.log(
        "the login left data in the browser's private file system (OPFS), which pairrun can't keep between runs: set that data up in each flow instead",
      );
    }
    return state;
  } finally {
    // Stop listening first: closing the context rejects calls the flow left
    // waiting, and those are only warnings.
    release();
    signal?.removeEventListener('abort', onAbort);
    await context?.close();
  }
}

/**
 * The browser state after login (B3b): with each origin's IndexedDB, or, when Playwright can't
 * save that (a value it can't copy), cookies and localStorage only, with a note.
 */
async function savedState(
  context: BrowserContext,
  log: (line: string) => void,
): Promise<StorageState> {
  try {
    return await context.storageState({ indexedDB: true });
  } catch (error) {
    log(
      `the login's IndexedDB couldn't be saved (${errorMessage(error)}), so runs start with its cookies and localStorage only`,
    );
    return await context.storageState();
  }
}

/** Run in the page: true when the origin's private file system (OPFS) holds anything. */
const OPFS_CHECK = `(async () => {
  if (typeof navigator.storage?.getDirectory !== 'function') return false;
  const root = await navigator.storage.getDirectory();
  for await (const _ of root.keys()) return true;
  return false;
})()`;

/**
 * Whether the login left anything in the app's OPFS, which Playwright's saved state can't
 * hold (B3b). Only asked when the setup's page is still on the app; false when it can't tell.
 */
async function usesOpfs(page: Page, url: string): Promise<boolean> {
  try {
    if (page.isClosed() || new URL(page.url()).origin !== new URL(url).origin) return false;
    return (await page.evaluate(OPFS_CHECK)) === true;
  } catch {
    return false;
  }
}

type LoadedFlows =
  | { readonly kind: 'loaded'; readonly flows: Flow[]; readonly setupFlows: Flow[] }
  | { readonly kind: 'pr-failed'; readonly stage: 'run' | 'login'; readonly message: string };

/**
 * The memory check's flow (D4.1): the first flow of the file pairrun.yml marks
 * `memory: true`, or else the first flow of the first flow file. A `url:` flow
 * only opens one page, so it's never chosen. Undefined when there's no flow file.
 */
export function pickMemoryFlow(
  config: Pick<PairrunConfig, 'flows'>,
  appDir: string,
  flows: readonly Flow[],
): Flow | undefined {
  const files = config.flows.flatMap((entry) => (entry.kind === 'file' ? [entry] : []));
  const entry = files.find((file) => file.memory) ?? files[0];
  if (entry === undefined) return undefined;
  const path = resolve(appDir, entry.file);
  return flows.find((flow) => flow.file === path);
}

/** Loads the flows and `auth.setup` from one checkout's app folder. */
export async function loadFromDir(
  config: PairrunConfig,
  configPath: string,
  appDir: string,
  stage: 'run' | 'login',
): Promise<Flow[]> {
  if (stage === 'login') {
    return config.auth === undefined ? [] : loadFlows(resolve(appDir, config.auth.setup));
  }
  const sources: FlowSource[] = config.flows.map((entry) =>
    entry.kind === 'url'
      ? { kind: 'url', url: entry.url }
      : { kind: 'file', file: resolve(appDir, entry.file) },
  );
  return loadFlowSources(sources, configPath);
}

/**
 * Loads the PR's flows and `auth.setup` (B7). When the PR's copy can't be
 * loaded (a syntax error, or a file pairrun.yml lists that the PR renamed),
 * base's copy is tried: if it loads, the PR broke it, and that's the result;
 * if it doesn't either, pairrun.yml is wrong (a UsageError, exit code 4).
 */
async function loadPrFlows(
  config: PairrunConfig,
  configPath: string,
  prAppDir: string,
  loadBase: (stage: 'run' | 'login') => Promise<Flow[]>,
): Promise<LoadedFlows> {
  const loaded: Partial<Record<'run' | 'login', Flow[]>> = {};
  for (const stage of ['run', 'login'] as const) {
    try {
      loaded[stage] = await loadFromDir(config, configPath, prAppDir, stage);
    } catch (error) {
      const what = stage === 'run' ? 'flows' : `auth.setup (${config.auth?.setup ?? ''})`;
      const message = `couldn't load the PR's ${what}: ${errorMessage(error)}`;
      try {
        await loadBase(stage);
      } catch (baseError) {
        throw new UsageError(
          `Neither commit's ${what} can be loaded. PR: ${errorMessage(error)}; base: ${errorMessage(baseError)}`,
        );
      }
      return { kind: 'pr-failed', stage, message };
    }
  }
  return { kind: 'loaded', flows: loaded.run ?? [], setupFlows: loaded.login ?? [] };
}

/**
 * G6b: the `noise:` block from the target branch's tip, when it differs from the merge base's.
 * Calibrating writes `noise:` on the target branch, and a PR that branched earlier should use
 * it without merging that branch. Only `noise:` moves: everything else in the file changes what
 * is run or what can fail the check, so it stays as the merge base has it (G14). A tip file
 * that's missing or doesn't parse leaves the merge base's `noise:`, with a note.
 */
export function noiseFromTip(
  config: PairrunConfig,
  tipText: string | undefined,
  path: string,
  baseRef: string,
): { readonly config: PairrunConfig; readonly note?: string } {
  if (tipText === undefined) {
    return {
      config,
      note: `note: ${baseRef}'s newest commit has no ${path}, so noise: comes from the merge base`,
    };
  }
  let tip: PairrunConfig;
  try {
    tip = parseConfig(tipText, path);
  } catch {
    return {
      config,
      note: `note: ${path} on ${baseRef}'s newest commit can't be read, so noise: comes from the merge base`,
    };
  }
  // The tip's `calibration:` (E9) describes its `noise:`, so the two move together.
  if (
    isDeepStrictEqual(tip.noise, config.noise) &&
    isDeepStrictEqual(tip.calibration, config.calibration)
  ) {
    return { config };
  }
  const rest: PairrunConfig = { ...config };
  delete (rest as { calibration?: unknown }).calibration;
  return {
    config: {
      ...rest,
      noise: tip.noise,
      ...(tip.calibration === undefined ? {} : { calibration: tip.calibration }),
    },
    note: `noise: from ${baseRef}'s newest commit (calibrated after this PR branched); the rest of ${path} from the merge base`,
  };
}

/**
 * G6c: the calibration's age and whether the setup it was measured on (E9's fingerprint) is the
 * merge base's. Undefined when there's no `noise:` or no `calibration:` (a hand calibration).
 */
export async function calibrationStatus(
  root: string,
  sha: string,
  configPath: string,
  config: PairrunConfig,
  now: Date,
): Promise<CalibrationStatus | undefined> {
  const { calibration } = config;
  if (calibration === undefined || Object.keys(config.noise).length === 0) return undefined;
  const text = await readFileAtCommit(root, sha, configPath);
  if (text === undefined) return undefined;
  const dir = posix.dirname(configPath);
  const files = new Map<string, string | undefined>();
  const wanted = [
    ...config.flows.flatMap((flow) => (flow.kind === 'file' ? [flow.file] : [])),
    ...(config.auth === undefined ? [] : [config.auth.setup]),
  ].map((file) => posix.normalize(file));
  for (const file of wanted) {
    files.set(file, await readFileAtCommit(root, sha, posix.normalize(posix.join(dir, file))));
  }
  let fingerprint: string;
  try {
    fingerprint = calibrationFingerprint(text, (file) => files.get(file), configPath);
  } catch {
    return undefined;
  }
  const ageDays = Math.max(
    0,
    Math.floor((now.getTime() - Date.parse(`${calibration.date}T00:00:00Z`)) / 86_400_000),
  );
  return { date: calibration.date, ageDays, setupChanged: fingerprint !== calibration.fingerprint };
}

/** Reads pairrun.yml from base, or from the PR when base doesn't have one yet (G15). */
export async function readConfig(
  root: string,
  path: string,
  baseSha: string,
  prSha: string,
  prefer: 'base' | 'pr' = 'base',
): Promise<{ readonly config: PairrunConfig; readonly from: 'base' | 'pr' }> {
  const found = await findConfig(root, path, baseSha, prSha, prefer);
  if (found === undefined) throw noConfig(root, path);
  return found;
}

/** readConfig's answer, or undefined when neither commit has the file. */
async function findConfig(
  root: string,
  path: string,
  baseSha: string,
  prSha: string,
  prefer: 'base' | 'pr',
): Promise<{ readonly config: PairrunConfig; readonly from: 'base' | 'pr' } | undefined> {
  const order = prefer === 'base' ? (['base', 'pr'] as const) : (['pr', 'base'] as const);
  for (const from of order) {
    const text = await readFileAtCommit(root, from === 'base' ? baseSha : prSha, path);
    if (text !== undefined) return { config: parseConfig(text, path), from };
  }
  return undefined;
}

function noConfig(root: string, path: string): UsageError {
  const local = existsSync(join(root, path))
    ? ' It exists in your folder: commit it first, since pairrun compares commits.'
    : '';
  return new UsageError(`Neither commit has ${path}.${local}`);
}

/**
 * Works a setup out for a repository without pairrun.yml (spec §13 A7), from a checkout of the
 * merge base that is removed again right after. Not when there is a file pairrun should be
 * using: one that isn't committed yet, or one the target branch got after the PR branched.
 */
async function guessConfig(
  options: CompareRefsOptions,
  at: {
    readonly root: string;
    readonly configPath: string;
    readonly baseSha: string;
    readonly prSha: string;
    readonly tip: string;
    readonly env: NodeJS.ProcessEnv;
  },
): Promise<GuessedSetup> {
  const { root, configPath, baseSha, prSha, tip } = at;
  const uncommitted =
    existsSync(join(root, configPath)) &&
    (await readFileAtCommit(root, await resolveRef(root, 'HEAD'), configPath)) === undefined;
  if (options.guess === undefined || uncommitted) throw noConfig(root, configPath);
  if (tip !== baseSha && (await readFileAtCommit(root, tip, configPath)) !== undefined) {
    throw new UsageError(
      `${options.base} has a ${configPath}, but this PR branched before it was added. Update the branch (merge or rebase on ${options.base}) and push`,
    );
  }
  const appPath = posix.dirname(configPath);
  // Its own folder per process: the lock on pairrun's work folder isn't taken yet.
  const folder = (sha: string): string =>
    join(cacheRoot(at.env), `guess-${sha.slice(0, 12)}-${String(process.pid)}`);
  const checkout = folder(baseSha);
  let prCheckout: string | undefined;
  try {
    await addWorktree(root, checkout, baseSha);
    const guess = await options.guess({
      dir: join(checkout, appPath),
      configPath,
      baseFiles: await filesAtCommit(root, baseSha, appPath),
      prFiles: await filesAtCommit(root, prSha, appPath),
      prDir: async () => {
        if (prSha === baseSha) return join(checkout, appPath);
        prCheckout = folder(prSha);
        await addWorktree(root, prCheckout, prSha);
        return join(prCheckout, appPath);
      },
    });
    options.onGuess?.(guess);
    return guess;
  } finally {
    await removeWorktree(root, checkout);
    if (prCheckout !== undefined) await removeWorktree(root, prCheckout);
  }
}

export async function resolveRef(root: string, ref: string): Promise<string> {
  try {
    return await resolveCommit(root, ref);
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

/**
 * Cleans up after a comparison that crashed: an app still running from its
 * pid file, and the side's containers and volumes, which are found by the
 * project name (the same every time).
 */
export async function removeLeftovers(
  workDir: string,
  side: Side,
  worktree: string,
  project: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<void> {
  stopLeftoverApp(pidFileOf(workDir, side), worktree);
  const file = join(workDir, `${side}.compose.json`);
  if (existsSync(file)) {
    const removed = await new ComposeProject(project, file, {
      cwd: workDir,
      env,
      scrub: scrubLine,
    }).down();
    if (removed) rmSync(file, { force: true });
    else {
      log(
        `pairrun: warning: couldn't remove the ${side} containers an earlier comparison left behind. Remove them with: docker compose -p ${project} down --volumes`,
      );
    }
  }
}

/**
 * Takes the lock on pairrun's folder for this repository, so two comparisons
 * can't use the same worktrees and containers at once. A lock left by a
 * process that no longer runs is taken over. Returns the release step.
 *
 * The lock holds the process's id and, on Linux, when it started: after a
 * crash and a reboot (or in a container, where pairrun often gets the same
 * id), the id can belong to another process, and the start time tells them
 * apart. The file is written in full before it's put in place, so another
 * comparison never reads a half-written lock.
 */
export function takeLock(file: string): () => Promise<void> {
  const own = `${String(process.pid)} ${processStart(process.pid) ?? ''}`.trim();
  const draft = `${file}.${String(process.pid)}`;
  writeFileSync(draft, `${own}\n`);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(draft, file); // Fails if the lock exists: no two can take it at once.
        return () => {
          rmSync(file, { force: true });
          return Promise.resolve();
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = readLock(file);
        if (holder !== undefined && isHolderRunning(holder)) {
          throw new UsageError(
            `Another pairrun comparison is running for this repository (process ${String(holder.pid)}). Wait for it to finish, or stop it.`,
          );
        }
        rmSync(file, { force: true });
      }
    }
    throw new UsageError(`Couldn't take the lock ${file}`);
  } finally {
    rmSync(draft, { force: true });
  }
}

function readLock(file: string): { pid: number; start?: string } | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined; // Released in the meantime.
  }
  const [pid, start] = text.trim().split(/\s+/);
  return { pid: Number(pid), ...(start === undefined || start === '' ? {} : { start }) };
}

function isHolderRunning(holder: { pid: number; start?: string }): boolean {
  if (!isRunning(holder.pid)) return false;
  if (holder.start === undefined) return true;
  const start = processStart(holder.pid);
  // Unknown (no /proc): trust the id. Known and different: the id was reused.
  return start === undefined || start === holder.start;
}

/**
 * When a process started, in clock ticks since boot (Linux's /proc/<pid>/stat,
 * field 22), or undefined where there's no /proc.
 */
export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
    // The command name (field 2) may hold spaces and parentheses: count from after it.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19];
  } catch {
    return undefined;
  }
}

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `$PAIRRUN_CACHE_DIR`, else `$XDG_CACHE_HOME/pairrun`, else `~/.cache/pairrun`. */
export function cacheRoot(env: NodeJS.ProcessEnv): string {
  const own = env['PAIRRUN_CACHE_DIR'];
  if (own !== undefined && own !== '') return resolve(own);
  const xdg = env['XDG_CACHE_HOME'];
  return join(xdg !== undefined && xdg !== '' ? xdg : join(homedir(), '.cache'), 'pairrun');
}

export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'repo'
  );
}

function toPosix(path: string): string {
  return path.replaceAll('\\', '/');
}

export function seconds(ms: number | undefined): string {
  return `${String(Math.round((ms ?? 0) / 1000))} s`;
}

/** Prints a failure's last log lines (already scrubbed) to the run log, never to the comment (I6). */
function printTail(log: (line: string) => void, tail: readonly string[]): void {
  if (tail.length === 0) return;
  log('pairrun: its last log lines:');
  for (const line of tail) log(`  │ ${scrubLine(line)}`);
}

export function withTail(error: AppStageError, log: (line: string) => void): AppStageError {
  log(`pairrun: the base app failed (${error.stage}): ${error.message}`);
  printTail(log, error.tail);
  return error;
}

/** "30 or 40". */
function listOr(items: readonly number[]): string {
  const words = items.map(String);
  return words.length <= 1
    ? words.join('')
    : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1] ?? ''}`;
}
