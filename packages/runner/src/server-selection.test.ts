/** Tests for server coverage in flow selection (spec B6h). */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildCoverage,
  mergeCoverage,
  parseCoverage,
  type CoverageFile,
  type ServerSection,
} from './coverage.js';
import { git } from './git.js';
import { changedHunks } from './selection-git.js';
import { selectFlows, type Change } from './selection.js';
import { judgeServerChange, onlyDeclarations, parseHunks, type Hunk } from './server-selection.js';

const MONEY = 'src/lib/money.ts';
const PAGE = 'src/app/page.tsx';

/** money.ts: formatPrice (4–6) ran in browse and cart; page.tsx's HomePage (7–34) in browse, its inner map (20–24) too. */
const SERVER: ServerSection = {
  loaded: [MONEY, PAGE, 'src/lib/unused.ts', 'src/components/Shared.tsx'],
  build: { 'src/app/about/page.tsx': [[3, 9]], [PAGE]: [[40, 44]] },
  flows: {
    browse: {
      [MONEY]: [[4, 6]],
      [PAGE]: [
        [7, 34],
        [20, 24],
      ],
      'src/components/Shared.tsx': [[2, 8]],
    },
    cart: { [MONEY]: [[4, 6]], [PAGE]: [[40, 50]] },
    login: {},
  },
};

const hunk = (oldStart: number, oldCount: number, added: string[] = []): Hunk => ({
  oldStart,
  oldCount,
  added,
});

describe('judgeServerChange (spec B6h)', () => {
  it('reaches the flows whose ranges hold every changed line', () => {
    expect(judgeServerChange(MONEY, [hunk(5, 1, ['x'])], SERVER)).toEqual({
      kind: 'reached',
      flows: new Set(['browse', 'cart']),
    });
    expect(judgeServerChange(PAGE, [hunk(27, 1)], SERVER)).toEqual({
      kind: 'reached',
      flows: new Set(['browse']),
    });
    // Inside the inner callback: every range holding it counts, so browse via both.
    expect(judgeServerChange(PAGE, [hunk(21, 2)], SERVER)).toEqual({
      kind: 'reached',
      flows: new Set(['browse']),
    });
  });

  it('calls a line no range holds module level, and the first such line is named', () => {
    expect(judgeServerChange(MONEY, [hunk(5, 1), hunk(1, 2)], SERVER)).toEqual({
      kind: 'unknown',
      why: 'server-module-level',
      line: 1,
    });
    expect(judgeServerChange('src/lib/unused.ts', [hunk(3, 1)], SERVER)).toMatchObject({
      why: 'server-module-level',
      line: 3,
    });
  });

  it('lets the innermost range decide: a build range makes it unknown', () => {
    // 40–44 ran in the build and is inside cart's 40–50.
    expect(judgeServerChange(PAGE, [hunk(42, 1)], SERVER)).toEqual({
      kind: 'unknown',
      why: 'server-build',
      line: 42,
    });
    // 46 is only in cart's range.
    expect(judgeServerChange(PAGE, [hunk(46, 1)], SERVER)).toEqual({
      kind: 'reached',
      flows: new Set(['cart']),
    });
    expect(judgeServerChange('src/app/about/page.tsx', [hunk(5, 1)], SERVER)).toMatchObject({
      why: 'server-build',
    });
  });

  it('judges a pure insertion by the lines around it, unless it only declares things outside any function', () => {
    // After line 5, inside formatPrice.
    expect(judgeServerChange(MONEY, [hunk(5, 0, ['  log();'])], SERVER)).toMatchObject({
      kind: 'reached',
    });
    // After line 6 (formatPrice's last line), before line 7 that no range holds.
    expect(judgeServerChange(MONEY, [hunk(6, 0, ['log();'])], SERVER)).toMatchObject({
      why: 'server-module-level',
      line: 7,
    });
    const helper = ['', 'export function cents(n: number): number {', '  return n * 100;', '}'];
    expect(judgeServerChange(MONEY, [hunk(6, 0, helper)], SERVER)).toEqual({
      kind: 'reached',
      flows: new Set(),
    });
    // A declaration inserted inside a function body runs (a nested function is still code there).
    expect(judgeServerChange(MONEY, [hunk(4, 0, ['function inner() {}'])], SERVER)).toMatchObject({
      kind: 'reached',
      flows: new Set(['browse', 'cart']),
    });
    // At the top of the file.
    expect(judgeServerChange(MONEY, [hunk(0, 0, ['import x from "y";'])], SERVER)).toMatchObject({
      why: 'server-module-level',
      line: 1,
    });
  });
});

describe('onlyDeclarations', () => {
  it.each([
    [['function a() {', '  return { b: 1 };', '}'], true],
    [['export async function a(x: string) { return `${"x"}`; }'], false], // template expression: not sure
    [['export default class A {', '  m() { return "}"; }', '}'], true],
    [['class A {', '  static x = run();', '}'], false],
    [['@decorate', 'class A {}'], false],
    [['interface P { a: string }', '// a comment', 'type Q = P | {', '  b: number', '}'], true],
    [['type R = Record<string, (x: number) => void>;', '/* note */'], true],
    [['export type S =', "  | 'a'", "  | 'b'", 'export function f() {}'], true],
    [['const a = 1;'], false],
    [['function a() {'], false],
    [['// only a comment'], false],
    [['function a() {}', 'run();'], false],
  ])('%j → %s', (lines, expected) => {
    expect(onlyDeclarations(lines)).toBe(expected);
  });
});

describe('parseHunks', () => {
  it('reads old lines and added text, a missing count meaning 1', () => {
    const diff = [
      'diff --git a/x b/x',
      '--- a/x',
      '+++ b/x',
      '@@ -3 +3 @@ function f() {',
      '-  old',
      '+  new',
      '@@ -10,0 +11,2 @@',
      '+function g() {}',
      '+',
    ].join('\n');
    expect(parseHunks(diff)).toEqual([
      { oldStart: 3, oldCount: 1, added: ['  new'] },
      { oldStart: 10, oldCount: 0, added: ['function g() {}', ''] },
    ]);
  });
});

function coverage(server?: ServerSection): CoverageFile {
  return {
    schema: 2,
    commit: 'c0ffee0',
    created: '2026-12-17T10:00:00.000Z',
    allFlows: ['browse', 'cart', 'login'],
    shipped: ['src/components/Shared.tsx', 'src/components/Login.tsx'],
    flows: {
      browse: ['src/components/Shared.tsx'],
      cart: [],
      login: ['src/components/Login.tsx'],
    },
    ...(server === undefined ? {} : { server }),
  };
}

describe('selectFlows with server coverage (spec B6h)', () => {
  const modified = (path: string): Change => ({ status: 'modified', path });
  const run = (
    changes: Change[],
    hunks: Record<string, Hunk[]>,
    server: ServerSection | undefined = SERVER,
    clients: string[] = [],
  ) =>
    selectFlows({
      changes,
      ignore: [],
      coverage: coverage(server),
      flowFiles: [],
      source: {
        importersOf: () => Promise.resolve(['src/app/server-only.ts']),
        isClientBoundary: (path) => Promise.resolve(clients.includes(path)),
      },
      hunks: (path) =>
        hunks[path] === undefined
          ? Promise.reject(new Error('no diff'))
          : Promise.resolve(hunks[path]),
    });

  it('runs only the flows a server change reaches', async () => {
    expect(await run([modified(PAGE)], { [PAGE]: [hunk(27, 1)] })).toEqual({
      reason: 'selected',
      coverageFrom: 'c0ffee0',
      reached: ['browse'],
      notReached: ['cart', 'login'],
    });
  });

  it('runs every flow, naming the line, when a line ran in no flow or in the build', async () => {
    expect(await run([modified(MONEY)], { [MONEY]: [hunk(2, 1)] })).toEqual({
      reason: 'all-unknown',
      coverageFrom: 'c0ffee0',
      unknown: { path: MONEY, why: 'server-module-level', line: 2 },
      unknownCount: 1,
    });
    expect(await run([modified(PAGE)], { [PAGE]: [hunk(41, 1)] })).toMatchObject({
      unknown: { path: PAGE, why: 'server-build', line: 41 },
    });
  });

  it('adds the browser side of a file both sides load, without the importer walk', async () => {
    const shared = 'src/components/Shared.tsx';
    expect(await run([modified(shared)], { [shared]: [hunk(3, 1)] })).toMatchObject({
      reason: 'selected',
      reached: ['browse'],
    });
  });

  it("judges a 'use client' file by the browser coverage, as before, even at module level", async () => {
    // Line 10 is outside every server range (an import, say): for server code that runs every
    // flow, but a client file the server renders only on the pages that load it (zoo
    // plant-layout-shift ran every flow before this).
    const shared = 'src/components/Shared.tsx';
    const change = { [shared]: [hunk(10, 1)] };
    expect(await run([modified(shared)], change, SERVER, [shared])).toEqual({
      reason: 'selected',
      coverageFrom: 'c0ffee0',
      reached: ['browse'],
      notReached: ['cart', 'login'],
    });
    // Imported by server code: its server lines count.
    expect(await run([modified(shared)], change)).toMatchObject({
      unknown: { path: shared, why: 'server-module-level', line: 10 },
    });
  });

  it('runs a flow without server coverage whenever a server file changed', async () => {
    const partial: ServerSection = { ...SERVER, flows: { browse: SERVER.flows['browse'] ?? {} } };
    expect(await run([modified(PAGE)], { [PAGE]: [hunk(27, 1)] }, partial)).toMatchObject({
      reached: ['browse', 'cart', 'login'],
    });
  });

  it("falls back to B6c without a server section, for new files, and when the diff can't be read", async () => {
    expect(
      await selectFlows({
        changes: [modified(PAGE)],
        ignore: [],
        coverage: coverage(),
        flowFiles: [],
        source: {
          importersOf: () => Promise.resolve([]),
          isClientBoundary: () => Promise.resolve(false),
        },
      }),
    ).toMatchObject({ unknown: { path: PAGE, why: 'not-in-coverage' } });
    expect(await run([{ status: 'added', path: 'src/lib/new.ts' }], {})).toMatchObject({
      unknown: { path: 'src/lib/new.ts', why: 'not-in-coverage' },
    });
    expect(await run([modified(PAGE)], {})).toMatchObject({
      unknown: { path: PAGE, why: 'not-in-coverage' },
    });
  });
});

describe("the coverage file's server section (spec B6h)", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-server-coverage-file-'));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('resolves source paths to tracked files and merges their ranges', () => {
    const file = buildCoverage({
      commit: 'abc1234',
      now: new Date('2026-12-17T00:00:00Z'),
      appDir: 'app',
      tracked: ['app/src/a.ts', 'app/src/b.ts'],
      allFlows: ['one'],
      shipped: [],
      loaded: new Map([['one', []]]),
      server: {
        loaded: ['src/a.ts', 'src/b.ts', '.next/server/chunk.js'],
        build: { 'src/b.ts': [[1, 2]] },
        flows: new Map([
          [
            'one',
            {
              'src/a.ts': [[3, 5]],
              'app/src/a.ts': [
                [1, 9],
                [3, 5],
              ],
              'x.ts': [[1, 1]],
            },
          ],
        ]),
      },
    });
    expect(file.server).toEqual({
      loaded: ['app/src/a.ts', 'app/src/b.ts'],
      build: { 'app/src/b.ts': [[1, 2]] },
      flows: {
        one: {
          'app/src/a.ts': [
            [1, 9],
            [3, 5],
          ],
        },
      },
    });
  });

  it("merges the same commit's sections, keeping the fresh build", () => {
    const earlier = coverage({
      loaded: ['a'],
      build: { a: [[1, 1]] },
      flows: { cart: { a: [[2, 3]] } },
    });
    const fresh = coverage({
      loaded: ['b'],
      build: { b: [[1, 1]] },
      flows: { browse: { b: [[2, 3]] } },
    });
    expect(mergeCoverage(fresh, earlier).server).toEqual({
      loaded: ['a', 'b'],
      build: { b: [[1, 1]] },
      flows: { browse: { b: [[2, 3]] }, cart: { a: [[2, 3]] } },
    });
    expect(mergeCoverage(coverage(), earlier).server).toEqual(earlier.server);
  });

  it('reads schema 1 files without a server section, and drops a broken one', () => {
    const write = (name: string, data: unknown): string => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(data));
      return path;
    };
    const old = parseCoverage(write('one.json', { ...coverage(SERVER), schema: 1 }));
    expect(old?.schema).toBe(1);
    expect(old?.server).toBeUndefined();
    const broken = { ...coverage(SERVER), server: { ...SERVER, build: { a: [[3, 1]] } } };
    const read = parseCoverage(write('broken.json', broken));
    expect(read?.commit).toBe('c0ffee0');
    expect(read?.server).toBeUndefined();
    expect(parseCoverage(write('good.json', coverage(SERVER)))?.server).toEqual(SERVER);
    expect(parseCoverage(write('three.json', { ...coverage(), schema: 3 }))).toBeUndefined();
  });
});

describe('changedHunks against a repository', () => {
  const repo = mkdtempSync(join(tmpdir(), 'pairrun-hunks-'));
  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads one file's changed lines between two commits", async () => {
    const commit = async (text: string): Promise<string> => {
      writeFileSync(join(repo, 'money [1].ts'), text);
      await git(['add', '-A'], repo);
      await git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c'], repo);
      return (await git(['rev-parse', 'HEAD'], repo)).trim();
    };
    await git(['init', '-q'], repo);
    const first = await commit('a\nb\nc\nd\n');
    const second = await commit('a\nB\nc\nd\ne\n');
    expect(await changedHunks(repo, first, second, 'money [1].ts')).toEqual([
      { oldStart: 2, oldCount: 1, added: ['B'] },
      { oldStart: 4, oldCount: 0, added: ['e'] },
    ]);
  });
});
