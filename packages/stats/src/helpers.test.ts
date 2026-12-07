import { describe, expect, it } from 'vitest';

import {
  analyzePairs,
  logShiftToPercent,
  pairDifferences,
  percentToLogShift,
  standardError,
} from './analyze.js';
import { bcaInterval, percentile } from './bootstrap.js';
import { hodgesLehmann, median } from './hodges-lehmann.js';
import { normalCdf, normalQuantile } from './normal.js';
import { createRandom, seedFromString } from './random.js';
import { wilcoxonSignedRank } from './wilcoxon.js';

describe('normal distribution', () => {
  it('matches known values', () => {
    expect(normalCdf(0)).toBe(0.5);
    expect(normalCdf(1.959963984540054)).toBeCloseTo(0.975, 14);
    expect(normalCdf(-3)).toBeCloseTo(0.0013498980316301, 14);
    expect(normalQuantile(0.975)).toBeCloseTo(1.959963984540054, 12);
    expect(normalQuantile(0.001)).toBeCloseTo(-3.090232306167813, 12);
    expect(normalQuantile(0)).toBe(-Infinity);
  });

  it('quantile inverts the cdf', () => {
    for (const p of [1e-10, 0.01, 0.2, 0.5, 0.77, 0.999]) {
      expect(normalCdf(normalQuantile(p))).toBeCloseTo(p, 14);
    }
  });
});

describe('seeded random', () => {
  it('repeats for the same seed and differs for another', () => {
    const a = createRandom(seedFromString('abc123'));
    const b = createRandom(seedFromString('abc123'));
    const c = createRandom(seedFromString('abc124'));
    const first = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(first);
    expect([c(), c(), c()]).not.toEqual(first);
    for (const x of first) expect(x >= 0 && x < 1).toBe(true);
  });
});

describe('median and Hodges-Lehmann', () => {
  it('finds medians of odd and even lengths', () => {
    expect(median(Float64Array.from([5, 1, 3]))).toBe(3);
    expect(median(Float64Array.from([4, 1, 3, 2]))).toBe(2.5);
    expect(median(Float64Array.from([2, 2, 2, 2]))).toBe(2);
  });

  it('shrugs off one big outlier', () => {
    expect(hodgesLehmann([0.01, 0.02, 0.03, 0.02, 0.01, 5])).toBeLessThan(0.05);
  });
});

describe('Wilcoxon edge cases', () => {
  it('finds nothing when every difference is zero', () => {
    const result = wilcoxonSignedRank([0, 0, 0]);
    expect(result).toMatchObject({ n: 0, pGreater: 1, pLess: 1 });
  });

  it('gives the smallest exact p-value when every pair is slower', () => {
    const result = wilcoxonSignedRank(Array.from({ length: 10 }, (_, i) => (i + 1) / 100));
    expect(result.method).toBe('exact');
    expect(result.pGreater).toBeCloseTo(1 / 1024, 12);
  });
});

describe('bootstrap', () => {
  const data = [0.03, -0.01, 0.05, 0.02, 0.04, 0.0, 0.06, 0.01, 0.03, 0.02, -0.02, 0.05];

  it('gives the same interval for the same seed', () => {
    const one = bcaInterval(data, hodgesLehmann, { seed: 42 });
    const two = bcaInterval(data, hodgesLehmann, { seed: 42 });
    expect(one).toEqual(two);
    expect(one.low).toBeLessThan(hodgesLehmann(data));
    expect(one.high).toBeGreaterThan(hodgesLehmann(data));
  });

  it('copes with data that never varies', () => {
    expect(bcaInterval([0.1, 0.1, 0.1, 0.1], hodgesLehmann, { seed: 1 })).toEqual({
      low: 0.1,
      high: 0.1,
    });
  });

  it('interpolates percentiles like NumPy', () => {
    const sorted = Float64Array.from([1, 2, 3, 4]);
    expect(percentile(sorted, 0.5)).toBe(2.5);
    expect(percentile(sorted, 0)).toBe(1);
    expect(percentile(sorted, 1)).toBe(4);
  });
});

describe('analyzePairs', () => {
  it('reports a 10% slowdown as about 10%', () => {
    const base = [100, 102, 98, 101, 99, 100, 103, 97, 100, 101];
    const pr = base.map((b, i) => b * 1.1 * (1 + ((i % 3) - 1) / 200));
    const result = analyzePairs(base, pr, { scale: 'log', seed: 7 });
    expect(logShiftToPercent(result.shift)).toBeCloseTo(10, 0);
    expect(result.wilcoxon.pGreater).toBeLessThan(0.01);
    expect(result.interval.low).toBeGreaterThan(0);
  });

  it('refuses unpaired or non-positive timings', () => {
    expect(() => pairDifferences([1, 2], [1], 'log')).toThrow(/paired/);
    expect(() => pairDifferences([1, 0], [1, 1], 'log')).toThrow(/positive/);
    expect(pairDifferences([0, 0.1], [0.05, 0.1], 'diff')).toEqual([0.05, 0]);
  });

  it('converts between percentages and log shifts', () => {
    expect(logShiftToPercent(percentToLogShift(5))).toBeCloseTo(5, 12);
    expect(standardError([1, 2, 3, 4])).toBeCloseTo(Math.sqrt(5 / 3 / 4), 12);
  });
});
