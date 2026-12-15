/**
 * Saved network files (HAR 1.2), scrubbed as spec I6 says, so they're safe to
 * upload from a public repo:
 * - `Cookie`, `Set-Cookie` and `Authorization` headers removed;
 * - headers and query parameters whose name matches
 *   `token|key|secret|session|auth` removed, and the usual other names for a
 *   secret (`password`, `signature`, `sig`, `jwt`, `sid`, `code`, `otp`, `pin`,
 *   `credential`);
 * - the values of the same parameters removed from URLs inside header values
 *   (`Referer`, `Location`, `Link`) and from the part of a URL after `#`;
 * - a secret written into a URL's path (`/reset/<token>`, a JWT, a long random
 *   piece) replaced by `:secret` (url-secrets.ts, I6b), in header values too;
 * - a URL inside a parameter's value or after `#`, even URL-encoded once or
 *   twice, scrubbed the same way;
 * - a user name and password in a URL removed;
 * - bodies never saved.
 */

import { safeDecode, scrubPath } from './url-secrets.js';

const SECRET_NAME =
  /token|key|secret|session|auth|pass|pwd|signature|credential|jwt|otp|^sig$|^sid$|^code$|^pin$/i;
/** `?name=value`, `&name=value` or `#name=value` anywhere in a piece of text. */
const PARAM_IN_TEXT = /([?&#])([^=?&#\s"'<>;,]+)=[^?&#\s"'<>;,]*/g;
const ALWAYS_REMOVED = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);
/** Headers whose whole value is a URL. */
const URL_HEADERS = new Set(['referer', 'location', 'content-location']);
/** `<…>` in a `Link` header. */
const LINK_TARGET = /<([^>]*)>/g;
/** `url=…` in a `Refresh` header. */
const REFRESH_TARGET = /(url=)(\S+)/i;
/** An absolute URL anywhere in a piece of text. */
const URL_IN_TEXT = /https?:\/\/[^\s"'`<>)\]]+/gi;
/** A made-up origin, to scrub a path written without one as a whole URL. */
const PATH_ORIGIN = 'http://path.invalid';

export interface HarHeader {
  readonly name: string;
  readonly value: string;
}

/** One request, as the recorder saw it. Everything here is already scrubbed. */
export interface HarEntry {
  /** When the request started, in ms since 1970 (the machine's real clock). */
  readonly started: number;
  /** From the request's start to its end, in ms. −1 if it never ended. */
  readonly time: number;
  readonly step: string;
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: readonly HarHeader[];
  readonly status: number;
  readonly statusText: string;
  readonly responseHeaders: readonly HarHeader[];
  readonly mimeType: string;
  /** Bytes of the body as sent (compressed, if it was). −1 if unknown. */
  readonly bodySize: number;
  /** Why the request failed, if it did. */
  readonly failure?: string;
}

/** True for a header or query parameter that must never be saved. */
export function isSecretName(name: string): boolean {
  return ALWAYS_REMOVED.has(name.toLowerCase()) || SECRET_NAME.test(name);
}

/** The headers that are safe to save, sorted by name. */
export function scrubHeaders(headers: Readonly<Record<string, string>>): HarHeader[] {
  return Object.entries(headers)
    .filter(([name]) => !isSecretName(name))
    .map(([name, value]) => ({ name, value: scrubHeaderValue(name, value) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A header's value with the URLs in it scrubbed. */
export function scrubHeaderValue(name: string, value: string): string {
  const lower = name.toLowerCase();
  let text = value;
  if (URL_HEADERS.has(lower)) text = scrubUrlLike(text.trim());
  else if (lower === 'link')
    text = text.replace(LINK_TARGET, (_m, url: string) => `<${scrubUrlLike(url)}>`);
  else if (lower === 'refresh')
    text = text.replace(
      REFRESH_TARGET,
      (_m, mark: string, url: string) => `${mark}${scrubUrlLike(url)}`,
    );
  return scrubValue(text);
}

/**
 * The URL without a user name, password, secret query parameters or secrets in its path,
 * and with the same done to any URL inside a parameter's value or after `#`.
 */
export function scrubUrl(url: string, depth = 0): string {
  const parsed = URL.parse(url);
  if (parsed === null) return url;
  parsed.username = '';
  parsed.password = '';
  parsed.pathname = scrubPath(parsed.pathname);
  for (const name of [...new Set(parsed.searchParams.keys())]) {
    if (isSecretName(name)) parsed.searchParams.delete(name);
  }
  if (depth < MAX_NESTING) {
    for (const [name, value] of [...parsed.searchParams.entries()]) {
      const nested = nestedUrl(value, depth);
      if (nested !== undefined) parsed.searchParams.set(name, nested);
    }
    const fragment = parsed.hash.slice(1);
    const nested = fragment === '' ? undefined : nestedUrl(safeDecode(fragment), depth);
    if (nested !== undefined) parsed.hash = encodeURIComponent(nested);
  }
  // A token after `#` (OAuth's `#access_token=…`), or in a URL inside another parameter's value.
  return scrubValue(parsed.href);
}

/** How deep URLs inside URLs are followed. */
const MAX_NESTING = 3;

/**
 * A parameter's value (already decoded once by URLSearchParams) that is a URL or a path,
 * possibly encoded once more: scrubbed, decoded. Undefined when it isn't one.
 */
function nestedUrl(value: string, depth: number): string | undefined {
  for (const text of [value, safeDecode(value)]) {
    if (/^https?:\/\//i.test(text)) return scrubUrl(text, depth + 1);
    if (/^\/(?!\/)/.test(text)) return scrubPathUrl(text, depth + 1);
    if (text.startsWith('//')) return scrubUrl(`http:${text}`, depth + 1).slice('http:'.length);
  }
  return undefined;
}

/** A path written without its origin (`/reset/abc?token=x`), scrubbed like a URL. */
function scrubPathUrl(path: string, depth = 0): string {
  const scrubbed = scrubUrl(`${PATH_ORIGIN}${path}`, depth);
  return scrubbed.startsWith(PATH_ORIGIN) ? scrubbed.slice(PATH_ORIGIN.length) : scrubbed;
}

/** A path written without its host, after a space, a quote, `=`, `(` or `<`: `"/reset/abc"`. */
const PATH_IN_TEXT = /(^|[\s"'`=(<])(\/[^/\s"'`<>()\\][^\s"'`<>()\\]*)/g;

/**
 * Any text: every absolute URL and every path written without its host scrubbed, and the
 * values of secret parameters removed.
 */
export function scrubText(text: string): string {
  return scrubValue(
    text
      .replace(URL_IN_TEXT, (url) => scrubUrl(url))
      .replace(
        PATH_IN_TEXT,
        (_match, before: string, path: string) => `${before}${scrubPathUrl(path)}`,
      ),
  );
}

/** An absolute URL or a path, scrubbed; other text only loses secret parameter values. */
export function scrubUrlLike(text: string): string {
  if (/^https?:\/\//i.test(text)) return scrubUrl(text);
  if (text.startsWith('/') && !text.startsWith('//')) return scrubPathUrl(text);
  return scrubValue(text);
}

/**
 * A header value with the secret parameters of any URL in it removed
 * (`Referer`, `Location`, `Link`, `Refresh`), fragments included. Only the
 * value goes; the name stays, so the file still shows what was sent.
 */
function scrubValue(value: string): string {
  return value.replace(PARAM_IN_TEXT, (match, mark: string, name: string) =>
    isSecretName(safeDecode(name)) ? `${mark}${name}` : match,
  );
}

/** The HAR 1.2 document for one run's entries. */
export function harDocument(
  entries: readonly HarEntry[],
  browser?: { readonly name: string; readonly version: string },
): unknown {
  return {
    log: {
      version: '1.2',
      creator: { name: 'pairrun', version: '0' },
      ...(browser === undefined ? {} : { browser }),
      pages: [],
      entries: entries.map((entry) => ({
        startedDateTime: new Date(entry.started).toISOString(),
        time: entry.time,
        // pairrun's own field: the flow step the request belongs to.
        _step: entry.step,
        ...(entry.failure === undefined ? {} : { _failure: entry.failure }),
        request: {
          method: entry.method,
          url: entry.url,
          httpVersion: '',
          cookies: [],
          headers: entry.requestHeaders,
          queryString: queryOf(entry.url),
          headersSize: -1,
          bodySize: -1,
        },
        response: {
          status: entry.status,
          statusText: entry.statusText,
          httpVersion: '',
          cookies: [],
          headers: entry.responseHeaders,
          content: { size: -1, mimeType: entry.mimeType },
          redirectURL: '',
          headersSize: -1,
          bodySize: entry.bodySize,
        },
        cache: {},
        timings: { send: -1, wait: entry.time, receive: -1 },
      })),
    },
  };
}

function queryOf(url: string): HarHeader[] {
  const parsed = URL.parse(url);
  return parsed === null
    ? []
    : [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
}
