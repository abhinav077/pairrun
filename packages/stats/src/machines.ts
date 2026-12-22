/**
 * Pairs measured on several machines (spec §13 E11d). Both runs of a pair are always on one
 * machine, so what a machine does to both sides still cancels. What's left is the chance that
 * the machines disagree about the difference itself. The machine is a block: a one-way
 * analysis of variance splits the pairs' spread into the part within machines and the part
 * between them, and the larger of the two is the noise.
 */

import { normalCdf } from './normal.js';

export interface MachineSpread {
  /** Standard error of the mean difference, from the larger of the two mean squares. */
  readonly standardError: number;
  /** Variance of the pairs around their own machine's mean. */
  readonly within: number;
  /**
   * How much wider the machines' disagreement makes the uncertainty: 1 when they agree,
   * √(between / within) when they differ by more than their own pairs explain.
   */
  readonly widen: number;
}

/**
 * The spread of `values` with `machines[i]` saying where value i was measured. undefined when
 * there's only one machine, or no machine has two values: then there's nothing to split.
 */
export function machineSpread(
  values: readonly number[],
  machines: readonly number[],
): MachineSpread | undefined {
  if (values.length !== machines.length) {
    throw new Error(
      `every value needs its machine: got ${String(values.length)} values and ${String(machines.length)} machines`,
    );
  }
  const groups = groupBy(values, machines);
  const n = values.length;
  const freedom = n - groups.size;
  if (groups.size < 2 || freedom < 1) return undefined;
  const grand = mean(values);
  let inside = 0;
  let across = 0;
  for (const group of groups.values()) {
    const own = mean(group);
    across += group.length * (own - grand) ** 2;
    for (const value of group) inside += (value - own) ** 2;
  }
  const within = inside / freedom;
  const between = across / (groups.size - 1);
  return {
    standardError: Math.sqrt(Math.max(within, between) / n),
    within,
    widen: between <= within ? 1 : Math.sqrt(between / within),
  };
}

export interface OddMachineTest {
  readonly machine: number;
  readonly pairs: number;
  /** The mean difference on this machine, and on all the others together. */
  readonly mean: number;
  readonly others: number;
  /** Two-sided p-value for "this machine agrees with the others". Not yet corrected. */
  readonly p: number;
}

/** Each machine against all the others together (spec §13 E11f). Empty for fewer than 2. */
export function compareMachines(
  values: readonly number[],
  machines: readonly number[],
): OddMachineTest[] {
  const spread = machineSpread(values, machines);
  if (spread === undefined) return [];
  const groups = groupBy(values, machines);
  const freedom = values.length - groups.size;
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([machine, own]) => {
      const rest = values.filter((_, i) => machines[i] !== machine);
      const difference = mean(own) - mean(rest);
      const error = Math.sqrt(spread.within * (1 / own.length + 1 / rest.length));
      const p = difference === 0 ? 1 : error === 0 ? 0 : studentP(difference / error, freedom);
      return { machine, pairs: own.length, mean: mean(own), others: mean(rest), p };
    });
}

/**
 * Two-sided p-value of Student's t, through Wallace's normal approximation. Within 0.002 of
 * the exact value from 5 degrees of freedom up.
 */
export function studentP(t: number, freedom: number): number {
  const z =
    ((8 * freedom + 1) / (8 * freedom + 3)) * Math.sqrt(freedom * Math.log(1 + (t * t) / freedom));
  return 2 * (1 - normalCdf(z));
}

function groupBy(values: readonly number[], machines: readonly number[]): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  values.forEach((value, i) => {
    const machine = machines[i] ?? 0;
    const group = groups.get(machine);
    if (group === undefined) groups.set(machine, [value]);
    else group.push(value);
  });
  return groups;
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}
