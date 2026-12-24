import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteBusyError, SqliteFiles } from './sqlite.js';

let dir: string;
let app: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pairrun-sqlite-'));
  app = join(dir, 'app');
  mkdirSync(app);
});

afterEach(() => {
  child?.kill('SIGKILL');
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function make(name: string, mode: 'wal' | 'delete'): string {
  const path = join(app, name);
  const db = new DatabaseSync(path);
  db.exec(
    `PRAGMA journal_mode = ${mode}; CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT); INSERT INTO notes (text) VALUES ('one'), ('two');`,
  );
  db.close();
  return path;
}

/** An app with the file open for as long as it runs. Answers each statement with its rows. */
function openApp(path: string): (sql: string) => Promise<unknown> {
  const script = join(dir, 'app.mjs');
  writeFileSync(
    script,
    `import { DatabaseSync } from 'node:sqlite';
     const db = new DatabaseSync(process.argv[2]);
     process.on('message', (sql) => process.send(/^SELECT/.test(sql) ? db.prepare(sql).all() : (db.exec(sql), 'done')));`,
  );
  const started = spawn(process.execPath, ['--no-warnings', script, path], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  child = started;
  return (sql) =>
    new Promise((answer) => {
      started.once('message', answer);
      started.send(sql);
    });
}

const COUNT = 'SELECT count(*) AS n, max(id) AS last FROM notes';

describe('SqliteFiles', () => {
  it.each(['wal', 'delete'] as const)(
    'puts the file back under an app that has it open (journal_mode %s)',
    async (mode) => {
      const path = make('app.db', mode);
      const ask = openApp(path);
      await ask(COUNT);
      const files = new SqliteFiles(['app.db'], app, dir, 'base');
      child?.kill('SIGSTOP');
      await files.snapshot();
      child?.kill('SIGCONT');
      for (let run = 0; run < 3; run++) {
        await ask("INSERT INTO notes (text) VALUES ('three')");
        await ask("UPDATE notes SET text = 'changed' WHERE id = 1; CREATE TABLE extra (n)");
        expect(await ask(COUNT)).toEqual([{ n: 3, last: 3 }]);
        child?.kill('SIGSTOP');
        await files.restore();
        child?.kill('SIGCONT');
        expect(await ask(COUNT)).toEqual([{ n: 2, last: 2 }]);
        expect(await ask('SELECT text FROM notes WHERE id = 1')).toEqual([{ text: 'one' }]);
        expect(await ask("SELECT name FROM sqlite_master WHERE name = 'extra'")).toEqual([]);
      }
      if (mode === 'wal') expect(statSync(`${path}-wal`).size).toBe(0);
    },
  );

  it('says when the app holds a lock, and changes nothing', async () => {
    const ask = openApp(make('app.db', 'wal'));
    const files = new SqliteFiles(['app.db'], app, dir, 'base');
    await files.snapshot();
    await ask("BEGIN IMMEDIATE; INSERT INTO notes (text) VALUES ('held')");
    child?.kill('SIGSTOP');
    await expect(files.restore()).rejects.toThrow(SqliteBusyError);
    child?.kill('SIGCONT');
    await ask('COMMIT');
    expect(await ask(COUNT)).toEqual([{ n: 3, last: 3 }]);
    await files.restore();
    expect(await ask(COUNT)).toEqual([{ n: 2, last: 2 }]);
  });

  it('handles several files', async () => {
    const paths = [make('a.db', 'wal'), make('b.db', 'delete')];
    const files = new SqliteFiles(['a.db', './b.db'], app, dir, 'pr');
    await files.snapshot();
    for (const path of paths) {
      const db = new DatabaseSync(path);
      db.exec('DELETE FROM notes');
      db.close();
    }
    await files.restore();
    for (const path of paths) {
      const db = new DatabaseSync(path);
      expect({ ...db.prepare(COUNT).get() }).toEqual({ n: 2, last: 2 });
      db.close();
    }
  });

  it('refuses a file that is missing, outside the app, or not SQLite', async () => {
    const save = (name: string): Promise<void> =>
      new SqliteFiles([name], app, dir, 'base').snapshot();
    await expect(save('none.db')).rejects.toThrow('there is no such file after the seed');
    writeFileSync(join(app, 'text.db'), 'x'.repeat(5000));
    await expect(save('text.db')).rejects.toThrow('not a database');
    const real = join(dir, 'real.db');
    new DatabaseSync(real).close();
    writeFileSync(real, '');
    symlinkSync(real, join(app, 'link.db'));
    await expect(save('link.db')).rejects.toThrow("outside the app's folder");
    await expect(save('../real.db')).rejects.toThrow("outside the app's folder");
  });
});
