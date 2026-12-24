/**
 * Saves an app's SQLite files after the seed and puts them back before every run (spec §13 M39,
 * C5), both with SQLite's own backup function. The app keeps its files open: copying bytes over
 * them could mix with what it has in memory, while this way it sees a change like any other.
 */

import { existsSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/** The frozen app is in the middle of a write to the file. */
export class SqliteBusyError extends Error {
  override name = 'SqliteBusyError';
}

/** SQLite's codes for "someone else holds the lock": SQLITE_BUSY and SQLITE_LOCKED. */
const LOCKED = new Set([5, 6]);

type Sqlite = typeof import('node:sqlite');

export class SqliteFiles {
  readonly #files: readonly { readonly name: string; readonly saved: string }[];
  readonly #appDir: string;

  /** `files` are relative to `appDir`; the saved copies go into `workDir`, as `<side>-<n>.sqlite`. */
  constructor(files: readonly string[], appDir: string, workDir: string, side: string) {
    this.#appDir = appDir;
    this.#files = files.map((name, index) => ({
      name,
      saved: join(workDir, `${side}-${String(index)}.sqlite`),
    }));
  }

  /** The saved copies, to remove at the end. */
  get saved(): readonly string[] {
    return this.#files.map(({ saved }) => saved);
  }

  async snapshot(): Promise<void> {
    const { backup, DatabaseSync } = await loadSqlite();
    for (const { name, saved } of this.#files) {
      const path = this.#path(name);
      try {
        whenFree(DatabaseSync, path);
        const file = new DatabaseSync(path);
        try {
          await backup(file, saved);
        } finally {
          file.close();
        }
      } catch (error) {
        throw failed(`couldn't save ${name}`, error);
      }
    }
  }

  /** Resolves with how long it took, in ms. Throws SqliteBusyError when the app holds a lock. */
  async restore(): Promise<number> {
    const { backup, DatabaseSync } = await loadSqlite();
    const started = performance.now();
    for (const { name, saved } of this.#files) {
      const path = this.#path(name);
      try {
        // backup() would wait for a lock for ever, and the app that holds it is frozen.
        whenFree(DatabaseSync, path);
        const source = new DatabaseSync(saved);
        try {
          await backup(source, path, { rate: 100_000 });
        } finally {
          source.close();
        }
        // The copy is in the write-ahead log now, if the app uses one: the app's next write would
        // have to move all of it into the file, during the run.
        const file = new DatabaseSync(path);
        try {
          file.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } finally {
          file.close();
        }
      } catch (error) {
        throw failed(`couldn't put ${name} back`, error);
      }
    }
    return performance.now() - started;
  }

  /** The file, only when it is there and in the app's own folder: a link could lead to a real one. */
  #path(name: string): string {
    const path = resolve(this.#appDir, name);
    if (!existsSync(path)) {
      throw new Error(
        `app.sqlite names ${name}, but there is no such file after the seed. Give its path relative to pairrun.yml`,
      );
    }
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(this.#appDir) + sep)) {
      throw new Error(
        `app.sqlite names ${name}, which is outside the app's folder. pairrun only puts back files in its own copy of the app`,
      );
    }
    return real;
  }
}

/** Throws when another process holds a lock that a write would wait for. */
function whenFree(DatabaseSync: Sqlite['DatabaseSync'], path: string): void {
  const file = new DatabaseSync(path, { timeout: 0 });
  try {
    file.exec('BEGIN EXCLUSIVE; ROLLBACK');
  } finally {
    file.close();
  }
}

function failed(what: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof Error && 'errcode' in error ? Number(error.errcode) : 0;
  // The low byte is the kind; the rest says more about it.
  return LOCKED.has(code & 0xff)
    ? new SqliteBusyError(`${what}: the app is writing to it`, { cause: error })
    : new Error(`${what}: ${message}`, { cause: error });
}

/** Node's own SQLite. Loading it prints a warning that says nothing about the user's app. */
async function loadSqlite(): Promise<Sqlite> {
  const warn = Reflect.get(process, 'emitWarning') as (...args: unknown[]) => void;
  process.emitWarning = (...args: unknown[]) => {
    if (!String(args[0]).includes('SQLite')) warn.apply(process, args);
  };
  try {
    return await import('node:sqlite');
  } finally {
    process.emitWarning = warn;
  }
}
