// Plants for pairrun's own CI that a text edit can't make (M19):
//
//   node scripts/ci-plants.ts widget <dir> 1.0.0   # shop-widget 1.0.0, used on every page
//   node scripts/ci-plants.ts widget <dir> 1.1.0   # the bump: package.json and lockfile only
//   node scripts/ci-plants.ts big-stylesheet       # a 150 KB stylesheet in the layout
//   node scripts/ci-plants.ts drop-index           # a migration that drops orders_user_id_idx (M21)
//   node scripts/ci-plants.ts slow-sort            # a slow sort on every product page (M24)
//   node scripts/ci-plants.ts pool-one             # one database connection for the whole app (M25)
//   node scripts/ci-plants.ts cdn-script           # a real CDN's script on every page (M25)
//
// shop-widget is a tiny npm package made here and packed into <dir> (outside the
// repository), so a bump changes nothing but package.json and package-lock.json, like a
// Dependabot PR. 1.1.0 logs a console error and fetches the promo 5 times. The lockfile is
// edited directly (no npm install), so no other package moves.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const shop = fileURLToPath(new URL('..', import.meta.url));
const [what, ...rest] = process.argv.slice(2);

const WIDGET = {
  '1.0.0': `export function startWidget() {
  return 'shop-widget ready';
}
`,
  '1.1.0': `export function startWidget() {
  console.error('shop-widget: legacy mode is on');
  for (let i = 0; i < 5; i++) fetch('/api/promo?widget=' + i).catch(() => {});
  return 'shop-widget ready';
}
`,
} as const;

if (what === 'widget') widget(rest[0], rest[1]);
else if (what === 'big-stylesheet') bigStylesheet();
else if (what === 'drop-index') dropIndex();
else if (what === 'slow-sort') slowSort();
else if (what === 'pool-one') poolOne();
else if (what === 'cdn-script') cdnScript();
else {
  console.error(
    'Usage: node scripts/ci-plants.ts widget <dir> <1.0.0|1.1.0> | big-stylesheet | drop-index | slow-sort | pool-one | cdn-script',
  );
  process.exit(4);
}

function widget(dir: string | undefined, version: string | undefined): void {
  if (dir === undefined || (version !== '1.0.0' && version !== '1.1.0')) {
    console.error('widget needs a folder and a version (1.0.0 or 1.1.0)');
    process.exit(4);
  }
  const out = resolve(dir);
  mkdirSync(out, { recursive: true });
  const tarball = pack(out, version);
  const spec = `file:${tarball}`;
  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;

  const pkgPath = join(shop, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies: Record<string, string> };
  pkg.dependencies['shop-widget'] = spec;
  pkg.dependencies = Object.fromEntries(
    Object.entries(pkg.dependencies).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const lockPath = join(shop, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    packages: Record<string, Record<string, unknown> & { dependencies?: Record<string, string> }>;
  };
  const root = lock.packages[''];
  if (root === undefined) throw new Error('package-lock.json has no root package');
  root.dependencies = Object.fromEntries(
    Object.entries({ ...root.dependencies, 'shop-widget': spec }).sort(([a], [b]) =>
      a < b ? -1 : 1,
    ),
  );
  lock.packages['node_modules/shop-widget'] = {
    version,
    resolved: spec,
    integrity,
    license: 'MIT',
  };
  lock.packages = Object.fromEntries(
    Object.entries(lock.packages).sort(([a], [b]) =>
      a === '' ? -1 : b === '' ? 1 : a < b ? -1 : 1,
    ),
  );
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  // The first time, the shop starts using it on every page.
  const component = join(shop, 'src/components/ShopWidget.tsx');
  if (!existsSync(component)) {
    writeFileSync(
      component,
      `'use client';

import { useEffect } from 'react';
import { startWidget } from 'shop-widget';

export function ShopWidget() {
  useEffect(() => {
    startWidget();
  }, []);
  return null;
}
`,
    );
    const layoutPath = join(shop, 'src/app/layout.tsx');
    const layout = readFileSync(layoutPath, 'utf8')
      .replace(
        "import { Header } from '@/components/Header';",
        "import { Header } from '@/components/Header';\nimport { ShopWidget } from '@/components/ShopWidget';",
      )
      .replace('            <Header />', '            <Header />\n            <ShopWidget />');
    if (!layout.includes('<ShopWidget />'))
      throw new Error("couldn't add ShopWidget to the layout");
    writeFileSync(layoutPath, layout);
  }
  console.log(`shop-widget ${version} from ${tarball}`);
}

/** Packs shop-widget at `version` into `out`; returns the tarball's path. */
function pack(out: string, version: keyof typeof WIDGET): string {
  const source = mkdtempSync(join(tmpdir(), 'shop-widget-'));
  try {
    writeFileSync(
      join(source, 'package.json'),
      `${JSON.stringify(
        {
          name: 'shop-widget',
          version,
          license: 'MIT',
          type: 'module',
          main: 'index.js',
          types: 'index.d.ts',
          exports: { '.': { types: './index.d.ts', default: './index.js' } },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(join(source, 'index.js'), WIDGET[version]);
    writeFileSync(join(source, 'index.d.ts'), 'export declare function startWidget(): string;\n');
    const name = execFileSync('npm', ['pack', '--silent', '--pack-destination', out], {
      cwd: source,
      encoding: 'utf8',
    }).trim();
    return join(out, name);
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

/**
 * A 150 KB stylesheet imported by the layout: random values, so compression can't make it
 * small. The same bytes every time (a fixed seed), so both CI modes plant the same file.
 */
function bigStylesheet(): void {
  let seed = createHash('sha256').update('pairrun big stylesheet').digest();
  const rules: string[] = [];
  let size = 0;
  for (let i = 0; size < 150_000; i++) {
    seed = createHash('sha256').update(seed).digest();
    const value = Buffer.concat([seed, createHash('sha256').update(seed).digest()]).toString(
      'base64url',
    );
    const rule = `.promo-${String(i)}{--promo-art:"${value}${value.split('').reverse().join('')}"}\n`;
    rules.push(rule);
    size += rule.length;
  }
  writeFileSync(join(shop, 'src/app/big.css'), rules.join(''));
  const layoutPath = join(shop, 'src/app/layout.tsx');
  const layout = readFileSync(layoutPath, 'utf8').replace(
    "import './globals.css';",
    "import './globals.css';\nimport './big.css';",
  );
  if (!layout.includes("import './big.css';")) throw new Error("couldn't import big.css");
  writeFileSync(layoutPath, layout);
  console.log(`Planted a ${String(Math.round(size / 1000))} KB stylesheet in the layout.`);
}

/**
 * M21 (spec §13 D3.4): what a tidy-up PR might do, a migration that drops the index on
 * orders.user_id, and the schema line that made it. The account page's order history then
 * reads every order. On the tiny seed nothing shows; with app.seed_scale it's a full scan.
 */
function dropIndex(): void {
  const tag = '0001_drop_orders_user_index';
  writeFileSync(
    join(shop, 'drizzle', `${tag}.sql`),
    '-- Orders are looked up by id everywhere now.\nDROP INDEX IF EXISTS "orders_user_id_idx";\n',
  );
  const journalPath = join(shop, 'drizzle/meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const last = journal.entries.at(-1);
  if (last === undefined) throw new Error('drizzle/meta/_journal.json has no migrations');
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag });
  writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  const schemaPath = join(shop, 'src/db/schema.ts');
  const before = readFileSync(schemaPath, 'utf8');
  const after = before.replace(
    "  (table) => [index('orders_user_id_idx').on(table.userId)],\n",
    '',
  );
  if (after === before) throw new Error("couldn't find orders_user_id_idx in src/db/schema.ts");
  writeFileSync(schemaPath, after);
  console.log(`Planted ${tag}: orders.user_id has no index.`);
}

/**
 * M24 (spec §13 F3): the recently viewed list goes through a new helper that insertion-sorts
 * a 1,000-entry view history 300 times, about 70 ms of main-thread work on every product page.
 * pairrun's CPU profile should name `sortByRecency`, in the diff.
 */
function slowSort(): void {
  const path = join(shop, 'src/components/ViewTracker.tsx');
  const before = readFileSync(path, 'utf8');
  const find = 'const updated = [productId, ...viewed.filter((id) => id !== productId)];';
  if (before.split(find).length !== 2) throw new Error(`couldn't find ${find} in ViewTracker.tsx`);
  const after = `${before.replace(
    find,
    'const updated = sortByRecency([productId, ...viewed.filter((id) => id !== productId)]);',
  )}
/** The list, most recent first, checked against a long view history. */
function sortByRecency(ids: number[]): number[] {
  let moves = 0;
  for (let round = 0; round < 300; round++) {
    const history = Array.from({ length: 1000 }, (_, i) => (i * 7919 + round) % 1000);
    for (let i = 1; i < history.length; i++) {
      const value = history[i] ?? 0;
      let j = i - 1;
      while (j >= 0 && (history[j] ?? 0) < value) {
        history[j + 1] = history[j] ?? 0;
        j--;
        moves++;
      }
      history[j + 1] = value;
    }
  }
  return moves >= 0 ? ids : [];
}
`;
  writeFileSync(path, after);
  console.log('Planted sortByRecency in ViewTracker.tsx.');
}

/** Replaces `find`, which must occur exactly once in the shop's `file`. */
function editOnce(file: string, find: string, replace: string): void {
  const path = join(shop, file);
  const before = readFileSync(path, 'utf8');
  if (before.split(find).length !== 2) throw new Error(`couldn't find ${find} once in ${file}`);
  writeFileSync(path, before.replace(find, replace));
}

/**
 * M25 (spec §13 D5): the database pool keeps one connection instead of 10. One user never
 * notices; with 8 at once, every query waits for the one before it. pairrun's load run should
 * warn, naming a slower cart call.
 */
function poolOne(): void {
  editOnce('src/db/index.ts', '    max: 10,\n', '    max: 1,\n');
  console.log('Planted a pool of one database connection in src/db/index.ts.');
}

/**
 * M25 (spec §13 C7): every page loads a real CDN's script (three.js, about 650 KB, a pinned
 * version, so the bytes never change). With `--third-party replay` it's recorded once in the
 * warm-ups and replayed to both sides; blocked, it never arrives.
 */
function cdnScript(): void {
  editOnce(
    'src/app/layout.tsx',
    '      <body>\n',
    '      <body>\n        <script async src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js" />\n',
  );
  console.log('Planted a CDN script in src/app/layout.tsx.');
}
