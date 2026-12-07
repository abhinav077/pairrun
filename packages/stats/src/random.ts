/**
 * A small seeded random number generator, so the bootstrap gives the same
 * interval every time it sees the same data and seed (spec E2).
 */

/** A function that returns a new number in [0, 1) on each call. */
export type Random = () => number;

/** Turns any text (such as a commit SHA) into a 32-bit seed, with FNV-1a. */
export function seedFromString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: fast, tiny, and good enough for resampling. Same seed, same sequence. */
export function createRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A draw from a standard normal distribution (Box-Muller). Used by the simulation and tests. */
export function normalSample(random: Random): number {
  const u = 1 - random(); // in (0, 1], so the log is finite
  const v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
