/**
 * The load run (spec §13 D5, warn-only): is the PR slower under load than
 * base, or does it fail more requests?
 *
 * Each burst's p95 latency is paired with the other side's burst of the same
 * pair (ABBA) and compared on the log scale with the paired statistics (E1,
 * E2), the way D4.1 compares memory growth:
 *
 * - ⚠️ when the PR is slower (one-sided Wilcoxon p < 0.05), the estimate is
 *   above Δ = max(ln 1.2, the noise term), and the median PR p95 is at least
 *   5 ms above base's;
 * - ✅ when the interval's upper bound is below Δ, or the median PR p95 is
 *   less than 5 ms above base's (it could never warn);
 * - ❔ otherwise.
 *
 * Failures (5xx, timeouts, connection errors) warn on their own when the PR's
 * share over all bursts is at least 1% and more than twice base's plus 5.
 *
 * It never blocks and never changes the outcome: on shared machines load
 * numbers mostly measure the machine. It's a test of its own, not part of the
 * Benjamini–Hochberg family (E5).
 */

import { analyzePairs, ALPHA, seedFromString, threshold, type Interval } from '@pairrun/stats';

import type { Cause } from './causes.js';
import { median } from './median.js';

/** Δ's floor: 20% slower at p95 (a one-connection pool, the textbook load regression, gave a steady +25% on the shop). */
export const LOAD_FLOOR = Math.log(1.2);
/** The PR's median p95 must be at least this much above base's to warn, ms. */
export const LOAD_MIN_MS = 5;
/** An endpoint is named as slower at this ratio of medians or more, and LOAD_MIN_MS. */
export const LOAD_ENDPOINT_RATIO = 1.2;
/** Failures warn from this share of the PR's requests… */
export const LOAD_FAILED_SHARE = 0.01;
/** …when the PR failed more than twice base's count plus this. */
export const LOAD_FAILED_EXTRA = 5;
/** Slower endpoints named, at most. */
const MAX_SLOWER = 3;

/** One burst, as the runner records it (BurstResult). */
export interface LoadBurst {
  readonly side: 'base' | 'pr';
  /** −1 for a warm-up. */
  readonly pair: number;
  readonly requests: number;
  readonly p50: number;
  readonly p95: number;
  readonly rps: number;
  readonly failed: number;
  readonly clientErrors: number;
  readonly endpoints: Readonly<Record<string, number>>;
  readonly failure?: string;
}

/** The load run (the runner's LoadReport). */
export interface LoadSamples {
  readonly connections: number;
  readonly seconds: number;
  readonly endpoints: readonly string[];
  /** The flows whose calls were loaded. */
  readonly flows?: readonly string[];
  readonly bursts: readonly LoadBurst[];
  readonly stopped?: string;
  readonly oneSided?: readonly string[];
}

/** One side's numbers over its bursts (warm-ups left out). */
export interface LoadSide {
  /** Medians over bursts, ms. */
  readonly p50: number;
  readonly p95: number;
  /** Median requests per second. */
  readonly rps: number;
  /** Totals over bursts. */
  readonly requests: number;
  readonly failed: number;
  readonly clientErrors: number;
}

/** An endpoint slower under load: median over bursts of its median latency, ms. */
export interface SlowerEndpoint {
  readonly endpoint: string;
  readonly base: number;
  readonly pr: number;
}

export interface LoadResult {
  readonly connections: number;
  readonly seconds: number;
  /** Endpoints loaded. */
  readonly endpoints: number;
  /** The flows whose calls were loaded. */
  readonly flows?: readonly string[];
  /** Pairs with a burst on both sides. */
  readonly pairs: number;
  readonly base: LoadSide;
  readonly pr: LoadSide;
  /** Hodges-Lehmann estimate of ln(PR p95 / base p95), and its interval. */
  readonly shift: number;
  readonly interval: Interval;
  /** Δ on the log scale. */
  readonly delta: number;
  /** One-sided p that the PR is slower. */
  readonly pWorse: number;
  readonly verdict: 'warning' | 'pass' | 'inconclusive';
  /** The failures rule: a warning, or pass. */
  readonly failures: 'warning' | 'pass';
  /** The endpoints that got slowest, most first (at most 3). */
  readonly slower: readonly SlowerEndpoint[];
  /** For a warning: a changed server line that ran (F6, "likely"). */
  readonly cause?: Cause;
  /** Warnings dismissed on the PR (§13 G7b): no longer problems, still shown as numbers. */
  readonly dismissed?: readonly ('load-latency' | 'load-errors')[];
}

export interface LoadAnalysis {
  readonly result?: LoadResult;
  readonly notes: readonly string[];
}

/** Compares base's and the PR's bursts (§13 D5). `seed` seeds the bootstrap. */
export function analyzeLoad(samples: LoadSamples, seed: string): LoadAnalysis {
  const notes: string[] = [];
  if (samples.oneSided !== undefined && samples.oneSided.length > 0) {
    const shown = samples.oneSided.slice(0, 3).map((key) => `\`${key}\``);
    const more =
      samples.oneSided.length > 3 ? ` and ${String(samples.oneSided.length - 3)} more` : '';
    notes.push(
      `Under load: ${shown.join(', ')}${more} ${samples.oneSided.length === 1 ? 'was' : 'were'} called on one side only, so not loaded.`,
    );
  }
  if (samples.stopped !== undefined) {
    notes.push(`The load run didn't run: ${samples.stopped}.`);
    return { notes };
  }
  const measured = samples.bursts.filter(
    (b) => b.pair >= 0 && b.failure === undefined && b.requests > 0,
  );
  const lost = samples.bursts.filter((b) => b.pair >= 0 && b.failure !== undefined);
  if (lost.length > 0) {
    notes.push(
      `Under load: ${plural(lost.length, 'burst')} couldn't run (${lost[0]?.failure ?? ''}); ${lost.length === 1 ? 'its pair was' : 'their pairs were'} left out.`,
    );
  }
  const byPair = new Map<number, { base?: LoadBurst; pr?: LoadBurst }>();
  for (const burst of measured) {
    const entry = byPair.get(burst.pair) ?? {};
    entry[burst.side] = burst;
    byPair.set(burst.pair, entry);
  }
  const pairs = [...byPair]
    .sort(([a], [b]) => a - b)
    .flatMap(([, e]) =>
      e.base === undefined || e.pr === undefined || e.base.p95 <= 0 || e.pr.p95 <= 0
        ? []
        : [[e.base, e.pr] as const],
    );
  if (pairs.length < 4) {
    notes.push(
      `Under load wasn't compared: ${plural(pairs.length, 'pair')} of bursts had answers on both sides, and it needs 4.`,
    );
    return { notes };
  }
  const baseBursts = pairs.map(([b]) => b);
  const prBursts = pairs.map(([, p]) => p);
  const analysis = analyzePairs(
    baseBursts.map((b) => b.p95),
    prBursts.map((p) => p.p95),
    { scale: 'log', seed: seedFromString(seed) },
  );
  const { delta } = threshold({ floor: LOAD_FLOOR, runStandardError: analysis.standardError });
  const base = sideOf(baseBursts);
  const pr = sideOf(prBursts);
  const pWorse = analysis.wilcoxon.pGreater;
  let verdict: LoadResult['verdict'];
  if (pWorse < ALPHA && analysis.shift > delta && pr.p95 - base.p95 >= LOAD_MIN_MS) {
    verdict = 'warning';
  } else if (analysis.interval.high < delta || pr.p95 - base.p95 < LOAD_MIN_MS) {
    // Less than 5 ms, however many percent, can never warn: it passes, like D4.1's quiet rule.
    verdict = 'pass';
  } else {
    verdict = 'inconclusive';
  }
  const failures = failuresVerdict(base, pr);
  const answered = (side: LoadSide) => side.requests - side.failed;
  if (answered(pr) > 0 && pr.clientErrors > answered(pr) / 2) {
    notes.push(
      `Under load, most of the PR's answers were 4xx (${String(pr.clientErrors)} of ${String(answered(pr))}): the endpoints may need a login or a token the load run doesn't send (it sends only the saved login's cookies).`,
    );
  }
  return {
    result: {
      connections: samples.connections,
      seconds: samples.seconds,
      endpoints: samples.endpoints.length,
      ...(samples.flows === undefined ? {} : { flows: samples.flows }),
      pairs: pairs.length,
      base,
      pr,
      shift: analysis.shift,
      interval: analysis.interval,
      delta,
      pWorse,
      verdict,
      failures,
      slower: slowerEndpoints(baseBursts, prBursts),
    },
    notes,
  };
}

function sideOf(bursts: readonly LoadBurst[]): LoadSide {
  return {
    p50: median(bursts.map((b) => b.p50)),
    p95: median(bursts.map((b) => b.p95)),
    rps: median(bursts.map((b) => b.rps)),
    requests: bursts.reduce((sum, b) => sum + b.requests, 0),
    failed: bursts.reduce((sum, b) => sum + b.failed, 0),
    clientErrors: bursts.reduce((sum, b) => sum + b.clientErrors, 0),
  };
}

/** §13 D5: the PR fails ≥ 1% of its requests, and more than twice base's count plus 5. */
export function failuresVerdict(base: LoadSide, pr: LoadSide): 'warning' | 'pass' {
  if (pr.requests === 0) return 'pass';
  const share = pr.failed / pr.requests;
  // Compared as counts per request sent, so a slower side sending fewer requests isn't excused.
  const baseScaled = base.requests === 0 ? 0 : (base.failed / base.requests) * pr.requests;
  return share >= LOAD_FAILED_SHARE && pr.failed > 2 * baseScaled + LOAD_FAILED_EXTRA
    ? 'warning'
    : 'pass';
}

/** The endpoints whose median latency grew most: ratio ≥ 1.2 and ≥ 5 ms, at most 3. */
export function slowerEndpoints(
  base: readonly LoadBurst[],
  pr: readonly LoadBurst[],
): SlowerEndpoint[] {
  const medianOf = (bursts: readonly LoadBurst[], key: string): number | undefined => {
    const values = bursts.flatMap((b) =>
      b.endpoints[key] === undefined ? [] : [b.endpoints[key]],
    );
    return values.length === 0 ? undefined : median(values);
  };
  const keys = new Set(pr.flatMap((b) => Object.keys(b.endpoints)));
  const slower: SlowerEndpoint[] = [];
  for (const key of keys) {
    const b = medianOf(base, key);
    const p = medianOf(pr, key);
    if (b === undefined || p === undefined) continue;
    if (p - b >= LOAD_MIN_MS && p >= b * LOAD_ENDPOINT_RATIO) {
      slower.push({ endpoint: key, base: b, pr: p });
    }
  }
  return slower
    .sort((x, y) => y.pr - y.base - (x.pr - x.base) || x.endpoint.localeCompare(y.endpoint))
    .slice(0, MAX_SLOWER);
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}
