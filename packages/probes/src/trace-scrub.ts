/**
 * Playwright trace files, scrubbed (spec I6c). A diagnostic run's trace is a
 * zip that Playwright fills with everything the browser saw: the saved login's
 * cookie in every request, `Set-Cookie`, `Authorization`, token parameters,
 * form posts and every response body. pairrun rewrites it right after the run,
 * before anything can upload it:
 *
 * - `*.network` (one HAR entry per line): URLs scrubbed like the saved network
 *   files (har.ts, url-secrets.ts), the same headers removed, cookie lists
 *   emptied, request bodies removed, and a response body kept only for styles,
 *   scripts, images, fonts and WebAssembly, which the trace viewer needs to draw
 *   its snapshots. Other bodies (HTML, JSON, text) are deleted from `resources/`.
 * - `*.trace` (actions, console, DOM snapshots): every URL and path in it
 *   scrubbed, what a flow typed (`fill`, `type`, `pressSequentially`,
 *   `insertText`) removed wherever it shows (the action, Playwright's log lines,
 *   the snapshots), input values in the snapshots removed, and the context's saved login, credentials
 *   and secret headers left out. The page's text stays, as in the screenshots.
 *
 * Anything else in the zip (`trace.stacks`, screencast frames) is kept as it is.
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { isSecretName, scrubHeaderValue, scrubText, scrubUrl, scrubUrlLike } from './har.js';
import { readZip, writeZip, type ZipEntry } from './zip-file.js';

/** What replaces a value a flow typed. */
export const REMOVED = '[removed by pairrun]';

/** Response bodies the trace viewer needs for its snapshots, and that hold no user data. */
const KEPT_BODY =
  /^(?:text\/css|(?:text|application)\/(?:x-)?(?:java|ecma)script|image\/|font\/|application\/(?:font|x-font)|application\/wasm)/i;
/** Actions whose text is what the flow typed. */
const TYPING = new Set(['fill', 'type', 'pressSequentially', 'insertText']);
/** Keys whose value is a URL, in actions and snapshots (attributes included). */
const URL_KEYS = new Set([
  'url',
  'frameUrl',
  'href',
  'src',
  'srcset',
  'action',
  'formaction',
  'poster',
  'baseURL',
  'referer',
  'location',
]);
/** The attribute Playwright's snapshots keep an input's value in. */
const INPUT_VALUE = '__playwright_value_';
/** Context options that hold a login or credentials. */
const SECRET_OPTIONS = ['storageState', 'httpCredentials', 'proxy', 'clientCertificates'];

/** A scrubbed copy of a trace zip. Throws if it can't be read. */
export function scrubTrace(zip: Buffer): Buffer {
  const entries = readZip(zip);
  const dropped = new Set<string>();
  const rewritten: ZipEntry[] = entries.map((entry) => {
    if (entry.name.endsWith('.network')) {
      return { name: entry.name, data: scrubNetwork(entry.data, dropped) };
    }
    if (entry.name.endsWith('.trace')) {
      const typed = typedValues(entry.data);
      return { name: entry.name, data: mapLines(entry.data, (event) => scrubEvent(event, typed)) };
    }
    return entry;
  });
  return writeZip(rewritten.filter((entry) => !dropped.has(entry.name)));
}

/**
 * Scrubs the trace at `path` in place. If that fails, the file is deleted: a trace is
 * never kept unscrubbed. Returns false when it was deleted.
 */
export function scrubTraceFile(path: string): boolean {
  try {
    writeFileSync(path, scrubTrace(readFileSync(path)));
    return true;
  } catch {
    rmSync(path, { force: true });
    return false;
  }
}

function mapLines(data: Buffer, scrub: (event: unknown) => unknown): Buffer {
  const lines = data
    .toString('utf8')
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line;
      try {
        return JSON.stringify(scrub(JSON.parse(line)));
      } catch {
        // A line that isn't JSON can't be checked: it goes.
        return '';
      }
    });
  return Buffer.from(lines.join('\n'), 'utf8');
}

/** One `*.network` file. Adds the resource files whose bodies go to `dropped`. */
function scrubNetwork(data: Buffer, dropped: Set<string>): Buffer {
  return mapLines(data, (event) => {
    const snapshot = objectAt(event, 'snapshot');
    if (snapshot === undefined) return scrubStrings(event);
    const request = objectAt(snapshot, 'request');
    const response = objectAt(snapshot, 'response');
    if (request !== undefined) {
      if (typeof request['url'] === 'string') request['url'] = scrubUrl(request['url']);
      request['cookies'] = [];
      request['headers'] = scrubHeaderList(request['headers']);
      request['queryString'] = queryOf(request['url']);
      const post = objectAt(request, 'postData');
      if (post !== undefined) dropBody(post, dropped);
      delete request['postData'];
    }
    if (response !== undefined) {
      response['cookies'] = [];
      response['headers'] = scrubHeaderList(response['headers']);
      if (typeof response['redirectURL'] === 'string') {
        response['redirectURL'] = scrubUrlLike(response['redirectURL']);
      }
      const content = objectAt(response, 'content');
      if (content !== undefined) {
        const type = typeof content['mimeType'] === 'string' ? content['mimeType'] : '';
        if (!KEPT_BODY.test(type)) {
          dropBody(content, dropped);
          delete content['text'];
        }
      }
    }
    return scrubStrings(event);
  });
}

/** Removes a body's reference and marks its resource file to be left out. */
function dropBody(holder: Record<string, unknown>, dropped: Set<string>): void {
  for (const key of ['_file', '_sha1']) {
    const name = holder[key];
    if (typeof name === 'string') {
      dropped.add(name.startsWith('resources/') ? name : `resources/${name}`);
      Reflect.deleteProperty(holder, key);
    }
  }
  delete holder['text'];
}

/** Typed text shorter than this isn't searched for elsewhere: it would match by chance. */
const MIN_TYPED = 4;
/** `fill("…")` and the like in Playwright's own log lines. */
const TYPED_IN_LOG = /\b(fill|type|pressSequentially|insertText)\("(?:[^"\\]|\\.)*"\)/g;

/** What the flow typed, from the typing actions' parameters, longest first. */
function typedValues(data: Buffer): string[] {
  const values = new Set<string>();
  for (const line of data.toString('utf8').split('\n')) {
    if (!line.includes('"before"')) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (!isObject(event) || typeof event['method'] !== 'string') continue;
      if (!TYPING.has(event['method'])) continue;
      const params = objectAt(event, 'params');
      for (const key of ['value', 'text']) {
        const value = params?.[key];
        if (typeof value === 'string' && value.length >= MIN_TYPED) values.add(value);
      }
    } catch {
      // Not JSON: mapLines drops it.
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** One event of a `*.trace` file. `typed` is what the flow typed anywhere in the file. */
function scrubEvent(event: unknown, typed: readonly string[]): unknown {
  if (!isObject(event)) return event;
  if (event['type'] === 'context-options') {
    const options = objectAt(event, 'options');
    if (options !== undefined) {
      for (const key of SECRET_OPTIONS) Reflect.deleteProperty(options, key);
      const headers = objectAt(options, 'extraHTTPHeaders');
      if (headers !== undefined) options['extraHTTPHeaders'] = scrubHeaderObject(headers);
    }
  }
  if (event['type'] === 'before' && typeof event['method'] === 'string') {
    const params = objectAt(event, 'params');
    if (params !== undefined) scrubParams(event['method'], params);
  }
  return scrubStrings(event, undefined, typed);
}

/** An action's parameters: typed text, headers, credentials and cookies go. */
function scrubParams(method: string, params: Record<string, unknown>): void {
  if (TYPING.has(method)) {
    for (const key of ['value', 'text']) if (key in params) params[key] = REMOVED;
  }
  if (method === 'setInputFiles') {
    for (const key of ['payloads', 'localPaths', 'streams']) Reflect.deleteProperty(params, key);
  }
  const headers = params['headers'];
  if (Array.isArray(headers)) params['headers'] = scrubHeaderList(headers);
  else if (isObject(headers)) params['headers'] = scrubHeaderObject(headers);
  if ('httpCredentials' in params) delete params['httpCredentials'];
  if (Array.isArray(params['cookies'])) params['cookies'] = [];
  if ('storageState' in params) delete params['storageState'];
}

/**
 * Every string in a value scrubbed (URLs and secret parameters), URL-valued keys scrubbed
 * as URLs, and snapshot input values removed. Changes objects in place; returns the value.
 */
function scrubStrings(value: unknown, key?: string, typed: readonly string[] = []): unknown {
  if (typeof value === 'string') {
    if (key === INPUT_VALUE) return '';
    let text = value.replace(TYPED_IN_LOG, (_match, method: string) => `${method}("${REMOVED}")`);
    for (const secret of typed) text = text.replaceAll(secret, REMOVED);
    if (key !== undefined && URL_KEYS.has(key)) return scrubUrlLike(text);
    return scrubText(text);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubStrings(value[i], undefined, typed);
    return value;
  }
  if (isObject(value)) {
    for (const [name, inner] of Object.entries(value)) {
      value[name] = scrubStrings(inner, name, typed);
    }
  }
  return value;
}

/** HAR-style `[{ name, value }]` headers without the secret ones. */
function scrubHeaderList(headers: unknown): unknown[] {
  if (!Array.isArray(headers)) return [];
  return headers.flatMap((header: unknown) => {
    if (!isObject(header) || typeof header['name'] !== 'string') return [];
    if (isSecretName(header['name'])) return [];
    const value = typeof header['value'] === 'string' ? header['value'] : '';
    return [{ name: header['name'], value: scrubHeaderValue(header['name'], value) }];
  });
}

function scrubHeaderObject(headers: Record<string, unknown>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isSecretName(name) || typeof value !== 'string') continue;
    kept[name] = scrubHeaderValue(name, value);
  }
  return kept;
}

function queryOf(url: unknown): { name: string; value: string }[] {
  const parsed = typeof url === 'string' ? URL.parse(url) : null;
  return parsed === null
    ? []
    : [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isObject(value)) return undefined;
  const inner = value[key];
  return isObject(inner) ? inner : undefined;
}
