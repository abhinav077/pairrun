import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import {
  mergeServerCoverage,
  readV8CoverageDir,
  ServerCoverageMapper,
  v8Coverage,
} from './server-coverage.js';

const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(values: readonly number[]): string {
  return values
    .map((value) => {
      let rest = value < 0 ? (-value << 1) | 1 : value << 1;
      let out = '';
      do {
        let digit = rest & 31;
        rest >>>= 5;
        if (rest > 0) digit |= 32;
        out += VLQ.charAt(digit);
      } while (rest > 0);
      return out;
    })
    .join('');
}

/** One built line per entry: unmapped (null), or mapped from column 0 to `[source, line]`. */
function mappings(lines: readonly (readonly [number, number] | null)[]): string {
  let source = 0;
  let line = 0;
  return lines
    .map((entry) => {
      if (entry === null) return '';
      const segment = vlq([0, entry[0] - source, entry[1] - 1 - line, 0]);
      [source, line] = [entry[0], entry[1] - 1];
      return segment;
    })
    .join(';');
}

const root = mkdtempSync(join(tmpdir(), 'pairrun-server-coverage-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// A Turbopack-like chunk: modules in wrappers, sources named `[project]/…` and relative.
const CHUNK = [
  '"[project]/src/a.ts": ((ctx) => {', // 0
  '"use strict";', // 1
  'const x = require("y");', // 2 → a:1
  'function one() {', // 3 → a:3
  '  return 1;', // 4 → a:4
  '}', // 5 → a:5
  'function two() {', // 6 → a:7
  '  return [1].map((v) => {', // 7 → a:8
  '    return v;', // 8 → a:9
  '  });', // 9 → a:10
  '}', // 10 → a:11
  '}),', // 11
  '"[project]/src/b.ts": ((ctx) => {', // 12
  'function three() {', // 13 → b:1
  '  return one();', // 14 → b:2
  '}', // 15 → b:3
  'function mixed() {', // 16 → a:20
  '  return 2;', // 17 → b:5
  '}', // 18 → a:21
  'function only() {', // 19 → c:1
  '  return 3;', // 20 → c:2
  '}', // 21 → c:3
  '}),', // 22
];
const MAP = {
  version: 3,
  sources: ['turbopack:///[project]/src/a.ts', 'turbopack:///[project]/src/b.ts', '../../src/c.ts'],
  names: [],
  mappings: mappings([
    null,
    null,
    [0, 1],
    [0, 3],
    [0, 4],
    [0, 5],
    [0, 7],
    [0, 8],
    [0, 9],
    [0, 10],
    [0, 11],
    null,
    null,
    [1, 1],
    [1, 2],
    [1, 3],
    [0, 20],
    [1, 5],
    [0, 21],
    [2, 1],
    [2, 2],
    [2, 3],
    null,
  ]),
};
const chunkDir = join(root, '.next', 'server');
mkdirSync(chunkDir, { recursive: true });
const chunkText = `${CHUNK.join('\n')}\n//# sourceMappingURL=%5Broot-of-the-server%5D.js.map\n`;
writeFileSync(join(chunkDir, '[root-of-the-server].js'), chunkText);
writeFileSync(join(chunkDir, '[root-of-the-server].js.map'), JSON.stringify(MAP));
const chunkUrl = pathToFileURL(join(chunkDir, '[root-of-the-server].js')).href;

// A plain script without a map: its own source.
const plainText = 'function a() {\n  return 1;\n}\nmodule.exports = a;\n';
writeFileSync(join(root, 'server.js'), plainText);
const plainUrl = pathToFileURL(join(root, 'server.js')).href;

/** The [start, end) offsets of the function that starts at `text` on built line `line`. */
function fn(
  lines: readonly string[],
  line: number,
  text: string,
  endLine: number,
): [number, number] {
  const offsetOf = (l: number): number =>
    lines.slice(0, l).reduce((sum, s) => sum + s.length + 1, 0);
  const start = offsetOf(line) + (lines[line] ?? '').indexOf(text);
  return [start, offsetOf(endLine) + (lines[endLine] ?? '').length];
}

describe('ServerCoverageMapper (spec B6h)', () => {
  it("maps each function that ran to its file's lines, dropping what it can't be sure of", async () => {
    const coverage = await new ServerCoverageMapper(root).map([
      {
        pid: 1,
        scripts: [
          {
            url: chunkUrl,
            ran: [
              [0, chunkText.length], // the top level
              fn(CHUNK, 0, '(ctx)', 11), // a's module wrapper: starts in the bundler's code
              fn(CHUNK, 3, 'function', 5),
              fn(CHUNK, 6, 'function', 10),
              fn(CHUNK, 7, '(v)', 9), // the callback inside two()
              fn(CHUNK, 13, 'function', 15),
              fn(CHUNK, 16, 'function', 18), // maps to two files
              fn(CHUNK, 19, 'function', 21), // the whole of c.ts
            ],
          },
          {
            url: plainUrl,
            ran: [
              [0, plainText.length],
              [9, 28],
            ],
          },
        ],
        loaded: [],
      },
    ]);
    expect(coverage.ran).toEqual({
      'server.js': [[1, 3]],
      'src/a.ts': [
        [3, 5],
        [7, 11],
        [8, 10],
      ],
      'src/b.ts': [[1, 3]],
    });
    expect(coverage.loaded).toEqual(['server.js', 'src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('lists loaded scripts that ran nothing, and leaves out what is outside the checkout', async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'pairrun-elsewhere-'));
    writeFileSync(join(elsewhere, 'x.js'), 'function x() {}\n');
    mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'dep', 'i.js'), 'function d() {}\n');
    const coverage = await new ServerCoverageMapper(root).map([
      {
        pid: 1,
        scripts: [{ url: pathToFileURL(join(elsewhere, 'x.js')).href, ran: [[0, 15]] }],
        loaded: [
          chunkUrl,
          pathToFileURL(join(root, 'node_modules', 'dep', 'i.js')).href,
          pathToFileURL(join(root, 'gone.js')).href,
        ],
      },
    ]);
    rmSync(elsewhere, { recursive: true, force: true });
    expect(coverage).toEqual({ ran: {}, loaded: ['src/a.ts', 'src/b.ts', 'src/c.ts'] });
  });
});

describe('build coverage and merging (spec B6h)', () => {
  it('reads what NODE_V8_COVERAGE wrote: functions that ran, per app script', () => {
    const dir = join(root, 'v8');
    mkdirSync(dir, { recursive: true });
    const fnRanges = (start: number, end: number, count: number) => ({
      functionName: '',
      isBlockCoverage: true,
      ranges: [
        { startOffset: start, endOffset: end, count },
        { startOffset: start + 2, endOffset: start + 4, count: 0 },
      ],
    });
    writeFileSync(
      join(dir, 'coverage-1-2-3.json'),
      JSON.stringify({
        result: [
          { scriptId: '1', url: chunkUrl, functions: [fnRanges(0, 50, 1), fnRanges(60, 70, 0)] },
          { scriptId: '2', url: plainUrl, functions: [fnRanges(9, 30, 0)] },
          { scriptId: '3', url: 'node:internal/x', functions: [fnRanges(0, 5, 1)] },
          { scriptId: '4', url: 'file:///r/node_modules/n/i.js', functions: [fnRanges(0, 5, 1)] },
        ],
      }),
    );
    writeFileSync(join(dir, 'coverage-broken.json'), '{"res');
    expect(readV8CoverageDir(dir)).toEqual([
      { pid: 0, scripts: [{ url: chunkUrl, ran: [[0, 50]] }], loaded: [plainUrl] },
    ]);
    expect(readV8CoverageDir(join(root, 'missing'))).toEqual([]);
    expect(v8Coverage([null, 3, { url: 5 }])).toEqual({ pid: 0, scripts: [], loaded: [] });
  });

  it('merges runs and processes', () => {
    expect(
      mergeServerCoverage([
        { ran: { 'a.ts': [[3, 5]] }, loaded: ['a.ts'] },
        {
          ran: {
            'a.ts': [
              [1, 9],
              [3, 5],
            ],
            'b.ts': [[2, 2]],
          },
          loaded: ['b.ts', 'a.ts'],
        },
      ]),
    ).toEqual({
      ran: {
        'a.ts': [
          [1, 9],
          [3, 5],
        ],
        'b.ts': [[2, 2]],
      },
      loaded: ['a.ts', 'b.ts'],
    });
  });
});
