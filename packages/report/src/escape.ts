/** Making text safe to show in a Markdown comment. */

/**
 * For text inside a code span (backticks): only what can break the span or the
 * table row is replaced. `<`, `>` and `&` stay as they are: a code span can't
 * hold HTML, and GitHub shows `&lt;` inside one as typed, which would garble a
 * query like `total >= ?`.
 */
export function escapeCode(text: string): string {
  return withoutInvisibles(text)
    .replaceAll('|', '\\|')
    .replaceAll('`', "'")
    .replace(LINE_BREAKS, ' ');
}

/** Line breaks, including the Unicode line and paragraph separators. */
const LINE_BREAKS = /[\r\n\u2028\u2029]+/g;
/**
 * Control characters (but tab and the line breaks above), and the bidirectional
 * controls that can make text read differently than it is (`Trojan Source`).
 */
const INVISIBLES =
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** A zero-width space: breaks a mention, an issue link or an autolink without showing. */
const ZWSP = '\u200b';

function withoutInvisibles(text: string): string {
  return text.replace(INVISIBLES, '');
}

/**
 * Keep table cells and HTML intact: escape Markdown table pipes and HTML, and
 * the characters that would turn a name into emphasis, a link or a strike
 * (`*`, `_`, `[`, `]`, `~`), and what would ping someone or link somewhere. For text
 * outside backticks; inside them, use escapeCode. Control and bidirectional
 * characters are removed from both.
 */
export function escape(text: string): string {
  return (
    withoutInvisibles(text)
      // First, so the backslashes added below stay as they are.
      .replaceAll('\\', '\\\\')
      .replace(/[*_[\]~]/g, '\\$&')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('|', '\\|')
      .replaceAll('`', "'")
      // A lone carriage return ends a line on GitHub too.
      .replace(LINE_BREAKS, ' ')
      // Nobody gets pinged (`@name`, `@org/team`), no issue gets a link back (`#12`,
      // `GH-12`), and no address becomes a link (`https://…`). Inside backticks
      // GitHub does none of this, so escapeCode leaves them.
      .replace(/@(?=[\w-])/g, `@${ZWSP}`)
      .replace(/#(?=\d)/g, `#${ZWSP}`)
      .replace(/\b(GH)-(?=\d)/gi, `$1-${ZWSP}`)
      .replace(/:\/\//g, `:${ZWSP}//`)
      .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`)
  );
}
