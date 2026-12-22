/** Small file helpers for init's detection. Nothing here throws. */

import { readdirSync, readFileSync, statSync } from 'node:fs';

/** A file's text; empty when it is missing, or too big to be source or settings. */
export function readText(path: string): string {
  return readTextUpTo(path, 200_000);
}

/** The same with a limit of its own, for a file that is big by nature (a lock file). */
export function readTextUpTo(path: string, limit: number): string {
  try {
    return statSync(path).size > limit ? '' : readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** The names in a folder; none when there is no such folder. */
export function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** The folders in a folder, hidden ones left out; none when there is no such folder. */
export function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
