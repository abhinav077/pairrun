import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runUninstall } from './uninstall-command.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoWithPairrun(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-uninstall-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  for (const path of [
    '.github/workflows/pairrun-measure.yml',
    '.github/workflows/pairrun-report.yml',
    '.github/workflows/pairrun-calibrate.yml',
    '.github/workflows/pairrun-warm.yml',
    '.github/workflows/pairrun-command.yml',
    '.github/workflows/pairrun-trend.yml',
    '.github/workflows/pairrun-pages.yml',
    '.github/pairrun-badge.json',
    '.github/workflows/ci.yml',
    'pairrun.yml',
  ]) {
    writeFileSync(join(dir, path), 'x\n');
  }
  return dir;
}

describe('pairrun uninstall', () => {
  it('removes the stubs and pairrun.yml, and the required check', async () => {
    const dir = repoWithPairrun();
    const calls: string[] = [];
    let out = '';
    const code = await runUninstall(
      { configFile: 'pairrun.yml', yes: true },
      {
        cwd: dir,
        stdout: (text) => (out += text),
        stderr: (text) => (out += text),
        gh: (args) => {
          calls.push(args.join(' '));
          if (args[0] === 'repo') return 'me/app main\n';
          if (args.includes('DELETE')) return '[]';
          return 'ci\npairrun\n';
        },
      },
    );
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'pairrun.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-measure.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-calibrate.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-warm.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-command.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-trend.yml'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/pairrun-pages.yml'))).toBe(false);
    expect(out).toContain('The results page stays online');
    expect(existsSync(join(dir, '.github/pairrun-badge.json'))).toBe(false);
    expect(existsSync(join(dir, '.github/workflows/ci.yml'))).toBe(true);
    expect(calls.at(-1)).toBe(
      'api --method DELETE repos/me/app/branches/main/protection/required_status_checks/contexts -f contexts[]=pairrun',
    );
    expect(out).toContain('Removed "pairrun"');
  });

  it("says what to do by hand when gh can't help", async () => {
    const dir = repoWithPairrun();
    let out = '';
    await runUninstall(
      { configFile: 'pairrun.yml', yes: true },
      {
        cwd: dir,
        stdout: (text) => (out += text),
        stderr: (text) => (out += text),
        gh: () => {
          throw new Error('gh: not logged in');
        },
      },
    );
    expect(out).toContain('Settings → Branches');
  });
});
