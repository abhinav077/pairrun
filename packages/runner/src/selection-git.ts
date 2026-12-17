/**
 * What selection.ts needs from git (spec B6b–B6d): the files changed between two commits,
 * whether a commit is an ancestor of another, the files a commit tracks, and, in the PR's
 * commit, which files import a file and whether a file starts with `'use client'`.
 */

import { posix } from 'node:path';

import { git, GitError, readFileAtCommit } from './git.js';
import type { Change, ImportSource } from './selection.js';
import { parseHunks, type Hunk } from './server-selection.js';

/** The files changed from `from` to `to`, renames followed. */
export async function changedFiles(root: string, from: string, to: string): Promise<Change[]> {
  const output = await git(
    ['-c', 'core.quotePath=false', 'diff', '--name-status', '-z', '-M', '--no-ext-diff', from, to],
    root,
  );
  const parts = output.split('\0');
  const changes: Change[] = [];
  for (let i = 0; i < parts.length;) {
    const code = parts[i++] ?? '';
    if (code === '') continue;
    const letter = code.charAt(0);
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i++] ?? '';
      const path = parts[i++] ?? '';
      changes.push({ status: letter === 'R' ? 'renamed' : 'copied', path, oldPath });
      continue;
    }
    const path = parts[i++] ?? '';
    const status =
      letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : letter === 'M' ? 'modified' : 'other';
    changes.push({ status, path });
  }
  return changes;
}

/** One file's changed lines from `from` to `to` (B6h): `git diff -U0`, no renames followed. */
export async function changedHunks(
  root: string,
  from: string,
  to: string,
  path: string,
): Promise<Hunk[]> {
  const output = await git(
    [
      'diff',
      '-U0',
      '--no-ext-diff',
      '--no-color',
      '--no-renames',
      from,
      to,
      '--',
      `:(literal)${path}`,
    ],
    root,
  );
  return parseHunks(output);
}

/** Whether `ancestor` is `commit` itself or in its history. */
export async function isAncestor(root: string, ancestor: string, commit: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, commit], root);
    return true;
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return false;
    throw error;
  }
}

/** Every file the commit tracks, as repository paths. */
export async function trackedFiles(root: string, commit: string): Promise<string[]> {
  const output = await git(
    ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit],
    root,
  );
  return output.split('\0').filter((path) => path !== '');
}

/** The files searched for importers (B6d). */
export const CODE_FILES = [
  '*.js',
  '*.jsx',
  '*.ts',
  '*.tsx',
  '*.mjs',
  '*.cjs',
  '*.mts',
  '*.cts',
  '*.vue',
  '*.svelte',
  '*.astro',
];

/** Extensions tried for a relative import without one, as bundlers do. */
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cjs', '.cts'];
const INDEX_FILES = ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs', 'index.mts'];

/** Reads the PR's commit for the importer walk. */
export function gitImportSource(root: string, commit: string): ImportSource {
  return {
    importersOf: (path) => importersOf(root, commit, path),
    isClientBoundary: async (path) => {
      const text = await readFileAtCommit(root, commit, path);
      return text !== undefined && startsWithUseClient(text);
    },
  };
}

/**
 * Files of `commit` that import `path` (B6d): a string literal ending in `/<name>` (with or
 * without an extension), or the bare `'<name>'` after `from`, `import` or `require` (baseUrl
 * imports). `<name>` is the file's name without its extension, or its folder's name for an
 * `index` file. A relative literal counts only when it resolves to `path`; any other counts on
 * its ending alone, since path aliases can't be resolved here.
 */
export async function importersOf(root: string, commit: string, path: string): Promise<string[]> {
  const names = importNames(path);
  if (names.length === 0) return [];
  const alternatives = names.map(escapeForEre).join('|');
  const quote = `['"\`]`;
  const ext = String.raw`(\.[A-Za-z]+)?`;
  const ending = `${quote}[^'"\`]*/(${alternatives})${ext}${quote}`;
  const bare = `(from|import|require)[[:space:]]*\\(?[[:space:]]*${quote}(${alternatives})${ext}${quote}`;
  let output: string;
  try {
    output = await git(
      [
        '-c',
        'core.quotePath=false',
        'grep',
        '-z',
        '-o',
        '-I',
        '-E',
        '-e',
        ending,
        '-e',
        bare,
        commit,
        '--',
        ...CODE_FILES,
      ],
      root,
    );
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1) return []; // No match.
    throw error;
  }
  const prefix = `${commit}:`;
  const found = new Set<string>();
  for (const line of output.split('\n')) {
    const [where = '', match = ''] = line.split('\0');
    if (!where.startsWith(prefix)) continue;
    const importer = where.slice(prefix.length);
    if (importer === path || found.has(importer)) continue;
    const literal = /['"`]([^'"`]*)['"`]$/.exec(match)?.[1];
    if (literal === undefined) continue;
    if (literal.startsWith('.')) {
      if (resolvesTo(importer, literal, path)) found.add(importer);
    } else {
      found.add(importer);
    }
  }
  return [...found].sort();
}

/** The names an import of `path` ends with: `Button` for `a/Button.tsx`, `a` for `a/index.ts`. */
export function importNames(path: string): string[] {
  const file = posix.basename(path);
  const stem = file.replace(/\.[^.]+$/, '');
  if (stem === '') return [];
  if (stem !== 'index') return [stem];
  const folder = posix.basename(posix.dirname(path));
  return folder === '' || folder === '.' ? [stem] : [folder, `${folder}/index`];
}

/** Whether the relative import `literal` in `importer` names `path`. */
export function resolvesTo(importer: string, literal: string, path: string): boolean {
  const target = posix.normalize(posix.join(posix.dirname(importer), literal));
  if (EXTENSIONS.some((extension) => target + extension === path)) return true;
  // `./a.js` written for `a.ts` (TypeScript's ESM style).
  const withoutExtension = target.replace(/\.(m|c)?js$/, '');
  if (withoutExtension !== target && EXTENSIONS.some((e) => withoutExtension + e === path)) {
    return true;
  }
  return INDEX_FILES.some((index) => posix.join(target, index) === path);
}

/** Whether the file's first statement is the `'use client'` directive. */
export function startsWithUseClient(text: string): boolean {
  let rest = text.replace(/^\uFEFF/, '');
  for (;;) {
    const trimmed = rest.trimStart();
    if (trimmed.startsWith('//')) {
      const end = trimmed.indexOf('\n');
      rest = end === -1 ? '' : trimmed.slice(end + 1);
    } else if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/');
      rest = end === -1 ? '' : trimmed.slice(end + 2);
    } else {
      return /^(['"])use client\1/.test(trimmed);
    }
  }
}

/** `text` with the characters a POSIX extended regular expression treats specially escaped. */
function escapeForEre(text: string): string {
  return text.replace(/[.[\]()*+?{}|^$\\]/g, '\\$&');
}
