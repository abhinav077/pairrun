import { describe, expect, it } from 'vitest';

import { ConfigError } from './compare-command.js';
import { main } from './main.js';
import { parseWarmArgs, WARM_USAGE } from './warm-command.js';

describe('pairrun warm (C1b)', () => {
  it('reads its options, with HEAD and pairrun.yml by default', () => {
    expect(parseWarmArgs([])).toEqual({ ref: 'HEAD', configFile: 'pairrun.yml' });
    expect(
      parseWarmArgs([
        '--ref',
        'main',
        '--config',
        'app/pairrun.yml',
        '--build-cache',
        '/b',
        '--coverage-cache',
        '/c',
      ]),
    ).toEqual({
      ref: 'main',
      configFile: 'app/pairrun.yml',
      buildCache: '/b',
      coverageCache: '/c',
    });
    expect(parseWarmArgs(['--help'])).toBe('help');
    expect(() => parseWarmArgs(['--pairs', '3'])).toThrow(ConfigError);
  });

  it('is listed in the help, and shows its own usage', async () => {
    const out: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => out.push(t) };
    expect(await main(['--help'], io)).toBe(0);
    expect(out.join('')).toContain('  warm ');
    out.length = 0;
    expect(await main(['warm', '--help'], io)).toBe(0);
    expect(out.join('')).toBe(`${WARM_USAGE}\n`);
    out.length = 0;
    expect(await main(['warm', '--nope'], io)).toBe(4);
    expect(out.join('')).toContain('Usage: pairrun warm');
  });
});
