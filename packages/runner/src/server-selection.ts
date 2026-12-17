/**
 * Which flows a change to a server file reaches (spec B6h), from the server coverage of the
 * commit the coverage file is for: the changed lines (old side of `git diff -U0`), each
 * judged by the recorded function ranges that hold it. A line that no range holds runs when
 * the module loads (or in no recorded flow), and a line the build ran shapes pages rendered
 * at build time: either one means pairrun can't vouch for the change, so every flow runs.
 */

import type { FileRanges, ServerSection } from './coverage.js';
import type { LineRange } from './server-coverage.js';

/** One hunk of `git diff -U0`: the old side's lines, and the lines the PR added there. */
export interface Hunk {
  /** First old line; for a pure insertion, the line it comes after (0: at the top). */
  readonly oldStart: number;
  /** How many old lines it changes; 0 for a pure insertion. */
  readonly oldCount: number;
  readonly added: readonly string[];
}

export type ServerJudgement =
  | { readonly kind: 'reached'; readonly flows: ReadonlySet<string> }
  | {
      readonly kind: 'unknown';
      readonly why: 'server-module-level' | 'server-build';
      readonly line: number;
    };

const BUILD = Symbol('build');

/** The flows a file's hunks reach, or the first line that makes it unknown. */
export function judgeServerChange(
  path: string,
  hunks: readonly Hunk[],
  server: ServerSection,
): ServerJudgement {
  const ranges: { readonly range: LineRange; readonly owner: string | typeof BUILD }[] = [];
  const add = (file: FileRanges, owner: string | typeof BUILD): void => {
    for (const range of file[path] ?? []) ranges.push({ range, owner });
  };
  add(server.build, BUILD);
  for (const [flow, files] of Object.entries(server.flows)) add(files, flow);

  const flows = new Set<string>();
  const judge = (line: number): ServerJudgement | undefined => {
    const holding = ranges.filter(({ range }) => range[0] <= line && line <= range[1]);
    if (holding.length === 0) return { kind: 'unknown', why: 'server-module-level', line };
    const span = Math.min(...holding.map(({ range }) => range[1] - range[0]));
    const innermost = holding.filter(({ range }) => range[1] - range[0] === span);
    if (innermost.some(({ owner }) => owner === BUILD)) {
      return { kind: 'unknown', why: 'server-build', line };
    }
    for (const { owner } of holding) if (owner !== BUILD) flows.add(owner);
    return undefined;
  };

  for (const hunk of hunks) {
    let lines: number[];
    if (hunk.oldCount > 0) {
      lines = Array.from({ length: hunk.oldCount }, (_, i) => hunk.oldStart + i);
    } else {
      const after = hunk.oldStart;
      // Declaring a function or a type runs nothing; what calls it is changed elsewhere.
      const inside = ranges.some(({ range }) => range[0] <= after && after + 1 <= range[1]);
      if (!inside && onlyDeclarations(hunk.added)) continue;
      lines = [after, after + 1].filter((line) => line >= 1);
    }
    for (const line of lines) {
      const unknown = judge(line);
      if (unknown !== undefined) return unknown;
    }
  }
  return { kind: 'reached', flows };
}

/** `@@ -12,3 +12,4 @@` hunks of `git diff -U0` output, with their added lines. */
export function parseHunks(diff: string): Hunk[] {
  const hunks: { oldStart: number; oldCount: number; added: string[] }[] = [];
  let current: (typeof hunks)[number] | undefined;
  for (const line of diff.split('\n')) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (header !== null) {
      current = {
        oldStart: Number(header[1]),
        oldCount: header[2] === undefined ? 1 : Number(header[2]),
        added: [],
      };
      hunks.push(current);
    } else if (current !== undefined && line.startsWith('+') && !line.startsWith('+++')) {
      current.added.push(line.slice(1));
    }
  }
  return hunks;
}

/** A declaration's first words: a function, a class, a type alias or an interface. */
const DECLARATION =
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:(?:async\s+)?function\b|(?:abstract\s+)?class\b|interface\b|type\s+[A-Za-z_$])/;

/**
 * Whether the lines are only complete function, class, `type` or `interface` declarations
 * (and comments), with balanced brackets. A class with a `static` member or a decorator runs
 * code when it's declared, so it doesn't count.
 */
export function onlyDeclarations(lines: readonly string[]): boolean {
  const text = stripComments(lines.join('\n'));
  if (text === undefined || text.trim() === '') return false;
  let i = 0;
  for (;;) {
    while (i < text.length && /\s|;/.test(text.charAt(i))) i++;
    if (i >= text.length) return true;
    const header = DECLARATION.exec(text.slice(i));
    if (header === null) return false;
    const isType = /type\s+[A-Za-z_$]$/.test(header[0]);
    const end = isType ? typeEnd(text, i) : blockEnd(text, i);
    if (end === undefined) return false;
    if (/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b/.test(text.slice(i))) {
      if (/\bstatic\b|@/.test(text.slice(i, end))) return false;
    }
    i = end;
  }
}

/** The end of a function, class or interface: just past the `}` that closes its body. */
function blockEnd(text: string, from: number): number | undefined {
  let depth = 0;
  let opened = false;
  for (let i = from; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i);
      if (close === undefined) return undefined;
      i = close;
    } else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === '{') {
      depth++;
      opened = true;
    } else if (c === '}') {
      depth--;
      if (opened && depth === 0) return i + 1;
    }
    if (depth < 0) return undefined;
  }
  return undefined;
}

/**
 * The end of a type alias: a `;` outside brackets, or a line break outside brackets that
 * the next declaration (or the end) follows.
 */
function typeEnd(text: string, from: number): number | undefined {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i);
      if (close === undefined) return undefined;
      i = close;
    } else if ('([{<'.includes(c)) depth++;
    else if (')]}>'.includes(c) && !(c === '>' && text.charAt(i - 1) === '=')) depth--;
    else if (depth === 0 && c === ';') return i + 1;
    else if (depth === 0 && c === '\n') {
      const rest = text.slice(i).trimStart();
      if (rest === '' || DECLARATION.test(rest)) return i;
    }
    if (depth < 0) return undefined;
  }
  return depth === 0 ? text.length : undefined;
}

/** The index of the quote that closes the string starting at `from`. */
function stringEnd(text: string, from: number): number | undefined {
  const quote = text.charAt(from);
  for (let i = from + 1; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '\\') i++;
    else if (c === quote) return i;
    else if (quote === '`' && c === '$' && text.charAt(i + 1) === '{') return undefined;
    else if (quote !== '`' && c === '\n') return undefined;
  }
  return undefined;
}

/** The text without `//` and `/* *\/` comments; undefined when a block comment never ends. */
function stripComments(text: string): string | undefined {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i);
      if (close === undefined) return undefined;
      out += text.slice(i, close + 1);
      i = close;
    } else if (c === '/' && text.charAt(i + 1) === '/') {
      while (i < text.length && text.charAt(i) !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text.charAt(i + 1) === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return undefined;
      i = close + 1;
      out += ' ';
    } else out += c;
  }
  return out;
}
