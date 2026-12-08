/**
 * Saved network files (HAR 1.2), scrubbed as spec I6 says, so they're safe to
 * upload from a public repo:
 * - `Cookie`, `Set-Cookie` and `Authorization` headers removed;
 * - headers and query parameters whose name matches
 *   `token|key|secret|session|auth` removed, and the usual other names for a
 *   secret (`password`, `signature`, `sig`, `jwt`, `sid`, `code`);
 * - the same query parameters removed from URLs inside header values
 *   (`Referer`, `Location`);
 * - a user name and password in a URL removed;
 * - bodies never saved.
 */

const SECRET_NAME = /token|key|secret|session|auth|passw|pwd|signature|jwt|^sig$|^sid$|^code$/i;
const ALWAYS_REMOVED = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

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
    .map(([name, value]) => ({ name, value: scrubValue(value) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The URL without a user name, password or secret query parameters. */
export function scrubUrl(url: string): string {
  const parsed = URL.parse(url);
  if (parsed === null) return url;
  parsed.username = '';
  parsed.password = '';
  for (const name of [...new Set(parsed.searchParams.keys())]) {
    if (isSecretName(name)) parsed.searchParams.delete(name);
  }
  return parsed.href;
}

/** A header value that is a URL or a path with a query (`Referer`, `Location`), scrubbed like one. */
function scrubValue(value: string): string {
  if (!value.includes('?')) return value;
  if (/^https?:\/\//i.test(value)) return scrubUrl(value);
  if (!value.startsWith('/')) return value;
  const scrubbed = URL.parse(scrubUrl(`http://path.invalid${value}`));
  return scrubbed === null ? value : `${scrubbed.pathname}${scrubbed.search}${scrubbed.hash}`;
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
