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

import { normalizeUrl } from './normalize-url.js';
import { sourcePath } from './source-maps.js';

/** A shape longer than this is cut, and gets a short hash of the whole text. */
const MAX_SQL_CHARS = 300;

/** What stands for one value. */
const VALUE = '?';
/** What stands for the values of a list of any length: `in (…)`, `values (…)`, `array[…]`. */
const VALUES = '…';
/**
 * Words that are values when they stand in a list of values. Drivers that
 * write the values into the query's text write `NULL`, `true` and `false` for
 * them, so `in (1, NULL)` is as much a list of values as `in (1, 2)`.
 */
const VALUE_WORDS: ReadonlySet<string> = new Set(['null', 'true', 'false']);
/**
 * A quoted name is shown as written only when it reads like a name: a letter
 * or `_` first, then letters, digits, `_` and `$` (a name in digits is a value,
 * such as `"2024"` or a card number), and no longer than Postgres allows a name to be (63).
 * Anything else may be a value in a name's place (`select 1 as "ann@shop.test"`).
 */
const PLAIN_QUOTED_NAME = /^"[a-z_\u0080-\uffff][\w$\u0080-\uffff]{0,62}"$/i;
/**
 * After one of these a `-` or `+` can only be the sign of the number that
 * follows, so `x = -1` is the same query as `x = 1`. After a name, a value or a
 * closing bracket it is a subtraction (`a -1`) and stays.
 *
 * The characters `% | & @ # ^ ~ !` and the backtick are left out on purpose:
 * in Postgres they can form an operator of their own with the sign (`@-`).
 */
const BEFORE_A_SIGN: ReadonlySet<string> = new Set([
  ...['', '(', ',', '[', '=', '<', '>', '+', '-', '*', '/', ':'],
  ...['select', 'where', 'and', 'or', 'not', 'when', 'then', 'else', 'in', 'by', 'limit'],
  ...['offset', 'between', 'like', 'ilike', 'values', 'set', 'returning', 'on'],
]);
/** A sqlcommenter route longer than this is cut. A route pattern is short; a long one is data. */
const MAX_ROUTE_CHARS = 100;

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
/** A letter, digit or `_`: what can't come right after a string's closing quote. */
const WORD_CHARACTER = /[\w\u0080-\uffff]/;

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

/**
 * The statements of a normalised text: the pieces between its `;`. A `;`
 * inside a "quoted name" doesn't split (strings and comments are already gone
 * by then). The last alternative keeps a quote that never closes, as the cut
 * of a long text can leave one.
 */
const STATEMENT_PART = /(?:"(?:[^"]|"")*"|[^;"]|")+/g;

/**
 * True for `begin`, `commit`, `set …` and the like. Takes the text `normalizeSql` gave.
 *
 * An app can send several statements in one go (`SET search_path TO shop;
 * SELECT …`), and Postgres logs them as one line. Such a line is a session
 * statement only when every statement in it is one: a line that also holds a
 * real query is counted.
 */
export function isSessionStatement(normalized: string): boolean {
  const parts = (normalized.match(STATEMENT_PART) ?? [])
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return parts.length > 0 && parts.every((part) => SESSION_STATEMENT.test(part));
}

/**
 * The route a query says it ran for (spec F1). Some frameworks add a comment
 * to every query, in the "sqlcommenter" format:
 * a comment holding `route='%2Fproducts%2F%3Aslug',controller='products'` (each value URL-encoded).
 * Returns the `route` tag if there is one, otherwise `controller#action` or
 * just the controller. Takes the query's raw text, since `normalizeSql`
 * removes comments.
 *
 * The tag is meant to hold the route's pattern (`/users/:id`), but a framework
 * may put the real path there (`/users/42`). What is returned ends up in the
 * comment, so it is cleaned the way request URLs are (see `cleanRoute`) and
 * cut at 100 characters.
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
  /** A tag's value, cleaned; undefined when there is no such tag or nothing is left of it. */
  const tag = (name: string): string | undefined => {
    const value = cleanRoute(tags.get(name) ?? '');
    return value === '' ? undefined : value;
  };
  const controller = tag('controller');
  const action = tag('action');
  const route =
    tag('route') ??
    (controller === undefined || action === undefined ? controller : `${controller}#${action}`);
  if (route === undefined || route.length <= MAX_ROUTE_CHARS) return route;
  return `${route.slice(0, MAX_ROUTE_CHARS)}…`;
}

/** Where a query came from, as the query-source preload (spec F1b) wrote it in the query. */
export interface SqlSource {
  /** The app's own lines, innermost first: `{ file: 'src/lib/catalog.ts', line: 42 }`. */
  readonly frames: readonly { readonly file: string; readonly line: number }[];
  /** npm packages on the way, innermost first. */
  readonly packages: readonly string[];
}

/** A frame's path longer than this is dropped: a path is short; a long one is data. */
const MAX_SOURCE_PATH = 300;
const MAX_SOURCE_FRAMES = 8;
const MAX_SOURCE_PACKAGES = 8;
/** An npm package name: `pg`, `@prisma/adapter-pg`. */
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;

/**
 * The `pairrun_source` and `pairrun_packages` tags of a query's sqlcommenter comment (spec
 * F1c): one `path:line` per line, and package names separated by commas, each URL-encoded.
 * Paths must be relative: an absolute path or one that climbs out with `..` is dropped, and
 * the rest are cleaned like browser source paths (`webpack://_N_E/./src/a.ts` → `src/a.ts`).
 * Takes the query's raw text. Undefined when the query has neither tag.
 */
export function sqlSource(sql: string): SqlSource | undefined {
  let rawFrames: string | undefined;
  let rawPackages: string | undefined;
  for (const comment of scan(sql).comments) {
    for (const match of comment.matchAll(TAG)) {
      const name = decodeTag(match[1] ?? '');
      const value = decodeTag((match[2] ?? '').replace(/\\(.)/g, '$1'));
      if (name === 'pairrun_source') rawFrames ??= value;
      if (name === 'pairrun_packages') rawPackages ??= value;
    }
  }
  if (rawFrames === undefined && rawPackages === undefined) return undefined;
  return sourceFromTags(rawFrames, rawPackages);
}

/**
 * The frames and packages of a source tag's decoded values (F1b): one `path:line` per line,
 * package names separated by commas. Also used for the same values in pairrun's own spans
 * (spec §13 D6c). Absolute paths and paths that climb out (`..`) are dropped.
 */
export function sourceFromTags(
  rawFrames: string | undefined,
  rawPackages: string | undefined,
): SqlSource {
  const frames = (rawFrames ?? '')
    .split('\n')
    .flatMap((text) => {
      const match = /^(.+):(\d+)$/.exec(text.trim());
      if (match === null) return [];
      const raw = match[1] ?? '';
      const line = Number(match[2]);
      if (raw.length > MAX_SOURCE_PATH || line < 1) return [];
      const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
      if (
        !hasScheme &&
        (/^(?:\/|[a-z]:[\\/]|\\)/i.test(raw) || raw.split(/[\\/]/).includes('..'))
      ) {
        return [];
      }
      const file = sourcePath(raw.replaceAll('\\', '/'));
      return file === '' ? [] : [{ file, line }];
    })
    .slice(0, MAX_SOURCE_FRAMES);
  const packages = (rawPackages ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => PACKAGE_NAME.test(name))
    .slice(0, MAX_SOURCE_PACKAGES);
  return { frames, packages };
}

/**
 * Takes what may be data out of a route, controller or action tag:
 * - a path piece that is an id (a number, a UUID, a long hex text) becomes
 *   `:id` and a build hash `:hash`, as in request URLs (normalize-url.ts);
 * - a path piece with an `@` in it (an e-mail address) becomes `:email`;
 * - after a `?`, the values go and the names stay (`/search?q`);
 * - line breaks and runs of spaces become one space.
 *
 * It can't tell a word in a real path (`/products/blue-shirt`) from one in a
 * pattern (`/products/featured`): such a word stays.
 */
function cleanRoute(route: string): string {
  const text = route.replace(/\s+/g, ' ').trim();
  const queryAt = text.indexOf('?');
  const path = queryAt === -1 ? text : text.slice(0, queryAt);
  const query = queryAt === -1 ? '' : text.slice(queryAt).replace(/=[^&]*/g, '');
  return path.split('/').map(cleanSegment).join('/') + query;
}

/** A made-up origin, to hand one path piece to `normalizeUrl` as a whole URL. */
const SEGMENT_ORIGIN = 'http://segment.invalid';

/** One piece of a route's path (between two `/`), with an id, hash or e-mail address replaced. */
function cleanSegment(segment: string): string {
  if (segment.includes('@')) return ':email';
  const encoded = encodeURIComponent(segment);
  const normalized = normalizeUrl(`${SEGMENT_ORIGIN}/${encoded}`, SEGMENT_ORIGIN);
  // Unchanged: keep it exactly as the tag had it (`:slug`, `<int:id>`, a space).
  return normalized === `/${encoded}` ? segment : normalized.slice(1);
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
  /** The latest piece that isn't a gap; `''` before the first one. */
  const previous = (): string => pieces.findLast((piece) => piece !== ' ') ?? '';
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
      const end = quotedEnd(sql, at, "'", false);
      // `'it\'s here'`: with an older Postgres setting (standard_conforming_strings off) a
      // backslash hides the quote after it in a plain string too. The log doesn't say which
      // setting is on, so go by the text: if the string seems to close after a backslash and
      // a letter or digit follows at once, which no query has after a string, the quote was
      // hidden and the string goes on. Otherwise its rest would be read as names and shown.
      const hidden = sql.charAt(end - 2) === '\\' && WORD_CHARACTER.test(sql.charAt(end));
      at = hidden ? quotedEnd(sql, at, "'", true) : end;
      pieces.push(VALUE);
    } else if (match(STRING_PREFIX) !== undefined) {
      const prefix = match(STRING_PREFIX) ?? '';
      // Only in an E-string does a backslash hide the quote after it.
      at = quotedEnd(sql, at + prefix.length, "'", prefix.toLowerCase() === 'e');
      pieces.push(VALUE);
    } else if (char === '"') {
      // A quoted name is kept as written: "Reviews" and "reviews" are two tables.
      const end = quotedEnd(sql, at, '"', false);
      pieces.push(quotedName(sql.slice(at, end), previous() === 'as'));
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
    } else if ((char === '-' || char === '+') && BEFORE_A_SIGN.has(previous())) {
      // The sign of a number written right after it is part of the value: `-2` → `?`.
      // (Not of a `$1`: `= -$1` and `= $1` are two queries the app wrote.)
      NUMBER.lastIndex = at + 1;
      const number = NUMBER.exec(sql)?.[0];
      pieces.push(number === undefined ? char : VALUE);
      at += 1 + (number?.length ?? 0);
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
 * A quoted name as it is shown. One that reads like a name stays as written.
 * Any other (`"ann@shop.test"`, `"Total for 2024"`, a very long one) may be a
 * value, and no value is ever shown:
 * - as a column's or table's new name (after `as`) it becomes `"?"`: the name
 *   given to a result doesn't change what the query does;
 * - anywhere else it becomes a short hash of itself, so that two queries that
 *   read two different columns (`"first name"`, `"last name"`) stay two queries.
 */
function quotedName(name: string, isAlias: boolean): string {
  if (PLAIN_QUOTED_NAME.test(name)) return name;
  if (isAlias) return `"${VALUE}"`;
  return `"#${createHash('sha256').update(name).digest('hex').slice(0, 8)}"`;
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
 * its shape. `array[?, ?, ?]` becomes `array[…]` the same way.
 *
 * What counts as a value in a list: `?` (a string, a number, a `$1`), `NULL`,
 * `true` and `false`, each with or without a cast (`$1::int`, `NULL::text[]`).
 * A cast is part of the query the app wrote, so it is kept: a list is only
 * joined when all its values have the same cast, which is then shown once
 * (`in (…::int)`). A list with anything else in it (a column, a function call
 * such as `now()`, values with different casts) stays as written.
 */
function joinValueLists(pieces: readonly string[]): string[] {
  const solid = pieces.filter((piece) => piece !== ' ');
  /** Position in `solid` → the value that starts there: where it ends, and its cast (`''` for none). */
  const valueAt = (from: number): { end: number; cast: string } | undefined => {
    const head = solid[from];
    if (head !== VALUE && (head === undefined || !VALUE_WORDS.has(head))) return undefined;
    const type = solid[from + 3];
    if (solid[from + 1] !== ':' || solid[from + 2] !== ':' || !isTypeName(type)) {
      return { end: from + 1, cast: '' };
    }
    let cast = `::${type}`;
    let end = from + 4;
    // `::shop.status`, `::int[]`.
    for (let part = solid[end + 1]; solid[end] === '.' && isTypeName(part); part = solid[end + 1]) {
      cast += `.${part}`;
      end += 2;
    }
    if (solid[end] === '[' && solid[end + 1] === ']') {
      cast += '[]';
      end += 2;
    }
    return { end, cast };
  };
  /** Position in `solid` → the value list that starts there: where it ends, and what stands for it. */
  const listAt = (
    from: number,
    open: string,
    close: string,
  ): { end: number; text: string } | undefined => {
    if (solid[from] !== open) return undefined;
    const first = valueAt(from + 1);
    if (first === undefined) return undefined;
    let at = first.end;
    while (solid[at] === ',') {
      const next = valueAt(at + 1);
      if (next?.cast !== first.cast) return undefined;
      at = next.end;
    }
    return solid[at] === close
      ? { end: at + 1, text: `${open}${VALUES}${first.cast}${close}` }
      : undefined;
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
    if (piece === '[' && solid[here - 1] === 'array') {
      const array = listAt(here, '[', ']');
      if (array !== undefined) {
        // `array [1, 2]` and `array[1, 2]` are one shape.
        if (joined.at(-1) === ' ') joined.pop();
        skipUntil = array.end;
        joined.push(array.text);
        continue;
      }
    }
    const first = listAt(here, '(', ')');
    if (first === undefined) {
      joined.push(piece);
      continue;
    }
    // More lists of the same kind right after this one, with commas between: one list.
    let end = first.end;
    while (solid[end] === ',') {
      const next = listAt(end + 1, '(', ')');
      if (next?.text !== first.text) break;
      end = next.end;
    }
    skipUntil = end;
    joined.push(first.text);
  }
  return joined;
}

/** True for a piece that can name a type after `::`: a name, or a quoted name. */
function isTypeName(piece: string | undefined): piece is string {
  return piece !== undefined && (piece.startsWith('"') || NAME_START.test(piece.charAt(0)));
}
