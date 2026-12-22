/**
 * Everything pairrun asks git (spec C1, B7): find the repository, turn names like `main` or
 * `HEAD~1` into commits, find the merge base (the base side is "the merge base of the PR and its
 * target branch"), read a file as it is in a commit (pairrun.yml is read from the base commit),
 * and check commits out into worktrees. A worktree is an extra folder of the same repository, so
 * both sides are built side by side without touching the user's own folder or branches.
 *
 * git runs without a shell, in English (so pairrun can recognise its messages), and never stops
 * to ask for a password.
 *
 * Known limit: submodules aren't set up in the worktrees, so a project that needs them to build
 * won't build there yet.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { isLockfile } from '@pairrun/probes';

const execFileAsync = promisify(execFile);

/** Room for git's output: a big file read from a commit must still fit. */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** A git command that failed: which one (`args`), what git said (`stderr`) and its exit code. */
export class GitError extends Error {
  override name = 'GitError';

  constructor(
    message: string,
    /** What git was asked to do, e.g. `['merge-base', 'main', 'feature']`. */
    readonly args: readonly string[],
    /** What git printed about the problem, trimmed; '' when it printed nothing. */
    readonly stderr: string,
    /** git's exit code; undefined when git couldn't start or was stopped. */
    readonly exitCode: number | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * Runs git with these arguments in `cwd` and returns what it printed, without the trailing
 * newline. Throws a GitError whose message includes git's own error line.
 */
export async function git(args: readonly string[], cwd: string): Promise<string> {
  return withoutSuffix(await runGit(args, cwd), '\n');
}

/**
 * The repository's top folder, and where `cwd` is inside it: '' at the top, else a path like
 * 'examples/shop' (forward slashes, no trailing slash). Throws a plain error when `cwd` isn't in
 * a git repository.
 */
export async function findRepo(
  cwd: string,
): Promise<{ readonly root: string; readonly prefix: string }> {
  let output: string;
  try {
    output = await git(['rev-parse', '--show-toplevel', '--show-prefix'], cwd);
  } catch (error) {
    if (error instanceof GitError && error.stderr.includes('not a git repository')) {
      throw new Error(
        `${cwd} isn't inside a git repository. Run pairrun from your project's folder, inside its git repository.`,
        { cause: error },
      );
    }
    throw error;
  }
  // Two lines: the top folder, then the prefix ('sub/dir/', or an empty line at the top).
  const [root = '', prefix = ''] = output.split('\n');
  // git prints forward slashes even on Windows; resolve() turns the folder into the system's form.
  return { root: resolve(root), prefix: withoutSuffix(prefix, '/') };
}

/**
 * The full SHA of the commit a name points at: a branch, a tag, a SHA (short or full), HEAD~1…
 * Throws a GitError that names the ref when it doesn't lead to a commit.
 */
export function resolveCommit(root: string, ref: string): Promise<string> {
  // `^{commit}` follows a tag to its commit. `--end-of-options` stops a name that starts with
  // "-" from being read as an option.
  return gitOrNotFound(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    root,
    `git doesn't know "${ref}": no branch, tag or commit by that name. Check the spelling, or run "git fetch" if it only exists on the remote.`,
  );
}

/**
 * What the PR changed (spec F6): `git diff` from base to the PR, with 3 lines of context,
 * renames followed, and fixed `a/` `b/` prefixes and plain paths whatever the user's git
 * settings say. The analysis package's parseDiff() reads it.
 */
export function prDiff(root: string, base: string, pr: string): Promise<string> {
  return runGit(
    [
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '-U3',
      '-M',
      base,
      pr,
    ],
    root,
  );
}

/** The paths `prDiff` changes, as they are in `pr` (renames at their new path). */
export async function changedPaths(
  root: string,
  base: string,
  pr: string,
  options: { readonly renames?: boolean } = {},
): Promise<string[]> {
  // Without renames, a moved file is two paths: the old one and the new one.
  const moved = options.renames === false ? '--no-renames' : '-M';
  const out = await runGit(['diff', '--name-only', '-z', moved, base, pr], root);
  return out.split('\0').filter((path) => path !== '');
}

/**
 * The text of each lockfile the PR changed (spec F10), at `base` and at `pr`: a side
 * without the file has no text.
 */
export async function changedLockfiles(
  root: string,
  base: string,
  pr: string,
): Promise<{ readonly path: string; readonly base?: string; readonly pr?: string }[]> {
  const paths = (await changedPaths(root, base, pr)).filter((path) => isLockfile(path));
  return Promise.all(
    paths.map(async (path) => {
      const [before, after] = await Promise.all([
        readFileAtCommit(root, base, path),
        readFileAtCommit(root, pr, path),
      ]);
      return {
        path,
        ...(before === undefined ? {} : { base: before }),
        ...(after === undefined ? {} : { pr: after }),
      };
    }),
  );
}

/**
 * The merge base of two commits: the newest commit both histories share, which is where a PR's
 * branch split off its target. Throws when they share no history.
 */
export function mergeBase(root: string, a: string, b: string): Promise<string> {
  return gitOrNotFound(
    ['merge-base', '--end-of-options', a, b],
    root,
    `${a} and ${b} share no history, so there's no merge base to compare against. In a shallow clone, fetch the full history first (actions/checkout: fetch-depth: 0).`,
  );
}

/**
 * A file's text as it is in a commit, or undefined when that commit has no such file. `path` is
 * relative to the repository's top folder, with forward slashes. Other failures throw, such as a
 * commit that doesn't exist.
 */
export async function readFileAtCommit(
  root: string,
  sha: string,
  path: string,
): Promise<string | undefined> {
  // The commit is checked first, so a bad SHA throws instead of looking like a missing file.
  const commit = await resolveCommit(root, sha);
  const file = `${commit}:${path}`;
  if (!(await objectExists(root, file))) return undefined;
  // runGit, not git: the file's last newline is part of its text.
  return runGit(['cat-file', 'blob', file], root);
}

/** Every file of a commit under `dir` (`.` for all), as paths from `dir`, sorted by git. */
export async function filesAtCommit(root: string, sha: string, dir: string): Promise<string[]> {
  const commit = await resolveCommit(root, sha);
  const prefix = dir === '.' ? '' : `${dir}/`;
  const out = await runGit(
    ['ls-tree', '-r', '-z', '--name-only', commit, ...(prefix === '' ? [] : ['--', prefix])],
    root,
  );
  return out
    .split('\0')
    .filter((path) => path !== '' && path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
}

/**
 * Checks out `sha` into `dir` as a worktree with no branch (a "detached HEAD"), replacing whatever
 * is there, such as a leftover from a crashed run (folder and git's record of it). The
 * repository's git hooks never run. A relative `dir` is taken from `root`.
 */
export async function addWorktree(root: string, dir: string, sha: string): Promise<void> {
  const folder = worktreeFolder(root, dir);
  await removeWorktree(root, folder);
  await mkdir(dirname(folder), { recursive: true });
  // Hooks off: a user's post-checkout hook (husky and friends) must not run in pairrun's copy.
  // --force is a safety net in case git still has this folder on record.
  await git(
    [
      '-c',
      'core.hooksPath=/dev/null',
      'worktree',
      'add',
      '--detach',
      '--force',
      '--end-of-options',
      folder,
      sha,
    ],
    root,
  );
}

/**
 * Removes a worktree made by addWorktree, with its untracked and ignored files (node_modules,
 * builds), and git's record of it, even when the folder is already gone. No error if it's already
 * gone. Only this worktree is touched: the user's own worktrees keep their records, even ones
 * whose folder was moved or sits on a drive that isn't mounted. A relative `dir` is taken from
 * `root`.
 */
export async function removeWorktree(root: string, dir: string): Promise<void> {
  const folder = worktreeFolder(root, dir);
  // git deletes the folder and forgets the worktree; the second --force also covers a locked one.
  // It also forgets a worktree whose folder is already gone, such as one from a crashed run.
  // It fails when git has no worktree there, which is fine: the next step cleans up either way.
  // No `git worktree prune`: it would also forget the user's own worktrees whose folder is
  // missing for now (moved, or on a drive that isn't mounted).
  await gitIgnoringFailure(['worktree', 'remove', '--force', '--force', folder], root);
  // Whatever is left: files git wouldn't delete, or a folder it never knew about.
  await rm(folder, { recursive: true, force: true });
}

/** One commit of a branch, for bisection (spec §13 F7c). */
export interface BranchCommit {
  readonly sha: string;
  /** The first line of its message. */
  readonly subject: string;
  readonly parents: readonly string[];
}

const MAX_SUBJECT = 200;

/**
 * The commits `head` has and `base` doesn't, oldest first, along the branch's own line of
 * history (first parents): what a merge brought in is one commit, the merge.
 */
export async function branchCommits(
  root: string,
  base: string,
  head: string,
): Promise<BranchCommit[]> {
  const out = await runGit(
    [
      'log',
      '--first-parent',
      '--reverse',
      '--no-color',
      '--no-show-signature',
      '--format=%H%x1f%P%x1f%s',
      `${await resolveCommit(root, base)}..${await resolveCommit(root, head)}`,
      '--',
    ],
    root,
  );
  return out
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [sha = '', parents = '', ...subject] = line.split('\x1f');
      return {
        sha,
        parents: parents.split(' ').filter((p) => p !== ''),
        // git joins a message's whole first paragraph; only its start is ever shown.
        subject: Array.from(subject.join(' ')).slice(0, MAX_SUBJECT).join(''),
      };
    });
}

/**
 * Writes every file of a commit into `dir`, a plain folder: no worktree, no `.git`, and the
 * repository's own index is left alone.
 */
export async function exportCommit(root: string, sha: string, dir: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'pairrun-index-'));
  const env = { GIT_INDEX_FILE: join(scratch, 'index') };
  try {
    await runGit(['read-tree', await resolveCommit(root, sha)], root, env);
    await mkdir(dir, { recursive: true });
    await runGit(['checkout-index', '--all', '--force', `--prefix=${resolve(dir)}/`], root, env);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The first 7 characters of a SHA, as git shows them, for messages. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** Runs git and returns its output untouched (a file's text must keep every character). */
async function runGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      env: { ...gitEnvironment(), ...env },
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    return stdout;
  } catch (error) {
    throw toGitError(error, args, cwd);
  }
}

/**
 * The environment git runs with: the user's own, plus English messages and no password prompts.
 *
 * While git runs a hook (say, a pre-commit hook that runs the tests), it can set variables that
 * point at "the current repository" and its index. Passed on, they would make git work on that
 * repository instead of the folder pairrun names (a worktree add then fails), so they're
 * removed, as git's hook documentation asks. A variable set to undefined isn't passed on.
 */
function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  };
}

/** What execFile's error carries: git's exit code (or Node's code, like ENOENT) and its stderr. */
interface ExecFileFailure {
  readonly code?: unknown;
  readonly stderr?: unknown;
}

/** Turns whatever execFile threw into a GitError that says what went wrong. */
function toGitError(error: unknown, args: readonly string[], cwd: string): GitError {
  const failure: ExecFileFailure = typeof error === 'object' && error !== null ? error : {};
  const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : '';
  const exitCode = typeof failure.code === 'number' ? failure.code : undefined;
  const reason = failureReason(error, failure.code, stderr, cwd);
  return new GitError(`git ${args.join(' ')} failed: ${reason}`, args, stderr, exitCode, {
    cause: error,
  });
}

/** Why git failed, in a line: git's own error line when it printed one. */
function failureReason(error: unknown, code: unknown, stderr: string, cwd: string): string {
  if (code === 'ENOENT') {
    // Node reports a missing folder to run in the same way as a missing git.
    return existsSync(cwd)
      ? "git isn't installed, or isn't on the PATH. Install git, then try again."
      : `the folder ${cwd} doesn't exist. Check the path.`;
  }
  const gitLine = errorLine(stderr);
  if (gitLine !== undefined) return gitLine;
  if (typeof code === 'number') return `exit code ${String(code)}`;
  return error instanceof Error ? error.message : String(error);
}

/** git's own explanation: its first "fatal:" or "error:" line, or else its last line. */
function errorLine(stderr: string): string | undefined {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const problem = lines.find((line) => line.startsWith('fatal:') || line.startsWith('error:'));
  return problem ?? lines.at(-1);
}

/**
 * Runs git, replacing exit code 1 with a plain-English error. For `rev-parse --verify --quiet`
 * and `merge-base`, exit code 1 means "nothing found", and git gives no reason of its own.
 */
async function gitOrNotFound(
  args: readonly string[],
  cwd: string,
  notFound: string,
): Promise<string> {
  try {
    return await git(args, cwd);
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) {
      throw new GitError(notFound, args, error.stderr, error.exitCode, { cause: error });
    }
    throw error;
  }
}

/** Runs git and ignores a failure: for clean-up steps that may have nothing to do. */
async function gitIgnoringFailure(args: readonly string[], cwd: string): Promise<void> {
  try {
    await git(args, cwd);
  } catch {
    // Nothing to clean up; the caller's next steps make sure of the result.
  }
}

/** Whether git has this object, such as "<sha>:pairrun.yml" (a file in a commit). */
async function objectExists(root: string, object: string): Promise<boolean> {
  try {
    await git(['cat-file', '-e', object], root);
    return true;
  } catch {
    return false;
  }
}

/**
 * The worktree folder as an absolute path (a relative `dir` starts at `root`, as it does for git).
 * Worktree folders get deleted, so this refuses one that holds the repository itself.
 */
function worktreeFolder(root: string, dir: string): string {
  const folder = resolve(root, dir);
  if (isInside(resolve(root), folder)) {
    throw new Error(
      `pairrun won't use ${folder} as a worktree folder: it holds the repository itself (${root}), and worktree folders get deleted. Use a folder of its own.`,
    );
  }
  return folder;
}

/** True when `path` is `folder` itself or somewhere inside it. */
function isInside(path: string, folder: string): boolean {
  const folderWithSeparator = folder.endsWith(sep) ? folder : folder + sep;
  return path === folder || path.startsWith(folderWithSeparator);
}

/** `text` without `suffix` at its end, if it ends with it. */
function withoutSuffix(text: string, suffix: string): string {
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}
