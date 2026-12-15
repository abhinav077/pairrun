/**
 * The threshold Δ (spec E3): the smallest change this run treats as real.
 * Δ = max(user floor, noise term), where the noise term is 2.9 × the standard
 * error of the per-pair differences. Everything is on the difference scale
 * (log for timings: use `percentToLogShift(5)` for a 5% floor).
 */

export const NOISE_MULTIPLIER = 2.9;

export interface Threshold {
  /** max(floor, noiseTerm). Shown as "smallest change this run could catch". */
  readonly delta: number;
  readonly floor: number;
  readonly noiseTerm: number;
  /**
   * Where the standard error came from: the repo's calibration (G6), or this
   * run's own pairs. A run-based noise term shrinks as more pairs come in.
   */
  readonly noiseSource: 'calibration' | 'run';
}

export interface ThresholdInput {
  /** The user's floor, on the difference scale. 0 for none. */
  readonly floor: number;
  /** Standard error of dᵢ in this run. */
  readonly runStandardError: number;
  /** Standard error from calibration, if the repo has one. Takes priority. */
  readonly calibratedStandardError?: number;
}

export function threshold(input: ThresholdInput): Threshold {
  const fromCalibration = input.calibratedStandardError !== undefined;
  const standardError = input.calibratedStandardError ?? input.runStandardError;
  const noiseTerm = Number.isFinite(standardError) ? NOISE_MULTIPLIER * standardError : 0;
  return {
    delta: Math.max(input.floor, noiseTerm),
    floor: input.floor,
    noiseTerm,
    noiseSource: fromCalibration ? 'calibration' : 'run',
  };
}

/**
 * What Δ would be after `laterPairs` pairs, if the spread stays the same (spec E7c).
 * The noise term is a standard error, sd / √pairs, whether the sd comes from this run or from
 * the repo's calibration (the analysis divides a calibrated sd by √pairs too), so it shrinks
 * with √n; the floor doesn't. max(floor, Δ·√(n/m)) equals max(floor, noise·√(n/m)) for m ≥ n.
 */
export function projectThreshold(
  current: Pick<Threshold, 'delta' | 'floor'>,
  currentPairs: number,
  laterPairs: number,
): number {
  const shrink = Math.sqrt(currentPairs / Math.max(currentPairs, laterPairs));
  return Math.max(current.floor, current.delta * shrink);
}
