/**
 * The note about a machine whose pairs disagree with the others' (spec §13 E11f). Its pairs
 * stay in the result: which machine is the odd one is a guess, so leaving pairs out would be
 * choosing the answer. The disagreement already makes the verdict more careful (E11d).
 */

import { ALPHA, holm, logShiftToPercent, type OddMachineTest, type Scale } from '@pairrun/stats';

export interface MachineTest extends OddMachineTest {
  readonly flow: string;
  readonly metric: string;
  readonly scale: Scale;
  /** The metric's floor, on the difference scale: a smaller disagreement isn't worth a note. */
  readonly floor: number;
}

/** One sentence per machine and metric that disagree, after a Holm correction over all of them. */
export function oddMachineNotes(tests: readonly MachineTest[]): string[] {
  const adjusted = holm(tests.map((test) => test.p));
  return tests
    .filter(
      (test, i) => (adjusted[i] ?? 1) < ALPHA && Math.abs(test.mean - test.others) > test.floor,
    )
    .map((test) => {
      const words = (value: number): string => difference(value, test.scale);
      return `Machine ${String(test.machine)} disagrees with the others on ${test.metric} in "${test.flow}": ${words(test.mean)} there (${String(test.pairs)} pairs), ${words(test.others)} on the rest. Its pairs are kept, and this metric needed a clearer difference because of it.`;
    });
}

function difference(value: number, scale: Scale): string {
  const shown = scale === 'log' ? logShiftToPercent(value) : value;
  const digits = scale === 'log' ? 0 : 3;
  const text = Math.abs(shown).toFixed(digits);
  const sign = Number(text) === 0 ? '±' : shown > 0 ? '+' : '−';
  return `${sign}${text}${scale === 'log' ? '%' : ''}`;
}
