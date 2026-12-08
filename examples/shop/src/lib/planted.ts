// Planted regressions: deliberate bugs you can switch on to see pairrun catch
// them. Each one is a small `isPlanted('…')` check, placed exactly where the
// real bug would be. Switch them on with PLANT, e.g. `PLANT=slow-image,n-plus-one`
// or `PLANT=all`. README.md lists what each one does.
//
// This file is also run directly by Node (its test), so it imports nothing.

export const REGRESSIONS = [
  'slow-image',
  'layout-shift',
  'slow-click',
  'duplicate-request',
  'n-plus-one',
  'console-error',
  'uncaught-error',
  'memory-leak',
  'third-party-script',
] as const;

export type Regression = (typeof REGRESSIONS)[number];

/**
 * Regressions planted in the code itself, for comparing two git commits: on a
 * branch, add a name here and commit. Most of the time PLANT is easier.
 */
const PLANTED_IN_CODE: readonly Regression[] = [];

/** Reads a PLANT value: names separated by commas or spaces, or "all". */
export function parsePlant(value: string | undefined): Regression[] {
  const names = (value ?? '').split(/[\s,]+/).filter((name) => name !== '');
  // Checked before "all", so a typo next to it isn't hidden.
  const unknown = names.filter((name) => name !== 'all' && !isRegression(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown planted regression in PLANT: ${unknown.join(', ')}. ` +
        `Use any of ${REGRESSIONS.join(', ')}, or all.`,
    );
  }
  if (names.includes('all')) return [...REGRESSIONS];
  return REGRESSIONS.filter((name) => names.includes(name));
}

function isRegression(name: string): name is Regression {
  return (REGRESSIONS as readonly string[]).includes(name);
}

let planted: readonly Regression[] | undefined;

/** The regressions that are on (PLANT plus PLANTED_IN_CODE), in the order above. */
export function plantedRegressions(): readonly Regression[] {
  if (planted === undefined) {
    const on = new Set([...parsePlant(process.env.PLANT), ...PLANTED_IN_CODE]);
    planted = REGRESSIONS.filter((name) => on.has(name));
  }
  return planted;
}

/** On the server: is this regression switched on? Client components use usePlanted(). */
export function isPlanted(name: Regression): boolean {
  return plantedRegressions().includes(name);
}
