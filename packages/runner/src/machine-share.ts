/** One machine's part of a comparison split over several (spec §13 E11). */

/** `2/4`: this is machine 2 of 4. */
export interface MachineShare {
  /** From 1. */
  readonly index: number;
  readonly of: number;
}

/** More machines mostly repeat the build, and shares of 5 pairs are too short (§13 M28). */
export const MAX_MACHINES = 4;

/** Reads `2/4`. undefined when it isn't a share of 2 to MAX_MACHINES machines. */
export function parseMachineShare(text: string): MachineShare | undefined {
  const match = /^([1-9])\/([1-9])$/.exec(text);
  if (match === null) return undefined;
  const index = Number(match[1]);
  const of = Number(match[2]);
  return of >= 2 && of <= MAX_MACHINES && index <= of ? { index, of } : undefined;
}

/**
 * The pairs each of `of` machines runs for `total` in all: rounded up, and to an even number,
 * so that on every machine base goes first as often as the PR (C3).
 */
export function pairsPerMachine(total: number, of: number): number {
  return 2 * Math.ceil(total / of / 2);
}

/**
 * The side that starts a machine's pairs (E11k): base on machines 1 and 3, the PR on 2 and 4.
 * The run that starts a pair can be a little slower, by an amount that depends on how long the
 * machine has been running. With the same order everywhere that would add up as if it were the
 * PR's; half the machines starting with the other side cancels it.
 */
export function firstSide(share: MachineShare | undefined): 'base' | 'pr' {
  return share !== undefined && share.index % 2 === 0 ? 'pr' : 'base';
}

/**
 * What a machine does besides its pairs (E11b). Machine 1 has the diagnostic runs, and so the
 * coverage file and the load run, which loads the API calls those runs saw. Machine 2 has the
 * memory runs. Without a share, one machine does it all.
 */
export function machineDuties(share: MachineShare | undefined): {
  readonly diagnostics: boolean;
  readonly load: boolean;
  readonly memory: boolean;
} {
  const first = share === undefined || share.index === 1;
  return { diagnostics: first, load: first, memory: share === undefined || share.index === 2 };
}
