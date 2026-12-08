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
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, posix, resolve } from 'node:path';

import { parseConfig, type PairrunConfig } from '@pairrun/config';
import type { Browser } from '@playwright/test';

import { AppSide, AppStageError, pidFileOf, stopLeftoverApp, type Stage } from './app-side.js';
import { blockThirdParties, browserControlScript } from './browser-controls.js';
import { launchBrowser } from './browser.js';
import { Cleanup } from './cleanup.js';
import { ComposeProject } from './compose.js';
import { withStepRecorder, type Flow, type StorageState } from './flow-api.js';
import {
  addWorktree,
  findRepo,
  mergeBase,
  readFileAtCommit,
  removeWorktree,
  resolveCommit,
  shortSha,
} from './git.js';
import { loadFlowSources, loadFlows, type FlowSource } from './load-flows.js';
import { machineInfo, type MachineInfo } from './machine.js';
import { scrubLine } from './processes.js';
import {
  errorMessage,
  RANDOM_SEED,
  runComparison,
  type ComparisonResult,
  type RunRecord,
  type Side,
} from './run-loop.js';

/**
 * Something about how pairrun was asked to run is wrong: an unknown ref, no
 * pairrun.yml, another comparison already running. The CLI shows it as a
 * configuration problem (exit code 4).
 */
export class UsageError extends Error {
  override name = 'UsageError';
}

export interface CompareRefsOptions {
  /** Where pairrun was started. `configFile` is relative to it. */
  readonly cwd: string;
  /** The target branch (or any ref); the comparison uses its merge base with `pr`. */
  readonly base: string;
  readonly pr: string;
  /** pairrun.yml's path, relative to `cwd`. */
  readonly configFile: string;
  readonly pairs: number;
  /** Where screenshots and traces go. */
  readonly outDir: string;
  /** Keep the worktrees afterwards (to look at the builds). */
  readonly keepWorktrees?: boolean;
  /** Abort to stop early (Ctrl-C): everything is cleaned up, then the promise rejects. */
  readonly signal?: AbortSignal;
  /** Progress lines for the terminal. */
  readonly log: (line: string) => void;
  readonly onRun?: (run: RunRecord) => void;
  /** The apps' environment. Default: pairrun's own. */
  readonly env?: NodeJS.ProcessEnv;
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
  readonly machine: MachineInfo;
  /** How long each side's build took, in ms. */
  readonly buildMs: Readonly<Partial<Record<Side, number>>>;
}

export type CompareRefsResult =
  | (CompareRefsSetup & {
      readonly kind: 'compared';
      readonly browser: string;
      readonly comparison: ComparisonResult;
    })
  | (CompareRefsSetup & {
      /** The PR's app failed to build, start, seed or log in, while base did fine. */
      readonly kind: 'pr-failed';
      readonly stage: Stage;
      readonly message: string;
    });

export async function compareRefs(options: CompareRefsOptions): Promise<CompareRefsResult> {
  const { log, signal } = options;
  const env = options.env ?? process.env;
  const cleanup = new Cleanup(log);
  const onAbort = (): void => {
    log('pairrun: stopping, cleaning up…');
    void cleanup.runAll();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const checkAborted = (): void => {
    if (signal?.aborted === true) throw new Error('pairrun: stopped');
  };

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
    const { config, from: configFrom } = await readConfig(repo.root, configPath, baseSha, prSha);
    const appPath = posix.dirname(configPath);
    log(
      `pairrun: base ${options.base} → merge base ${shortSha(baseSha)}, PR ${options.pr} ${shortSha(prSha)}`,
    );
    log(
      `pairrun: ${configPath} from the ${configFrom === 'base' ? 'base commit' : 'PR (base has none yet)'}; ` +
        `the app starts with ${config.app.mode === 'compose' ? 'Docker Compose' : 'plain commands'}`,
    );
    for (const note of config.notes) log(`pairrun: note: ${note}`);
    const setup = {
      base: { ref: options.base, sha: baseSha, tip },
      pr: { ref: options.pr, sha: prSha },
      configPath,
      configFrom,
      config,
      machine: machineInfo(env),
    };

    // 2. pairrun's folder for this repository, the lock, and the worktrees.
    const id = createHash('sha256').update(repo.root).digest('hex').slice(0, 8);
    const workDir = join(cacheRoot(env), `${slug(basename(repo.root))}-${id}`);
    mkdirSync(workDir, { recursive: true });
    cleanup.add('release the lock', takeLock(join(workDir, 'lock')));
    const sides = {} as Record<Side, AppSide>;
    for (const side of ['base', 'pr'] as const) {
      const worktree = join(workDir, side);
      const project = `pairrun-${id}-${side}`;
      await removeLeftovers(workDir, side, worktree, project, env);
      checkAborted();
      log(`pairrun: checking out ${side} (${shortSha(setup[side].sha)}) into ${worktree}`);
      await addWorktree(repo.root, worktree, setup[side].sha);
      if (options.keepWorktrees !== true) {
        cleanup.add(`remove the ${side} worktree`, () => removeWorktree(repo.root, worktree));
      }
      sides[side] = new AppSide({
        side,
        app: config.app,
        appDir: join(worktree, appPath),
        project,
        workDir,
        env,
        cleanup,
        ...(signal === undefined ? {} : { signal }),
      });
    }

    // 3. Build, start and seed. A PR failure is the result; a base failure is pairrun's error.
    const buildMs: Partial<Record<Side, number>> = {};
    const failed = (stage: Stage, error: AppStageError): CompareRefsResult => {
      // After Ctrl-C, a failure is most likely the cleanup pulling things away: not a result.
      checkAborted();
      log(`pairrun: the PR's app failed (${stage}): ${error.message}`);
      printTail(log, error.tail);
      return { ...setup, buildMs, kind: 'pr-failed', stage, message: error.message };
    };

    log('pairrun: preparing both sides…');
    const prepared = await bothSides(sides, (side) => side.prepare());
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
      try {
        await sides[side].build();
      } catch (error) {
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

    log('pairrun: starting both apps…');
    const started = await bothSides(sides, (side) => side.start());
    if (started !== undefined) return failed('start', started);
    log(`pairrun: base at ${sides.base.url}, PR at ${sides.pr.url}`);
    checkAborted();

    if (config.app.seed !== undefined) log('pairrun: seeding both databases…');
    const seeded = await bothSides(sides, (side) => side.seed());
    if (seeded !== undefined) return failed('seed', seeded);
    checkAborted();

    // The flows come from the PR, for both sides (B7). Loaded only now: a flow
    // may import packages that the build installed.
    const prAppDir = join(workDir, 'pr', appPath);
    const sources: FlowSource[] = config.flows.map((entry) =>
      entry.kind === 'url'
        ? { kind: 'url', url: entry.url }
        : { kind: 'file', file: resolve(prAppDir, entry.file) },
    );
    const flows = await loadFlowSources(sources, configPath);
    const setupFlows =
      config.auth === undefined ? [] : await loadFlows(resolve(prAppDir, config.auth.setup));

    const { browser, description } = await launchBrowser({ handleSignals: false });
    cleanup.add('close the browser', () => browser.close());

    // 4. Log in once per side (B3), then copy each database to its template (A4).
    const states: Partial<Record<Side, StorageState>> = {};
    if (setupFlows.length > 0) {
      for (const side of ['base', 'pr'] as const) {
        log(`pairrun: logging in on ${side} (${config.auth?.setup ?? ''})…`);
        try {
          states[side] = await logIn(browser, setupFlows, sides[side].url, config.network.allow);
        } catch (error) {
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
    log('pairrun: saving each seeded database as a template…');
    await Promise.all([sides.base.snapshot(), sides.pr.snapshot()]);
    checkAborted();

    // 5. The runs.
    const perFlow = 2 + options.pairs + 2; // warm-ups, pairs, diagnostic runs, per side
    log(
      `pairrun: ${String(flows.length)} flows × ${String(options.pairs)} pairs, about ${String(flows.length * perFlow * 2)} runs`,
    );
    let comparison: ComparisonResult;
    try {
      comparison = await runComparison({
        browser,
        flows,
        sides: { base: sides.base.target(states.base), pr: sides.pr.target(states.pr) },
        pairs: options.pairs,
        allow: config.network.allow,
        outDir: options.outDir,
        ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      });
    } catch (error) {
      if (error instanceof AppStageError && error.side === 'pr') return failed('run', error);
      if (error instanceof AppStageError) throw withTail(error, log);
      throw error;
    }
    checkAborted();
    return { ...setup, buildMs, kind: 'compared', browser: description, comparison };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    log('pairrun: cleaning up…');
    await cleanup.runAll();
  }
}

/**
 * Runs one stage on both sides at once. A base failure is thrown (pairrun's
 * error); a PR failure is returned, since it's the comparison's result.
 */
async function bothSides(
  sides: Readonly<Record<Side, AppSide>>,
  stage: (side: AppSide) => Promise<void>,
): Promise<AppStageError | undefined> {
  const [base, pr] = await Promise.allSettled([stage(sides.base), stage(sides.pr)]);
  if (base.status === 'rejected') throw base.reason;
  if (pr.status === 'fulfilled') return undefined;
  if (pr.reason instanceof AppStageError) return pr.reason;
  throw pr.reason;
}

/** Logs in with the setup flows in one fresh context and returns its browser state (B3). */
async function logIn(
  browser: Browser,
  setupFlows: readonly Flow[],
  url: string,
  allow: readonly string[],
): Promise<StorageState> {
  const context = await browser.newContext({ baseURL: url });
  try {
    context.setDefaultTimeout(30_000);
    await context.addInitScript({
      content: browserControlScript({ startTime: Date.now(), seed: RANDOM_SEED }),
    });
    await blockThirdParties(context, { appOrigin: new URL(url).origin, allow });
    const page = await context.newPage();
    for (const flow of setupFlows) {
      await withStepRecorder([], () => flow.body({ page, context, browser, baseURL: url }));
    }
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** Reads pairrun.yml from base, or from the PR when base doesn't have one yet (G15). */
async function readConfig(
  root: string,
  path: string,
  baseSha: string,
  prSha: string,
): Promise<{ readonly config: PairrunConfig; readonly from: 'base' | 'pr' }> {
  const fromBase = await readFileAtCommit(root, baseSha, path);
  if (fromBase !== undefined) return { config: parseConfig(fromBase, path), from: 'base' };
  const fromPr = await readFileAtCommit(root, prSha, path);
  if (fromPr !== undefined) return { config: parseConfig(fromPr, path), from: 'pr' };
  const local = existsSync(join(root, path))
    ? ' It exists in your folder: commit it first, since pairrun compares commits.'
    : '';
  throw new UsageError(`Neither commit has ${path}.${local}`);
}

async function resolveRef(root: string, ref: string): Promise<string> {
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
async function removeLeftovers(
  workDir: string,
  side: Side,
  worktree: string,
  project: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  stopLeftoverApp(pidFileOf(workDir, side), worktree);
  const file = join(workDir, `${side}.compose.json`);
  if (existsSync(file)) {
    await new ComposeProject(project, file, { cwd: workDir, env, scrub: scrubLine }).down();
  }
}

/**
 * Takes the lock on pairrun's folder for this repository, so two comparisons
 * can't use the same worktrees and containers at once. A lock left by a
 * process that no longer runs is taken over. Returns the release step.
 */
function takeLock(file: string): () => Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, `${String(process.pid)}\n`);
      closeSync(fd);
      return () => {
        rmSync(file, { force: true });
        return Promise.resolve();
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (isRunning(pid)) {
        throw new UsageError(
          `Another pairrun comparison is running for this repository (process ${String(pid)}). Wait for it to finish, or stop it.`,
        );
      }
      rmSync(file, { force: true });
    }
  }
  throw new UsageError(`Couldn't take the lock ${file}`);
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
function cacheRoot(env: NodeJS.ProcessEnv): string {
  const own = env['PAIRRUN_CACHE_DIR'];
  if (own !== undefined && own !== '') return resolve(own);
  const xdg = env['XDG_CACHE_HOME'];
  return join(xdg !== undefined && xdg !== '' ? xdg : join(homedir(), '.cache'), 'pairrun');
}

function slug(name: string): string {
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

function seconds(ms: number | undefined): string {
  return `${String(Math.round((ms ?? 0) / 1000))} s`;
}

/** Prints a failure's last log lines (already scrubbed) to the run log, never to the comment (I6). */
function printTail(log: (line: string) => void, tail: readonly string[]): void {
  if (tail.length === 0) return;
  log('pairrun: its last log lines:');
  for (const line of tail) log(`  │ ${scrubLine(line)}`);
}

function withTail(error: AppStageError, log: (line: string) => void): AppStageError {
  log(`pairrun: the base app failed (${error.stage}): ${error.message}`);
  printTail(log, error.tail);
  return error;
}
