import { describe, expect, it } from 'vitest';

import {
  bumpText,
  causePackageText,
  compareVersions,
  dependencyBumps,
  isLockfile,
  isManifest,
  readLockfile,
} from './bumps.js';
import { parseDiff } from './diff.js';

const versions = (installed: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> =>
  Object.fromEntries([...installed].map(([name, set]) => [name, [...set].sort()]));

describe('reading lockfiles (F10)', () => {
  it('npm v2/v3: every node_modules entry, nested ones too; links left out', () => {
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'shop', version: '0.1.0' },
        'node_modules/chart.js': { version: '4.4.1' },
        'node_modules/@scope/ui': { version: '2.0.0' },
        'node_modules/a/node_modules/chart.js': { version: '3.9.0' },
        'node_modules/local': { resolved: 'packages/local', link: true },
        'packages/local': { version: '0.0.1' },
        'node_modules/aliased': { name: 'real-name', version: '1.0.0' },
      },
    });
    expect(versions(readLockfile('package-lock.json', text))).toEqual({
      'chart.js': ['3.9.0', '4.4.1'],
      '@scope/ui': ['2.0.0'],
      'real-name': ['1.0.0'],
    });
  });

  it('npm v1: the nested dependencies tree', () => {
    const text = JSON.stringify({
      lockfileVersion: 1,
      dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0' } } } },
    });
    expect(versions(readLockfile('npm-shrinkwrap.json', text))).toEqual({
      a: ['1.0.0'],
      b: ['2.0.0'],
    });
  });

  it('pnpm v5, v6 and v9 keys, scopes and peer suffixes', () => {
    const text = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      chart.js:',
      '        specifier: ^4.4.0',
      'packages:',
      '  chart.js@4.4.1:',
      '    resolution: {integrity: sha512-x}',
      "  '@scope/ui@2.0.0':",
      '    resolution: {integrity: sha512-y}',
      '  /old/1.2.3_react@18.2.0:',
      '    dev: false',
      '  /mid@3.0.0:',
      '    dev: false',
      'snapshots:',
      '  react-dom@19.0.0(react@19.0.0):',
      '    dependencies:',
      '      react: 19.0.0',
    ].join('\n');
    expect(versions(readLockfile('pnpm-lock.yaml', text))).toEqual({
      'chart.js': ['4.4.1'],
      '@scope/ui': ['2.0.0'],
      old: ['1.2.3'],
      mid: ['3.0.0'],
      'react-dom': ['19.0.0'],
    });
  });

  it('yarn classic and Berry', () => {
    const classic = [
      '# yarn lockfile v1',
      '',
      'lodash@^4.17.0, lodash@^4.17.21:',
      '  version "4.17.21"',
      '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz"',
      '',
      '"@babel/core@^7.0.0":',
      '  version "7.24.0"',
    ].join('\n');
    expect(versions(readLockfile('yarn.lock', classic))).toEqual({
      lodash: ['4.17.21'],
      '@babel/core': ['7.24.0'],
    });
    const berry = [
      '__metadata:',
      '  version: 8',
      '',
      '"lodash@npm:^4.17.21":',
      '  version: 4.17.21',
      '',
      '"shop@workspace:.":',
      '  version: 0.0.0-use.local',
    ].join('\n');
    expect(versions(readLockfile('yarn.lock', berry))).toEqual({ lodash: ['4.17.21'] });
  });

  it('bun.lock, trailing commas and all', () => {
    const text = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "shop" }, },
  "packages": {
    "chart.js": ["chart.js@4.4.1", "", {}, "sha512-x"],
    "@scope/ui": ["@scope/ui@2.0.0", "", {}, "sha512-y"],
    "local": ["local@workspace:packages/local"],
  },
}`;
    expect(versions(readLockfile('bun.lock', text))).toEqual({
      'chart.js': ['4.4.1'],
      '@scope/ui': ['2.0.0'],
    });
  });

  it('knows its file names', () => {
    expect(isLockfile('apps/web/pnpm-lock.yaml')).toBe(true);
    expect(isLockfile('package.json')).toBe(false);
    expect(isManifest('package.json')).toBe(true);
    expect(isManifest('src/package.ts')).toBe(false);
  });
});

describe('dependencyBumps (F10)', () => {
  const lock = (deps: Record<string, string>): string =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries(
        Object.entries(deps).map(([name, version]) => [`node_modules/${name}`, { version }]),
      ),
    });
  const diff = parseDiff(
    [
      'diff --git a/package.json b/package.json',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -12,3 +12,3 @@',
      '   "dependencies": {',
      '-    "chart.js": "^4.4.1",',
      '+    "chart.js": "^4.5.0",',
      '   "next": "16.4.6"',
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -40,3 +40,4 @@',
      '     "node_modules/tinylib": {',
      '-      "version": "1.0.0"',
      '+      "version": "1.1.0",',
      '+      "integrity": "sha512-tinylib"',
      '     },',
    ].join('\n'),
  );

  it('lists what got a new version, direct ones first, each on a changed line', () => {
    const { bumps, unread } = dependencyBumps(
      [
        {
          path: 'package-lock.json',
          base: lock({ 'chart.js': '4.4.1', tinylib: '1.0.0', gone: '1.0.0', same: '2.0.0' }),
          pr: lock({ 'chart.js': '4.5.0', tinylib: '1.1.0', same: '2.0.0', added: '0.1.0' }),
        },
      ],
      diff,
    );
    expect(unread).toEqual([]);
    expect(bumps).toEqual([
      {
        name: 'chart.js',
        from: ['4.4.1'],
        to: ['4.5.0'],
        direct: true,
        file: 'package.json',
        line: 13,
      },
      {
        name: 'added',
        from: [],
        to: ['0.1.0'],
        direct: false,
        file: 'package-lock.json',
        line: 41,
      },
      {
        name: 'tinylib',
        from: ['1.0.0'],
        to: ['1.1.0'],
        direct: false,
        file: 'package-lock.json',
        line: 41,
      },
    ]);
    expect(bumpText(bumps[0] ?? { name: '', from: [], to: [] })).toBe('chart.js 4.4.1 → 4.5.0');
    expect(bumpText({ name: 'added', from: [], to: ['0.1.0'] })).toBe('added → 0.1.0');
    expect(causePackageText({ name: 'a', from: ['1.0.0'], to: ['1.1.0'], others: 1 })).toBe(
      'a 1.0.0 → 1.1.0 and 1 other package',
    );
  });

  it('reads nothing from a lockfile it cannot parse, and says so', () => {
    const { bumps, unread } = dependencyBumps(
      [{ path: 'package-lock.json', base: '{', pr: lock({ a: '1.0.0' }) }],
      diff,
    );
    expect(bumps).toEqual([]);
    expect(unread).toEqual(['package-lock.json']);
  });

  it('orders versions by their numbers', () => {
    expect(['4.10.0', '4.9.0', '4.10.0-beta.1'].sort(compareVersions)).toEqual([
      '4.9.0',
      '4.10.0-beta.1',
      '4.10.0',
    ]);
  });
});
