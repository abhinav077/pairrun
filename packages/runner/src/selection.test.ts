/**
 * Tests for flow selection (spec B6–B6e): the glob patterns, the coverage file, the selection
 * rules with a fake import source, and the git side against a small throwaway repository.
 */

import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  buildCoverage,
  COVERAGE_FILES_KEPT,
  mergeCoverage,
  parseCoverage,
  pickCoverage,
  readCoverages,
  SourceResolver,
  writeCoverage,
  type CoverageFile,
} from './coverage.js';
import { git } from './git.js';
import { globToRegExp, matchesAny } from './glob.js';
import {
  changedFiles,
  gitImportSource,
  importNames,
  importersOf,
  isAncestor,
  resolvesTo,
  startsWithUseClient,
  trackedFiles,
} from './selection-git.js';
import {
  MAX_WALK,
  selectFlows,
  selectionRuns,
  type Change,
  type ImportSource,
  type SelectionInput,
} from './selection.js';

const IGNORE = ['**/*.md', 'docs/**', '**/*.test.*'];

describe('glob', () => {
  it.each([
    ['**/*.md', 'README.md', true],
    ['**/*.md', 'a/b/c.md', true],
    ['**/*.md', 'a/b/c.mdx', false],
    ['docs/**', 'docs/a/b.ts', true],
    ['docs/**', 'src/docs/a.ts', false],
    ['**/*.test.*', 'src/a.test.ts', true],
    ['**/*.test.*', 'src/test.ts', false],
    ['*.md', 'deep/in/a.md', true],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['src/?.ts', 'src/a.ts', true],
    ['**/*.{png,jpg}', 'public/a.jpg', true],
    ['**/*.{png,jpg', 'public/a.jpg', true],
    ['./docs/**', 'docs/x', true],
    ['a+b/(c).ts', 'a+b/(c).ts', true],
  ])('%s against %s: %s', (pattern, path, expected) => {
    expect(globToRegExp(pattern).test(path)).toBe(expected);
  });

  it('matches any of several patterns', () => {
    expect(matchesAny('docs/x.ts', IGNORE)).toBe(true);
    expect(matchesAny('src/x.ts', IGNORE)).toBe(false);
    expect(matchesAny('src/x.ts', [])).toBe(false);
  });
});

describe('SourceResolver', () => {
  const tracked = [
    'examples/shop/src/a.tsx',
    'examples/shop/src/lib/b.ts',
    'src/top.ts',
    'packages/x/src/same.ts',
    'packages/y/src/same.ts',
  ];

  it('finds a path inside the app folder, from the top, or by its unique ending', () => {
    const resolver = new SourceResolver(tracked, 'examples/shop');
    expect(resolver.resolve('src/a.tsx')).toBe('examples/shop/src/a.tsx');
    expect(resolver.resolve('examples/shop/src/lib/b.ts')).toBe('examples/shop/src/lib/b.ts');
    expect(resolver.resolve('./src/top.ts')).toBe('src/top.ts');
    expect(resolver.resolve('lib/b.ts')).toBe('examples/shop/src/lib/b.ts');
  });

  it('leaves out a path that fits several files or none, or leaves the repository', () => {
    const resolver = new SourceResolver(tracked, '');
    expect(resolver.resolve('src/same.ts')).toBeUndefined();
    expect(resolver.resolve('src/missing.ts')).toBeUndefined();
    expect(resolver.resolve('../outside.ts')).toBeUndefined();
    expect(resolver.resolve('')).toBeUndefined();
  });
});

function coverage(overrides: Partial<CoverageFile> = {}): CoverageFile {
  return {
    schema: 1,
    commit: 'c0ffee0',
    created: '2026-12-15T10:00:00.000Z',
    allFlows: ['account', 'browse', 'checkout', 'login'],
    shipped: [
      'src/components/LoginForm.tsx',
      'src/components/CartLink.tsx',
      'src/components/Unused.tsx',
      'src/lib/shared.ts',
      'src/lib/client-only.ts',
      'src/components/Gallery.tsx',
    ],
    flows: {
      account: ['src/components/CartLink.tsx'],
      browse: ['src/components/CartLink.tsx', 'src/components/Gallery.tsx'],
      checkout: ['src/components/CartLink.tsx', 'src/lib/client-only.ts'],
      login: ['src/components/LoginForm.tsx', 'src/components/CartLink.tsx'],
    },
    ...overrides,
  };
}

describe('coverage file', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-coverage-'));
    dirs.push(dir);
    return dir;
  };

  it('resolves shipped and loaded paths, and counts loaded files as shipped', () => {
    const file = buildCoverage({
      commit: 'abc1234',
      now: new Date('2026-12-15T00:00:00Z'),
      appDir: 'app',
      tracked: ['app/src/a.tsx', 'app/src/b.tsx', 'app/src/c.tsx'],
      allFlows: ['two', 'one', 'one'],
      shipped: ['src/a.tsx', 'virtual:thing'],
      loaded: new Map([
        ['two', ['src/b.tsx', 'src/a.tsx', 'src/nowhere.tsx']],
        ['one', ['src/c.tsx']],
      ]),
    });
    expect(file).toEqual({
      schema: 1,
      commit: 'abc1234',
      created: '2026-12-15T00:00:00.000Z',
      allFlows: ['one', 'two'],
      shipped: ['app/src/a.tsx', 'app/src/b.tsx', 'app/src/c.tsx'],
      flows: { one: ['app/src/c.tsx'], two: ['app/src/a.tsx', 'app/src/b.tsx'] },
    });
  });

  it('keeps the flows an earlier file of the same commit recorded', () => {
    const earlier = coverage({ flows: { a: ['x'], b: ['y'] }, shipped: ['x', 'y'] });
    const fresh = coverage({ flows: { a: ['z'] }, shipped: ['z'], allFlows: ['a', 'b'] });
    expect(mergeCoverage(fresh, earlier).flows).toEqual({ a: ['z'], b: ['y'] });
    expect(mergeCoverage(fresh, earlier).shipped).toEqual(['x', 'y', 'z']);
    expect(mergeCoverage(fresh, coverage({ commit: 'aaaaaaa' }))).toBe(fresh);
    expect(mergeCoverage(fresh, undefined)).toBe(fresh);
  });

  it('writes files, reads them back newest first, and keeps only the newest', () => {
    const dir = tempDir();
    for (let i = 0; i < COVERAGE_FILES_KEPT + 2; i++) {
      writeCoverage(
        dir,
        coverage({ commit: `${String(i)}aaaaaa`, created: `2026-12-1${String(i)}T00:00:00Z` }),
      );
    }
    writeFileSync(join(dir, 'coverage-bbbbbbb.json'), '{ not json');
    writeFileSync(join(dir, 'coverage-ccccccc.json'), JSON.stringify({ schema: 2 }));
    writeFileSync(join(dir, 'other.json'), '{}');
    const files = readCoverages(dir);
    expect(files.map((f) => f.commit)).toEqual([
      '6aaaaaa',
      '5aaaaaa',
      '4aaaaaa',
      '3aaaaaa',
      '2aaaaaa',
    ]);
    expect(readdirSync(dir).filter((name) => name.endsWith('.part'))).toEqual([]);
    expect(readCoverages(join(dir, 'missing'))).toEqual([]);
    expect(parseCoverage(join(dir, 'coverage-ccccccc.json'))).toBeUndefined();
  });

  it("picks the merge base's own file, else the newest ancestor", async () => {
    const files = [
      coverage({ commit: 'ccccccc', created: '2026-12-15T03:00:00Z' }),
      coverage({ commit: 'bbbbbbb', created: '2026-12-15T02:00:00Z' }),
      coverage({ commit: 'aaaaaaa', created: '2026-12-15T01:00:00Z' }),
    ];
    const ancestors = new Set(['aaaaaaa', 'bbbbbbb']);
    const isAnc = (commit: string): Promise<boolean> => Promise.resolve(ancestors.has(commit));
    expect((await pickCoverage(files, 'aaaaaaa', isAnc))?.commit).toBe('aaaaaaa');
    expect((await pickCoverage(files, 'ddddddd', isAnc))?.commit).toBe('bbbbbbb');
    expect(await pickCoverage(files, 'ddddddd', () => Promise.resolve(false))).toBeUndefined();
    expect(
      await pickCoverage(files, 'ddddddd', () => Promise.reject(new Error('git broke'))),
    ).toBeUndefined();
  });
});

/** A fake PR: who imports whom, and which files start with 'use client'. */
function fakeSource(
  importers: Record<string, readonly string[]>,
  clients: readonly string[] = [],
): ImportSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    importersOf: (path) => {
      calls.push(path);
      return Promise.resolve(importers[path] ?? []);
    },
    isClientBoundary: (path) => Promise.resolve(clients.includes(path)),
  };
}

function input(
  changes: readonly Change[],
  overrides: Partial<SelectionInput> = {},
): SelectionInput {
  return {
    changes,
    ignore: IGNORE,
    coverage: coverage(),
    flowFiles: ['perf/login.spec.ts', 'perf/login.setup.ts'],
    source: fakeSource({}, ['src/components/LoginForm.tsx', 'src/components/CartLink.tsx']),
    ...overrides,
  };
}

const modified = (path: string): Change => ({ status: 'modified', path });

describe('selectFlows', () => {
  it('runs only the flows that load a changed client file', async () => {
    const selection = await selectFlows(input([modified('src/components/LoginForm.tsx')]));
    expect(selection).toEqual({
      reason: 'selected',
      coverageFrom: 'c0ffee0',
      reached: ['login'],
      notReached: ['account', 'browse', 'checkout'],
    });
    expect(selectionRuns(selection, 'login')).toBe(true);
    expect(selectionRuns(selection, 'browse')).toBe(false);
    expect(selectionRuns(selection, 'brand-new')).toBe(true);
  });

  it('says "ignored" when every change matches ignore, and leaves ignored files out', async () => {
    expect(await selectFlows(input([modified('README.md'), modified('docs/a.ts')]))).toEqual({
      reason: 'ignored',
      files: ['README.md', 'docs/a.ts'],
    });
    // Also without coverage: ignore never needed any.
    expect((await selectFlows(input([modified('a.md')], { coverage: undefined }))).reason).toBe(
      'ignored',
    );
    const mixed = await selectFlows(
      input([modified('README.md'), modified('src/components/LoginForm.tsx')]),
    );
    expect(mixed.reason).toBe('selected');
  });

  it('never counts a flow file as ignored, even one named *.test.ts', async () => {
    const flowFiles = ['perf/login.spec.ts', 'e2e/cart.test.ts'];
    const selection = await selectFlows(input([modified('e2e/cart.test.ts')], { flowFiles }));
    expect(selection.reason).not.toBe('ignored');
    expect(selectionRuns(selection, 'login')).toBe(true);
  });

  it('runs everything without coverage, and when nothing changed', async () => {
    expect(
      await selectFlows(input([modified('src/components/LoginForm.tsx')], { coverage: undefined })),
    ).toEqual({ reason: 'no-coverage' });
    expect(await selectFlows(input([]))).toEqual({ reason: 'off' });
  });

  it.each([
    ['src/app/globals.css'],
    ['src/app/page.tsx'],
    ['package-lock.json'],
    ['pairrun.yml'],
    ['perf/login.spec.ts'],
  ])('runs every flow for %s, which the browser coverage does not know', async (path) => {
    expect(
      await selectFlows(input([modified('src/components/LoginForm.tsx'), modified(path)])),
    ).toEqual({
      reason: 'all-unknown',
      coverageFrom: 'c0ffee0',
      unknown: { path, why: 'not-in-coverage' },
      unknownCount: 1,
    });
  });

  it('runs every flow for an added file, and for both paths of a rename', async () => {
    const added = await selectFlows(
      input([{ status: 'added', path: 'src/components/LoginForm.tsx' }]),
    );
    expect(added.reason).toBe('all-unknown');
    const renamed = await selectFlows(
      input([
        {
          status: 'renamed',
          path: 'src/components/Login.tsx',
          oldPath: 'src/components/LoginForm.tsx',
        },
      ]),
    );
    expect(renamed).toMatchObject({
      reason: 'all-unknown',
      unknown: { path: 'src/components/Login.tsx', why: 'not-in-coverage' },
    });
  });

  it('follows a deleted file to the flows that loaded it, without an importer walk', async () => {
    const source = fakeSource({ 'src/lib/client-only.ts': ['src/app/server-page.tsx'] });
    const selection = await selectFlows(
      input([{ status: 'deleted', path: 'src/lib/client-only.ts' }], { source }),
    );
    expect(selection).toMatchObject({ reason: 'selected', reached: ['checkout'] });
    expect(source.calls).toEqual([]);
  });

  it('runs every flow when server code imports the changed file', async () => {
    const source = fakeSource({
      'src/lib/shared.ts': ['src/components/CartLink.tsx', 'src/app/page.tsx'],
    });
    expect(await selectFlows(input([modified('src/lib/shared.ts')], { source }))).toEqual({
      reason: 'all-unknown',
      coverageFrom: 'c0ffee0',
      unknown: { path: 'src/lib/shared.ts', why: 'server-importer', via: 'src/app/page.tsx' },
      unknownCount: 1,
    });
  });

  it('walks up through shipped files that are not client boundaries', async () => {
    // client-only.ts ← Gallery.tsx (shipped, not 'use client') ← server page: unknown.
    const through = fakeSource({
      'src/lib/client-only.ts': ['src/components/Gallery.tsx'],
      'src/components/Gallery.tsx': ['src/app/products/page.tsx'],
    });
    expect(
      await selectFlows(input([modified('src/lib/client-only.ts')], { source: through })),
    ).toMatchObject({
      reason: 'all-unknown',
      unknown: { why: 'server-importer', via: 'src/app/products/page.tsx' },
    });
    // client-only.ts ← CartLink.tsx ('use client') ← layout (server): the boundary stops it.
    const boundary = fakeSource(
      {
        'src/lib/client-only.ts': ['src/components/CartLink.tsx'],
        'src/components/CartLink.tsx': ['src/app/layout.tsx'],
      },
      ['src/components/CartLink.tsx'],
    );
    expect(
      await selectFlows(input([modified('src/lib/client-only.ts')], { source: boundary })),
    ).toMatchObject({ reason: 'selected', reached: ['checkout'] });
    expect(boundary.calls).toEqual(['src/lib/client-only.ts']);
  });

  it('does not count tests, stories, ignored files or flow files as importers', async () => {
    const source = fakeSource({
      'src/lib/client-only.ts': [
        'src/lib/client-only.test.ts',
        'src/lib/client-only.spec.tsx',
        'src/components/Gallery.stories.tsx',
        'src/__tests__/x.ts',
        'src/types.d.ts',
        'perf/login.spec.ts',
        'perf/login.setup.ts',
        'docs/example.ts',
      ],
    });
    expect(
      await selectFlows(input([modified('src/lib/client-only.ts')], { source })),
    ).toMatchObject({ reason: 'selected', reached: ['checkout'] });
  });

  it(`gives up after ${String(MAX_WALK)} importers, and when reading the PR fails`, async () => {
    const many = Array.from({ length: MAX_WALK + 1 }, (_, i) => `src/lib/f${String(i)}.ts`);
    const wide = fakeSource({ 'src/lib/client-only.ts': many });
    const shippedMany = coverage().shipped.concat(many);
    expect(
      await selectFlows(
        input([modified('src/lib/client-only.ts')], {
          source: wide,
          coverage: coverage({ shipped: shippedMany }),
        }),
      ),
    ).toMatchObject({ reason: 'all-unknown', unknown: { why: 'too-many-importers' } });
    const broken: ImportSource = {
      importersOf: () => Promise.reject(new Error('git broke')),
      isClientBoundary: () => Promise.resolve(false),
    };
    expect(
      await selectFlows(input([modified('src/lib/client-only.ts')], { source: broken })),
    ).toMatchObject({ reason: 'all-unknown', unknown: { why: 'too-many-importers' } });
  });

  it('says "not covered" when every change is known and no flow loads it', async () => {
    const selection = await selectFlows(input([modified('src/components/Unused.tsx')]));
    expect(selection).toEqual({
      reason: 'not-covered',
      coverageFrom: 'c0ffee0',
      files: ['src/components/Unused.tsx'],
    });
    expect(selectionRuns(selection, 'login')).toBe(false);
  });

  it('runs flows the coverage did not record, so it is never "not covered" then', async () => {
    const partial = coverage({ allFlows: ['account', 'browse', 'checkout', 'login', 'new'] });
    expect(
      await selectFlows(input([modified('src/components/Unused.tsx')], { coverage: partial })),
    ).toEqual({
      reason: 'selected',
      coverageFrom: 'c0ffee0',
      reached: [],
      notReached: ['account', 'browse', 'checkout', 'login'],
    });
  });

  it('counts each unknown file once', async () => {
    const selection = await selectFlows(
      input([modified('a.css'), modified('b.css'), modified('a.css')]),
    );
    expect(selection).toMatchObject({ reason: 'all-unknown', unknownCount: 2 });
  });
});

describe('selection-git helpers', () => {
  it.each([
    ['src/Button.tsx', ['Button']],
    ['src/components/index.ts', ['components', 'components/index']],
    ['index.ts', ['index']],
    ['src/a.module.css', ['a.module']],
  ])('import names of %s', (path, names) => {
    expect(importNames(path)).toEqual(names);
  });

  it.each([
    ['src/app/page.tsx', './x', 'src/app/x.tsx', true],
    ['src/app/page.tsx', '../lib/x', 'src/lib/x.ts', true],
    ['src/app/page.tsx', '../lib/x.js', 'src/lib/x.ts', true],
    ['src/app/page.tsx', '../lib', 'src/lib/index.ts', true],
    ['src/app/page.tsx', './x', 'src/lib/x.ts', false],
    ['src/app/page.tsx', './x.vue', 'src/app/x.vue', true],
  ])('in %s, %s names %s: %s', (importer, literal, path, expected) => {
    expect(resolvesTo(importer, literal, path)).toBe(expected);
  });

  it.each([
    ["'use client';\nexport const a = 1;", true],
    ['"use client"\n', true],
    ['\uFEFF// a comment\n/* another\n */\n  "use client";', true],
    ["import x from 'y';\n'use client';", false],
    ["'use server';", false],
    ['', false],
    ['/* never closed', false],
  ])('use client in %j: %s', (text, expected) => {
    expect(startsWithUseClient(text)).toBe(expected);
  });
});

describe('selection-git against a repository', () => {
  let dir = '';
  let repo = '';
  let first = '';
  let second = '';
  let other = '';

  async function commit(files: Record<string, string | null>, message: string): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) {
        await git(['rm', '--quiet', path], repo);
        continue;
      }
      const full = join(repo, path);
      await import('node:fs').then((fs) => {
        fs.mkdirSync(join(full, '..'), { recursive: true });
        fs.writeFileSync(full, content);
      });
      await git(['add', path], repo);
    }
    await git(['commit', '--quiet', '-m', message], repo);
    return git(['rev-parse', 'HEAD'], repo);
  }

  beforeAll(async () => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'pairrun-selection-')));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir);
    repo = join(dir, 'repo');
    await git(['init', '--quiet', '--initial-branch=main', repo], dir);
    await git(['config', 'user.name', 'pairrun test'], repo);
    await git(['config', 'user.email', 'test@example.com'], repo);
    first = await commit(
      {
        'src/lib/format.ts': 'export const f = 1;\n',
        'src/lib/index.ts': "export * from './format';\n",
        'src/components/Price.tsx': "'use client';\nimport { f } from '@/lib/format';\n",
        'src/app/page.tsx': "import { Price } from '../components/Price';\n",
        'src/app/other.tsx': "import { f } from './format';\nconst s = 'format';\n",
        'src/app/lazy.ts': "const m = import('../lib');\nconst r = require('format');\n",
        'src/app/old.ts': 'old\n',
        'README.md': 'hi\n',
      },
      'first',
    );
    second = await commit(
      {
        'src/lib/format.ts': 'export const f = 2;\n',
        'src/app/new.ts': 'new\n',
        'src/app/old.ts': null,
        'README.md': 'hello\n',
      },
      'second',
    );
    await git(['switch', '--quiet', '--create', 'side', first], repo);
    other = await commit({ 'side.txt': 'x\n' }, 'side');
    await git(['switch', '--quiet', 'main'], repo);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists the changed files with their status', async () => {
    expect(await changedFiles(repo, first, second)).toEqual([
      { status: 'modified', path: 'README.md' },
      { status: 'added', path: 'src/app/new.ts' },
      { status: 'deleted', path: 'src/app/old.ts' },
      { status: 'modified', path: 'src/lib/format.ts' },
    ]);
    expect(await changedFiles(repo, first, first)).toEqual([]);
  });

  it('follows renames', async () => {
    await git(['switch', '--quiet', '--create', 'rename', second], repo);
    await git(['mv', 'src/lib/format.ts', 'src/lib/formatting.ts'], repo);
    await git(['commit', '--quiet', '-m', 'rename'], repo);
    const renamed = await git(['rev-parse', 'HEAD'], repo);
    await git(['switch', '--quiet', 'main'], repo);
    expect(await changedFiles(repo, second, renamed)).toEqual([
      { status: 'renamed', path: 'src/lib/formatting.ts', oldPath: 'src/lib/format.ts' },
    ]);
  });

  it('knows ancestors and tracked files', async () => {
    expect(await isAncestor(repo, first, second)).toBe(true);
    expect(await isAncestor(repo, second, first)).toBe(false);
    expect(await isAncestor(repo, other, second)).toBe(false);
    await expect(isAncestor(repo, 'f'.repeat(40), second)).rejects.toThrow();
    expect(await trackedFiles(repo, second)).toEqual([
      'README.md',
      'src/app/lazy.ts',
      'src/app/new.ts',
      'src/app/other.tsx',
      'src/app/page.tsx',
      'src/components/Price.tsx',
      'src/lib/format.ts',
      'src/lib/index.ts',
    ]);
  });

  it('finds importers by alias, by resolved relative path and by bare name', async () => {
    // other.tsx's './format' resolves to src/app/format, not src/lib/format.ts; its
    // plain string 'format' isn't an import. lazy.ts's require('format') counts (baseUrl).
    expect(await importersOf(repo, second, 'src/lib/format.ts')).toEqual([
      'src/app/lazy.ts',
      'src/components/Price.tsx',
      'src/lib/index.ts',
    ]);
    expect(await importersOf(repo, second, 'src/lib/index.ts')).toEqual(['src/app/lazy.ts']);
    expect(await importersOf(repo, second, 'src/components/Price.tsx')).toEqual([
      'src/app/page.tsx',
    ]);
    expect(await importersOf(repo, second, 'src/app/page.tsx')).toEqual([]);
  });

  it("reads 'use client' from the PR's commit", async () => {
    const source = gitImportSource(repo, second);
    expect(await source.isClientBoundary('src/components/Price.tsx')).toBe(true);
    expect(await source.isClientBoundary('src/app/page.tsx')).toBe(false);
    expect(await source.isClientBoundary('src/missing.tsx')).toBe(false);
  });
});
