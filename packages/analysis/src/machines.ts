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
  /** The machines' disagreement widened this metric's interval and Δ (E11d). */
  readonly widened: boolean;
}

/**
 * One sentence per metric the machines disagree on, after a Holm correction over all of them. It
 * names the machine that stands out most: the others then differ from the average too, but only
 * because that machine is in it. With two machines there's no telling which one is odd.
 */
export function oddMachineNotes(tests: readonly MachineTest[]): string[] {
  const adjusted = holm(tests.map((test) => test.p));
  const odd = tests.filter(
    (test, i) => (adjusted[i] ?? 1) < ALPHA && Math.abs(test.mean - test.others) > test.floor,
  );
  const worst = new Map<string, MachineTest>();
  for (const test of odd) {
    const key = `${test.flow}\u0000${test.metric}`;
    const sofar = worst.get(key);
    if (sofar === undefined || off(test) > off(sofar)) worst.set(key, test);
  }
  return [...worst.values()].map((test) => {
    const words = (value: number): string => difference(value, test.scale);
    const where = `${test.metric} in "${test.flow}"`;
    const others = tests.filter((t) => t.flow === test.flow && t.metric === test.metric);
    const what =
      others.length === 2
        ? `The two machines disagree on ${where}: ${words(test.mean)} on machine ${String(test.machine)}, ${words(test.others)} on the other.`
        : `Machine ${String(test.machine)} disagrees with the others on ${where}: ${words(test.mean)} there (${String(test.pairs)} pairs), ${words(test.others)} on the rest.`;
    return `${what} All pairs are kept${test.widened ? ', and this metric needed a clearer difference because of it' : ''}.`;
  });
}

function off(test: MachineTest): number {
  return Math.abs(test.mean - test.others);
}

function difference(value: number, scale: Scale): string {
  const shown = scale === 'log' ? logShiftToPercent(value) : value;
  const digits = scale === 'log' ? 0 : 3;
  const text = Math.abs(shown).toFixed(digits);
  const sign = Number(text) === 0 ? '±' : shown > 0 ? '+' : '−';
  return `${sign}${text}${scale === 'log' ? '%' : ''}`;
}
