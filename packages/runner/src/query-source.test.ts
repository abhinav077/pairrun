/**
 * The query-source preload (spec F1b), run for real: a Node process with the
 * preload in NODE_OPTIONS, a stand-in `pg` in the app's node_modules, an ORM-like
 * package calling it, and app code compiled with a source map.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sqlSource } from '@pairrun/probes';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { withPreload, writeQuerySourcePreload } from './query-source.js';

let top: string;
let app: string;
let preload: string;

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** Runs `file` in the app's folder with the preload; returns what it printed, parsed. */
function run(file: string, env: Record<string, string> = {}): unknown {
  const out = execFileSync(process.execPath, [file], {
    cwd: app,
    env: { ...process.env, NODE_OPTIONS: withPreload(undefined, preload), ...env },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

beforeAll(() => {
  top = mkdtempSync(join(tmpdir(), 'pairrun-preload-'));
  app = join(top, 'apps', 'shop');
  preload = writeQuerySourcePreload(join(top, 'pairrun work'));
  write(join(app, 'node_modules/pg/package.json'), '{"name":"pg","main":"lib/index.js"}');
  write(
    join(app, 'node_modules/pg/lib/index.js'),
    `class Client { query(config) { return typeof config === 'string' ? config : config.text ?? config; } }
class Pool { query(config) { return new Client().query(config); } }
module.exports = { Client, Pool };
`,
  );
  write(join(app, 'node_modules/orm/package.json'), '{"name":"orm","main":"index.js"}');
  write(
    join(app, 'node_modules/orm/index.js'),
    `const { Pool } = require('pg');
exports.find = (text) => new Pool().query({ text, values: [1], rowMode: 'array' });
`,
  );
  // App code in TypeScript, compiled to dist/ with a source map pointing back at src/.
  const source = [
    "import pg = require('pg');",
    "import orm = require('orm');",
    '',
    'export function plain(): string {',
    "  return new pg.Client().query('select 1');",
    '}',
    '',
    'export function viaOrm(): string {',
    "  return orm.find('select 2');",
    '}',
    '',
  ].join('\n');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      sourceMap: true,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: 'db.ts',
  });
  const map = JSON.parse(compiled.sourceMapText ?? '{}') as Record<string, unknown>;
  write(join(app, 'src/db.ts'), source);
  write(
    join(app, 'dist/db.js'),
    compiled.outputText.replace(/\/\/# sourceMappingURL=.*$/m, '//# sourceMappingURL=db.js.map'),
  );
  write(join(app, 'dist/db.js.map'), JSON.stringify({ ...map, sources: ['../src/db.ts'] }));
  // A query builder like drizzle's: the app awaits the query object itself, and its
  // then() runs the query. Its own source map points into node_modules/src/, as a
  // package's nested maps can.
  const builder = ts.transpileModule(
    [
      "const { Pool } = require('pg');",
      'export class Query {',
      '  constructor(public text: string) {}',
      '  then(ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) {',
      '    return Promise.resolve(new Pool().query(this.text)).then(ok, bad);',
      '  }',
      '}',
      'export function select(text: string): Query {',
      '  return new Query(text);',
      '}',
      '',
    ].join('\n'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        sourceMap: true,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: 'index.ts',
    },
  );
  const builderMap = JSON.parse(builder.sourceMapText ?? '{}') as Record<string, unknown>;
  write(
    join(app, 'node_modules/builder/package.json'),
    '{"name":"builder","main":"dist/index.js"}',
  );
  write(
    join(app, 'node_modules/builder/dist/index.js'),
    builder.outputText.replace(/\/\/# sourceMappingURL=.*$/m, '//# sourceMappingURL=index.js.map'),
  );
  write(
    join(app, 'node_modules/builder/dist/index.js.map'),
    JSON.stringify({ ...builderMap, sources: ['../../src/index.ts'] }),
  );
  write(
    join(app, 'awaited.js'),
    `const builder = require('builder');
async function load(i) {
  // Half the queries run after a nextTick: Node then drains the job queue itself.
  if (i % 2 === 1) await new Promise((done) => process.nextTick(done));
  return await builder.select('select ' + i);
}
(async () => {
  const out = [];
  for (let i = 0; i < 40; i++) out.push(await load(i));
  process.stdout.write(JSON.stringify(out));
})();
`,
  );
  write(
    join(app, 'main.js'),
    `const pg = require('pg');
const db = require('./dist/db.js');
const client = new pg.Client();
const config = { text: 'select 3', values: [] };
const results = {
  plain: db.plain(),
  orm: db.viaOrm(),
  config: client.query(config),
  configUntouched: config.text,
  named: client.query({ name: 'n', text: 'select 4' }),
  submittable: client.query({ text: 'select 5', submit() {} }),
  tagged: client.query("/*pairrun_source='x%3A1'*/ select 6"),
};
process.stdout.write(JSON.stringify(results));
`,
  );
});

afterAll(() => {
  rmSync(top, { recursive: true, force: true });
});

describe('the query-source preload (F1b)', () => {
  it('names the app’s own lines, through the source map, and the packages on the way', () => {
    const results = run('main.js') as Record<string, string>;
    const plain = sqlSource(results['plain'] ?? '');
    expect(results['plain']).toMatch(/^\/\*pairrun_source='[^']+'[^*]*\*\/ select 1$/);
    expect(plain?.frames.slice(0, 2)).toEqual([
      { file: 'src/db.ts', line: 5 },
      { file: 'main.js', line: 6 },
    ]);
    // pg itself isn't on the caller's stack: the wrapper runs before it.
    expect(plain?.packages).toEqual([]);
    const orm = sqlSource(results['orm'] ?? '');
    expect(orm?.frames[0]).toEqual({ file: 'src/db.ts', line: 9 });
    expect(orm?.packages).toEqual(['orm']);
    expect(results['orm']?.endsWith('*/ select 2')).toBe(true);
  });

  it('copies a query config instead of changing it, and leaves some queries alone', () => {
    const results = run('main.js') as Record<string, string>;
    expect(results['config']?.endsWith('*/ select 3')).toBe(true);
    expect(results['configUntouched']).toBe('select 3');
    expect(results['named']).toBe('select 4');
    expect(results['submittable']).toBe('select 5');
    expect(results['tagged']).toBe("/*pairrun_source='x%3A1'*/ select 6");
  });

  it('writes paths from the checkout’s top folder when pairrun gives it', () => {
    const results = run('main.js', { PAIRRUN_SOURCE_ROOT: top }) as Record<string, string>;
    expect(sqlSource(results['plain'] ?? '')?.frames[0]).toEqual({
      file: 'apps/shop/src/db.ts',
      line: 5,
    });
  });

  it('finds the line that awaited a query object, once the first such query shows it is needed', () => {
    const sources = (run('awaited.js') as string[]).map((text) => sqlSource(text));
    // The first query turns the hook on, so it has no line of its own.
    expect(sources[0]?.frames ?? []).toEqual([]);
    const found = sources.flatMap((source, index) =>
      source?.frames.some((frame) => frame.file === 'awaited.js' && frame.line === 5) === true
        ? [index]
        : [],
    );
    // One promise in four keeps a stack: of 40 queries, several name their line, both those
    // run straight from the job queue and those Node ran after a nextTick.
    expect(found.filter((index) => index % 2 === 0).length).toBeGreaterThanOrEqual(2);
    expect(found.filter((index) => index % 2 === 1).length).toBeGreaterThanOrEqual(2);
    for (const source of sources) {
      expect(source?.packages).toEqual(['builder']);
    }
  });

  it('does nothing in an app without pg', () => {
    const other = mkdtempSync(join(tmpdir(), 'pairrun-nopg-'));
    try {
      write(join(other, 'x.js'), 'process.stdout.write(JSON.stringify("ok"))');
      const out = execFileSync(process.execPath, [join(other, 'x.js')], {
        cwd: other,
        env: { ...process.env, NODE_OPTIONS: withPreload('--no-warnings', preload) },
        encoding: 'utf8',
      });
      expect(out).toBe('"ok"');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('adds itself to NODE_OPTIONS after what was there, quoting a path with a space', () => {
    expect(withPreload(undefined, '/a/q.cjs')).toBe('--require /a/q.cjs');
    expect(withPreload('--max-old-space-size=4096', '/a b/q.cjs')).toBe(
      '--max-old-space-size=4096 --require "/a b/q.cjs"',
    );
  });
});
