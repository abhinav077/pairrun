/**
 * What a bisection searches (spec §13 F7c): a PR's commits along its own line of history, and
 * the settings its result was measured with. Read from git only; nothing is checked out.
 */

import { posix } from 'node:path';

import type { PairrunConfig } from '@pairrun/config';

import { readConfig, resolveRef, UsageError } from './compare-refs.js';
import { branchCommits, changedPaths, findRepo, mergeBase } from './git.js';
import { matchesAny } from './glob.js';
import { ignorePatterns } from './plan-flows.js';
import { errorMessage } from './run-loop.js';

export interface BisectPlan {
  /** The merge base and the PR's head. */
  readonly baseSha: string;
  readonly headSha: string;
  readonly config: PairrunConfig;
  readonly configFrom: 'base' | 'pr';
  /** Oldest first. `ignored`: it changes only files `ignore` lists, or none. */
  readonly commits: readonly {
    readonly sha: string;
    readonly subject: string;
    readonly kind: 'commit' | 'merge' | 'ignored';
  }[];
}

export async function bisectPlan(options: {
  readonly cwd: string;
  readonly base: string;
  readonly pr: string;
  /** pairrun.yml's path, relative to `cwd`. */
  readonly configFile: string;
  /** With more commits than this, their files aren't read: there won't be a search. */
  readonly maxCommits: number;
}): Promise<BisectPlan> {
  const repo = await findRepo(options.cwd).catch((error: unknown) => {
    throw new UsageError(errorMessage(error));
  });
  const headSha = await resolveRef(repo.root, options.pr);
  const tip = await resolveRef(repo.root, options.base);
  const baseSha = await mergeBase(repo.root, tip, headSha).catch((error: unknown) => {
    throw new UsageError(errorMessage(error));
  });
  const configPath = posix.normalize(
    posix.join(repo.prefix, options.configFile.replaceAll('\\', '/')),
  );
  const { config, from: configFrom } = await readConfig(repo.root, configPath, baseSha, headSha);
  const ignore = ignorePatterns(config, posix.dirname(configPath));
  const listed = await branchCommits(repo.root, baseSha, headSha);
  const commits: BisectPlan['commits'][number][] = [];
  for (const { sha, subject, parents } of listed) {
    let kind: 'commit' | 'merge' | 'ignored' = 'commit';
    if (parents.length > 1) kind = 'merge';
    else if (parents[0] !== undefined && listed.length <= options.maxCommits) {
      // Without renames, so a file moved into an ignored folder still counts with its old path.
      const paths = await changedPaths(repo.root, parents[0], sha, { renames: false });
      if (paths.every((path) => matchesAny(path, ignore))) kind = 'ignored';
    }
    commits.push({ sha, subject, kind });
  }
  return { baseSha, headSha, config, configFrom, commits };
}
