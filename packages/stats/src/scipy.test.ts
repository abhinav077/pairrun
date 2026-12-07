/**
 * Spec E10: the TypeScript statistics must agree with SciPy on 50 fixed datasets.
 * The reference answers come from scripts/make_fixtures.py (run by hand).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { pairDifferences, type Scale } from './analyze.js';
import { bcaInterval } from './bootstrap.js';
import { benjaminiHochberg, holm } from './corrections.js';
import { hodgesLehmann } from './hodges-lehmann.js';
import { seedFromString } from './random.js';
import { wilcoxonSignedRank } from './wilcoxon.js';

interface Dataset {
  id: string;
  kind: 'clean' | 'large' | 'ties' | 'cls';
  scale: Scale;
  base: number[];
  pr: number[];
  hodgesLehmann: number;
  bca95: [number, number] | null;
  wilcoxon: {
    method: 'exact' | 'approx';
    n: number;
    statistic: number;
    pGreater: number;
    pLess: number;
    pTwoSided: number;
  } | null;
}

interface Fixtures {
  datasets: Dataset[];
  corrections: { p: number[]; holm: number[]; bh: number[] }[];
}

const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/scipy.json', import.meta.url), 'utf8'),
) as Fixtures;

const DECIMALS = 4;

describe('agreement with SciPy', () => {
  it('has the 50 datasets the spec asks for', () => {
    expect(fixtures.datasets).toHaveLength(50);
  });

  describe.each(fixtures.datasets)('$id', (dataset) => {
    const d = pairDifferences(dataset.base, dataset.pr, dataset.scale);

    it('Wilcoxon signed-rank matches scipy.stats.wilcoxon', () => {
      const result = wilcoxonSignedRank(d);
      const expected = dataset.wilcoxon;
      if (expected === null) {
        expect(result.n).toBe(0);
        return;
      }
      expect(result.method).toBe(expected.method);
      expect(result.n).toBe(expected.n);
      expect(result.statistic).toBeCloseTo(expected.statistic, DECIMALS);
      expect(result.pGreater).toBeCloseTo(expected.pGreater, DECIMALS);
      expect(result.pLess).toBeCloseTo(expected.pLess, DECIMALS);
      expect(result.pTwoSided).toBeCloseTo(expected.pTwoSided, DECIMALS);
    });

    it('Hodges-Lehmann matches the NumPy reference', () => {
      expect(hodgesLehmann(d)).toBeCloseTo(dataset.hodgesLehmann, DECIMALS);
    });
  });

  it('BCa interval width agrees with scipy.stats.bootstrap (2% on average, 10% each)', () => {
    // SciPy used 20,000 resamples; we use the real setting, 2,000. Our widths wobble a little
    // from Monte Carlo error, so the check is: no bias on average, and no dataset far off.
    const ratios = fixtures.datasets.flatMap((dataset) => {
      if (dataset.bca95 === null) return [];
      const [low, high] = dataset.bca95;
      const d = pairDifferences(dataset.base, dataset.pr, dataset.scale);
      const ours = bcaInterval(d, hodgesLehmann, { seed: seedFromString(dataset.id) });
      return [(ours.high - ours.low) / (high - low)];
    });
    expect(ratios.length).toBeGreaterThanOrEqual(25);
    const mean = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
    expect(Math.abs(mean - 1)).toBeLessThan(0.02);
    for (const ratio of ratios) expect(Math.abs(ratio - 1)).toBeLessThan(0.1);
  });

  describe.each(fixtures.corrections)('corrections for $p.length p-values', (testCase) => {
    it('Holm matches', () => {
      holm(testCase.p).forEach((value, i) => {
        expect(value).toBeCloseTo(testCase.holm[i] ?? Number.NaN, 10);
      });
    });

    it('Benjamini-Hochberg matches scipy.stats.false_discovery_control', () => {
      benjaminiHochberg(testCase.p).forEach((value, i) => {
        expect(value).toBeCloseTo(testCase.bh[i] ?? Number.NaN, 10);
      });
    });
  });
});
