/**
 * Writes a new calibration into `pairrun.yml` (spec E9b) without touching the
 * rest of the file: the old top-level `noise:` and `calibration:` blocks (and
 * the comment lines `calibrate-report` put above `noise:`) are replaced by the
 * new text, where `noise:` was, or at the end of the file. Every other line
 * stays as it was, comments included.
 */

import { isMap, isScalar, LineCounter, parseDocument } from 'yaml';

import { CONFIG_FILE, parseConfig, type PairrunConfig } from './config.js';

/** The first words of the comments calibrate-report writes above `noise:` and `calibration:`. */
const OWN_HEADERS: Readonly<Record<string, string>> = {
  noise: '# From pairrun calibrate-report',
  calibration: '# When and on what the noise above was measured',
};

const REPLACED_KEYS = new Set(['noise', 'calibration']);

/**
 * `configText` with its calibration replaced by `block` (YAML text holding top-level `noise:`
 * and `calibration:`, with any comments). The result must parse: if it doesn't, this throws
 * ConfigFileError and nothing should be written. The config must parse before, too.
 */
export function replaceCalibration(
  configText: string,
  block: string,
  fileName: string = CONFIG_FILE,
): { readonly text: string; readonly config: PairrunConfig } {
  parseConfig(configText, fileName);
  const counter = new LineCounter();
  const doc = parseDocument(configText, { lineCounter: counter });
  const lines = configText.split('\n');
  const removed: { start: number; end: number }[] = [];
  if (isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      if (!isScalar(pair.key) || !REPLACED_KEYS.has(String(pair.key.value))) continue;
      const offset = pair.key.range?.[0];
      if (offset === undefined) continue;
      const keyLine = counter.linePos(offset).line - 1;
      const header = OWN_HEADERS[String(pair.key.value)] ?? '';
      removed.push({ start: ownHeaderStart(lines, keyLine, header), end: blockEnd(lines, keyLine) });
    }
  }
  removed.sort((a, b) => a.start - b.start);
  // The blank lines between two replaced blocks go with them, so none pile up.
  for (const range of removed.slice(1)) {
    while (range.start > 0 && (lines[range.start - 1] ?? '').trim() === '') range.start--;
  }

  const blockLines = block.replace(/\n+$/, '').split('\n');
  let out: string[];
  const [first] = removed;
  if (first === undefined) {
    // Append, after one blank line, keeping the file's last newline.
    const body = [...lines];
    while (body.length > 0 && body.at(-1)?.trim() === '') body.pop();
    out = [...body, '', ...blockLines, ''];
  } else {
    out = [];
    for (let i = 0; i < lines.length; i++) {
      const range = removed.find((r) => i >= r.start && i <= r.end);
      if (range === undefined) {
        out.push(lines[i] ?? '');
      } else if (range === first && i === range.start) {
        out.push(...blockLines);
      }
    }
  }
  const text = out.join('\n');
  return { text, config: parseConfig(text, fileName) };
}

/**
 * Where a top-level key's block ends: its last indented line. Blank lines and comments at the
 * start of a line inside the block are kept with it only when an indented line follows.
 */
function blockEnd(lines: readonly string[], keyLine: number): number {
  let end = keyLine;
  for (let i = keyLine + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || line.startsWith('#')) continue;
    if (/^\s/.test(line)) {
      end = i;
      continue;
    }
    break;
  }
  return end;
}

/** The first line of the comment block right above a key, when calibrate-report wrote it. */
function ownHeaderStart(lines: readonly string[], keyLine: number, header: string): number {
  let start = keyLine;
  while (start > 0 && (lines[start - 1] ?? '').startsWith('#')) start--;
  return header !== '' && (lines[start] ?? '').startsWith(header) ? start : keyLine;
}

/** The `calibration:` block calibrate-report writes after `noise:`. */
export function formatCalibrationKey(info: {
  readonly date: string;
  readonly comparisons: number;
  readonly fingerprint: string;
}): string {
  return [
    '# When and on what the noise above was measured: pairrun notes in the PR comment',
    '# when it gets old or the flows and app setup change after it.',
    'calibration:',
    `  date: ${JSON.stringify(info.date)}`,
    `  comparisons: ${String(info.comparisons)}`,
    `  fingerprint: ${JSON.stringify(info.fingerprint)}`,
  ].join('\n');
}
