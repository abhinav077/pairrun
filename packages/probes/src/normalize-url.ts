/**
 * Request identity for network findings (spec D2.1): method plus URL, with IDs
 * replaced so `/api/orders/123` and `/api/orders/456` count as the same request,
 * and build hashes replaced so two builds of the same code give the same keys:
 * bundlers name files after a hash (`chunks/285k5pe9welk1.js`,
 * `main.2c79e2a6.css`), and the hash can differ between two builds of the same
 * code in different folders. A secret in the path (`/verify/<code>`, a JWT)
 * becomes `:secret` (url-secrets.ts, spec I6b), so it never reaches a comment.
 */

import { isSecretSegment, JWT, SECRET_SEGMENT } from './url-secrets.js';

const ID_PATTERNS: readonly RegExp[] = [
  /^\d+$/, // 123
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^[0-9a-f]{16,}$/i, // long hex: hashes, Mongo IDs
];

/**
 * `https://shop.test/api/orders/123?page=2` → `shop.test/api/orders/:id?page`.
 * Query values are dropped (they're often IDs or cache-busters); names are kept, sorted.
 * Requests to `appOrigin` drop the host (`/api/orders/:id?page`), so base and PR
 * running on different ports or hosts still produce the same keys.
 */
export function normalizeUrl(url: string, appOrigin?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const segments = parsed.pathname.split('/');
  const path = segments
    .map((segment, index) => {
      if (ID_PATTERNS.some((p) => p.test(segment))) return ':id';
      if (JWT.test(segment)) return SECRET_SEGMENT;
      const hashed = hashedName(segment, index === segments.length - 1 && inChunkFolder(segments));
      if (hashed !== segment) return hashed;
      // A token in the path (I6b) that the id and hash rules didn't take.
      return isSecretSegment(segments, index) ? SECRET_SEGMENT : segment;
    })
    .join('/');
  const names = [...new Set(parsed.searchParams.keys())].sort();
  const query = names.length > 0 ? `?${names.join('&')}` : '';
  const host = parsed.origin === appOrigin ? '' : parsed.host;
  return `${host}${path}${query}`;
}

/** `GET shop.test/api/orders/:id`. */
export function requestKey(method: string, url: string, appOrigin?: string): string {
  return `${method.toUpperCase()} ${normalizeUrl(url, appOrigin)}`;
}

/**
 * A path segment with each dot-separated part that looks like a build hash
 * replaced by `:hash`: `285k5pe9welk1.js` → `:hash.js`, `main.2c79e2a6.css` →
 * `main.:hash.css`. The extension (the last part) is kept. In a bundler's chunk
 * folder every file name is a hash, even one that happens to look like a word.
 */
function hashedName(segment: string, chunk: boolean): string {
  const parts = segment.split('.');
  if (parts.length < 2) return looksLikeHash(segment) ? ':hash' : segment;
  if (chunk && parts[0] !== '') {
    // Turbopack's names may hold dots themselves (`0diix~9.qmbns.js`,
    // `0vwfhvspeag7..css`), so everything before the extension is the hash.
    const extension =
      parts.at(-1) === 'map' && parts.length > 2 ? parts.slice(-2) : parts.slice(-1);
    return [':hash', ...extension].join('.');
  }
  return parts
    .map((part, index) => {
      if (index === parts.length - 1) return part;
      return looksLikeHash(part) ? ':hash' : part;
    })
    .join('.');
}

/**
 * A build hash: 8 or more letters, digits, `-` and `_`, and not a readable slug.
 * A slug is words and numbers joined by `-` or `_`, such as `iphone-15-pro` or
 * `wool-camp-blanket`: each piece is all letters or all digits. A hash mixes
 * them inside one piece (`285k5pe9welk1`, `00-djd4mh0jgh`), or is a short
 * mixed-case hash without a digit (`BIJDcSPN`, see shortMixedCaseHash), or a long
 * random name without one (see longRandomName).
 */
function looksLikeHash(part: string): boolean {
  if (!/^[A-Za-z0-9_-]{8,}$/.test(part)) return false;
  if (viteNameHash(part)) return true;
  const pieces = part.split(/[-_]/);
  if (pieces.some(shortMixedCaseHash) || pieces.some(longRandomName)) return true;
  if (!/\d/.test(part)) return false;
  return !pieces.every((piece) => /^[A-Za-z]*$/.test(piece) || /^\d*$/.test(piece));
}

/**
 * Rollup's and Vite's default hash: 8 base64url characters. About a quarter of
 * them have no digit (`AutomaticSyncSettings.BIJDcSPN.chunk.js`), so the digit
 * rule above misses them. Exactly 8 letters with both cases, unless it reads as a
 * word in TitleCase or camelCase (`PageView`, `useState`, `Settings`).
 */
function shortMixedCaseHash(piece: string): boolean {
  return (
    /^[A-Za-z]{8}$/.test(piece) && /[a-z]/.test(piece) && /[A-Z]/.test(piece) && !readsAsWord(piece)
  );
}

/**
 * A random name for an uploaded file, such as Laravel's 40 letters and digits. About one in
 * a thousand has no digit (`YuBHFXVcZQjkOIWgZEFUKfiJSAZqsqIYETpXrKsd`, seen on a real shop).
 * Its letters switch between small and capital about every second letter; in a readable name
 * (`getHTMLElementByXPathExpression`) they switch far less, or it is plain camelCase.
 */
function longRandomName(piece: string): boolean {
  if (!/^[A-Za-z]{20,}$/.test(piece) || /^[A-Z]?[a-z]+(?:[A-Z][a-z]+)*$/.test(piece)) return false;
  const switches = piece.match(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/g)?.length ?? 0;
  return switches >= piece.length / 3;
}

/**
 * Vite's `[name]-[hash]`, where the 8-character hash may itself hold `-` or `_`
 * (`index-DlIy-nGY`, `mermaid-to-excalidraw-D-aVQaad`, `index-_VvfBPZD`), so
 * splitting at `-` breaks it apart (found in the M13 replay of excalidraw). The
 * last 8 characters after a `-`, with both cases, and not a TitleCase or camelCase
 * word unless `-`, `_` or a digit is inside (`settings-PageView` stays).
 */
function viteNameHash(part: string): boolean {
  if (part.length < 10 || part[part.length - 9] !== '-') return false;
  const tail = part.slice(-8);
  if (!/[A-Z]/.test(tail)) return false;
  if (/^[A-Z]{8}$/.test(tail)) return true; // `DVBXYQYQ`
  return /[a-z]/.test(tail) && (/[-_\d]/.test(tail) || !readsAsWord(tail));
}

/**
 * A TitleCase or camelCase word (`PageView`, `useState`, `Settings`): each part at
 * least 3 letters with a vowel. Hashes that only look camelCase (`BcWvOjIx`,
 * `BpsfRxuj`, `jdYiPokc`) fail it.
 */
function readsAsWord(letters: string): boolean {
  if (!/^[A-Z]?[a-z]+(?:[A-Z][a-z]+)*$/.test(letters)) return false;
  const parts = letters.match(/[A-Z]?[a-z]+/g) ?? [];
  return parts.every((w) => w.length >= 3 && /[aeiouy]/i.test(w));
}

/** True for Next.js's chunk folder (`/_next/static/chunks/`), where file names are hashes. */
function inChunkFolder(segments: readonly string[]): boolean {
  return segments.at(-2) === 'chunks' && segments.includes('_next');
}
