import { describe, expect, it } from 'vitest';

import { EvidenceRecorder, parseStackText, type CdpSessionLike } from './evidence-recorder.js';
import {
  isDependency,
  packageOf,
  ranLines,
  sourcePath,
  SourceMaps,
  toRanges,
} from './source-maps.js';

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
    expect(sourcePath('src/app/category/%5Bslug%5D/page.tsx')).toBe(
      'src/app/category/[slug]/page.tsx',
    );
    expect(sourcePath('turbopack:///%5Bproject%5D/src/a.ts')).toBe('src/a.ts');
    expect(sourcePath('src/a%2Fb.ts')).toBe('src/a%2Fb.ts');
    expect(sourcePath('src/100%.ts')).toBe('src/100%.ts');
    expect(sourcePath('turbopack:///[project]/src/app/login/data:750774 <text/javascript>')).toBe(
      '',
    );
    expect(isDependency('examples/shop/node_modules/react/index.js')).toBe(true);
    expect(isDependency('webpack/runtime/x')).toBe(true);
    expect(isDependency('src/a.ts')).toBe(false);
    expect(packageOf('examples/shop/node_modules/react/index.js')).toBe('react');
    expect(packageOf('node_modules/.pnpm/x@1/node_modules/@scope/pkg/a.js')).toBe('@scope/pkg');
    // What a package's own nested source maps leave behind is a folder, not a package.
    expect(packageOf('node_modules/src/node-postgres/session.ts')).toBeUndefined();
    expect(packageOf('src/a.ts')).toBeUndefined();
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
  /** What each `Profiler.stop` returns, in turn. */
  profiles: unknown[] = [];

  send(method: string): Promise<unknown> {
    this.sent.push(method);
    if (method === 'Profiler.stop') return Promise.resolve({ profile: this.profiles.shift() });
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
  it('records a CPU profile per step when asked, and sums it up by function (F3)', async () => {
    const recorder = new EvidenceRecorder(APP, maps(), { profile: true });
    const session = new FakeSession();
    await recorder.attach(session);
    expect(session.sent).toEqual(
      expect.arrayContaining(['Profiler.setSamplingInterval', 'Profiler.start']),
    );
    // The function on line 1 (CartLink.tsx:41) holds the first line of the script.
    const end = SCRIPT.indexOf('\n');
    session.coverage = {
      result: [
        {
          url: SCRIPT_URL,
          functions: [{ ranges: [{ startOffset: 0, endOffset: end, count: 1 }] }],
        },
      ],
    };
    const node = (id: number, fn: string, line: number, hits: number, children: number[] = []) => ({
      id,
      callFrame: { functionName: fn, url: SCRIPT_URL, lineNumber: line, columnNumber: 0 },
      hitCount: hits,
      children,
    });
    session.profiles = [
      {
        startTime: 0,
        endTime: 4000,
        nodes: [node(1, '(root)', -1, 0, [2]), node(2, 'count', 0, 4)],
      },
      {
        startTime: 0,
        endTime: 2000,
        nodes: [node(1, '(root)', -1, 0, [2]), node(2, 'count', 0, 2)],
      },
    ];
    recorder.startStep('one');
    await recorder.takeCoverage();
    recorder.startStep('two');
    await recorder.takeCoverage();
    const result = await recorder.result();
    expect(result.cpu?.durationMs).toBe(6);
    expect(result.cpu?.functions).toEqual([
      {
        file: 'examples/shop/src/components/CartLink.tsx',
        line: 41,
        fn: 'count',
        selfMs: 6,
        totalMs: 6,
        callers: [],
      },
    ]);
    // Without `profile`, nothing of the kind.
    const plain = new EvidenceRecorder(APP, maps());
    const other = new FakeSession();
    await plain.attach(other);
    await plain.takeCoverage();
    expect(other.sent).not.toContain('Profiler.start');
    expect((await plain.result()).cpu).toBeUndefined();
  });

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
    recorder.startStep('open');
    recorder.recordLcp({ timeOrigin: 1, selector: 'main > img.hero', url: `${APP}/hero.png` });
    recorder.endStep();
    // A script's scroll in a later step brings in something larger: not the page's LCP.
    recorder.startStep('scroll');
    recorder.recordLcp({ timeOrigin: 1, selector: 'img.far-below' });
    recorder.endStep();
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

  it('records the npm packages on stacks and those that ran in a step (F10)', async () => {
    const recorder = new EvidenceRecorder(APP, maps());
    const session = new FakeSession();
    await recorder.attach(session);
    recorder.startStep('home');
    // Sent by React's code (line 2), called from the app's CartLink (line 1).
    session.fire('Network.requestWillBeSent', {
      request: { url: `${APP}/api/cart`, method: 'GET' },
      initiator: {
        type: 'script',
        stack: {
          callFrames: [
            { url: SCRIPT_URL, lineNumber: 1, columnNumber: 0, functionName: 'r' },
            { url: SCRIPT_URL, lineNumber: 0, columnNumber: 0, functionName: 'f' },
          ],
        },
      },
    });
    // Sent by the app, through React further down.
    session.fire('Network.requestWillBeSent', {
      request: { url: `${APP}/api/user`, method: 'GET' },
      initiator: {
        type: 'script',
        stack: {
          callFrames: [
            { url: SCRIPT_URL, lineNumber: 0, columnNumber: 0, functionName: 'f' },
            { url: SCRIPT_URL, lineNumber: 1, columnNumber: 0, functionName: 'r' },
          ],
        },
      },
    });
    session.fire('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: 'Error: inside react' },
        stackTrace: { callFrames: [{ url: SCRIPT_URL, lineNumber: 1, columnNumber: 0 }] },
      },
    });
    session.coverage = {
      result: [
        {
          url: SCRIPT_URL,
          functions: [{ ranges: [{ startOffset: 0, endOffset: SCRIPT.length, count: 1 }] }],
        },
      ],
    };
    await recorder.takeCoverage();
    recorder.endStep();
    const home = (await recorder.result()).steps.find((s) => s.step === 'home');
    expect(home?.requests).toEqual([
      {
        key: 'GET /api/cart',
        frames: [
          { file: 'examples/shop/src/components/CartLink.tsx', line: 41, column: 1, fn: 'f' },
        ],
        packages: ['react'],
        packageFirst: true,
      },
      {
        key: 'GET /api/user',
        frames: [
          { file: 'examples/shop/src/components/CartLink.tsx', line: 41, column: 1, fn: 'f' },
        ],
        packages: ['react'],
      },
    ]);
    expect(home?.errors[0]).toMatchObject({
      kind: 'exception',
      packages: ['react'],
      packageFirst: true,
    });
    // React's code ran, but it isn't the app's own: it's in packages, not in ran.
    expect(home?.packages).toEqual(['react']);
    expect(Object.keys(home?.ran ?? {})).not.toContain('examples/shop/node_modules/react/index.js');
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
