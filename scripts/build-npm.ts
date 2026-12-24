// Builds the `pairrun` npm package into .npm-package/: the CLI, the GitHub
// Action's two helper scripts, and every @pairrun/* workspace package bundled, plus the README, the
// licence and the JSON Schema. The workspace packages are private and never
// published on their own.
//
//   pnpm build:npm                    # then: cd .npm-package && npm publish
//
// Kept as real dependencies, not bundled: Playwright (its browsers and its own
// files), the database drivers pg and mysql2 (they load optional code by name) and web-vitals (pairrun
// reads its script file from disk and injects it into pages).

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const out = join(root, '.npm-package');
interface PackageJson {
  readonly version: string;
  readonly dependencies: Record<string, string>;
}
const read = (path: string): PackageJson =>
  JSON.parse(readFileSync(join(root, path), 'utf8')) as PackageJson;

const cli = read('packages/cli/package.json');
const runner = read('packages/runner/package.json');
const probes = read('packages/probes/package.json');
const { pg, mysql2 } = runner.dependencies;
const external = {
  '@playwright/test': runner.dependencies['@playwright/test'] ?? '',
  pg: pg ?? '',
  mysql2: mysql2 ?? '',
  'web-vitals': probes.dependencies['web-vitals'] ?? '',
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
await build({
  // The action/ scripts are what pairrun's GitHub Actions run besides the CLI
  // (it installs this package instead of building pairrun from source).
  entryPoints: {
    bin: 'packages/cli/src/bin.ts',
    index: 'packages/cli/src/index.ts',
    'action/app-mode': 'packages/action/src/app-mode-run.ts',
    'action/report-main': 'packages/action/src/report-run.ts',
    'action/calibrate-main': 'packages/action/src/calibrate-run.ts',
  },
  absWorkingDir: root,
  outdir: join(out, 'dist'),
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22.18',
  conditions: ['source'],
  external: [...Object.keys(external), 'pg-native'],
  // Bundled CommonJS code calls require(); give ES modules one.
  banner: {
    js: "import { createRequire as __pairrunRequire } from 'node:module'; const require = __pairrunRequire(import.meta.url);",
  },
  legalComments: 'linked',
  logLevel: 'warning',
});

writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: 'pairrun',
      version: cli.version,
      description:
        "Runs your app's real user flows on the base commit and the pull request, side by side, and shows what got slower and which changed line caused it.",
      keywords: [
        'performance',
        'regression',
        'pull-request',
        'playwright',
        'github-action',
        'web-vitals',
        'n+1',
      ],
      homepage: 'https://github.com/abhinav077/pairrun#readme',
      bugs: 'https://github.com/abhinav077/pairrun/issues',
      repository: { type: 'git', url: 'git+https://github.com/abhinav077/pairrun.git' },
      license: 'MIT',
      type: 'module',
      bin: { pairrun: 'dist/bin.js' },
      exports: { '.': './dist/index.js', './schema.json': './schema/pairrun.schema.json' },
      files: ['dist', 'schema'],
      engines: { node: '>=22.18.0' },
      dependencies: external,
    },
    null,
    2,
  )}\n`,
);
cpSync(join(root, 'README.md'), join(out, 'README.md'));
cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
cpSync(join(root, 'schema'), join(out, 'schema'), { recursive: true });
console.log(`Built pairrun ${cli.version} in .npm-package/`);
