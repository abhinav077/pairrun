import * as os from 'node:os';

import { describe, expect, it } from 'vitest';

import {
  createSpeedCheck,
  flagOffSpeed,
  machineInfo,
  parseStealMs,
  readStealMs,
} from './machine.js';

describe('machineInfo', () => {
  it('tells GitHub-hosted, self-hosted, other CI and local machines apart', () => {
    const runner = (env: NodeJS.ProcessEnv): string => machineInfo(env).runner;
    // GitHub Actions sets CI=true as well, so its own variables must win.
    const github = { GITHUB_ACTIONS: 'true', CI: 'true' };
    expect(runner({ ...github, RUNNER_ENVIRONMENT: 'github-hosted' })).toBe('github-hosted');
    expect(runner({ ...github, RUNNER_ENVIRONMENT: 'self-hosted' })).toBe('self-hosted');
    expect(runner({ GITHUB_ACTIONS: 'true' })).toBe('github-hosted');
    expect(runner({ CI: 'true' })).toBe('ci');
    expect(runner({ CI: '1' })).toBe('ci');
    expect(runner({ CI: 'false' })).toBe('local');
    expect(runner({})).toBe('local');
  });

  it('describes this machine with sensible values', () => {
    const info = machineInfo({});
    expect(info.cpuModel).not.toBe('');
    expect(info.cpuModel).toBe(info.cpuModel.trim());
    expect(Number.isInteger(info.vcpus)).toBe(true);
    expect(info.vcpus).toBeGreaterThanOrEqual(1);
    expect(info.memoryGb).toBeGreaterThan(0);
    expect(String(info.memoryGb)).toMatch(/^\d+(\.\d)?$/);
    expect(info.os).toBe(`${os.type()} ${os.release()} ${os.arch()}`);
    expect(info.node).toBe(process.version);
  });
});

describe('parseStealMs', () => {
  it('reads the steal column of the all-CPUs line and turns ticks into ms', () => {
    // Columns: user nice system idle iowait irq softirq steal guest guest_nice. Steal is 12 ticks.
    const procStat = [
      'cpu  4705 356 584 3699 23 23 0 12 0 0',
      'cpu0 4705 356 584 3699 23 23 0 12 0 0',
      'intr 114930548 113199788 3 0 5 263 0 4',
    ].join('\n');
    expect(parseStealMs(procStat)).toBe(120);
  });

  it('needs only the first 8 numbers', () => {
    expect(parseStealMs('cpu  1 2 3 4 5 6 7 8\n')).toBe(80);
  });

  it('gives undefined without an all-CPUs line or with too few numbers', () => {
    expect(parseStealMs('')).toBeUndefined();
    expect(parseStealMs('cpu0 4705 356 584 3699 23 23 0 12 0 0\n')).toBeUndefined();
    expect(parseStealMs('cpu  4705 356 584 3699 23 23 0\n')).toBeUndefined();
    expect(parseStealMs('cpu  4705 356 584 3699 23 23 0 twelve\n')).toBeUndefined();
  });
});

describe('readStealMs', () => {
  it.runIf(process.platform === 'linux')('reads a steal time that never goes down', () => {
    const first = readStealMs();
    const second = readStealMs();
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThanOrEqual(first ?? 0);
  });

  it.skipIf(process.platform === 'linux')('gives undefined where there is no /proc/stat', () => {
    expect(readStealMs()).toBeUndefined();
  });
});

describe('createSpeedCheck', () => {
  it('calibrates a fixed amount of work and times it', () => {
    const check = createSpeedCheck(20);
    expect(Number.isInteger(check.iterations)).toBe(true);
    expect(check.iterations).toBeGreaterThan(0);
    const ms = check.run();
    // Loose bounds, because other programs share this machine. Over 1 ms shows the work
    // really runs (it wasn't skipped as unused); under 500 ms shows calibration roughly worked.
    expect(ms).toBeGreaterThan(1);
    expect(ms).toBeLessThan(500);
  });

  it('rejects a target time that is not above 0', () => {
    expect(() => createSpeedCheck(0)).toThrow(/above 0 ms/);
    expect(() => createSpeedCheck(-5)).toThrow(/above 0 ms/);
    expect(() => createSpeedCheck(Number.NaN)).toThrow(/above 0 ms/);
    expect(() => createSpeedCheck(Infinity)).toThrow(/above 0 ms/);
  });
});

describe('flagOffSpeed', () => {
  it('flags checks more than 20% away from the median, slower or faster', () => {
    expect(flagOffSpeed([50, 51, 49, 70, 30, 50])).toEqual([
      false,
      false,
      false,
      true,
      true,
      false,
    ]);
  });

  it('does not flag a check exactly 20% away', () => {
    expect(flagOffSpeed([50, 60, 40, 50, 50])).toEqual([false, false, false, false, false]);
  });

  it('flags nothing with fewer than 3 checks', () => {
    expect(flagOffSpeed([])).toEqual([]);
    expect(flagOffSpeed([10])).toEqual([false]);
    expect(flagOffSpeed([10, 100])).toEqual([false, false]);
  });

  it('uses the mean of the two middle checks when the count is even', () => {
    // The median is 110 (between 100 and 120), so 20% is 22: 135 is 25 away and 80 is 30 away.
    // Using 100 or 120 alone as the middle would flag a different set.
    const checks = [135, 80, 120, 100];
    expect(flagOffSpeed(checks)).toEqual([true, true, false, false]);
    expect(checks).toEqual([135, 80, 120, 100]);
  });

  it('takes another tolerance', () => {
    expect(flagOffSpeed([50, 53, 47, 50], 0.05)).toEqual([false, true, true, false]);
  });
});
