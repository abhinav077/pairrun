/**
 * One-sample Hodges-Lehmann estimate (spec E2): the median of all Walsh averages
 * (dᵢ + dⱼ) / 2 for i ≤ j. It is the "typical shift" that goes with the Wilcoxon
 * signed-rank test, and one slow outlier barely moves it.
 */

export function hodgesLehmann(differences: ArrayLike<number>): number {
  const n = differences.length;
  if (n === 0) return Number.NaN;
  const walsh = new Float64Array((n * (n + 1)) / 2);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const di = differences[i] ?? 0;
    for (let j = i; j < n; j++) walsh[k++] = (di + (differences[j] ?? 0)) / 2;
  }
  return median(walsh);
}

/** Median of a scratch array. Reorders the array (quickselect), so pass a copy you don't need. */
export function median(values: Float64Array): number {
  const n = values.length;
  if (n === 0) return Number.NaN;
  const upper = select(values, n >> 1);
  if (n % 2 === 1) return upper;
  // After selecting the upper middle, everything left of it is ≤ it; the lower middle is their max.
  let lower = -Infinity;
  for (let i = 0; i < n >> 1; i++) lower = Math.max(lower, values[i] ?? -Infinity);
  return (lower + upper) / 2;
}

/** The k-th smallest value (0-based), by Hoare's quickselect. Reorders `values`. */
function select(values: Float64Array, k: number): number {
  let left = 0;
  let right = values.length - 1;
  while (left < right) {
    const pivot = values[(left + right) >> 1] ?? 0;
    let i = left;
    let j = right;
    while (i <= j) {
      while ((values[i] ?? 0) < pivot) i++;
      while ((values[j] ?? 0) > pivot) j--;
      if (i <= j) {
        const swap = values[i] ?? 0;
        values[i] = values[j] ?? 0;
        values[j] = swap;
        i++;
        j--;
      }
    }
    if (k <= j) right = j;
    else if (k >= i) left = i;
    else break;
  }
  return values[k] ?? Number.NaN;
}
