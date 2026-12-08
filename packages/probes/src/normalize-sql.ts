/**
 * A query's shape (spec D3): its text with everything that changes from one
 * call to the next taken out, so that `select * from reviews where id = 4`
 * and `SELECT * FROM reviews WHERE id = 9` count as the same query.
 *
 * Postgres has its own "query id" for this, but it is computed from the
 * tables' internal numbers, which can differ between base's database and the
 * PR's. The text can be compared across the two, and it is what a person
 * recognises in the comment.
 *
 * The text is read piece by piece (strings, comments, names, numbers…), not
 * with search-and-replace, because a `--` or a `1` inside a string or a quoted
 * name must not be touched.
 */

import { createHash } from 'node:crypto';

/** A shape longer than this is cut, and gets a short hash of the whole text. */
const MAX_SQL_CHARS = 300;

/** What stands for one value. */
const VALUE = '?';
/** What stands for a list of values of any length: `in (…)`, `values (…)`. */
const VALUE_LIST = '(…)';

/** A character a name can start with (letters of any alphabet count, as in Postgres). */
const NAME_START = /[a-z_\u0080-￿]/i;
/** A name: `reviews`, `t1`, `col2`. Its digits belong to it. */
const NAME = /[a-z_\u0080-￿][\w$\u0080-￿]*/iy;
/** `0x1F`, `0o17`, `0b101`, `42`, `1_000`, `3.14`, `.5`, `1e-9`. */
const NUMBER = /0x[\da-f_]+|0o[0-7_]+|0b[01_]+|(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;
/** `$1`: a value the app sent separately from the text. */
const PARAMETER = /\$\d+/y;
/** `$$` or `$tag$`: opens (and closes) a dollar-quoted string. */
const DOLLAR_QUOTE = /\$(?:[a-z_\u0080-￿][\w\u0080-￿]*)?\$/iy;
/** The letters that may sit right before a string's opening quote: `E'…'`, `B'…'`, `X'…'`, `N'…'`, `U&'…'`. */
const STRING_PREFIX = /(?:[ebxn]|u&)(?=')/iy;
const WHITESPACE = /\s+/y;

/**
 * Statements that only manage the session or the transaction. They aren't
 * queries the page waits for, so they aren't counted (spec D3).
 */
const SESSION_STATEMENT =
  /^(?:begin|start transaction|commit|end|abort|rollback|savepoint|release|set|reset|show|discard|deallocate|listen|unlisten)(?![\w$])/;

/** One `name='value'` pair of a sqlcommenter comment. A quote inside the value is written `\'`. */
const TAG = /([^\s,='/*]+)\s*=\s*'((?:[^'\\]|\\.)*)'/g;

/** What reading the text gives: its pieces, and the comments that were taken out. */
interface Scan {
  /** The pieces to keep, already lowercased where that applies; `' '` stands for any gap. */
  readonly pieces: string[];
  /** What was between each comment's `/*` and its closing mark. */
  readonly comments: string[];
}

/**
 * `SELECT * FROM "Reviews" WHERE id IN (1, 2, 3) -- newest` →
 * `select * from "Reviews" where id in (…)`.
 */
export function normalizeSql(sql: string): string {
  const pieces = joinValueLists(scan(sql).pieces);
  let text = '';
  let gap = false;
  let previous = '';
  for (const piece of pieces) {
    if (piece === ' ') {
      gap = true;
      continue;
    }
    if (previous === ',') text += ' ';
    else if (gap && previous !== '' && previous !== '(' && piece !== ')' && piece !== ',') {
      text += ' ';
    }
    text += piece;
    previous = piece;
    gap = false;
  }
  if (text.length <= MAX_SQL_CHARS) return text;
  // Two long queries that start the same way must stay two queries.
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return `${text.slice(0, MAX_SQL_CHARS)} … #${hash}`;
}

/** True for `begin`, `commit`, `set …` and the like. Takes the text `normalizeSql` gave. */
export function isSessionStatement(normalized: string): boolean {
  return SESSION_STATEMENT.test(normalized);
}

/**
 * The route a query says it ran for (spec F1). Some frameworks add a comment
 * to every query, in the "sqlcommenter" format:
 * a comment holding `route='%2Fproducts%2F%3Aslug',controller='products'` (each value URL-encoded).
 * Returns the `route` tag if there is one, otherwise `controller#action` or
 * just the controller. Takes the query's raw text, since `normalizeSql`
 * removes comments.
 */
export function sqlRoute(sql: string): string | undefined {
  const tags = new Map<string, string>();
  for (const comment of scan(sql).comments) {
    for (const match of comment.matchAll(TAG)) {
      const name = decodeTag(match[1] ?? '');
      // The first one wins, as it would for a reader.
      if (!tags.has(name)) tags.set(name, decodeTag((match[2] ?? '').replace(/\\(.)/g, '$1')));
    }
  }
  const tag = (name: string): string | undefined => {
    const value = tags.get(name);
    return value === undefined || value === '' ? undefined : value;
  };
  const controller = tag('controller');
  const action = tag('action');
  return (
    tag('route') ??
    (controller === undefined || action === undefined ? controller : `${controller}#${action}`)
  );
}

/** Tag names and values are URL-encoded. One that isn't valid is kept as written. */
function decodeTag(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Reads the text from left to right, one piece at a time. */
function scan(sql: string): Scan {
  const pieces: string[] = [];
  const comments: string[] = [];
  let at = 0;
  /** The text the pattern matches right at the current position, if any. */
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    return pattern.exec(sql)?.[0];
  };
  while (at < sql.length) {
    const char = sql.charAt(at);
    const two = sql.slice(at, at + 2);
    const space = match(WHITESPACE);
    if (space !== undefined) {
      pieces.push(' ');
      at += space.length;
    } else if (two === '--') {
      const end = sql.indexOf('\n', at);
      at = end === -1 ? sql.length : end;
      pieces.push(' ');
    } else if (two === '/*') {
      const end = blockCommentEnd(sql, at);
      comments.push(sql.slice(at + 2, Math.max(at + 2, end - 2)));
      pieces.push(' ');
      at = end;
    } else if (char === "'") {
      at = quotedEnd(sql, at, "'", false);
      pieces.push(VALUE);
    } else if (match(STRING_PREFIX) !== undefined) {
      const prefix = match(STRING_PREFIX) ?? '';
      // Only in an E-string does a backslash hide the quote after it.
      at = quotedEnd(sql, at + prefix.length, "'", prefix.toLowerCase() === 'e');
      pieces.push(VALUE);
    } else if (char === '"') {
      // A quoted name is kept as written: "Reviews" and "reviews" are two tables.
      const end = quotedEnd(sql, at, '"', false);
      pieces.push(sql.slice(at, end));
      at = end;
    } else if (char === '$' && match(PARAMETER) !== undefined) {
      at += (match(PARAMETER) ?? '').length;
      pieces.push(VALUE);
    } else if (char === '$' && match(DOLLAR_QUOTE) !== undefined) {
      const quote = match(DOLLAR_QUOTE) ?? '';
      const end = sql.indexOf(quote, at + quote.length);
      at = end === -1 ? sql.length : end + quote.length;
      pieces.push(VALUE);
    } else if (NAME_START.test(char)) {
      const name = match(NAME) ?? char;
      pieces.push(name.toLowerCase());
      at += name.length;
    } else if (match(NUMBER) !== undefined) {
      at += (match(NUMBER) ?? '').length;
      pieces.push(VALUE);
    } else {
      pieces.push(char);
      at += 1;
    }
  }
  // A `;` at the very end says nothing about the query.
  while (pieces.at(-1) === ' ' || pieces.at(-1) === ';') pieces.pop();
  return { pieces, comments };
}

/**
 * Where the string or quoted name that opens at `start` ends (the position
 * after its closing quote). A doubled quote inside it is part of it. One that
 * never closes runs to the end of the text.
 */
function quotedEnd(sql: string, start: number, quote: string, backslashEscapes: boolean): number {
  let at = start + 1;
  while (at < sql.length) {
    const char = sql.charAt(at);
    if (backslashEscapes && char === '\\') at += 2;
    else if (char !== quote) at += 1;
    else if (sql.charAt(at + 1) === quote) at += 2;
    else return at + 1;
  }
  return sql.length;
}

/** Where the comment that opens at `start` ends. In Postgres a comment can hold another comment. */
function blockCommentEnd(sql: string, start: number): number {
  let depth = 0;
  let at = start;
  while (at < sql.length) {
    const two = sql.slice(at, at + 2);
    if (two === '/*') {
      depth += 1;
      at += 2;
    } else if (two === '*/') {
      depth -= 1;
      at += 2;
      if (depth === 0) return at;
    } else {
      at += 1;
    }
  }
  return sql.length;
}

/**
 * `( ? , ? , ? )` becomes `(…)`, and so do several of those in a row
 * (`values (…), (…), (…)`): how many values a query was given isn't part of
 * its shape.
 */
function joinValueLists(pieces: readonly string[]): string[] {
  const solid = pieces.filter((piece) => piece !== ' ');
  /** Position in `solid` → the position after the value list that starts there. */
  const listEnd = (from: number): number | undefined => {
    if (solid[from] !== '(' || solid[from + 1] !== VALUE) return undefined;
    let at = from + 2;
    while (solid[at] === ',' && solid[at + 1] === VALUE) at += 2;
    return solid[at] === ')' ? at + 1 : undefined;
  };
  const joined: string[] = [];
  let solidAt = 0;
  let skipUntil = 0;
  for (const piece of pieces) {
    if (piece === ' ') {
      if (solidAt >= skipUntil) joined.push(piece);
      continue;
    }
    const here = solidAt;
    solidAt += 1;
    if (here < skipUntil) continue;
    const firstEnd = listEnd(here);
    if (firstEnd === undefined) {
      joined.push(piece);
      continue;
    }
    // More lists right after this one, with commas between: one list.
    let end: number = firstEnd;
    while (solid[end] === ',') {
      const nextEnd = listEnd(end + 1);
      if (nextEnd === undefined) break;
      end = nextEnd;
    }
    skipUntil = end;
    joined.push(VALUE_LIST);
  }
  return joined;
}
