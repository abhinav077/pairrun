import { describe, expect, it } from 'vitest';

import {
  analyzeMemory,
  growthPerLoop,
  slope,
  type MemorySampleRun,
  type MemorySamples,
} from './memory.js';

/** Six readings: `start` MB, 3 MB more once the first loop has filled caches, then `perLoop` MB a loop. */
function readings(perLoop: number, wobble: readonly number[] = [], start = 20): number[] {
  return [0, 1, 2, 3, 4, 5].map(
    (loop) => start + (loop === 0 ? 0 : 3) + perLoop * loop + (wobble[loop] ?? 0),
  );
}

/** Five pairs of runs, base growing `base` and the PR `pr` MB per loop, each run a bit off. */
function samples(base: number, pr: number): MemorySamples {
  const runs: MemorySampleRun[] = [];
  for (let pair = 0; pair < 5; pair++) {
    const wobble = [0, 0.01 * pair, -0.02, 0.015 * pair, 0, -0.01 * pair];
    runs.push({ side: 'base', pair, heapMb: readings(base, wobble) });
    runs.push({
      side: 'pr',
      pair,
      heapMb: readings(
        pr,
        wobble.map((w) => -w),
      ),
    });
  }
  return { flow: 'browse', runs };
}

describe('slope', () => {
  it('fits a straight line through equally spaced readings', () => {
    expect(slope([1, 2, 3, 4])).toBeCloseTo(1);
    expect(slope([5, 5, 5])).toBe(0);
    expect(slope([4, 3, 2])).toBeCloseTo(-1);
    expect(slope([0, 2, 1, 3])).toBeCloseTo(0.8);
    expect(slope([7])).toBeUndefined();
  });

  it('leaves out the first loop, which loads the page', () => {
    // A 50 MB first loop would otherwise look like growth.
    expect(growthPerLoop([10, 60, 61, 62, 63, 64])).toBeCloseTo(1);
    expect(growthPerLoop([10, 60, 61])).toBeUndefined();
  });
});

describe('analyzeMemory', () => {
  it('warns when the PR leaks about 1 MB per loop and base does not', () => {
    const { result, notes } = analyzeMemory(samples(0, 1), 'seed');
    expect(notes).toEqual([]);
    expect(result).toMatchObject({ flow: 'browse', pairs: 5, verdict: 'warning' });
    expect(result?.pr).toBeCloseTo(1, 1);
    expect(result?.base).toBeCloseTo(0, 1);
    expect(result?.shift).toBeCloseTo(1, 1);
    expect(result?.delta).toBeGreaterThanOrEqual(0.5);
    expect(result?.pWorse).toBeLessThan(0.05);
  });

  it('passes a PR that grows within ±0.1 MB per loop, whatever base does', () => {
    expect(analyzeMemory(samples(0, 0.05), 'seed').result?.verdict).toBe('pass');
    expect(analyzeMemory(samples(-2, 0.08), 'seed').result?.verdict).toBe('pass');
    expect(analyzeMemory(samples(0, 0), 'seed').result?.verdict).toBe('pass');
  });

  it('passes growth below the 0.5 MB floor, and a PR that grows as much as base', () => {
    expect(analyzeMemory(samples(0, 0.3), 'seed').result?.verdict).toBe('pass');
    expect(analyzeMemory(samples(2, 2), 'seed').result?.verdict).toBe('pass');
  });

  it("doesn't warn when the PR grows more in only some runs", () => {
    const mixed = samples(0, 1);
    const runs = mixed.runs.map((run) =>
      run.side === 'pr' && run.pair % 2 === 0 ? { ...run, heapMb: readings(-0.5) } : run,
    );
    expect(analyzeMemory({ ...mixed, runs }, 'seed').result?.verdict).not.toBe('warning');
  });

  it('leaves out pairs with a failed run, and says so', () => {
    const leak = samples(0, 1);
    const runs = leak.runs.map((run) =>
      run.side === 'base' && run.pair === 2
        ? { ...run, heapMb: [20, 23], failure: { message: 'Timeout' } }
        : run,
    );
    const { result, notes } = analyzeMemory({ ...leak, runs }, 'seed');
    expect(result?.pairs).toBe(4);
    // 4 pairs can't reach p < 0.05 with Wilcoxon (smallest p is 1/16).
    expect(result?.verdict).toBe('inconclusive');
    expect(notes).toEqual([
      '"browse" failed in 1 memory run; its pair was left out of the memory check.',
    ]);
  });

  it('gives only a note when the check stopped or too few pairs finished', () => {
    expect(
      analyzeMemory(
        { flow: 'browse', runs: [], stopped: 'no link on /products/a leads back to /' },
        's',
      ),
    ).toEqual({
      notes: [`Memory growth in "browse" wasn't checked: no link on /products/a leads back to /.`],
    });
    const one = samples(0, 1).runs.filter((run) => run.pair === 0);
    expect(analyzeMemory({ flow: 'browse', runs: one }, 's')).toEqual({
      notes: [
        `Memory growth in "browse" wasn't compared: 1 memory run pair finished on both sides, and it needs 2.`,
      ],
    });
  });

  it('checks only the server when the pages load whole (D4.3)', () => {
    const why = 'loop 2 loaded a whole new page';
    const runs = samples(0, 1).runs.map((run) => ({
      ...run,
      heapMb: [],
      serverHeapMb: run.heapMb,
      browserNotLooped: why,
    }));
    const memory = { flow: 'notes', runs };
    expect(analyzeMemory(memory, 's')).toEqual({
      notes: [
        `Memory growth in "notes" wasn't checked in the browser: ${why}. The server's memory was.`,
      ],
    });
    expect(analyzeMemory(memory, 's', 'server').result?.verdict).toBe('warning');
  });

  it('gives the same interval for the same seed', () => {
    const a = analyzeMemory(samples(0, 1), 'abc').result;
    const b = analyzeMemory(samples(0, 1), 'abc').result;
    expect(a?.interval).toEqual(b?.interval);
  });
});
