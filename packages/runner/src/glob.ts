/**
 * File patterns like `ignore`'s (spec 1, B6c): `**` for any number of folders, `*` and `?`
 * within one name, `{a,b}` for either. A pattern without a `/` matches a file's name in any
 * folder (`*.md` is `**\/*.md`), as in `.gitignore`. Paths use forward slashes, from the
 * repository's top folder.
 */

const cache = new Map<string, RegExp>();

/** The pattern as a regular expression over a whole path. */
export function globToRegExp(pattern: string): RegExp {
  const cached = cache.get(pattern);
  if (cached !== undefined) return cached;
  const trimmed = pattern.replace(/^\.?\//, '');
  const anywhere = !trimmed.includes('/');
  let out = '';
  let braces = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charAt(i);
    if (c === '*') {
      if (trimmed[i + 1] === '*') {
        // `**/` is any number of folders (none too); a trailing `**` is everything below.
        if (trimmed[i + 2] === '/') {
          out += '(?:[^/]+/)*';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      braces++;
      out += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      out += ')';
    } else if (c === ',' && braces > 0) {
      out += '|';
    } else {
      out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
  }
  out += ')'.repeat(braces); // An unclosed `{` closes at the end.
  const regExp = new RegExp(`^${anywhere ? '(?:[^/]+/)*' : ''}${out}$`);
  cache.set(pattern, regExp);
  return regExp;
}

/** Whether `path` matches any of the patterns. */
export function matchesAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}
