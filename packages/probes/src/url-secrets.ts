/**
 * Secrets written into a URL's path (spec I6b): `/reset/<token>`,
 * `/verify/<code>`, a JWT, a long random-looking piece. Shared by the saved
 * network files (har.ts), the trace files (trace-scrub.ts) and the request keys
 * that reach results and comments (normalize-url.ts), so one rule covers them all.
 */

/** What a removed segment becomes. */
export const SECRET_SEGMENT = ':secret';

/** A segment after one of these names is a secret unless it is a plain short word. */
const SECRET_BEFORE: ReadonlySet<string> = new Set([
  'token',
  'tokens',
  'key',
  'keys',
  'apikey',
  'api-key',
  'secret',
  'secrets',
  'code',
  'codes',
  'reset',
  'password-reset',
  'reset-password',
  'verify',
  'verification',
  'confirm',
  'invite',
  'magic',
  'magic-link',
  'otp',
  'signature',
  'sig',
  'jwt',
]);

/** File types a bundler or the app serves: their names stay readable (a hash in them is `:hash`). */
const ASSET_EXTENSION =
  /\.(?:m?js|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|json|html?|txt|wasm|xml|webmanifest)$/i;

/** Characters a token is made of. */
const TOKEN_CHARACTERS = /^[A-Za-z0-9_\-.~%]+$/;
/** A JWT: three base64url parts, the first a JSON header (`{"` → `eyJ`). */
export const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
/** A word that names a thing, not a value: letters only, one case, short. */
const PLAIN_WORD = /^(?:[a-z]{1,12}|[A-Z]{1,12})$/;

/**
 * True when the segment at `index` of a path's segments holds a secret: it is a JWT, it
 * looks random, or it follows a segment named like a secret and isn't a plain short word.
 * Segments are taken as written (percent-encoding included).
 */
export function isSecretSegment(segments: readonly string[], index: number): boolean {
  const segment = segments[index] ?? '';
  if (segment === '' || segment === SECRET_SEGMENT) return false;
  const decoded = safeDecode(segment);
  if (JWT.test(decoded)) return true;
  if (looksRandom(decoded)) return true;
  const before = safeDecode(segments[index - 1] ?? '').toLowerCase();
  return SECRET_BEFORE.has(before) && !PLAIN_WORD.test(decoded);
}

/**
 * At least 16 token characters, mixing at least two of lower case, upper case and digits,
 * and not a slug (pieces between `-`, `_` and `.` that are each all letters, all digits or
 * at most 4 characters: `wool-camp-blanket-2024`, `getting_started_v2`). A served file's name (`main.2c79e2a6.css`) isn't random.
 */
function looksRandom(segment: string): boolean {
  if (segment.length < 16 || !TOKEN_CHARACTERS.test(segment)) return false;
  if (ASSET_EXTENSION.test(segment)) return false;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/].filter((kind) => kind.test(segment)).length;
  if (kinds < 2) return false;
  const pieces = segment.split(/[-_.~%]/).filter((piece) => piece !== '');
  // A short mixed piece is a word too: `v2`, `3d`, `mp4`.
  return !pieces.every(
    (piece) => /^[A-Za-z]+$/.test(piece) || /^\d+$/.test(piece) || piece.length <= 4,
  );
}

/** `/reset/AbC123…/done` → `/reset/:secret/done`. Takes a URL's path as written. */
export function scrubPath(path: string): string {
  const segments = path.split('/');
  return segments
    .map((segment, index) => (isSecretSegment(segments, index) ? SECRET_SEGMENT : segment))
    .join('/');
}

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
