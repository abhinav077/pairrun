import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { main } from './main.js';
import { pairrunVersion } from './version.js';

const cliVersion = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

describe('pairrun --version', () => {
  it("prints packages/cli's version", async () => {
    for (const flag of ['--version', '-v', 'version']) {
      const out: string[] = [];
      const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => out.push(t) };
      expect(await main([flag], io)).toBe(0);
      expect(out.join('')).toBe(`${cliVersion}\n`);
    }
  });

  it('finds the published package.json from a bundled chunk, skipping other package.json files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-version-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"pairrun","version":"9.8.7"}');
      mkdirSync(join(dir, 'dist', 'action'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'action', 'package.json'), '{"type":"module"}');
      const chunk = pathToFileURL(join(dir, 'dist', 'action', 'chunk.js')).href;
      expect(pairrunVersion(chunk)).toBe('9.8.7');
      expect(pairrunVersion(pathToFileURL(join(dir, 'dist', 'bin.js')).href)).toBe('9.8.7');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says unknown when no pairrun package.json is found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-version-'));
    try {
      expect(pairrunVersion(pathToFileURL(join(dir, 'a', 'b.js')).href)).toBe('unknown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
