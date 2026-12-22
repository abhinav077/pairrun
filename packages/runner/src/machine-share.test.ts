import { describe, expect, it } from 'vitest';

import { firstSide, machineDuties, pairsPerMachine, parseMachineShare } from './machine-share.js';

describe('a machine’s share (E11b)', () => {
  it('reads 2/4', () => {
    expect(parseMachineShare('2/4')).toEqual({ index: 2, of: 4 });
    for (const bad of ['', '2', '0/4', '5/4', '1/1', '1/5', '1/4 ', '-1/4', '01/4', 'a/b']) {
      expect(parseMachineShare(bad), bad).toBeUndefined();
    }
  });

  it('splits the pairs evenly, always an even number', () => {
    expect([1, 2, 3, 4].map((of) => pairsPerMachine(40, of))).toEqual([40, 20, 14, 10]);
    expect([2, 3, 4].map((of) => pairsPerMachine(24, of))).toEqual([12, 8, 6]);
    expect(pairsPerMachine(2, 4)).toBe(2);
    expect(pairsPerMachine(25, 2)).toBe(14);
  });

  it('starts every second machine with the PR, and one machine alone with base (E11k)', () => {
    expect([1, 2, 3, 4].map((index) => firstSide({ index, of: 4 }))).toEqual([
      'base',
      'pr',
      'base',
      'pr',
    ]);
    expect(firstSide(undefined)).toBe('base');
  });

  it('gives each duty to exactly one machine', () => {
    for (const of of [2, 3, 4]) {
      const all = Array.from({ length: of }, (_, i) => machineDuties({ index: i + 1, of }));
      for (const duty of ['diagnostics', 'load', 'memory'] as const) {
        expect(all.filter((d) => d[duty])).toHaveLength(1);
      }
      // The load run loads the calls the diagnostic runs saw.
      expect(all.every((d) => d.load === d.diagnostics)).toBe(true);
    }
    expect(machineDuties(undefined)).toEqual({ diagnostics: true, load: true, memory: true });
  });
});
