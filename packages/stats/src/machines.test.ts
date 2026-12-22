import { describe, expect, it } from 'vitest';

import {
  analyzePairs,
  compareMachines,
  createRandom,
  decideVerdicts,
  fTestP,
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

  it('takes the spread between machines that disagree (one-way analysis of variance)', () => {
    // Means 2, 5 and 8 around 5: between 27 per degree of freedom, within 1.
    const spread = machineSpread([1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 1, 1, 2, 2, 2, 3, 3, 3]);
    expect(spread?.within).toBeCloseTo(1);
    expect(spread?.widen).toBeCloseTo(Math.sqrt(27));
    expect(spread?.standardError).toBeCloseTo(Math.sqrt(27 / 9));
  });

  it('counts the pairs as one machine’s when the machines agree', () => {
    const values = [1, 3, 1, 3, 1, 3];
    const spread = machineSpread(values, [1, 1, 2, 2, 3, 3]);
    expect(spread?.widen).toBe(1);
    expect(spread?.within).toBe(2);
    expect(spread?.standardError).toBeCloseTo(standardError(values), 12);
  });

  it('widens only for a difference chance doesn’t explain', () => {
    // Three machines of three pairs: F(2, 6) is significant from 5.14.
    const spread = (step: number) =>
      machineSpread(
        [0, 1, 2].flatMap((m) => [-1, 0, 1].map((v) => v + m * step)),
        [1, 1, 1, 2, 2, 2, 3, 3, 3],
      );
    // Between = 3 · step², within = 1.
    expect(spread(Math.sqrt(5 / 3))?.widen).toBe(1);
    expect(spread(Math.sqrt(5.3 / 3))?.widen).toBeCloseTo(Math.sqrt(5.3));
  });

  it('refuses values without a machine', () => {
    expect(() => machineSpread([1, 2], [1])).toThrow('every value needs its machine');
  });
});

describe('fTestP', () => {
  it('agrees with tables of F at 5% and 1%', () => {
    for (const [above, below, ratio, p] of [
      [1, 10, 4.9646, 0.05],
      [2, 30, 3.3158, 0.05],
      [3, 20, 3.0984, 0.05],
      [3, 36, 2.8663, 0.05],
      [1, 38, 4.0982, 0.05],
      [3, 20, 4.9382, 0.01],
    ] as const) {
      expect(fTestP(ratio, above, below)).toBeCloseTo(p, 4);
    }
  });

  it('is exact where there is a formula: 2 degrees of freedom on top', () => {
    for (const ratio of [0.01, 0.5, 1, 3, 40]) {
      for (const below of [2, 7, 37]) {
        const exact = (1 + (2 * ratio) / below) ** (-below / 2);
        expect(fTestP(ratio, 2, below)).toBeCloseTo(exact, 10);
      }
    }
  });

  it('has an answer at the ends', () => {
    expect(fTestP(0, 3, 36)).toBe(1);
    expect(fTestP(Infinity, 3, 36)).toBe(0);
    expect(fTestP(1, 0, 36)).toBeNaN();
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

  it('gives the same numbers as one machine when the machines agree', () => {
    const plain = analyzePairs(base, pr, { scale: 'log', seed: 1 });
    const pooled = analyzePairs(base, pr, {
      scale: 'log',
      seed: 1,
      machines: [1, 1, 1, 1, 2, 2, 2, 2],
    });
    expect(pooled.standardError).toBeCloseTo(plain.standardError, 12);
    expect({ ...pooled, standardError: 0 }).toEqual({ ...plain, standardError: 0 });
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
