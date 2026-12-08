/**
 * Error messages made comparable between two builds and two runs (spec D2.7):
 * only the first line (the rest is a stack trace, whose file names and line
 * numbers change with every build), URLs normalised the same way requests are,
 * and IDs and long numbers replaced.
 */

import { isSecretName } from './har.js';
import { normalizeUrl } from './normalize-url.js';

/** A message is cut to this many characters. */
const MAX_MESSAGE_CHARS = 300;

const URL_IN_TEXT = /https?:\/\/[^\s"'`<>)\]]+/g;
/** A path written without its host, such as `/api/orders/81234?token=abc`. */
const PATH_IN_TEXT = /(^|[\s("'`=])(\/[^\s"'`<>)\]]+)/g;
/** `:12` or `:12:345` after a file's URL: the line and column, which change with every build. */
const LINE_AND_COLUMN = /(:\d+){1,2}$/;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const LONG_HEX = /\b[0-9a-f]{16,}\b/gi;
/** Four digits or more: timestamps, ports, database IDs. Status codes (404) stay. */
const LONG_NUMBER = /\d{4,}/g;
/** `?name=value` or `&name=value` that the two rules above didn't reach (`api/x?t=1`, `wss://…`). */
const QUERY_VALUE = /([?&][^=&#\s"'`<>)\]]+)=[^&#\s"'`<>)\]]*/g;
/** `token=abc` on its own, with no `?` in front. */
const NAMED_VALUE = /\b([\w.-]+)=[^\s&"'`<>)\],;]+/g;

/**
 * `Order 81234 failed at http://localhost:3001/api/orders/81234?t=5` →
 * `Order N failed at /api/orders/:id?t`.
 */
export function normalizeMessage(text: string, appOrigin?: string): string {
  const firstLine =
    text
      .split(/\r\n|\r|\n/)
      .map((line) => line.trim())
      .find((line) => line !== '') ?? '';
  const normalised = firstLine
    .replace(URL_IN_TEXT, (url) => {
      // Punctuation that ends the sentence, not the URL.
      const trailing = /[.,;:!?]+$/.exec(url)?.[0] ?? '';
      const bare = url.slice(0, url.length - trailing.length).replace(LINE_AND_COLUMN, '');
      return `${normalizeUrl(bare, appOrigin)}${trailing}`;
    })
    // Paths without a host get the same treatment, so their query values go too.
    .replace(PATH_IN_TEXT, (_match, before: string, path: string) => {
      const trailing = /[.,;:!?]+$/.exec(path)?.[0] ?? '';
      const bare = path.slice(0, path.length - trailing.length).replace(LINE_AND_COLUMN, '');
      return `${before}${normalizeUrl(`http://path.invalid${bare}`, 'http://path.invalid')}${trailing}`;
    })
    .replace(QUERY_VALUE, '$1')
    .replace(NAMED_VALUE, (match, name: string) => (isSecretName(name) ? name : match))
    .replace(UUID, ':id')
    .replace(LONG_HEX, ':id')
    .replace(LONG_NUMBER, 'N');
  return normalised.length > MAX_MESSAGE_CHARS
    ? `${normalised.slice(0, MAX_MESSAGE_CHARS - 1)}…`
    : normalised;
}
