/**
 * Which environment variables an app says it's missing (spec §13 A7b), read from its last log
 * lines when it doesn't build, start or seed. Only names come out: letters, digits and `_`,
 * never a value or a line, so they can go into the comment (I6).
 */

/** At most this many names. */
export const MAX_MISSING = 5;

/** A variable's name as apps write them: capitals, at least 3 characters. */
const NAME = '[A-Z][A-Z0-9_]{2,63}';
/** A name in quotes, backticks, `$X`, `${X}` or `process.env.X`, or bare. */
const QUOTED = `(?:process\\.env\\.|\\$\\{?)?["'\`]?(${NAME})["'\`]?\\}?`;
const LACKING =
  '(?:is|are|was|were)?\\s*(?:not (?:set|defined|provided|configured|found|specified)|required|missing|undefined|empty|unset|must be (?:set|defined|provided|specified|configured))';

const PATTERNS: readonly RegExp[] = [
  // "APP_SECRET is not set", "process.env.APP_SECRET is undefined", "$APP_SECRET must be set",
  // "The APP_SECRET environment variable is missing", Compose's 'The "X" variable is not set'.
  new RegExp(
    `(?<![\\w-])${QUOTED}:?\\s+(?:(?:env(?:ironment)?\\s+)?(?:var(?:iable)?|secret|key)s?\\s+)?${LACKING}\\b`,
    'g',
  ),
  // "Missing required environment variable: APP_SECRET", "Environment variable not found: X"
  // (Prisma), "You must set the X environment variable", "Please define X".
  new RegExp(
    `\\b(?:[Mm]issing|MISSING|[Nn]ot found|[Uu]ndefined(?! \\(reading)|[Uu]nset|[Rr]equired|[Mm]ust (?:set|provide|define|specify)|[Pp]lease (?:set|provide|define|specify|add))\\b[^\\n"'\`A-Z]{0,60}${QUOTED}`,
    'g',
  ),
  // django-environ: "Set the SECRET_KEY environment variable".
  new RegExp(`\\b[Ss]et the ${QUOTED} env(?:ironment)? var`, 'g'),
  // zod 4's prettifyError and t3-env: "→ at APP_SECRET".
  new RegExp(`→ at ["'\`]?(${NAME})["'\`]?\\s*$`, 'g'),
  // Python: KeyError: 'APP_SECRET'.
  new RegExp(`\\bKeyError: ["'](${NAME})["']`, 'g'),
  // bash -u: "APP_SECRET: unbound variable", "APP_SECRET: parameter not set".
  new RegExp(
    `(?<![\\w-])(${NAME}): (?:unbound variable|parameter (?:not set|null or not set))`,
    'g',
  ),
  // Spring: "Could not resolve placeholder 'APP_SECRET' in value "${APP_SECRET}"".
  new RegExp(`\\bCould not resolve placeholder ["'](${NAME})["']`, 'g'),
  // zod and t3-env: `APP_SECRET: [ 'Required' ]`, `"APP_SECRET": ["Required"]`.
  new RegExp(`(?<![\\w-])["']?(${NAME})["']?:\\s*\\[\\s*["'](?:Required|Invalid input)`, 'g'),
];

/** zod's issues, often printed over several lines: `"path": [ "APP_SECRET" ]`. */
const ISSUE_PATH = new RegExp(`["']?\\bpath["']?:\\s*\\[\\s*["'](${NAME})["'],?\\s*\\]`, 'g');

/** "The following environment variables are not defined:", with the names on the lines below. */
const LIST_HEADING =
  /(?:env(?:ironment)?\s+)?(?:var(?:iable)?s?|secrets?)\b.*\b(?:missing|not (?:set|defined|provided|found)|required|undefined)\b.*:\s*$|\bmissing\b.*\b(?:env(?:ironment)?\s+)?(?:var(?:iable)?s?|secrets?)\b.*:\s*$/i;
const LIST_ITEM = new RegExp(`^\\s*(?:[-*•❌✗]\\s*)?["'\`]?(${NAME})["'\`]?\\s*(?:[:(,-].*)?$`);

/** Frameworks' words for a missing key, which name no variable: Laravel's, and Rails' two. */
const FRAMEWORKS: readonly (readonly [RegExp, string])[] = [
  [/No application encryption key has been specified/, 'APP_KEY'],
  [/Missing `secret_key_base` for/, 'SECRET_KEY_BASE'],
  [/Missing encryption key to decrypt file with/, 'RAILS_MASTER_KEY'],
];

/** Words in capitals that are never an app's missing setting. */
const NOT_SETTINGS = new Set([
  'PORT', // pairrun sets it.
  'NODE_ENV',
  'ERROR',
  'WARN',
  'WARNING',
  'INFO',
  'DEBUG',
  'FATAL',
  'HTTP',
  'HTTPS',
  'URL',
  'JSON',
  'API',
  'ENOENT',
  'EACCES',
  'ECONNREFUSED',
  'ENV',
  'GET',
  'POST',
  'SQL',
  'TABLE',
  'NULL',
]);

/**
 * A key or token in capitals and digits, like `AKIAIOSFODNN7EXAMPLE`: "key not found: …" can show
 * a value where another message shows a name. Names that long have a `_`.
 */
function looksLikeValue(name: string): boolean {
  return !name.includes('_') && name.length >= 12 && /\d/.test(name);
}

/**
 * The names the lines say are missing, in the order they appear, each once. `isValue` says
 * whether a text is (part of) a secret's value: those never come out.
 */
export function missingVariables(
  lines: readonly string[],
  isValue: (text: string) => boolean = () => false,
): string[] {
  const found = new Set<string>();
  const add = (name: string | undefined): void => {
    if (name === undefined || NOT_SETTINGS.has(name) || /^E[A-Z]+$/.test(name)) return;
    if (!looksLikeValue(name) && !isValue(name)) found.add(name);
  };
  let inList = false;
  for (const raw of lines.flatMap((text) => text.split(/\r?\n/))) {
    // Colours, and the timestamps some loggers put in front.
    const line = raw
      // eslint-disable-next-line no-control-regex -- terminal colours start with ESC
      .replace(/\u001b\[[\d;]*m/g, '')
      // logfmt and JSON logs escape the quotes around a name.
      .replace(/\\(["'])/g, '$1')
      .slice(0, 2000);
    if (inList) {
      const item = LIST_ITEM.exec(line)?.[1];
      if (item !== undefined) add(item);
      else if (line.trim() !== '') inList = false;
    }
    if (LIST_HEADING.test(line)) inList = true;
    for (const pattern of PATTERNS) {
      for (const match of line.matchAll(pattern)) add(match[1]);
    }
  }
  for (const [words, name] of FRAMEWORKS) {
    if (lines.some((text) => words.test(text))) add(name);
  }
  const text = lines
    .join('\n')
    .slice(0, 200_000)
    .replace(/\\(["'])/g, '$1');
  for (const match of text.matchAll(ISSUE_PATH)) add(match[1]);
  return [...found].slice(0, MAX_MISSING);
}
