import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  checkpointDecision,
  noiseTooHighNote,
  type ComparisonAnalysis,
  type SampleRun,
  type TimingResult,
} from './index.js';

/** One flow's timing runs: LCP and CLS only, with a small spread that differs per pair. */
function simulateLcp(options: { pairs: number; baseLcp: number; prLcp: number }): SampleRun[] {
  const runs: SampleRun[] = [];
  for (let pair = 0; pair < options.pairs; pair++) {
    const wobble = 1 + ((pair * 7) % 5) / 100;
    for (const side of ['base', 'pr'] as const) {
      const lcp = (side === 'base' ? options.baseLcp : options.prLcp) * wobble;
      runs.push({ flow: 'home', side, pair, metrics: { lcp, cls: 0, requests: 1, steps: [] } });
    }
  }
  return runs;
}

const PUBLIC = [20, 30, 40];

/** A blocking LCP result: Δ 5% (as a log shift) unless given. */
const lcp = (overrides: Partial<TimingResult>): TimingResult => ({
  kind: 'timing',
  flow: 'home',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 400,
  pr: 400,
  shift: 0,
  interval: { low: -0.02, high: 0.02 },
  delta: 0.05,
  floor: 0.05,
  verdict: 'pass',
  pWorse: 1,
  pBetter: 1,
  ...overrides,
});

const analysisOf = (results: readonly TimingResult[]): ComparisonAnalysis => ({
  mode: 'full',
  results,
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'inconclusive',
  skipped: [],
  notes: [],
});

describe('checkpointDecision (E7b)', () => {
  it('goes on while an LCP could still pass as too small to notice (§13 E4b)', () => {
    const noisy = {
      verdict: 'inconclusive',
      shift: 0.01,
      interval: { low: -0.1, high: 0.16 },
      delta: 0.12,
    } as const;
    expect(checkpointDecision(analysisOf([lcp(noisy)]), 20, PUBLIC)).toMatchObject({
      stop: true,
      reason: 'noise-too-high',
    });
    const fast = lcp({ ...noisy, base: 50, smallDelta: Math.log(58 / 50) });
    expect(checkpointDecision(analysisOf([fast]), 20, PUBLIC)).toMatchObject({ stop: false });
  });

  it('stops once every blocking metric is a regression or a pass', () => {
    const decided = analysisOf([
      lcp({}),
      lcp({ flow: 'cart', verdict: 'regression', shift: 0.3, interval: { low: 0.2, high: 0.4 } }),
    ]);
    expect(checkpointDecision(decided, 20, PUBLIC)).toEqual({
      stop: true,
      reason: 'all-decided',
      undecided: [],
    });
  });

  it('counts a clearly faster blocking metric (an improvement) as decided', () => {
    // The verdict rule names a clear speed-up an improvement before it could be a pass:
    // without this, a PR that speeds a page up would always run to 40 pairs.
    const faster = lcp({
      verdict: 'improvement',
      shift: -0.3,
      interval: { low: -0.4, high: -0.2 },
      pBetter: 0.0001,
    });
    expect(checkpointDecision(analysisOf([faster, lcp({ flow: 'cart' })]), 20, PUBLIC)).toEqual({
      stop: true,
      reason: 'all-decided',
      undecided: [],
    });
  });

  it('goes on while a blocking metric could still be decided, naming it', () => {
    // Upper half 0.06 now; × √(20/40) ≈ 0.042 by the end, under Δ 0.05.
    const close = lcp({ verdict: 'inconclusive', interval: { low: -0.06, high: 0.06 } });
    expect(checkpointDecision(analysisOf([close, lcp({ flow: 'cart' })]), 20, PUBLIC)).toEqual({
      stop: false,
      undecided: ['home · LCP'],
    });
  });

  it('gives up at the first checkpoint when the noise is too high to ever pass', () => {
    const noisy = lcp({ verdict: 'inconclusive', interval: { low: -0.3, high: 0.3 } });
    expect(checkpointDecision(analysisOf([noisy]), 20, PUBLIC)).toEqual({
      stop: true,
      reason: 'noise-too-high',
      undecided: ['home · LCP'],
    });
  });

  it('lets a run-based Δ shrink in the projection, but never below the floor', () => {
    // Δ 0.1 from this run's noise, floor 0.02: by 40 pairs Δ ≈ 0.071, and the upper half
    // 0.1 × 0.707 ≈ 0.071 reaches it. With a floor as high as Δ, it never shrinks either way.
    const interval = { low: -0.1, high: 0.1 };
    const shrinking = lcp({ verdict: 'inconclusive', interval, delta: 0.1, floor: 0.02 });
    expect(checkpointDecision(analysisOf([shrinking]), 20, PUBLIC).stop).toBe(true);
    const wide = lcp({ verdict: 'inconclusive', interval: { low: -0.12, high: 0.12 } });
    const floored = { ...wide, delta: 0.1, floor: 0.1 };
    // Upper half 0.12 × 0.707 ≈ 0.085, under the floor 0.1: it could still pass.
    expect(checkpointDecision(analysisOf([floored]), 20, PUBLIC).stop).toBe(false);
  });

  it('stops once a blocking regression is found, even with other metrics still open', () => {
    const open = lcp({
      flow: 'cart',
      verdict: 'inconclusive',
      interval: { low: -0.06, high: 0.06 },
    });
    // A timing regression elsewhere…
    const slower = lcp({ verdict: 'regression', shift: 0.3, interval: { low: 0.2, high: 0.4 } });
    expect(
      checkpointDecision({ ...analysisOf([slower, open]), outcome: 'regression' }, 20, PUBLIC),
    ).toEqual({ stop: true, reason: 'regression-found', undecided: ['cart · LCP'] });
    // …or a blocking finding, like an N+1, that makes the outcome a regression.
    expect(
      checkpointDecision({ ...analysisOf([lcp({}), open]), outcome: 'regression' }, 30, PUBLIC),
    ).toEqual({ stop: true, reason: 'regression-found', undecided: ['cart · LCP'] });
    // A noisy metric with a regression found: the regression is why it stops.
    const noisy = lcp({
      flow: 'cart',
      verdict: 'inconclusive',
      interval: { low: -0.3, high: 0.3 },
    });
    expect(
      checkpointDecision({ ...analysisOf([slower, noisy]), outcome: 'regression' }, 20, PUBLIC),
    ).toMatchObject({ reason: 'regression-found' });
    // At the last checkpoint it's just the last checkpoint.
    expect(
      checkpointDecision({ ...analysisOf([slower, open]), outcome: 'regression' }, 40, PUBLIC),
    ).toMatchObject({ reason: 'last-checkpoint' });
  });

  it('ignores warnings, counts and metrics that never block', () => {
    const fcp = lcp({ metric: 'FCP', blocking: false, verdict: 'inconclusive' });
    expect(checkpointDecision(analysisOf([lcp({}), fcp]), 20, PUBLIC)).toMatchObject({
      stop: true,
      reason: 'all-decided',
    });
  });

  it('says there is nothing to decide when no flow has a blocking metric', () => {
    expect(checkpointDecision(analysisOf([]), 20, PUBLIC)).toEqual({
      stop: true,
      reason: 'nothing-to-decide',
      undecided: [],
    });
  });

  it('says a regression was found when only a blocking finding decides it', () => {
    // No blocking timing metric, but an N+1 or an uncaught error made it a regression.
    expect(checkpointDecision({ ...analysisOf([]), outcome: 'regression' }, 20, PUBLIC)).toEqual({
      stop: true,
      reason: 'regression-found',
      undecided: [],
    });
  });

  it('always stops at the last checkpoint', () => {
    const open = lcp({ verdict: 'inconclusive', interval: { low: -0.06, high: 0.06 } });
    expect(checkpointDecision(analysisOf([open]), 40, PUBLIC)).toEqual({
      stop: true,
      reason: 'last-checkpoint',
      undecided: ['home · LCP'],
    });
  });
});

describe('interim verdicts (E7c)', () => {
  it('needs p < 0.001 for a blocking regression before the last checkpoint', () => {
    // 8 pairs, every PR run 20% slower: the exact one-sided p is 1/256 ≈ 0.004.
    const runs = simulateLcp({ pairs: 8, baseLcp: 400, prLcp: 480 });
    const verdict = (interim: boolean): string | undefined =>
      analyzeComparison(runs, { seed: 'x', ...(interim ? { interim } : {}) }).results.find(
        (r) => r.kind === 'timing' && r.metric === 'LCP',
      )?.verdict;
    expect(verdict(false)).toBe('regression');
    expect(verdict(true)).toBe('inconclusive');
  });

  it("keeps Δ's floor on each timing result", () => {
    const runs = simulateLcp({ pairs: 8, baseLcp: 400, prLcp: 400 });
    const result = analyzeComparison(runs, { seed: 'x', floors: { LCP: 10 } }).results.find(
      (r): r is TimingResult => r.kind === 'timing' && r.metric === 'LCP',
    );
    expect(result?.floor).toBeCloseTo(Math.log(1.1));
  });
});

describe('noiseTooHighNote', () => {
  it('names the metrics left undecided', () => {
    expect(noiseTooHighNote(20, ['home · LCP'], 40)).toBe(
      'Stopped at 20 pairs: home · LCP was too noisy today to reach a verdict, even with 40 pairs.',
    );
    expect(noiseTooHighNote(16, ['a · LCP', 'b · LCP', 'c · CLS'], 24)).toBe(
      'Stopped at 16 pairs: a · LCP, b · LCP and c · CLS were too noisy today to reach a verdict, even with 24 pairs.',
    );
    expect(noiseTooHighNote(20, ['a', 'b', 'c', 'd', 'e'], 40)).toContain(
      'a, b, c and 2 more were',
    );
  });
});
