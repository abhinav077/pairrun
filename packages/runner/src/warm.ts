/**
 * `pairrun warm` (spec C1b): gets one commit of the default branch ready for the PRs that
 * will branch from it. It checks the commit out as base, exactly where `compare` would (the
 * same work folder and worktree), builds it (or reuses a saved build) and saves the build
 * (C1), starts, seeds and logs in, runs each flow twice with evidence, and writes the
 * commit's coverage file (B6). The Action runs it on pushes to the default branch, so its
 * caches land where every PR can read them.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, join, posix, resolve } from 'node:path';

import { SourceMaps } from '@pairrun/probes';

import { AppSide, AppStageError } from './app-side.js';
import { browserControlScript, runSeed } from './browser-controls.js';
import { launchBrowser } from './browser.js';
import { baseBuildFile, restoreBuild, saveBuild } from './build-cache.js';
import { Cleanup } from './cleanup.js';
import {
  cacheRoot,
  loadFromDir,
  logIn,
  readConfig,
  removeLeftovers,
  resolveRef,
  seconds,
  slug,
  takeLock,
  UsageError,
  withTail,
} from './compare-refs.js';
import type { StorageState } from './flow-api.js';
import { addWorktree, findRepo, removeWorktree, shortSha } from './git.js';
import { recordCoverage } from './plan-flows.js';
import {
  appFetcher,
  catchStrayErrors,
  errorMessage,
  RANDOM_SEED,
  RUN_TIMEOUT_MS,
  runOnce,
  throwIfStopped,
  type RunRecord,
  type StrayErrors,
} from './run-loop.js';
import { withSecrets } from './secrets.js';
import { shippedSources } from './shipped-sources.js';
import { DEFAULT_STUDY, hostResolverRules } from './study.js';

/** Runs per flow: as many as a comparison's diagnostic runs on one side. */
export const WARM_RUNS = 2;

export interface WarmOptions {
  readonly cwd: string;
  /** The commit to warm, e.g. `main` or a SHA. */
  readonly ref: string;
  /** pairrun.yml's path, relative to `cwd`. */
  readonly configFile: string;
  /** Where base's build is saved (C1), as `compare --build-cache` reads it. */
  readonly buildCache?: string;
  /** Where the coverage file goes (B6). Default: `compare`'s default folder. */
  readonly coverageCache?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly log: (line: string) => void;
}

export interface WarmResult {
  readonly commit: string;
  readonly buildMs: number;
  /** The build came from the build cache. */
  readonly reusedBuild: boolean;
  /** Each flow, and why it isn't in the coverage when it failed. */
  readonly flows: readonly { readonly name: string; readonly failure?: string }[];
  /** The coverage file written; missing when no flow could be recorded. */
  readonly coverageFile?: string;
}

/** Warms one commit (C1b). A build, start, seed or login failure throws an AppStageError. */
export async function warm(options: WarmOptions): Promise<WarmResult> {
  const { log, signal } = options;
  const env = options.env ?? process.env;
  const cleanup = new Cleanup(log);
  const onAbort = (): void => {
    log('pairrun: stopping…');
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const checkAborted = (): void => {
    throwIfStopped(signal);
  };
  let strays: StrayErrors | undefined;
  try {
    const repo = await findRepo(options.cwd).catch((error: unknown) => {
      throw new UsageError(errorMessage(error));
    });
    const commit = await resolveRef(repo.root, options.ref);
    const configPath = posix.normalize(
      posix.join(repo.prefix, options.configFile.replaceAll('\\', '/')),
    );
    const { config } = await readConfig(repo.root, configPath, commit, commit);
    const appPath = posix.dirname(configPath);
    log(`pairrun: warming ${options.ref} (${shortSha(commit)}) with ${configPath}`);
    const secrets = withSecrets(env, config.app.secrets, options.secrets ?? {});

    // The same folders as `compare`, so the saved build and coverage fit it.
    const id = createHash('sha256').update(repo.root).digest('hex').slice(0, 8);
    const workDir = join(cacheRoot(env), `${slug(basename(repo.root))}-${id}`);
    const coverageDir =
      options.coverageCache === undefined
        ? join(workDir, 'coverage')
        : resolve(options.coverageCache);
    mkdirSync(workDir, { recursive: true });
    cleanup.add('release the lock', takeLock(join(workDir, 'lock')));
    const worktree = join(workDir, 'base');
    const project = `pairrun-${id}-base`;
    await removeLeftovers(workDir, 'base', worktree, project, env, log);
    checkAborted();
    log(`pairrun: checking out ${shortSha(commit)} into ${worktree}`);
    await addWorktree(repo.root, worktree, commit);
    cleanup.add('remove the worktree', () => removeWorktree(repo.root, worktree));

    const savedBuild =
      options.buildCache === undefined || config.app.mode !== 'commands'
        ? undefined
        : baseBuildFile(resolve(options.buildCache), commit, config.app, appPath, secrets.set);
    const reusedBuild = savedBuild !== undefined && (await restoreBuild(savedBuild, worktree));
    const side = new AppSide({
      side: 'base',
      app: config.app,
      appDir: join(worktree, appPath),
      sourceRoot: worktree,
      buildCoverage: true,
      project,
      workDir,
      env: secrets.env,
      cleanup,
      ...(signal === undefined ? {} : { signal }),
      ...(env['PAIRRUN_DOCKER_CACHE'] === 'gha' ? { dockerCache: 'gha' as const } : {}),
      study: {
        pause: DEFAULT_STUDY.pause,
        ramDisk: DEFAULT_STUDY.ramDisk,
        quietHealthchecks: DEFAULT_STUDY.healthchecks === 'quiet',
      },
    });
    const stage = async (step: () => Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        checkAborted();
        if (error instanceof AppStageError) throw withTail(error, log);
        throw error;
      }
    };

    await stage(() => side.prepare());
    for (const warning of side.warnings) log(`pairrun: warning: ${warning}`);
    let buildMs = 0;
    if (reusedBuild) {
      log(`pairrun: reusing the saved build from ${savedBuild}`);
    } else {
      log('pairrun: building…');
      const started = performance.now();
      await stage(() => side.build());
      buildMs = performance.now() - started;
      log(`pairrun: built in ${seconds(buildMs)}`);
      if (savedBuild !== undefined) {
        checkAborted();
        await saveBuild(savedBuild, worktree).then(
          () => {
            log(`pairrun: saved the build to ${savedBuild}`);
          },
          (error: unknown) => {
            log(`pairrun: note: couldn't save the build: ${errorMessage(error)}`);
          },
        );
      }
    }
    // Read before the app starts: a running app may write into its folder.
    const shipped = shippedSources(join(worktree, appPath));

    log('pairrun: starting the app…');
    await stage(() => side.start());
    if (config.app.seed !== undefined) log('pairrun: seeding the database…');
    await stage(() => side.seed());
    checkAborted();

    strays = catchStrayErrors();
    const appDir = join(worktree, appPath);
    const flows = await loadFromDir(config, configPath, appDir, 'run');
    const setupFlows = await loadFromDir(config, configPath, appDir, 'login');
    const { browser } = await launchBrowser({
      handleSignals: false,
      ...(config.testIdAttribute === undefined ? {} : { testIdAttribute: config.testIdAttribute }),
      ...(DEFAULT_STUDY.block === 'dns' ? { args: [hostResolverRules(config.network.allow)] } : {}),
    });
    cleanup.add('close the browser', () => browser.close());

    let state: StorageState | undefined;
    if (setupFlows.length > 0) {
      log(`pairrun: logging in (${config.auth?.setup ?? ''})…`);
      try {
        state = await logIn({
          browser,
          setupFlows,
          url: side.url,
          allow: config.network.allow,
          block: DEFAULT_STUDY.block,
          strays,
          log: (line) => {
            log(`pairrun: note: ${line}`);
          },
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        checkAborted();
        throw withTail(
          new AppStageError(
            'base',
            'login',
            `auth.setup failed: ${errorMessage(error)}`,
            await side.tail(),
          ),
          log,
        );
      }
    }
    await side.snapshot();
    checkAborted();

    // Two runs per flow with evidence, as a comparison's diagnostic runs on base.
    const target = side.target(state);
    const maps = new SourceMaps(appFetcher(side.url));
    const runs: RunRecord[] = [];
    const startTime = Date.now();
    log(`pairrun: running ${String(flows.length)} flows ${String(WARM_RUNS)} times each…`);
    for (const flow of flows) {
      for (let index = 0; index < WARM_RUNS; index++) {
        checkAborted();
        runs.push(
          await runOnce({
            browser,
            flow,
            side: 'base',
            target,
            kind: 'diagnostic',
            pair: index,
            sequence: runs.length,
            controls: browserControlScript({
              startTime,
              seed: runSeed(RANDOM_SEED, { flow: flow.name, kind: 'diagnostic', pair: index }),
            }),
            allow: config.network.allow,
            block: DEFAULT_STUDY.block,
            saveScreenshot: false,
            saveHar: false,
            maps,
            stepScreenshots: false,
            settle: {},
            timeoutMs: RUN_TIMEOUT_MS,
            strays,
            ...(signal === undefined ? {} : { signal }),
          }),
        );
      }
    }
    checkAborted();
    const results = flows.map((flow) => {
      const failed = runs.find((run) => run.flow === flow.name && run.failure !== undefined);
      if (failed?.failure !== undefined) {
        log(
          `pairrun: warning: flow "${flow.name}" failed, so it isn't in the coverage (PRs will run it): ${failed.failure.message}`,
        );
        return { name: flow.name, failure: failed.failure.message };
      }
      return { name: flow.name };
    });
    const coverageFile = await recordCoverage({
      root: repo.root,
      commit,
      appPath,
      coverageDir,
      allFlows: flows.map((flow) => flow.name),
      runs,
      shipped,
      ...(side.buildServerCoverage === undefined ? {} : { build: side.buildServerCoverage }),
      now: new Date(),
    });
    if (coverageFile === undefined) {
      log('pairrun: warning: no flow could be recorded, so no coverage was written');
    } else {
      log(`pairrun: wrote the coverage to ${coverageFile}`);
    }
    return {
      commit,
      buildMs,
      reusedBuild,
      flows: results,
      ...(coverageFile === undefined ? {} : { coverageFile }),
    };
  } catch (error) {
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
