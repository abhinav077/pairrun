import { describe, expect, it } from 'vitest';

import { exactSignedRank, wilcoxonSignedRank } from './wilcoxon.js';

describe('exactSignedRank', () => {
  it('is the same as the exact Wilcoxon test when no two values are equal', () => {
    const d = [0.3, -0.1, 0.25, 0.7, -0.42, 0.9, 1.1, 0.05, 0.6];
    const usual = wilcoxonSignedRank(d);
    const exact = exactSignedRank(d);
    expect(usual.method).toBe('exact');
    expect(exact.pGreater).toBeCloseTo(usual.pGreater, 12);
    expect(exact.pLess).toBeCloseTo(usual.pLess, 12);
  });

  it('counts every way the signs could fall when values are equal', () => {
    // 1, 1, 2 with one minus on a 1: ranks 1.5, 1.5, 3, statistic 4.5; 3 of the 8 sign patterns
    // reach it (all plus, and a minus on either 1), and 7 are at most it.
    const { pGreater, pLess } = exactSignedRank([1, -1, 2]);
    expect(pGreater).toBeCloseTo(3 / 8, 12);
    expect(pLess).toBeCloseTo(7 / 8, 12);
  });

  it('reaches 1/256 with 8 values on one side, equal or not', () => {
    expect(exactSignedRank([1, 1, 1, 2, 2, 3, 3, 3]).pGreater).toBeCloseTo(1 / 256, 12);
    expect(exactSignedRank(Array<number>(8).fill(-1)).pLess).toBeCloseTo(1 / 256, 12);
  });

  it('says nothing without any difference, and leaves zeros out', () => {
    expect(exactSignedRank([0, 0])).toEqual({ pGreater: 1, pLess: 1 });
    expect(exactSignedRank([0, 1, 1])).toEqual(exactSignedRank([1, 1]));
  });
});
