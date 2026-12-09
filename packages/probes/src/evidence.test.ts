import { describe, expect, it } from 'vitest';

import { EvidenceRecorder, parseStackText, type CdpSessionLike } from './evidence-recorder.js';
import { isDependency, ranLines, sourcePath, SourceMaps, toRanges } from './source-maps.js';

const VLQ = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 VLQ of one segment's numbers (source-map v3). */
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

/**
 * A built script of one line per entry, each line mapped from column 0 to `[source, line]`
 * (1-based) of the original files.
 */
function bundle(lines: readonly (readonly [number, number])[]): string {
  let previousSource = 0;
  let previousLine = 0;
  return lines
    .map(([source, line]) => {
      const segment = vlq([0, source - previousSource, line - 1 - previousLine, 0]);
      previousSource = source;
      previousLine = line - 1;
      return segment;
    })
    .join(';');
}

const APP = 'http://localhost:3001';
const SCRIPT_URL = `${APP}/_next/static/chunks/app.js`;
// Line 1: the app's CartLink.tsx line 41; line 2: React (a dependency); line 3: Header.tsx line 9.
const SCRIPT = [
  'fetch("/api/cart");',
  'react();',
  'header();',
  '//# sourceMappingURL=app.js.map',
].join('\n');
const MAP = JSON.stringify({
  version: 3,
  sources: [
    'turbopack:///[project]/examples/shop/src/components/CartLink.tsx',
    'turbopack:///[project]/examples/shop/node_modules/react/index.js',
    'webpack://_N_E/./src/components/Header.tsx',
  ],
  names: [],
  mappings: bundle([
    [0, 41],
    [1, 10],
    [2, 9],
  ]),
});

function maps(): SourceMaps {
  const files: Record<string, string> = { [SCRIPT_URL]: SCRIPT, [`${SCRIPT_URL}.map`]: MAP };
  return new SourceMaps((url) => Promise.resolve(files[url]));
}

describe('source maps', () => {
  it('maps a built position to the original file and line, skipping dependencies', async () => {
    const m = maps();
    expect(await m.frame(SCRIPT_URL, 0, 6, 'useOwnCartCount')).toEqual({
      file: 'examples/shop/src/components/CartLink.tsx',
      line: 41,
      column: 1,
      fn: 'useOwnCartCount',
    });
    expect(await m.frame(SCRIPT_URL, 1, 0)).toBeUndefined();
    expect(await m.frame(SCRIPT_URL, 2, 3)).toMatchObject({
      file: 'src/components/Header.tsx',
      line: 9,
    });
    expect(await m.frame(`${APP}/missing.js`, 0, 0)).toBeUndefined();
  });

  it("lists a script's own sources and the lines a coverage range ran", async () => {
    const script = await maps().load(SCRIPT_URL);
    expect(script?.sources).toEqual([
      'examples/shop/src/components/CartLink.tsx',
      'src/components/Header.tsx',
    ]);
    if (script === undefined) return;
    // The whole script ran once, but the block holding line 3 never did.
    const third = SCRIPT.indexOf('header');
    const ran = ranLines(script, [
      { startOffset: 0, endOffset: SCRIPT.length, count: 1 },
      { startOffset: third, endOffset: third + 9, count: 0 },
    ]);
    expect([...ran]).toEqual([['examples/shop/src/components/CartLink.tsx', new Set([41])]]);
  });

  it('reads a map written inline as a data: URL', async () => {
    const inline = `x();\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(MAP).toString('base64')}`;
    const m = new SourceMaps((url) => Promise.resolve(url === SCRIPT_URL ? inline : undefined));
    expect(await m.frame(SCRIPT_URL, 0, 0)).toMatchObject({ line: 41 });
  });

  it('cleans source paths and spots dependencies', () => {
    expect(sourcePath('webpack://_N_E/./src/a.tsx?abc')).toBe('src/a.tsx');
    expect(sourcePath('turbopack:///[project]/examples/shop/src/a.tsx')).toBe(
      'examples/shop/src/a.tsx',
    );
    expect(sourcePath('http://localhost:3001/_next/../src/a.ts')).toBe('src/a.ts');
    expect(sourcePath('../../src/a.ts')).toBe('src/a.ts');
    expect(sourcePath('turbopack:///[project]/src/app/login/data:750774 <text/javascript>')).toBe(
      '',
    );
    expect(isDependency('examples/shop/node_modules/react/index.js')).toBe(true);
    expect(isDependency('webpack/runtime/x')).toBe(true);
    expect(isDependency('src/a.ts')).toBe(false);
  });

  it('toRanges joins neighbouring lines', () => {
    expect(toRanges([5, 1, 2, 3, 9, 10])).toEqual([
      [1, 3],
      [5, 5],
      [9, 10],
    ]);
  });
});

/** A CDP session that answers sends and lets the test fire events. */
class FakeSession implements CdpSessionLike {
  readonly sent: string[] = [];
  readonly #listeners = new Map<string, ((params: unknown) => void)[]>();
  coverage: unknown = { result: [] };

  send(method: string): Promise<unknown> {
    this.sent.push(method);
    return Promise.resolve(method === 'Profiler.takePreciseCoverage' ? this.coverage : {});
  }

  on(event: string, listener: (params: unknown) => void): void {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
  }

  fire(event: string, params: unknown): void {
    for (const listener of this.#listeners.get(event) ?? []) listener(params);
  }
}

describe('EvidenceRecorder', () => {
  it('files stacks, errors, coverage and the LCP element under steps, mapped', async () => {
    const recorder = new EvidenceRecorder(APP, maps());
    const session = new FakeSession();
    await recorder.attach(session);
    expect(session.sent).toContain('Profiler.startPreciseCoverage');

    recorder.startStep('home');
    session.fire('Network.requestWillBeSent', {
      request: { url: `${APP}/api/cart?x=1`, method: 'get' },
      initiator: {
        type: 'script',
        stack: {
          callFrames: [{ url: SCRIPT_URL, lineNumber: 0, columnNumber: 0, functionName: 'f' }],
          parent: {
            callFrames: [{ url: SCRIPT_URL, lineNumber: 2, columnNumber: 0, functionName: '' }],
          },
        },
      },
    });
    session.fire('Network.requestWillBeSent', {
      request: { url: 'https://cdn.chat.example/l.js', method: 'GET' },
      initiator: { type: 'parser' },
    });
    session.fire('Runtime.consoleAPICalled', {
      type: 'error',
      args: [
        { type: 'string', value: 'Could not update:' },
        {
          type: 'object',
          subtype: 'error',
          description: `SyntaxError: Unexpected end of JSON input\n    at JSON.parse (<anonymous>)\n    at remember (${SCRIPT_URL}:3:1)`,
        },
      ],
      stackTrace: { callFrames: [{ url: SCRIPT_URL, lineNumber: 0, columnNumber: 0 }] },
    });
    session.coverage = {
      result: [
        {
          url: SCRIPT_URL,
          functions: [{ ranges: [{ startOffset: 0, endOffset: SCRIPT.length, count: 1 }] }],
        },
        { url: '', functions: [] },
      ],
    };
    await recorder.takeCoverage();
    recorder.recordScreenshot('home', '/out/home.png');
    recorder.endStep();
    recorder.recordLcp({ timeOrigin: 2, selector: 'img.late' });
    recorder.recordLcp({ timeOrigin: 1, selector: 'main > img.hero', url: `${APP}/hero.png` });
    session.fire('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        exception: {
          description: "TypeError: Cannot read properties of undefined (reading 'track')\n    at x",
        },
        stackTrace: { callFrames: [{ url: SCRIPT_URL, lineNumber: 2, columnNumber: 0 }] },
      },
    });

    const result = await recorder.result();
    expect(result.lcp).toEqual({ selector: 'main > img.hero', url: `${APP}/hero.png` });
    expect(result.loaded).toEqual([
      'examples/shop/src/components/CartLink.tsx',
      'src/components/Header.tsx',
    ]);
    const home = result.steps.find((s) => s.step === 'home');
    const outside = result.steps.find((s) => s.step === '');
    expect(home?.step).toBe('home');
    expect(home?.screenshot).toBe('/out/home.png');
    expect(home?.requests).toEqual([
      {
        key: 'GET /api/cart?x',
        frames: [
          { file: 'examples/shop/src/components/CartLink.tsx', line: 41, column: 1, fn: 'f' },
          { file: 'src/components/Header.tsx', line: 9, column: 1 },
        ],
      },
      { key: 'GET cdn.chat.example/l.js', host: 'cdn.chat.example', frames: [] },
    ]);
    expect(home?.errors).toEqual([
      {
        kind: 'console',
        message: 'Could not update: SyntaxError: Unexpected end of JSON input',
        stacks: [
          [{ file: 'src/components/Header.tsx', line: 9, column: 1, fn: 'remember' }],
          [{ file: 'examples/shop/src/components/CartLink.tsx', line: 41, column: 1 }],
        ],
      },
    ]);
    expect(home?.ran).toEqual({
      'examples/shop/src/components/CartLink.tsx': [[41, 41]],
      'src/components/Header.tsx': [[9, 9]],
    });
    expect(outside?.step).toBe('');
    expect(outside?.errors[0]).toMatchObject({
      kind: 'exception',
      message: "TypeError: Cannot read properties of undefined (reading 'track')",
    });
  });

  it('parses V8 text stacks into 0-based frames', () => {
    expect(
      parseStackText(
        `Error: x\n    at a (${SCRIPT_URL}:3:7)\n    at ${SCRIPT_URL}:1:1\n    at new B (<anonymous>)`,
      ),
    ).toEqual([
      { url: SCRIPT_URL, line: 2, column: 6, fn: 'a' },
      { url: SCRIPT_URL, line: 0, column: 0, fn: '' },
    ]);
  });
});
