/**
 * Tests for git.ts, run against a small throwaway repository in the system's temp folder. The
 * machine's own git settings are kept out (GIT_CONFIG_GLOBAL=/dev/null), so a global hooks
 * folder, commit signing or another default branch name can't change what the tests see.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  addWorktree,
  branchCommits,
  exportCommit,
  findRepo,
  git,
  GitError,
  mergeBase,
  readFileAtCommit,
  removeWorktree,
  resolveCommit,
  shortSha,
} from './git.js';

/** Holds everything the tests make: the repository, its worktrees, folders outside any repo. */
let base = '';
/** The test repository. main: A, B, D. feature: A, C (it split off main at A). */
let repo = '';
let worktrees = '';
const commits = { a: '', b: '', c: '', d: '' };

beforeAll(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pairrun-git-')));
  // git never looks above `base` for a repository, so folders in it are surely outside one.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', base);
  repo = join(base, 'repo');
  worktrees = join(base, 'worktrees');

  await git(['init', '--quiet', '--initial-branch=main', repo], base);
  // Local settings only: the tests never change the machine's own git config.
  await git(['config', 'user.name', 'pairrun test'], repo);
  await git(['config', 'user.email', 'test@example.com'], repo);
  commits.a = await commit({ 'README.md': 'A\n', 'sub/dir/flow.ts': 'flow at A\n' }, 'A');
  commits.b = await commit({ 'README.md': 'B\n' }, 'B');
  await git(['switch', '--quiet', '--create', 'feature', commits.a], repo);
  commits.c = await commit({ 'feature.txt': 'C\n' }, 'C');
  await git(['switch', '--quiet', 'main'], repo);
  commits.d = await commit({ 'later.txt': 'D\n' }, 'D');
});

afterAll(() => {
  if (base !== '') rmSync(base, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Writes these files into the repository, commits them, and returns the new commit's SHA. */
async function commit(files: Record<string, string>, message: string): Promise<string> {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  }
  await git(['add', '--all'], repo);
  await git(['commit', '--quiet', '--message', message], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

/** The folders of the repository's worktrees, as git lists them (the repository's own first). */
async function listedWorktrees(): Promise<string[]> {
  const list = await git(['worktree', 'list', '--porcelain'], repo);
  return list
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

describe('git', () => {
  it('returns what git printed, without the trailing newline', async () => {
    expect(await git(['rev-parse', 'HEAD'], repo)).toBe(commits.d);
  });

  it("throws a GitError that carries git's own error line", async () => {
    const failing = git(['rev-parse', '--verify', 'nope'], repo);
    await expect(failing).rejects.toBeInstanceOf(GitError);
    await expect(failing).rejects.toThrow('fatal: Needed a single revision');
    await expect(failing).rejects.toMatchObject({
      args: ['rev-parse', '--verify', 'nope'],
      stderr: 'fatal: Needed a single revision',
      exitCode: 128,
    });
  });

  it('says when the folder to run in is missing', async () => {
    const missing = join(base, 'missing');
    await expect(git(['status'], missing)).rejects.toThrow(`the folder ${missing} doesn't exist`);
  });

  it("says when git isn't installed", async () => {
    const path = process.env['PATH'];
    vi.stubEnv('PATH', join(base, 'no-programs-here'));
    try {
      await expect(git(['--version'], repo)).rejects.toThrow("git isn't installed");
    } finally {
      vi.stubEnv('PATH', path);
    }
  });

  it('ignores the repository variables a git hook leaves behind', async () => {
    // A pre-commit hook gets GIT_INDEX_FILE=.git/index; some setups also set GIT_DIR.
    vi.stubEnv('GIT_DIR', join(base, 'some-other-repo'));
    vi.stubEnv('GIT_INDEX_FILE', '.git/index');
    try {
      expect(await findRepo(repo)).toEqual({ root: repo, prefix: '' });
      const dir = join(worktrees, 'from-a-hook');
      await addWorktree(repo, dir, commits.b);
      expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('B\n');
    } finally {
      vi.stubEnv('GIT_DIR', undefined);
      vi.stubEnv('GIT_INDEX_FILE', undefined);
    }
  });
});

describe('branchCommits and exportCommit (spec §13 F7)', () => {
  it("lists a branch's own commits oldest first, a merge as one", async () => {
    const before = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repo);
    await git(['switch', '--quiet', '--create', 'long', commits.a], repo);
    const first = await commit({ 'one.txt': '1\n' }, 'One | with \u00e9 and "quotes"');
    await git(['merge', '--quiet', '--no-edit', commits.d], repo);
    const merge = await git(['rev-parse', 'HEAD'], repo);
    // git joins a message's whole first paragraph into the subject: it's cut.
    const last = await commit({ 'two.txt': '2\n' }, 'Two\n'.repeat(900));
    await git(['switch', '--quiet', before], repo);
    const listed = await branchCommits(repo, commits.d, last);
    expect(listed.map((c) => c.sha)).toEqual([first, merge, last]);
    expect(listed[0]?.subject).toBe('One | with \u00e9 and "quotes"');
    expect(listed[2]?.subject).toHaveLength(200);
    expect(listed[1]?.parents).toEqual([first, commits.d]);
    await git(['branch', '--quiet', '-D', 'long'], repo);
  });

  it("writes a commit's files without touching the index or the checkout", async () => {
    const dir = join(base, 'exported');
    await exportCommit(repo, commits.c, dir);
    expect(readFileSync(join(dir, 'feature.txt'), 'utf8')).toBe('C\n');
    expect(readFileSync(join(dir, 'sub/dir/flow.ts'), 'utf8')).toBe('flow at A\n');
    expect(existsSync(join(dir, '.git'))).toBe(false);
    expect(await git(['status', '--porcelain'], repo)).toBe('');
  });
});

describe('findRepo', () => {
  it("finds the top folder from the top, with prefix ''", async () => {
    expect(await findRepo(repo)).toEqual({ root: repo, prefix: '' });
  });

  it('finds the top folder from a subfolder, and the path down to it', async () => {
    expect(await findRepo(join(repo, 'sub', 'dir'))).toEqual({ root: repo, prefix: 'sub/dir' });
  });

  it("says plainly when the folder isn't in a git repository", async () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    const failing = findRepo(outside);
    await expect(failing).rejects.toThrow(`${outside} isn't inside a git repository`);
    await expect(failing).rejects.not.toBeInstanceOf(GitError);
  });
});

describe('resolveCommit', () => {
  it('turns a branch, HEAD~1 and a short SHA into full SHAs', async () => {
    expect(await resolveCommit(repo, 'main')).toBe(commits.d);
    expect(await resolveCommit(repo, 'feature')).toBe(commits.c);
    expect(await resolveCommit(repo, 'HEAD~1')).toBe(commits.b);
    expect(await resolveCommit(repo, shortSha(commits.a))).toBe(commits.a);
  });

  it('names an unknown ref in its error', async () => {
    const failing = resolveCommit(repo, 'nope');
    await expect(failing).rejects.toBeInstanceOf(GitError);
    await expect(failing).rejects.toThrow(
      'git doesn\'t know "nope": no branch, tag or commit by that name',
    );
  });
});

describe('mergeBase', () => {
  it('finds where feature (A, C) split off main (A, B, D): A', async () => {
    expect(await mergeBase(repo, 'main', 'feature')).toBe(commits.a);
  });

  it('throws when the commits share no history', async () => {
    // A commit with no parent, made without touching any branch.
    const unrelated = await git(['commit-tree', `${commits.a}^{tree}`, '-m', 'unrelated'], repo);
    await expect(mergeBase(repo, commits.d, unrelated)).rejects.toThrow('share no history');
  });
});

describe('readFileAtCommit', () => {
  it('reads a file exactly as it is in each commit, last newline included', async () => {
    expect(await readFileAtCommit(repo, commits.a, 'README.md')).toBe('A\n');
    expect(await readFileAtCommit(repo, commits.b, 'README.md')).toBe('B\n');
  });

  it('reads a file in a subfolder', async () => {
    expect(await readFileAtCommit(repo, commits.d, 'sub/dir/flow.ts')).toBe('flow at A\n');
  });

  it("gives undefined for a file the commit doesn't have", async () => {
    expect(await readFileAtCommit(repo, commits.d, 'pairrun.yml')).toBeUndefined();
  });

  it('gives undefined for a file that only exists in a later commit', async () => {
    expect(await readFileAtCommit(repo, commits.b, 'later.txt')).toBeUndefined();
    expect(await readFileAtCommit(repo, commits.d, 'later.txt')).toBe('D\n');
  });

  it("throws for a commit that doesn't exist", async () => {
    await expect(readFileAtCommit(repo, 'nope', 'README.md')).rejects.toThrow(
      'git doesn\'t know "nope"',
    );
  });
});

describe('addWorktree', () => {
  it("checks out a commit and leaves the user's folder, HEAD and branches alone", async () => {
    const dir = join(worktrees, 'base');
    await addWorktree(repo, dir, commits.b);

    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('B\n');
    expect(existsSync(join(dir, 'later.txt'))).toBe(false);
    expect(await git(['rev-parse', 'HEAD'], dir)).toBe(commits.b);
    expect(await git(['branch', '--show-current'], dir)).toBe(''); // detached: no branch

    expect(await git(['status', '--porcelain'], repo)).toBe('');
    expect(await git(['symbolic-ref', '--short', 'HEAD'], repo)).toBe('main');
    expect(await git(['rev-parse', 'HEAD'], repo)).toBe(commits.d);
    expect(await git(['branch', '--format=%(refname:short)'], repo)).toBe('feature\nmain');
  });

  it('replaces the worktree already in the folder', async () => {
    const dir = join(worktrees, 'again');
    await addWorktree(repo, dir, commits.a);
    writeFileSync(join(dir, 'leftover.txt'), 'from an earlier run');
    await addWorktree(repo, dir, commits.d);

    expect(existsSync(join(dir, 'leftover.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'later.txt'), 'utf8')).toBe('D\n');
    expect(await git(['rev-parse', 'HEAD'], dir)).toBe(commits.d);
    expect((await listedWorktrees()).filter((folder) => folder === dir)).toHaveLength(1);
  });

  it("replaces a leftover folder git doesn't know, and makes missing parent folders", async () => {
    const leftover = join(worktrees, 'crashed');
    mkdirSync(join(leftover, 'node_modules'), { recursive: true });
    writeFileSync(join(leftover, 'node_modules', 'junk.js'), '');
    await addWorktree(repo, leftover, commits.a);
    expect(existsSync(join(leftover, 'node_modules'))).toBe(false);
    expect(readFileSync(join(leftover, 'README.md'), 'utf8')).toBe('A\n');

    const nested = join(worktrees, 'deeper', 'still', 'pr');
    await addWorktree(repo, nested, commits.c);
    expect(readFileSync(join(nested, 'feature.txt'), 'utf8')).toBe('C\n');
  });

  it("doesn't run the repository's post-checkout hook", async () => {
    const marker = join(base, 'hook-ran');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    try {
      // First show the hook works: a plain `git worktree add` runs it.
      const plain = join(worktrees, 'plain');
      await git(['worktree', 'add', '--detach', plain, commits.a], repo);
      expect(existsSync(marker)).toBe(true);
      await removeWorktree(repo, plain);
      rmSync(marker);

      await addWorktree(repo, join(worktrees, 'no-hooks'), commits.a);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(hook);
    }
  });

  it('refuses a folder that holds the repository, and deletes nothing', async () => {
    await expect(addWorktree(repo, repo, commits.a)).rejects.toThrow('holds the repository itself');
    await expect(addWorktree(repo, '..', commits.a)).rejects.toThrow('holds the repository itself');
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('B\n');
  });
});

describe('removeWorktree', () => {
  it('deletes the folder with its untracked files and git forgets it; twice is fine', async () => {
    const dir = join(worktrees, 'pr');
    await addWorktree(repo, dir, commits.c);
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), '');

    await removeWorktree(repo, dir);
    expect(existsSync(dir)).toBe(false);
    expect(await listedWorktrees()).not.toContain(dir);

    await expect(removeWorktree(repo, dir)).resolves.toBeUndefined();
  });

  it('makes git forget a worktree whose folder is already gone', async () => {
    const dir = join(worktrees, 'crashed-run');
    await addWorktree(repo, dir, commits.a);
    rmSync(dir, { recursive: true, force: true });
    expect(await listedWorktrees()).toContain(dir);

    await removeWorktree(repo, dir);
    expect(await listedWorktrees()).not.toContain(dir);
  });

  it("keeps the record of the user's own worktree whose folder was moved away", async () => {
    const users = join(worktrees, 'users-own');
    await git(['worktree', 'add', '--quiet', '--detach', users, commits.b], repo);
    // Moved by hand (or on a drive that isn't mounted): git still has it on record.
    const movedTo = join(base, 'moved-away');
    renameSync(users, movedTo);
    try {
      const dir = join(worktrees, 'comparison');
      await addWorktree(repo, dir, commits.a);
      await removeWorktree(repo, dir);

      expect(await listedWorktrees()).toContain(users);
      expect(await listedWorktrees()).not.toContain(dir);
    } finally {
      renameSync(movedTo, users);
      await git(['worktree', 'remove', '--force', users], repo);
    }
  });

  it('refuses a folder that holds the repository, and deletes nothing', async () => {
    await expect(removeWorktree(repo, base)).rejects.toThrow('holds the repository itself');
    expect(existsSync(join(repo, '.git'))).toBe(true);
  });
});

describe('shortSha', () => {
  it('keeps the first 7 characters', () => {
    expect(shortSha('0123456789abcdef0123456789abcdef01234567')).toBe('0123456');
  });
});
