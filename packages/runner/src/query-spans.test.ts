/**
 * pairrun's own spans (spec §13 D6c) and the coverage channel (B6h), run for real: a Node
 * process with the preload, stand-in drivers in its node_modules, Node's own `node:sqlite`,
 * an outgoing HTTP call, and a real receiver in this process.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { OtelReceiver, otelEnvironment } from './otel-receiver.js';
import { withPreload, writeQuerySourcePreload } from './query-source.js';

const run = promisify(execFile);

let top: string;
let app: string;
let preload: string;
const receivers: OtelReceiver[] = [];

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  top = mkdtempSync(join(tmpdir(), 'pairrun-spans-'));
  app = join(top, 'app');
  preload = writeQuerySourcePreload(join(top, 'work'));
  // mysql2: query with a callback, execute returning an emitter.
  write(join(app, 'node_modules/mysql2/package.json'), '{"name":"mysql2","main":"index.js"}');
  write(
    join(app, 'node_modules/mysql2/index.js'),
    `const { EventEmitter } = require('events');
class Connection {
  query(sql, values, cb) { setTimeout(() => cb(null, []), 2); }
  execute(sql) { const e = new EventEmitter(); setTimeout(() => e.emit('end'), 2); return e; }
}
module.exports = { Connection };
`,
  );
  write(
    join(app, 'node_modules/better-sqlite3/package.json'),
    '{"name":"better-sqlite3","main":"index.js"}',
  );
  write(
    join(app, 'node_modules/better-sqlite3/index.js'),
    `class Statement { constructor(source) { this.source = source; } all() { return []; } get() { return undefined; } }
class Database { prepare(sql) { return new Statement(sql); } exec(sql) { return this; } }
module.exports = Database;
`,
  );
  write(join(app, 'node_modules/sqlite3/package.json'), '{"name":"sqlite3","main":"index.js"}');
  write(
    join(app, 'node_modules/sqlite3/index.js'),
    `class Statement { constructor(sql) { this.sql = sql; } all(cb) { setTimeout(() => cb(null, []), 1); } }
class Database { all(sql, cb) { return new Statement(sql).all(cb); } exec(sql, cb) { setTimeout(() => cb(null), 1); } }
module.exports = { Database, Statement };
`,
  );
  write(join(app, 'node_modules/pg/package.json'), '{"name":"pg","main":"index.js"}');
  write(
    join(app, 'node_modules/pg/index.js'),
    `class Client { query(config) { return new Promise((resolve) => setTimeout(() => resolve({ rows: [] }), 1)); } }
class Pool { query(config) { return new Client().query(config); } }
module.exports = { Client, Pool };
`,
  );
  write(
    join(app, 'server.js'),
    `const http = require('http');
const mysql2 = require('mysql2');
const Database = require('better-sqlite3');
const sqlite3 = require('sqlite3');
const pg = require('pg');
const { DatabaseSync } = require('node:sqlite');

async function main() {
  const conn = new mysql2.Connection();
  for (let id = 1; id <= 3; id++) await new Promise((resolve) => conn.query('select * from users where id = ' + id, [], resolve));
  await new Promise((resolve) => conn.execute('select now()').once('end', resolve));
  const lite = new Database();
  lite.prepare('select * from notes').all();
  lite.exec('create table x (a int)');
  const db3 = new sqlite3.Database();
  await new Promise((resolve) => db3.all('select * from tags', resolve));
  await new pg.Pool().query('select * from orders');
  const real = new DatabaseSync(':memory:');
  real.exec('create table memo (id integer)');
  real.prepare('insert into memo values (?)').run(1);
  real.prepare('select * from memo').all();
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => http.get('http://127.0.0.1:' + port + '/users/42?token=x', (res) => { res.resume(); res.on('end', resolve); }));
  await fetch('http://127.0.0.1:' + port + '/items/7');
  server.close();
  // Let the batch timer send what's waiting.
  await new Promise((resolve) => setTimeout(resolve, 300));
}
main();
`,
  );
  write(
    join(app, 'busy.js'),
    `function work(n) { let total = 0; for (let i = 0; i < n; i++) total += i; return total; }
function never() { return 1; }
const until = Date.now() + Number(process.env.BUSY_MS || 1500);
const timer = setInterval(() => { work(1000); if (Date.now() > until) clearInterval(timer); }, 10);
`,
  );
  // Keeps 1,000 arrays of 1,000 numbers per tick while LEAK is set: memory that stays.
  write(
    join(app, 'leaky.js'),
    `'use strict';
const kept = [];
function keep() { kept.push(new Array(1000).fill(kept.length)); }
function spin(ms) { const end = Date.now() + ms; let x = 0; while (Date.now() < end) x += Math.sqrt(x + 1); return x; }
const until = Date.now() + Number(process.env.BUSY_MS || 1500);
const timer = setInterval(() => {
  if (process.env.LEAK === '1') for (let i = 0; i < 20; i++) keep();
  spin(5);
  if (Date.now() > until) clearInterval(timer);
}, 10);
`,
  );
});

afterAll(() => {
  rmSync(top, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(receivers.splice(0).map((r) => r.close()));
});

async function receiver(): Promise<OtelReceiver> {
  const r = await OtelReceiver.start({ hosts: ['127.0.0.1'], run: { logOn: false, roots: [app] } });
  receivers.push(r);
  return r;
}

function env(r: OtelReceiver, more: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_OPTIONS: withPreload(undefined, preload),
    NODE_NO_WARNINGS: '1',
    ...otelEnvironment('127.0.0.1', r.port),
    ...more,
  };
}

describe("pairrun's spans (D6c)", () => {
  it('records each driver, Node’s own sqlite, and outgoing calls, with the app’s lines', async () => {
    const r = await receiver();
    const recorder = r.beginRun();
    recorder.mark('everything');
    await run(process.execPath, ['server.js'], { cwd: app, env: env(r) });
    const result = await recorder.finish([]);
    const queries = result?.queries?.steps[0]?.queries ?? [];
    const bySql = Object.fromEntries(queries.map((q) => [`${q.system ?? ''} ${q.sql}`, q]));
    expect(Object.keys(bySql).sort()).toEqual([
      'mysql select * from users where id = ?',
      'mysql select now()',
      'postgresql select * from orders',
      'sqlite create table memo (id integer)',
      'sqlite create table x (a int)',
      'sqlite insert into memo values (…)',
      'sqlite select * from memo',
      'sqlite select * from notes',
      'sqlite select * from tags',
    ]);
    expect(bySql['mysql select * from users where id = ?']?.count).toBe(3);
    // A Pool's query is counted once, from its Client.
    expect(bySql['postgresql select * from orders']?.count).toBe(1);
    expect(bySql['sqlite select * from notes']?.stack?.[0]).toEqual({
      file: 'server.js',
      line: 13,
    });
    // Called straight from the app: no package between it and the driver.
    expect(bySql['mysql select * from users where id = ?']?.stack?.[0]).toEqual({
      file: 'server.js',
      line: 10,
    });
    expect(result?.systems).toEqual({ mysql: 'pairrun', postgresql: 'pairrun', sqlite: 'pairrun' });
    // The server's own address isn't known to the receiver here, so its calls count.
    const calls = result?.calls?.steps[0]?.calls.map((c) => [c.key, c.count]);
    expect(calls).toEqual([
      // A service on this machine: keyed without its port.
      ['GET 127.0.0.1/items/:id', 1],
      ['GET 127.0.0.1/users/:id', 1],
    ]);
    expect(result?.callsFrom).toBe('pairrun');
  });

  it('leaves Postgres spans out when the statement log is on', async () => {
    const r = await receiver();
    const recorder = r.beginRun({ logOn: true });
    recorder.mark('everything');
    await run(process.execPath, ['server.js'], { cwd: app, env: env(r) });
    const result = await recorder.finish([]);
    const systems = new Set(result?.queries?.steps[0]?.queries.map((q) => q.system));
    expect(systems.has('postgresql')).toBe(false);
    expect(systems.has('mysql')).toBe(true);
  });

  it('makes no spans without the receiver’s address', async () => {
    const r = await receiver();
    const recorder = r.beginRun();
    recorder.mark('x');
    await run(process.execPath, ['server.js'], {
      cwd: app,
      env: { ...process.env, NODE_OPTIONS: withPreload(undefined, preload), NODE_NO_WARNINGS: '1' },
    });
    expect((await recorder.finish([]))?.spans).toBe(0);
  });
});

describe('server coverage channel (B6h)', () => {
  it('starts and takes V8 coverage in the app’s process when asked', async () => {
    const r = await receiver();
    const child = run(process.execPath, ['busy.js'], {
      cwd: app,
      env: env(r, { PAIRRUN_CONTROL: '1', BUSY_MS: '3000' }),
    });
    const until = Date.now() + 2000;
    while (r.coverageClients === 0 && Date.now() < until)
      await new Promise((s) => setTimeout(s, 10));
    expect(r.coverageClients).toBe(1);
    await r.coverage('start');
    await new Promise((s) => setTimeout(s, 150));
    const [report, ...others] = await r.coverage('take');
    expect(others).toEqual([]);
    const busy = report?.scripts.find((s) => s.url === pathToFileURL(join(app, 'busy.js')).href);
    expect(busy?.ran.length).toBeGreaterThan(0);
    // The whole script is one range; work() ran; never() didn't.
    const text =
      'function work(n) { let total = 0; for (let i = 0; i < n; i++) total += i; return total; }';
    expect(busy?.ran.some(([from]) => from === 0 || from === text.indexOf('(n)') - 4)).toBe(true);
    await child;
  }, 15_000);

  it('profiles the CPU with the coverage, reads the heap and samples what stays (F3, D4.3, F4)', async () => {
    const r = await receiver();
    const child = run(process.execPath, ['leaky.js'], {
      cwd: app,
      env: env(r, { PAIRRUN_CONTROL: '1', BUSY_MS: '4000', LEAK: '1' }),
    });
    const until = Date.now() + 2000;
    while (r.coverageClients === 0 && Date.now() < until)
      await new Promise((s) => setTimeout(s, 10));
    const leaky = pathToFileURL(join(app, 'leaky.js')).href;

    await r.coverage('start', 2000, { profile: true });
    await new Promise((s) => setTimeout(s, 300));
    const [report] = await r.coverage('take');
    const nodes = report?.profile?.nodes ?? [];
    const spin = nodes.filter(
      (n) => n.callFrame.functionName === 'spin' && n.callFrame.url === leaky,
    );
    expect(spin.reduce((sum, n) => sum + (n.hitCount ?? 0), 0)).toBeGreaterThan(50);

    const before = await r.ask('heap');
    expect(before).toEqual([
      { pid: expect.any(Number) as number, reply: 'heap', bytes: expect.any(Number) as number },
    ]);
    expect(await r.ask('heap-sampling-start')).toHaveLength(1);
    await new Promise((s) => setTimeout(s, 400));
    const after = await r.ask('heap');
    expect((after[0]?.bytes ?? 0) - (before[0]?.bytes ?? 0)).toBeGreaterThan(1_000_000);
    const [taken] = await r.ask('heap-sampling-take', 5000);
    // keep() allocated what stays; the app's own script comes with its function ranges.
    const sites: string[] = [];
    const walk = (node: {
      callFrame: { functionName?: string };
      selfSize: number;
      children?: readonly unknown[];
    }): void => {
      if (node.selfSize > 0) sites.push(node.callFrame.functionName ?? '');
      for (const c of node.children ?? []) walk(c as typeof node);
    };
    if (taken?.profile !== undefined) walk(taken.profile.head);
    expect(sites).toContain('keep');
    expect(taken?.scripts?.find((s) => s.url === leaky)?.ranges.length).toBeGreaterThan(2);
    await child;
  }, 20_000);
});
