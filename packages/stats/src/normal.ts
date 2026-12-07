/**
 * The standard normal distribution: its cumulative probability and its inverse.
 * Used for Wilcoxon's large-sample p-values and for the BCa bootstrap.
 */

const LOG_SQRT_2PI = 0.9189385332046727; // ln(sqrt(2π))

/**
 * P(Z ≤ x) for a standard normal Z.
 *
 * Marsaglia's Taylor series (Journal of Statistical Software, 2004): every term is
 * positive, so it is accurate to about 1e-15 in absolute terms.
 */
export function normalCdf(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x < -37) return 0;
  if (x > 37) return 1;
  let sum = x;
  let previous = 0;
  let term = x;
  const q = x * x;
  for (let i = 1; sum !== previous;) {
    previous = sum;
    i += 2;
    term *= q / i;
    sum += term;
  }
  return 0.5 + sum * Math.exp(-0.5 * q - LOG_SQRT_2PI);
}

// Acklam's rational approximation, refined below with Halley steps.
const A = [
  -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
  -3.066479806614716e1, 2.506628277459239,
] as const;
const B = [
  -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
  -1.328068155288572e1,
] as const;
const C = [
  -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
  4.374664141464968, 2.938163982698783,
] as const;
const D = [
  7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
] as const;
const P_LOW = 0.02425;

/** The x with P(Z ≤ x) = p (the normal quantile, SciPy's `ndtri`). */
export function normalQuantile(p: number): number {
  if (Number.isNaN(p) || p < 0 || p > 1) return Number.NaN;
  if (p === 0) return -Infinity;
  if (p === 1) return Infinity;

  let x: number;
  if (p < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) /
      ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  } else if (p <= 1 - P_LOW) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q) /
      (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) /
      ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  }

  // Two Halley steps take the approximation (about 1e-9) to full precision.
  for (let step = 0; step < 2; step++) {
    const error = normalCdf(x) - p;
    const u = error * Math.exp(0.5 * x * x + LOG_SQRT_2PI);
    x -= u / (1 + (x * u) / 2);
  }
  return x;
}
