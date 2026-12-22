import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { parseConfig } from '@pairrun/config';
import type { GuessedSetup } from '@pairrun/runner';
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigError } from '../config-error.js';
import { guessSetup } from './guess.js';
import { nextBasePath, nextPages } from './pages.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The guess for a base with these files, and a PR that adds or removes some. */
async function guess(
  files: Record<string, string>,
  pr: { readonly add?: readonly string[]; readonly remove?: readonly string[] } = {},
): Promise<GuessedSetup> {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-guess-'));
  dirs.push(dir);
  for (const [path, text] of Object.entries({ '.git/HEAD': '', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const baseFiles = Object.keys(files);
  return guessSetup({
    dir,
    configPath: 'pairrun.yml',
    baseFiles,
    prFiles: [...baseFiles.filter((f) => pr.remove?.includes(f) !== true), ...(pr.add ?? [])],
  });
}

const pkg = (dependencies: object, scripts: object = {}): string =>
  JSON.stringify({ dependencies, scripts });
const NEXT = pkg({ next: '16.0.0' }, { build: 'next build', start: 'next start' });

describe('nextPages (§13 A7)', () => {
  it('lists the pages that open without knowing anything about the app', () => {
    expect(
      nextPages([
        'app/page.tsx',
        'app/layout.tsx',
        'app/(shop)/products/page.tsx',
        'app/(shop)/products/[id]/page.tsx',
        'app/docs/[[...slug]]/page.mdx',
        'app/api/health/route.ts',
        'app/_lib/page.tsx',
        'app/@modal/login/page.tsx',
        'app/(.)photo/page.tsx',
        'app/logout/page.tsx',
        'app/account/orders/page.jsx',
        'pages/about.tsx',
        'pages/_app.tsx',
        'pages/api/hello.ts',
        'pages/blog/index.tsx',
        'pages/blog/[slug].tsx',
        'pages/blog/index.test.tsx',
        'components/page.tsx',
      ]),
    ).toEqual(['/', '/about', '/blog', '/docs', '/products', '/account/orders']);
  });

  it("reads src/ only when the folder isn't at the top, and puts a basePath in front", () => {
    expect(nextPages(['src/app/page.tsx', 'src/app/a/page.tsx'], '/docs')).toEqual([
      '/docs',
      '/docs/a',
    ]);
    expect(nextPages(['app/page.tsx', 'src/app/a/page.tsx'])).toEqual(['/']);
    expect(nextBasePath("const c = {\n  basePath: '/docs',\n};")).toBe('/docs');
    expect(nextBasePath("module.exports = { basePath: '/docs' };")).toBe('/docs');
    expect(nextBasePath("  // basePath: '/old',")).toBe('');
    expect(nextBasePath('  basePath: process.env.BASE,')).toBe('');
  });
});

describe('guessSetup (§13 A7)', () => {
  it('starts a Next.js app and opens the pages both commits have, five at most', async () => {
    const page = (name: string): [string, string] => [`app/${name}/page.tsx`, ''];
    const setup = await guess(
      {
        'package.json': NEXT,
        'package-lock.json': '{}',
        '.env.example': 'APP_SECRET=\nPORT=3000\n',
        'app/page.tsx': '',
        ...Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map(page)),
      },
      { add: ['app/new/page.tsx'], remove: ['app/b/page.tsx'] },
    );
    expect(setup).toMatchObject({
      framework: 'Next.js',
      pages: ['/', '/a', '/c', '/d', '/e'],
      newPages: ['/new'],
      envExample: ['APP_SECRET'],
      files: [],
    });
    expect(setup.config).toMatchObject({
      app: { mode: 'commands', build: 'npm ci && npm run build', start: 'npm start' },
      blocking: false,
    });
    // What the comment shows is what was used.
    expect(parseConfig(setup.text, 'pairrun.yml')).toEqual(setup.config);
  });

  it('brings the database file init would have written for an app that uses Postgres', async () => {
    const setup = await guess({
      'package.json': pkg({ next: '16.0.0', pg: '8.0.0' }, { start: 'next start' }),
      'app/page.tsx': '',
    });
    expect(setup.files.map((file) => file.path)).toEqual(['docker-compose.pairrun-db.yml']);
    expect(setup.files[0]?.text).toContain('postgres');
    expect(setup.config.app).toMatchObject({
      services: 'docker-compose.pairrun-db.yml',
      database: { service: 'db' },
    });
  });

  it('serves a Vite app’s build and opens its front page', async () => {
    const setup = await guess({
      'package.json': pkg({ vite: '8.0.0' }, { build: 'vite build', dev: 'vite' }),
    });
    expect(setup).toMatchObject({ framework: 'Vite', pages: ['/'], newPages: [] });
    expect(setup.config.app).toMatchObject({
      start: 'npx vite preview --port $PORT --strictPort',
    });
  });

  it("opens only the front page when another framework's folders look like pages", async () => {
    const setup = await guess({
      'package.json': pkg({ vite: '8.0.0' }, { build: 'vite build' }),
      'src/pages/Home.tsx': '',
      'src/pages/ProductDetail.tsx': '',
    });
    expect(setup).toMatchObject({ pages: ['/'], newPages: [] });
  });

  it('waits for a page the app serves: below its basePath, or the first there is', async () => {
    const ready = async (files: Record<string, string>): Promise<string> =>
      /ready: (\S+)/.exec((await guess({ 'package.json': NEXT, ...files })).text)?.[1] ?? '';
    const config = { 'next.config.js': "module.exports = { basePath: '/docs' };" };
    expect(await ready({ ...config, 'app/page.tsx': '' })).toBe('/docs');
    expect(await ready({ ...config, 'app/page.tsx': '', 'app/healthz/route.ts': '' })).toBe(
      '/docs/healthz',
    );
    expect(await ready({ 'app/dashboard/page.tsx': '' })).toBe('/dashboard');
  });

  it('runs an app that only has a Compose file with Compose', async () => {
    const setup = await guess({
      'docker-compose.yml':
        'services:\n  web:\n    build: .\n    ports: ["8080:4000"]\n  db:\n    image: postgres:17\n',
    });
    expect(setup.config.app).toMatchObject({ mode: 'compose', service: 'web', port: 4000 });
    expect(setup.files).toEqual([]);
  });

  it("opens Lighthouse CI's pages when the app has them", async () => {
    const setup = await guess({
      'package.json': NEXT,
      'app/page.tsx': '',
      'lighthouserc.json': JSON.stringify({
        ci: { collect: { url: ['http://localhost:3000/', 'http://localhost:3000/pricing'] } },
      }),
    });
    expect(setup.pages).toEqual(['/', '/pricing']);
  });

  it("says what to do when it can't tell how the app starts", async () => {
    const failed = guess({ 'README.md': '# a library' });
    await expect(failed).rejects.toThrow(ConfigError);
    await expect(failed).rejects.toThrow(
      /There is no pairrun\.yml, .*Run `npx pairrun init`.*apps\/web\/pairrun\.yml/,
    );
  });
});
