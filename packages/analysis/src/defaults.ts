/**
 * pairrun's defaults, in one place, and where each comes from.
 *
 * Set from the M5 noise study (8 December 2026): A/A comparisons (the same
 * commit on both sides) of the example shop, 40 pairs each, every study
 * setting on every machine:
 * - 6 free GitHub machines of a public repo (4 CPUs: AMD EPYC 7763, Intel
 *   Xeon 8370C and 8573C), 54 comparisons;
 * - 2 GitHub machines of a private repo (2 CPUs: AMD EPYC 7763 and 9V45),
 *   18 comparisons;
 * - a laptop (Intel i5-1155G7, 4 cores, 8 threads), 18 comparisons.
 *
 * No A/A comparison blocked by mistake at any checkpoint (0 of 450 verdicts).
 * `pairrun calibrate-report` prints the numbers again from the saved results.
 *
 * What the study found, on free 4-CPU machines:
 * - one run's spread: LCP about 11%, FCP 11%, TTFB 11%, main-thread CPU time
 *   2–3%, server CPU time about 30%;
 * - pairing (E1) hardly changes the spread of these short runs: the noise
 *   comes from each run, not from the machine drifting;
 * - the noise term of Δ (E3) is larger than LCP's 5% floor at every
 *   checkpoint: Δ for LCP is about 10% at 20 pairs, 8% at 30 and 7% at 40.
 *
 * The statistics' own constants stay in @pairrun/stats (CHECKPOINTS,
 * NOISE_MULTIPLIER) and are re-exported here.
 */

export { CHECKPOINTS, NOISE_MULTIPLIER } from '@pairrun/stats';

/**
 * Default floors (spec D1): the smallest change the user cares about, a percentage for times
 * and an absolute value for CLS. The threshold actually used is Δ = max(floor, noise term) (E3).
 *
 * Main-thread CPU time's floor is 5%, not 10%: one run moved only 2–3%, so a 5% change is
 * well above its noise (its noise term at 20 pairs is about 2%).
 */
export const DEFAULT_FLOORS = {
  LCP: 5,
  CLS: 0.02,
  FCP: 10,
  TTFB: 10,
  'Main-thread CPU': 5,
  'Server CPU': 10,
} as const;

/**
 * On very fast pages 5% is a few milliseconds, about what one paint moves by itself. An LCP
 * change below this many ms counts as too small to notice, so it can't keep a pass away
 * (spec §13 E4b). It never makes a regression harder to report.
 *
 * Set from the M38 study (24 December 2026): 2,058 A/A comparisons replayed. 8 ms took
 * inconclusive runs on the example shop from 38% to 14%, and on 15 public apps from 13% to 11%.
 */
export const SMALL_LCP_MS = 8;

/**
 * Pairs per comparison (spec E7) on a public repo's free 4-CPU machines: 20, then 30 and 40 only
 * when the result is still unclear (CHECKPOINTS). In the study more pairs didn't make A/A
 * comparisons less often inconclusive (about half at 20 and at 40), so starting with more isn't worth it.
 */
export const DEFAULT_PAIRS = 20;

/**
 * The private-repo limits (spec E7, C14). GitHub's private-repo machines have 2 CPUs; there one
 * LCP run moved about 15% (11% on the public repos' 4 CPUs), above the 10% that lets LCP block,
 * so LCP and INP stay warn-only there until a repo's own calibration shows 10% or less.
 */
export const PRIVATE_REPO = {
  maxFlows: 2,
  memoryProbe: false,
  /** Run-to-run spread of LCP (and INP) at or below which they may block. */
  blockingSpreadLimit: 0.1,
} as const;
