import { describe, expect, it } from 'vitest';

import {
  analyzePairs,
  compareMachines,
  createRandom,
  decideVerdicts,
  machineSpread,
  normalSample,
  standardError,
  studentP,
  threshold,
  type Verdict,
} from './index.js';

describe('machineSpread (E11d)', () => {
  it('has nothing to split on one machine, or with one value per machine', () => {
    expect(machineSpread([1, 2, 3], [1, 1, 1])).toBeUndefined();
    expect(machineSpread([1, 2, 3], [1, 2, 3])).toBeUndefined();
  });

  it('takes the larger mean square of a one-way analysis of variance', () => {
    // Means 2, 5 and 8 around 5: between 27 per degree of freedom, within 1.
    const spread = machineSpread([1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 1, 1, 2, 2, 2, 3, 3, 3]);
    expect(spread?.within).toBeCloseTo(1);
    expect(spread?.widen).toBeCloseTo(Math.sqrt(27));
    expect(spread?.standardError).toBeCloseTo(Math.sqrt(27 / 9));
  });

  it('widens nothing when the machines agree', () => {
    const spread = machineSpread([1, 3, 1, 3, 1, 3], [1, 1, 2, 2, 3, 3]);
    expect(spread).toEqual({ within: 2, widen: 1, standardError: Math.sqrt(2 / 6) });
  });

  it('refuses values without a machine', () => {
    expect(() => machineSpread([1, 2], [1])).toThrow('every value needs its machine');
  });
});

describe('analyzePairs with machines', () => {
  const base = [100, 101, 99, 100, 102, 98, 100, 101];
  const pr = [103, 101, 102, 99, 104, 100, 101, 103];

  it('gives the same numbers as without, on one machine', () => {
    const plain = analyzePairs(base, pr, { scale: 'log', seed: 1 });
    expect(analyzePairs(base, pr, { scale: 'log', seed: 1, machines: base.map(() => 1) })).toEqual(
      plain,
    );
    expect(plain.widen).toBe(1);
    expect(plain.standardError).toBe(standardError(plain.differences));
  });

  it('widens the interval around the same estimate when the machines disagree', () => {
    const machines = [1, 1, 1, 1, 2, 2, 2, 2];
    const odd = pr.map((v, i) => (i < 4 ? v * 1.4 : v));
    const plain = analyzePairs(base, odd, { scale: 'log', seed: 1 });
    const pooled = analyzePairs(base, odd, { scale: 'log', seed: 1, machines });
    expect(pooled.shift).toBe(plain.shift);
    expect(pooled.wilcoxon).toEqual(plain.wilcoxon);
    expect(pooled.widen).toBeGreaterThan(3);
    expect(pooled.interval.low).toBeLessThan(plain.interval.low);
    expect(pooled.interval.high).toBeGreaterThan(plain.interval.high);
    expect(pooled.standardError).toBeGreaterThan(plain.standardError);
  });

  it('has a finite interval when each machine repeats one value, and not the same', () => {
    const pooled = analyzePairs([0, 0, 0, 0], [0, 0, 1, 1], {
      scale: 'diff',
      seed: 1,
      machines: [1, 1, 2, 2],
    });
    expect(Number.isFinite(pooled.interval.low)).toBe(true);
    expect(pooled.interval.low).toBeLessThan(0);
    expect(pooled.interval.high).toBeGreaterThan(1);
  });
});

describe('compareMachines (E11f)', () => {
  it('finds the machine that differs', () => {
    const random = createRandom(4);
    const machines = Array.from({ length: 40 }, (_, i) => 1 + Math.floor(i / 10));
    const values = machines.map((m) => normalSample(random) * 0.1 + (m === 3 ? 0.4 : 0));
    const tests = compareMachines(values, machines);
    expect(tests.map((t) => t.machine)).toEqual([1, 2, 3, 4]);
    expect(tests[2]?.p).toBeLessThan(1e-6);
    expect(tests[2]?.mean).toBeCloseTo(0.4, 0);
    expect(tests[2]?.pairs).toBe(10);
  });

  it('agrees with tables of Student’s t', () => {
    for (const [freedom, t] of [
      [5, 2.571],
      [10, 2.228],
      [36, 2.028],
    ] as const) {
      expect(studentP(t, freedom)).toBeCloseTo(0.05, 2);
      expect(studentP(-t, freedom)).toBe(studentP(t, freedom));
    }
    expect(studentP(4.587, 10)).toBeCloseTo(0.001, 4);
  });
});

describe('verdicts on 4 machines of 10 pairs, simulated', () => {
  const machines = Array.from({ length: 40 }, (_, i) => 1 + Math.floor(i / 10));

  /** How often each verdict comes up, for LCP-like noise and a shift per machine. */
  function verdicts(
    shiftOf: (machine: number, random: () => number) => number,
  ): Map<Verdict, number> {
    const counts = new Map<Verdict, number>();
    const random = createRandom(28);
    for (let run = 0; run < 150; run++) {
      const shifts = [1, 2, 3, 4].map((m) => shiftOf(m, random));
      const pr = machines.map((m) => Math.exp(normalSample(random) * 0.16 + (shifts[m - 1] ?? 0)));
      const a = analyzePairs(
        pr.map(() => 1),
        pr,
        {
          scale: 'log',
          seed: run,
          machines,
          resamples: 400,
        },
      );
      const { delta } = threshold({ floor: Math.log(1.05), runStandardError: a.standardError });
      const [decision] = decideVerdicts([
        {
          id: 'LCP',
          blocking: true,
          pWorse: a.wilcoxon.pGreater,
          pBetter: a.wilcoxon.pLess,
          shift: a.shift,
          interval: a.interval,
          delta,
        },
      ]);
      const verdict = decision?.verdict ?? 'inconclusive';
      counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
    }
    return counts;
  }

  it('gives no false ⛔ when nothing changed, whether or not the machines differ', () => {
    expect(verdicts(() => 0).get('regression') ?? 0).toBe(0);
    expect(verdicts((_, random) => normalSample(random) * 0.05).get('regression') ?? 0).toBe(0);
  });

  it('neither blocks nor passes on one odd machine', () => {
    const counts = verdicts((machine) => (machine === 1 ? 0.4 : 0));
    expect(counts.get('regression') ?? 0).toBe(0);
    expect(counts.get('pass') ?? 0).toBeLessThanOrEqual(8);
  });

  it('still finds a slowdown that is on every machine', () => {
    expect(verdicts(() => Math.log(1.3)).get('regression') ?? 0).toBeGreaterThan(140);
  });
});
