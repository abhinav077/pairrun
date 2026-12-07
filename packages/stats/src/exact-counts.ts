/**
 * Exact counts (spec E6): query counts, request counts, bytes. If a count is the
 * same in every run on each side, there is no noise to test: compare it
 * directly. If it varies, the caller treats it as a timing metric instead.
 */

export type CountComparison =
  | {
      readonly kind: 'exact';
      readonly base: number;
      readonly pr: number;
      /** pr − base. 0 means unchanged. */
      readonly change: number;
    }
  | { readonly kind: 'varies' };

export function compareCounts(base: readonly number[], pr: readonly number[]): CountComparison {
  const baseValue = constantValue(base);
  const prValue = constantValue(pr);
  if (baseValue === undefined || prValue === undefined) return { kind: 'varies' };
  return { kind: 'exact', base: baseValue, pr: prValue, change: prValue - baseValue };
}

/** The single value every run produced, or undefined if there were none or they differ. */
function constantValue(values: readonly number[]): number | undefined {
  const first = values[0];
  if (first === undefined) return undefined;
  return values.every((v) => v === first) ? first : undefined;
}
