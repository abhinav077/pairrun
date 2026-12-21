import { describe, expect, it } from 'vitest';

import { diffSnapshots, maxObjectId } from './heap-snapshot.js';
import {
  FunctionLocator,
  summarizeCpuProfiles,
  summarizeHeapSampling,
  type V8CpuProfile,
} from './profiles.js';
import { SourceMaps } from './source-maps.js';

// A server script read from the checkout, no source map: its own path and lines.
const ROOT = 'file:///work/pr/';
const SERVER_URL = `${ROOT}src/catalog.js`;
const SERVER = [
  "'use strict';", // 1
  'function list(rows) {', // 2
  '  return rows.map(function score(r) {', // 3
  '    return r * 2;', // 4
  '  });', // 5
  '}', // 6
  'function sortAll(rows) {', // 7
  '  return list(rows).sort();', // 8
  '}', // 9
].join('\n');
const DEP_URL = `${ROOT}node_modules/lodash/index.js`;

function at(text: string, needle: string): number {
  const offset = text.indexOf(needle);
  if (offset < 0) throw new Error(`no ${needle}`);
  return offset;
}

/** 0-based line and column of an offset. */
function position(text: string, offset: number): { lineNumber: number; columnNumber: number } {
  const before = text.slice(0, offset).split('\n');
  return { lineNumber: before.length - 1, columnNumber: (before.at(-1) ?? '').length };
}

function serverLocator(): FunctionLocator {
  const files: Record<string, string> = { [SERVER_URL]: SERVER, [DEP_URL]: 'module.exports=1' };
  const maps = new SourceMaps((url) => Promise.resolve(files[url]), { root: ROOT });
  const locator = new FunctionLocator(maps, {
    isOwnScript: (url) => url.startsWith(ROOT),
    ownPath: (url) =>
      url.startsWith(ROOT) && !url.includes('/node_modules/') ? url.slice(ROOT.length) : undefined,
  });
  const end = (needle: string, close: string): number =>
    SERVER.indexOf(close, at(SERVER, needle)) + close.length;
  locator.addRanges(SERVER_URL, [
    [0, SERVER.length], // the module's top level
    [at(SERVER, 'function list'), end('function list', '\n}')],
    [at(SERVER, 'function score'), end('function score', '}')],
    [at(SERVER, 'function sortAll'), end('function sortAll', '\n}')],
  ]);
  return locator;
}

/** A call frame at a function's parameters, as V8's profiles name it. */
function frame(fn: string): { functionName: string; url: string } & ReturnType<typeof position> {
  const offset = at(SERVER, `function ${fn}(`) + `function ${fn}`.length;
  return { functionName: fn, url: SERVER_URL, ...position(SERVER, offset) };
}

describe('FunctionLocator', () => {
  it("finds the app's own function, its first line and the lines it holds", async () => {
    const locator = serverLocator();
    expect(await locator.locate(frame('list'))).toEqual({
      kind: 'own',
      file: 'src/catalog.js',
      line: 2,
      fn: 'list',
      lines: [2, 6],
    });
    // The innermost range: the callback, not the function around it.
    expect(await locator.locate(frame('score'))).toMatchObject({ line: 3, lines: [3, 5] });
  });

  it("leaves out scripts that aren't the app's, names a dependency's package", async () => {
    const locator = serverLocator();
    expect(
      await locator.locate({ url: 'node:internal/x', lineNumber: 0, columnNumber: 0 }),
    ).toBeUndefined();
    expect(await locator.locate({ url: SERVER_URL, lineNumber: -1 })).toBeUndefined();
    expect(await locator.locate({ url: DEP_URL, lineNumber: 0, columnNumber: 0 })).toEqual({
      kind: 'package',
      pkg: 'lodash',
    });
  });

  it('maps a built script through its source map, and names a dependency by its package', async () => {
    // Line 1 of the bundle is the app's src/cart.ts line 12, line 2 is react's code.
    const map = JSON.stringify({
      version: 3,
      sources: ['webpack://_N_E/./src/cart.ts', 'webpack://_N_E/./node_modules/react/index.js'],
      names: [],
      mappings: 'AAWA;ACAA',
    });
    const url = 'http://localhost:3001/app.js';
    const script = `function total(){}\nfunction react(){}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}`;
    const maps = new SourceMaps((u) => Promise.resolve(u === url ? script : undefined));
    const locator = new FunctionLocator(maps, {
      isOwnScript: (u) => u.startsWith('http://localhost:3001'),
    });
    locator.addRanges(url, [[0, 18]]);
    expect(
      await locator.locate({ functionName: 'total', url, lineNumber: 0, columnNumber: 14 }),
      // The range holds the whole file as this script maps it (a module's wrapper): no lines.
    ).toEqual({ kind: 'own', file: 'src/cart.ts', line: 12, fn: 'total' });
    expect(
      await locator.locate({ functionName: 'react', url, lineNumber: 1, columnNumber: 3 }),
    ).toEqual({ kind: 'package', pkg: 'react' });
  });
});

describe('names from the source (§13 F3, F4)', () => {
  // A minified bundle: `r` is the app's sortByRecency (line 3), `function(){}` its onResize (line 7).
  const source = [
    "'use client';", // 1
    '', // 2
    'function sortByRecency(ids: number[]): number[] {', // 3
    '  return ids;', // 4
    '}', // 5
    'export function Gallery() {', // 6
    '  const onResize = () => {', // 7
    '  };', // 8
    '  useEffect(() => {', // 9
    '  });', // 10
    '}', // 11
  ].join('\n');
  const url = 'http://localhost:3001/chunk.js';
  const script = (content: boolean): string => {
    const map = JSON.stringify({
      version: 3,
      sources: ['webpack://_N_E/./src/Gallery.tsx'],
      ...(content ? { sourcesContent: [source] } : {}),
      names: [],
      // Line 1: column 0 → line 3; column 14 → line 7; column 28 → line 9.
      mappings: 'AAEA,cAIA,cAEA',
    });
    return `function r(e){}function(){}(()=>{})\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}`;
  };
  const locate = async (content: boolean, column: number, name: string) => {
    const maps = new SourceMaps((u) => Promise.resolve(u === url ? script(content) : undefined));
    const locator = new FunctionLocator(maps, { isOwnScript: (u) => u.startsWith(url) });
    return locator.locate({ functionName: name, url, lineNumber: 0, columnNumber: column });
  };

  it("reads a built function's name from the line it starts on", async () => {
    expect(await locate(true, 0, 'r')).toMatchObject({ line: 3, fn: 'sortByRecency' });
    expect(await locate(true, 14, '')).toMatchObject({ line: 7, fn: 'onResize' });
    // An anonymous callback stays anonymous; a built name the source doesn't have is dropped.
    expect(await locate(true, 28, 'r')).toMatchObject({ line: 9, fn: '' });
  });

  it("keeps V8's name when the map has no source text", async () => {
    expect(await locate(false, 0, 'r')).toMatchObject({ line: 3, fn: 'r' });
  });
});

describe('summarizeCpuProfiles (F3)', () => {
  // root → sortAll → list → score (hot), list → lodash; (idle) beside them.
  const profile: V8CpuProfile = {
    startTime: 0,
    endTime: 10_000, // 10 ms
    nodes: [
      { id: 1, callFrame: { functionName: '(root)' }, children: [2, 6] },
      { id: 2, callFrame: frame('sortAll'), children: [3] },
      { id: 3, callFrame: frame('list'), children: [4, 5] },
      { id: 4, callFrame: frame('score'), children: [7] },
      { id: 5, callFrame: { functionName: 'map', url: DEP_URL, lineNumber: 0, columnNumber: 0 } },
      { id: 6, callFrame: { functionName: '(idle)' } },
      // score calls itself: its total time counts each sample once.
      { id: 7, callFrame: frame('score') },
    ],
    // 10 samples of 1 ms: score ×4 (2 recursive), list ×1, lodash ×2, sortAll ×1, idle ×2.
    samples: [4, 4, 7, 7, 3, 5, 5, 2, 6, 6],
  };

  it('gives self and total time per function, recursion counted once', async () => {
    const summary = await summarizeCpuProfiles([profile], serverLocator());
    expect(summary.durationMs).toBe(10);
    expect(summary.samples).toBe(10);
    expect(summary.busyMs).toBe(8);
    const byName = new Map(summary.functions.map((f) => [f.fn, f]));
    expect(byName.get('score')).toMatchObject({ selfMs: 4, totalMs: 4, lines: [3, 5] });
    // The dependency's samples are list's total time, not its self time.
    expect(byName.get('list')).toMatchObject({ selfMs: 1, totalMs: 7 });
    expect(byName.get('sortAll')).toMatchObject({ selfMs: 1, totalMs: 8 });
    // The dependency's own samples are its package's too (F10).
    expect(summary.packages).toEqual({ lodash: 2 });
    expect(summary.functions[0]?.fn).toBe('score');
  });

  it("keeps each function's callers from its heaviest stack, nearest first, with their lines", async () => {
    const summary = await summarizeCpuProfiles([profile], serverLocator());
    const score = summary.functions.find((f) => f.fn === 'score');
    expect(score?.callers.map((c) => [c.fn, c.lines])).toEqual([
      ['list', [2, 6]],
      ['sortAll', [7, 9]],
    ]);
  });

  it("adds up several profiles, and uses V8's hit counts without a samples list", async () => {
    const counted: V8CpuProfile = {
      startTime: 0,
      endTime: 4000,
      nodes: [
        { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
        { id: 2, callFrame: frame('list'), hitCount: 2, children: [3] },
        {
          id: 3,
          callFrame: { functionName: 'map', url: DEP_URL, lineNumber: 0, columnNumber: 0 },
          hitCount: 2,
        },
      ],
    };
    const summary = await summarizeCpuProfiles([profile, counted], serverLocator());
    expect(summary.durationMs).toBe(14);
    expect(summary.functions.find((f) => f.fn === 'list')).toMatchObject({
      selfMs: 3,
      totalMs: 11,
    });
  });

  it('names npm packages that use the CPU with no app code above them', async () => {
    const lonely: V8CpuProfile = {
      startTime: 0,
      endTime: 2000,
      nodes: [
        { id: 1, callFrame: { functionName: '(root)' }, children: [2] },
        {
          id: 2,
          callFrame: {
            functionName: 'x',
            url: 'http://localhost:3001/v.js',
            lineNumber: 1,
            columnNumber: 3,
          },
        },
      ],
      samples: [2, 2],
    };
    const map = JSON.stringify({
      version: 3,
      sources: ['webpack://_N_E/./node_modules/chart.js/dist/chart.js'],
      names: [],
      mappings: ';AAAA',
    });
    const script = `x\ny()\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(map).toString('base64')}`;
    const maps = new SourceMaps((u) => Promise.resolve(u.endsWith('v.js') ? script : undefined));
    const locator = new FunctionLocator(maps, { isOwnScript: () => true });
    const summary = await summarizeCpuProfiles([lonely], locator);
    expect(summary.packages).toEqual({ 'chart.js': 2 });
    expect(summary.functions).toEqual([]);
  });
});

describe('summarizeHeapSampling (F4)', () => {
  it('groups the bytes still alive by the innermost app function, with its stack', async () => {
    const summary = await summarizeHeapSampling(
      {
        head: {
          callFrame: { functionName: '(root)' },
          selfSize: 0,
          children: [
            {
              callFrame: frame('sortAll'),
              selfSize: 100,
              children: [
                {
                  callFrame: frame('list'),
                  selfSize: 0,
                  children: [
                    { callFrame: frame('score'), selfSize: 4000 },
                    {
                      callFrame: {
                        functionName: 'map',
                        url: DEP_URL,
                        lineNumber: 0,
                        columnNumber: 0,
                      },
                      selfSize: 500,
                    },
                  ],
                },
              ],
            },
            { callFrame: { functionName: 'compile', url: '' }, selfSize: 300 },
          ],
        },
      },
      serverLocator(),
    );
    expect(summary.bytes).toBe(4900);
    expect(summary.otherBytes).toBe(300);
    expect(summary.sites.map((s) => [s.fn, s.bytes, s.stack.map((f) => f.fn)])).toEqual([
      ['score', 4000, ['score', 'list', 'sortAll']],
      // A dependency's allocation called by the app is the app's (list), as with stacks (F2).
      ['list', 500, ['list', 'sortAll']],
      ['sortAll', 100, ['sortAll']],
    ]);
  });
});

/** A tiny V8 heap snapshot. Nodes: [type, name, id, self_size, edge_count]. */
function snapshot(
  nodes: readonly (readonly [string, string, number, number, number])[],
  edges: readonly (readonly [string, string | number, number])[],
  locations: readonly (readonly [number, number, number])[] = [],
): string {
  const nodeTypes = [
    'hidden',
    'array',
    'string',
    'object',
    'code',
    'closure',
    'regexp',
    'number',
    'native',
    'synthetic',
    'concatenated string',
    'sliced string',
    'symbol',
    'bigint',
    'object shape',
  ];
  const edgeTypes = ['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak'];
  const strings: string[] = [];
  const str = (s: string): number => {
    const i = strings.indexOf(s);
    if (i >= 0) return i;
    strings.push(s);
    return strings.length - 1;
  };
  const flatNodes = nodes.flatMap(([type, name, id, size, count]) => [
    nodeTypes.indexOf(type),
    str(name),
    id,
    size,
    count,
  ]);
  const flatEdges = edges.flatMap(([type, name, to]) => [
    edgeTypes.indexOf(type),
    typeof name === 'number' ? name : str(name),
    to * 5,
  ]);
  return JSON.stringify({
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
        node_types: [nodeTypes],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [edgeTypes],
        location_fields: ['object_index', 'script_id', 'script_object_index', 'line', 'column'],
      },
    },
    nodes: flatNodes,
    edges: flatEdges,
    strings,
    locations: locations.flatMap(([node, line, column]) => [node * 5, 7, 0, line, column]),
  });
}

describe('heap snapshots (D4.2)', () => {
  // 0 root → 1 (GC roots) → 2 Window → 3..5 blink's listener objects → 6 closure onResize
  // → 7 context → 8 tiles Array (new) → 9, 10 Object (new), 11 elements (new, hidden part of 8).
  // 12 Object (new) only held weakly: unreachable, so not kept.
  const nodes = [
    ['synthetic', '', 1, 0, 1],
    ['synthetic', '(GC roots)', 3, 0, 1],
    ['native', 'Window / http://localhost:3001', 5, 100, 2],
    ['native', 'blink::EventTargetData', 7, 10, 1],
    ['native', 'RegisteredEventListener', 9, 10, 1],
    ['native', 'V8EventListener', 11, 10, 1],
    ['closure', 'onResize', 13, 32, 1],
    ['object', 'system / Context', 15, 40, 1],
    ['object', 'Array', 101, 16, 3],
    ['object', 'Object', 103, 24, 0],
    ['object', 'Object', 105, 24, 0],
    ['array', '', 107, 1000, 0],
    ['object', 'Object', 109, 24, 0],
  ] as const;
  const edges = [
    ['element', 1, 1],
    ['element', 1, 2],
    ['internal', 24, 3],
    ['element', 1, 12],
    ['internal', 1, 4],
    ['internal', 1, 5],
    ['internal', 1, 6],
    ['context', 'context', 7],
    ['property', 'tiles', 8],
    ['element', 0, 9],
    ['element', 1, 10],
    ['internal', 'elements', 11],
  ] as const;
  // Window gets a weak edge to node 12 (it has 2 edges: [2]=internal→3, and the weak one).
  const weakEdges = edges.map((e, i) => (i === 3 ? (['weak', 'cache', 12] as const) : e));
  const text = snapshot(nodes, weakEdges, [[6, 35, 20]]);

  it('reads the highest object id', () => {
    expect(maxObjectId(text)).toBe(109);
    expect(() => maxObjectId('{}')).toThrow('not a V8 heap snapshot');
  });

  it('groups the objects made after the first snapshot, hidden parts with their holder', () => {
    const diff = diffSnapshots(100, text);
    // 101, 103, 105, 107 are reachable; 109 only weakly.
    expect(diff.count).toBe(4);
    expect(diff.bytes).toBe(16 + 24 + 24 + 1000);
    expect(diff.groups.map((g) => [g.name, g.count, g.bytes])).toEqual([
      ['Array', 1, 1016],
      ['Object', 2, 48],
    ]);
  });

  it("shows the shortest strong path, with Chrome's own objects folded and the closure placed", () => {
    const diff = diffSnapshots(100, text);
    expect(diff.groups[1]?.path).toEqual([
      { name: 'Window', kind: 'native' },
      { name: '(event listener)', kind: 'native' },
      { name: 'onResize', kind: 'closure', at: { scriptId: '7', line: 35, column: 20 } },
      { via: 'context', name: '(closure scope)', kind: 'internal' },
      { via: 'tiles', name: 'Array', kind: 'object' },
      { via: '[0]', name: 'Object', kind: 'object' },
    ]);
  });

  it("gives a group the path most of its objects share, not its first object's", () => {
    const diff = diffSnapshots(
      100,
      snapshot(
        [
          ['synthetic', '', 1, 0, 2],
          ['object', 'Holder', 3, 8, 1],
          ['object', 'Cache', 5, 8, 3],
          ['object', 'Object', 201, 8, 0],
          ['object', 'Object', 203, 8, 0],
          ['object', 'Object', 205, 8, 0],
          ['object', 'Object', 207, 8, 0],
        ],
        [
          ['property', 'a', 1],
          ['property', 'b', 2],
          ['property', 'first', 3],
          ['element', 0, 4],
          ['element', 1, 5],
          ['element', 2, 6],
        ],
      ),
    );
    expect(diff.groups[0]?.path?.map((step) => step.name)).toEqual(['Cache', 'Object']);
  });

  it('shortens a long path to its first step and the steps nearest the object', () => {
    const chain = [['synthetic', '', 1, 0, 1]] as [string, string, number, number, number][];
    const links: [string, string, number][] = [];
    for (let i = 1; i <= 12; i++) {
      chain.push([
        'object',
        i === 12 ? 'Leaf' : `Node${String(i)}`,
        i === 12 ? 500 : i * 2 + 1,
        8,
        i === 12 ? 0 : 1,
      ]);
      links.push(['property', `p${String(i)}`, i]);
    }
    const diff = diffSnapshots(100, snapshot(chain, links));
    const path = diff.groups[0]?.path ?? [];
    expect(path).toHaveLength(8);
    expect(path[0]).toMatchObject({ name: 'Node1' });
    expect(path[1]).toEqual({ name: '…', kind: 'gap' });
    expect(path.at(-1)).toMatchObject({ via: 'p12', name: 'Leaf' });
  });
});
