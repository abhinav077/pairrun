/**
 * Spec C9: the drift check's trend test. It must agree with
 * `scipy.stats.kendalltau(numpy.arange(n), values, method='asymptotic')` on the 30 series
 * in fixtures/scipy.json, which come from scripts/make_fixtures.py (run by hand).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { trendTest, type TrendResult } from './trend.js';

interface TrendSeries {
  id: string;
  values: number[];
  tau: number;
  p: number;
}

interface Fixtures {
  trend: { seed: number; series: TrendSeries[] };
}

const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/scipy.json', import.meta.url), 'utf8'),
) as Fixtures;

const DECIMALS = 4;

/** The test's result for `values`, failing the test if there is none. */
function tested(values: readonly number[]): TrendResult {
  const result = trendTest(values);
  if (result === undefined) throw new Error(`expected a trend result for [${values.join(', ')}]`);
  return result;
}

describe('trend test agrees with SciPy (C9)', () => {
  it('has the 30 series', () => {
    expect(fixtures.trend.series).toHaveLength(30);
  });

  it.each(fixtures.trend.series)('$id', (series) => {
    const result = tested(series.values);
    expect(result.n).toBe(series.values.length);
    expect(result.tau).toBeCloseTo(series.tau, DECIMALS);
    expect(result.p).toBeCloseTo(series.p, DECIMALS);
  });
});

describe('trend test (C9)', () => {
  it('cannot test fewer than 3 values', () => {
    expect(trendTest([])).toBeUndefined();
    expect(trendTest([1200])).toBeUndefined();
    expect(trendTest([1200, 1300])).toBeUndefined();
  });

  it('cannot test values that are all the same', () => {
    expect(trendTest([5, 5, 5, 5])).toBeUndefined();
    // A CLS series where nothing ever shifted.
    expect(trendTest([0, 0, 0, 0, 0, 0])).toBeUndefined();
  });

  it('cannot test a series with a NaN in it', () => {
    expect(trendTest([1200, 1300, Number.NaN, 1250])).toBeUndefined();
  });

  it('finds a strictly rising series of 20', () => {
    const rising = Array.from({ length: 20 }, (_, run) => 1000 + 10 * run);
    const result = tested(rising);
    expect(result.tau).toBe(1);
    expect(result.z).toBeGreaterThan(0);
    expect(result.p).toBeLessThan(0.001);
  });

  it('finds a strictly falling series of 20', () => {
    const falling = Array.from({ length: 20 }, (_, run) => 1000 - 10 * run);
    const result = tested(falling);
    expect(result.tau).toBe(-1);
    expect(result.z).toBeLessThan(0);
    expect(result.p).toBeLessThan(0.001);
  });

  it('never gives a negative p-value, even for very strong trends', () => {
    // Far out in the normal tail, rounding once pushed p just below 0 (from about 60 values).
    for (const n of [60, 100, 200, 400]) {
      const p = tested(Array.from({ length: n }, (_, run) => run)).p;
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThan(1e-12);
    }
  });

  it('sees no trend in a series that goes up and comes back down', () => {
    // One pair rises, one falls, one is tied: the score is 0.
    expect(tested([1, 2, 1])).toEqual({ n: 3, tau: 0, z: 0, p: 1 });
  });

  it('allows for ties, as in a CLS series of 0, 0, 0.012', () => {
    // Two pairs rise and one is tied, so tau-b = 2 / √(3 × 2). SciPy agrees on both numbers.
    const result = tested([0, 0, 0.012]);
    expect(result.tau).toBeCloseTo(2 / Math.sqrt(6), 12);
    expect(result.p).toBeCloseTo(0.22067136191984693, 12);
  });
});
