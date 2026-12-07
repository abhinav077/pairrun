/**
 * Multiple-comparison corrections (spec E5). Test 30 metrics and one will look
 * "significant" by luck; these adjust each p-value for how many were tested.
 * Both return adjusted p-values in the original order; compare them to α as usual.
 */

/**
 * Holm step-down: controls the chance of even one false alarm in the family.
 * Used for blocking metrics (LCP, INP, CLS over all flows and steps).
 */
export function holm(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = sortedIndices(pValues);
  const adjusted = new Array<number>(m).fill(1);
  let running = 0;
  order.forEach((index, rank) => {
    running = Math.max(running, Math.min(1, (m - rank) * (pValues[index] ?? 1)));
    adjusted[index] = running;
  });
  return adjusted;
}

/**
 * Benjamini-Hochberg step-up: controls the expected share of false alarms among
 * the flagged ones. Used for everything that only warns.
 */
export function benjaminiHochberg(pValues: readonly number[]): number[] {
  const m = pValues.length;
  const order = sortedIndices(pValues);
  const adjusted = new Array<number>(m).fill(1);
  let running = 1;
  for (let rank = m - 1; rank >= 0; rank--) {
    const index = order[rank] ?? 0;
    running = Math.min(running, ((pValues[index] ?? 1) * m) / (rank + 1));
    adjusted[index] = running;
  }
  return adjusted;
}

function sortedIndices(values: readonly number[]): number[] {
  return values
    .map((value, index) => ({ value, index }))
    .sort((a, b) => a.value - b.value || a.index - b.index)
    .map(({ index }) => index);
}
