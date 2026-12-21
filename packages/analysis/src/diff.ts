/**
 * The PR's diff (spec F6): which lines of which files it added or changed, read
 * from `git diff -U3 -M` between the merge base and the PR. A renamed file
 * keeps its new path (the rename is followed), so a cause in it is still found.
 *
 * Only the new side matters: a cause is a line in the PR's code. A deletion has
 * no new line, so its place is kept separately (`deletedAt`): the line just
 * after the lines that went, which is where their absence takes effect.
 */

export interface ChangedLine {
  /** 1-based line in the PR's version of the file. */
  readonly line: number;
  readonly text: string;
}

export interface ChangedFile {
  /** The PR's path, from the repository's top folder. */
  readonly path: string;
  /** The base path, when the file was renamed. */
  readonly oldPath?: string;
  readonly status: 'added' | 'modified' | 'renamed' | 'deleted';
  /** Lines the PR added or changed, in order. */
  readonly added: readonly ChangedLine[];
  /** For each deletion with nothing added in its place: the PR's line just after it. */
  readonly deletedAt: readonly number[];
  /** Each hunk's lines in the PR's version (changed and unchanged context), for word matching. */
  readonly hunks: readonly Hunk[];
}

export interface Hunk {
  /** First and last PR line the hunk shows (its context included). */
  readonly start: number;
  readonly end: number;
  /** Every PR line the hunk shows, changed or not. */
  readonly lines: readonly ChangedLine[];
  /** PR lines minus base lines in the hunk: how far it moves the lines after it. */
  readonly shift?: number;
}

export interface PrDiff {
  readonly files: readonly ChangedFile[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface FileDraft {
  path: string;
  oldPath?: string;
  status: ChangedFile['status'];
  added: ChangedLine[];
  deletedAt: number[];
  hunks: { start: number; end: number; lines: ChangedLine[]; shift: number }[];
}

/**
 * Reads `git diff -U3 -M` output with `a/` and `b/` prefixes (the runner's prDiff() makes it).
 * Binary files are left out.
 */
export function parseDiff(text: string): PrDiff {
  const files: FileDraft[] = [];
  let file: FileDraft | undefined;
  let newLine = 0;
  let hunk: FileDraft['hunks'][number] | undefined;
  // Whether the current run of removed lines has had an added line yet.
  let removing = false;
  let replaced = false;

  const endRemoval = (): void => {
    if (file !== undefined && removing && !replaced) file.deletedAt.push(Math.max(1, newLine));
    removing = false;
    replaced = false;
  };

  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      endRemoval();
      const paths = gitHeaderPaths(raw.slice('diff --git '.length));
      file = { path: paths.b, status: 'modified', added: [], deletedAt: [], hunks: [] };
      if (paths.a !== paths.b) file.oldPath = paths.a;
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (file === undefined) continue;
    if (hunk === undefined) {
      // The header lines between `diff --git` and the first hunk.
      if (raw.startsWith('new file mode')) file.status = 'added';
      else if (raw.startsWith('deleted file mode')) file.status = 'deleted';
      else if (raw.startsWith('rename from ')) {
        file.oldPath = unquote(raw.slice('rename from '.length));
        file.status = 'renamed';
      } else if (raw.startsWith('rename to ')) file.path = unquote(raw.slice('rename to '.length));
      else if (raw.startsWith('+++ ') && raw !== '+++ /dev/null') {
        // Git ends the line with a tab when the path has a space in it.
        file.path = stripPrefix(unquote(raw.slice(4).replace(/\t$/, '')), 'b/');
      }
    }
    const header = HUNK_HEADER.exec(raw);
    if (header !== null) {
      endRemoval();
      newLine = Number(header[3]);
      const count = header[4] === undefined ? 1 : Number(header[4]);
      const oldCount = header[2] === undefined ? 1 : Number(header[2]);
      // A hunk whose new side is empty starts *after* its line.
      if (count === 0) newLine++;
      hunk = { start: newLine, end: newLine - 1, lines: [], shift: count - oldCount };
      file.hunks.push(hunk);
      continue;
    }
    if (hunk === undefined) continue;
    const kind = raw[0];
    const content = raw.slice(1);
    if (kind === '+') {
      if (removing) replaced = true;
      const line = { line: newLine, text: content };
      file.added.push(line);
      hunk.lines.push(line);
      hunk.end = newLine;
      newLine++;
    } else if (kind === '-') {
      if (!removing) {
        removing = true;
        replaced = false;
      }
    } else if (kind === ' ') {
      endRemoval();
      hunk.lines.push({ line: newLine, text: content });
      hunk.end = newLine;
      newLine++;
    } else if (raw.startsWith('\\')) {
      // "\ No newline at end of file"
    } else {
      endRemoval();
    }
  }
  endRemoval();
  return {
    files: files.map((f) => ({
      path: f.path,
      ...(f.oldPath === undefined || f.oldPath === f.path ? {} : { oldPath: f.oldPath }),
      status:
        f.oldPath !== undefined && f.oldPath !== f.path && f.status === 'modified'
          ? 'renamed'
          : f.status,
      added: f.added,
      deletedAt: [...new Set(f.deletedAt)],
      hunks: f.hunks,
    })),
  };
}

/** `a/x b/y` from a `diff --git` line. With spaces in paths this is ambiguous; the later headers fix it. */
function gitHeaderPaths(rest: string): { a: string; b: string } {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest);
    const a = unquote(rest.slice(0, end + 1));
    const b = unquote(rest.slice(end + 2));
    return { a: stripPrefix(a, 'a/'), b: stripPrefix(b, 'b/') };
  }
  const middle = rest.indexOf(' b/');
  if (middle < 0) return { a: rest, b: rest };
  const b = rest.slice(middle + 1);
  return { a: stripPrefix(rest.slice(0, middle), 'a/'), b: stripPrefix(unquote(b), 'b/') };
}

function closingQuote(text: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return text.length - 1;
}

/** Git quotes a path with unusual characters: `"a/caf\303\251.ts"`. */
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const bytes: number[] = [];
  const inner = path.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i] ?? '';
    if (char !== '\\') {
      bytes.push(...Buffer.from(char));
      continue;
    }
    const next = inner[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      const escapes: Record<string, string> = { n: '\n', t: '\t', '"': '"', '\\': '\\' };
      bytes.push(...Buffer.from(escapes[next] ?? next));
      i++;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * The base line a PR line was at, for lines outside the changes: the PR line minus how far the
 * hunks before it moved it. Inside a hunk it's close, not exact.
 */
export function baseLineOf(file: ChangedFile, prLine: number): number {
  let moved = 0;
  for (const hunk of file.hunks) {
    if (hunk.end >= prLine) break;
    moved += hunk.shift ?? 0;
  }
  return prLine - moved;
}
