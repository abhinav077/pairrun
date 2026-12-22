/**
 * Reusing base's build (spec C1). With plain commands, base's worktree after
 * its build (dependencies installed, app built) is saved as one tar file in a
 * folder the GitHub Action keeps between runs. The next comparison with the
 * same merge base and the same app settings unpacks it instead of building
 * base again. The PR is always built.
 *
 * The file's name is a key made from base's commit, pairrun.yml's `app`
 * section, the app's folder and the names of the secrets that are set, so a
 * different base, different build commands or a secret added since (it may go
 * into the build) never reuse it. Only the newest two files are kept:
 * a bisection of a PR that merged the target branch has two merge bases.
 *
 * A bisection (spec §13 F7h) saves the builds of the commits it measures the same way, next to
 * base's, and keeps the newest few.
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import type { AppConfig } from '@pairrun/config';

const execFileAsync = promisify(execFile);

/** Longest unpacking or packing may take: a big node_modules is a few hundred MB. */
const TAR_TIMEOUT_MS = 5 * 60 * 1000;

/** The saved build's file, e.g. `<dir>/base-3f9a0c1d2e4b5a6c.tar`. */
export function baseBuildFile(
  dir: string,
  baseSha: string,
  app: AppConfig,
  appPath: string,
  secretNames: readonly string[] = [],
): string {
  return join(dir, `base-${buildKey(baseSha, app, appPath, secretNames)}.tar`);
}

/** Base builds kept in one folder. */
export const BASE_BUILDS_KEPT = 2;

/** Builds of a PR's commits kept in one folder (F7h): each can be hundreds of MB. */
export const COMMIT_BUILDS_KEPT = 3;

/** A bisected commit's saved build, e.g. `<dir>/commit-3f9a0c1d2e4b5a6c.tar` (spec §13 F7h). */
export function commitBuildFile(
  dir: string,
  sha: string,
  app: AppConfig,
  appPath: string,
  secretNames: readonly string[] = [],
): string {
  return join(dir, `commit-${buildKey(sha, app, appPath, secretNames)}.tar`);
}

function buildKey(
  baseSha: string,
  app: AppConfig,
  appPath: string,
  secretNames: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ baseSha, app, appPath, node: process.version, secretNames }))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Unpacks a saved build into a fresh worktree of the same commit. True when it did; false when
 * there is none, or it couldn't be unpacked (then the worktree is left for a normal build).
 */
export async function restoreBuild(file: string, worktree: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  try {
    await execFileAsync('tar', ['--extract', '--file', file, '--directory', worktree], {
      timeout: TAR_TIMEOUT_MS,
    });
    return true;
  } catch {
    // A half-unpacked build would be worse than none; the caller rebuilds over it.
    return false;
  }
}

/**
 * Saves a worktree after its build, without its `.git` link (the next worktree has its own).
 * Written under a temporary name and renamed, so a stopped run never leaves half a file; the
 * older saved builds of its kind go: all but the newest BASE_BUILDS_KEPT `base-` files and the
 * newest COMMIT_BUILDS_KEPT `commit-` files.
 */
export async function saveBuild(file: string, worktree: string): Promise<void> {
  const dir = join(file, '..');
  mkdirSync(dir, { recursive: true });
  const draft = `${file}.${randomBytes(4).toString('hex')}.part`;
  try {
    await execFileAsync(
      'tar',
      ['--create', '--file', draft, '--directory', worktree, '--exclude=./.git', '.'],
      { timeout: TAR_TIMEOUT_MS },
    );
    renameSync(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
  const commit = basename(file).startsWith('commit-');
  const older = readdirSync(dir)
    .filter((name) => name.startsWith(commit ? 'commit-' : 'base-') && name.endsWith('.tar'))
    .map((name) => join(dir, name))
    .filter((path) => path !== file)
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  for (const path of older.slice((commit ? COMMIT_BUILDS_KEPT : BASE_BUILDS_KEPT) - 1)) {
    rmSync(path, { force: true });
  }
}
