import { describe, expect, it } from 'vitest';

import { earlyStop, isFinalCheckpoint, type BlockingMetricState } from './checkpoints.js';
import { compareCounts } from './exact-counts.js';
import { projectThreshold, threshold } from './threshold.js';
import { decideVerdicts, type MetricInput } from './verdict.js';

const DELTA = 0.05;

function metric(overrides: Partial<MetricInput>): MetricInput {
  return {
    id: 'm',
    blocking: true,
    pWorse: 0.5,
    pBetter: 0.5,
    shift: 0,
    interval: { low: -0.02, high: 0.02 },
    delta: DELTA,
    ...overrides,
  };
}

function verdictOf(m: MetricInput, interim = false): string {
  return decideVerdicts([m], { interim })[0]?.verdict ?? 'missing';
}

describe('threshold Δ (E3)', () => {
  it('is the larger of the floor and 2.9 × standard error', () => {
    expect(threshold({ floor: 0.05, runStandardError: 0.01 }).delta).toBeCloseTo(0.05);
    expect(threshold({ floor: 0.02, runStandardError: 0.01 }).delta).toBeCloseTo(0.029);
  });

  it('prefers the calibrated noise when there is one', () => {
    const t = threshold({ floor: 0, runStandardError: 0.1, calibratedStandardError: 0.01 });
    expect(t).toMatchObject({ noiseSource: 'calibration' });
    expect(t.delta).toBeCloseTo(0.029);
  });

  it('projects the noise term down with more pairs, calibrated or not, but never the floor', () => {
    const run = threshold({ floor: 0, runStandardError: 0.02 });
    expect(projectThreshold(run, 20, 80)).toBeCloseTo(0.029);
    // A calibrated standard error is sd / √pairs too, so it shrinks the same way (E7c).
    const calibrated = threshold({ floor: 0, runStandardError: 0, calibratedStandardError: 0.02 });
    expect(projectThreshold(calibrated, 20, 80)).toBeCloseTo(0.029);
    const floored = threshold({ floor: 0.05, runStandardError: 0.01 });
    expect(projectThreshold(floored, 20, 80)).toBe(0.05);
    expect(projectThreshold(floored, 20, 10)).toBe(0.05);
  });
});

describe('the margin of a pass (E11l)', () => {
  it('lets a pass reach further than Δ, and changes no other verdict', () => {
    const wide = { shift: 0.02, interval: { low: -0.02, high: 0.06 } };
    expect(verdictOf(metric(wide))).toBe('inconclusive');
    expect(verdictOf(metric({ ...wide, passDelta: 0.07 }))).toBe('pass');
    expect(verdictOf(metric({ ...wide, passDelta: 0.055 }))).toBe('inconclusive');
    const slower = { pWorse: 0.001, shift: 0.1, interval: { low: 0.06, high: 0.14 } };
    expect(verdictOf(metric({ ...slower, passDelta: 0.2 }))).toBe('regression');
  });
});

describe('a change too small to notice (§13 E4b)', () => {
  const noisy = { shift: 0.02, interval: { low: -0.02, high: 0.09 }, smallDelta: 0.1 };
  const decide = (m: Partial<MetricInput>) => decideVerdicts([metric(m)])[0];

  it('lets a pass reach up to it when nothing suggests a slowdown, and says so', () => {
    expect(decide({ ...noisy, pWorse: 0.05 })).toMatchObject({ verdict: 'pass', smallUsed: true });
    expect(decide({ ...noisy, interval: { low: -0.02, high: 0.1 } })).toMatchObject({
      verdict: 'inconclusive',
      smallUsed: true,
    });
  });

  it('is not used with a sign of a slowdown, even one that a correction would hide', () => {
    const signed = decide({ ...noisy, pWorse: 0.049 });
    expect(signed?.verdict).toBe('inconclusive');
    expect(signed).not.toHaveProperty('smallUsed');
    // A low p-value with an estimate that isn't slower is no sign.
    expect(decide({ ...noisy, shift: 0, pWorse: 0.01 })?.verdict).toBe('pass');
  });

  it('says nothing when Δ or the wider margin was enough', () => {
    expect(decide({ smallDelta: 0.1 })).not.toHaveProperty('smallUsed');
    expect(decide({ ...noisy, passDelta: 0.095 })).not.toHaveProperty('smallUsed');
    expect(decide({ ...noisy, smallDelta: 0.03 })?.verdict).toBe('inconclusive');
  });

  it('never softens a regression or hides an improvement', () => {
    const slower = { pWorse: 0.001, shift: 0.1, interval: { low: 0.06, high: 0.14 } };
    expect(decide({ ...slower, smallDelta: 0.5 })?.verdict).toBe('regression');
    const faster = { pBetter: 0.001, shift: -0.1, interval: { low: -0.14, high: 0.06 } };
    expect(decide({ ...faster, smallDelta: 0.5 })?.verdict).toBe('improvement');
  });
});

describe('verdicts (E4)', () => {
  it('blocks only when significant and the whole interval is above Δ', () => {
    const slower = { pWorse: 0.001, shift: 0.1, interval: { low: 0.07, high: 0.13 } };
    expect(verdictOf(metric(slower))).toBe('regression');
    expect(verdictOf(metric({ ...slower, interval: { low: 0.04, high: 0.13 } }))).toBe(
      'inconclusive',
    );
    expect(verdictOf(metric({ ...slower, pWorse: 0.2 }))).toBe('inconclusive');
  });

  it('warns on other metrics when the estimate alone is above Δ (lenient)', () => {
    const m = metric({
      blocking: false,
      pWorse: 0.01,
      shift: 0.06,
      interval: { low: 0.01, high: 0.11 },
    });
    expect(verdictOf(m)).toBe('warning');
  });

  it('passes when the upper bound is below Δ, even if the PR is a little slower', () => {
    expect(
      verdictOf(metric({ pWorse: 0.01, shift: 0.02, interval: { low: 0.01, high: 0.04 } })),
    ).toBe('pass');
  });

  it('reports an improvement when significantly faster by more than Δ', () => {
    const faster = { pBetter: 0.001, shift: -0.1, interval: { low: -0.13, high: -0.07 } };
    expect(verdictOf(metric(faster))).toBe('improvement');
  });

  it('is inconclusive when the interval is too wide to say', () => {
    expect(verdictOf(metric({ interval: { low: -0.1, high: 0.1 } }))).toBe('inconclusive');
  });

  it('needs p < 0.001 for a blocking regression before the last checkpoint', () => {
    const m = metric({ pWorse: 0.004, shift: 0.1, interval: { low: 0.07, high: 0.13 } });
    expect(verdictOf(m, true)).toBe('inconclusive');
    expect(verdictOf(m, false)).toBe('regression');
    expect(verdictOf({ ...m, pWorse: 0.0005 }, true)).toBe('regression');
  });
});

describe('families and corrections (E5)', () => {
  it('applies Holm to blocking metrics and BH to the rest, separately', () => {
    const slow = { pWorse: 0.02, shift: 0.1, interval: { low: 0.07, high: 0.13 } };
    const decisions = decideVerdicts([
      metric({ ...slow, id: 'lcp' }),
      metric({ ...slow, id: 'inp', pWorse: 0.5 }),
      metric({ ...slow, id: 'requests', blocking: false }),
    ]);
    // Holm over 2 blocking metrics: 0.02 × 2 = 0.04 < 0.05, still a regression.
    expect(decisions.map((d) => [d.id, d.verdict, d.pWorseAdjusted])).toEqual([
      ['lcp', 'regression', 0.04],
      ['inp', 'inconclusive', 0.5],
      ['requests', 'warning', 0.02],
    ]);
  });

  it('lets the correction remove a regression found by luck among many metrics', () => {
    const many = Array.from({ length: 10 }, (_, i) =>
      metric({ id: `m${String(i)}`, pWorse: i === 0 ? 0.01 : 0.5 }),
    );
    const lucky = { ...many[0], shift: 0.1, interval: { low: 0.07, high: 0.13 } } as MetricInput;
    const decisions = decideVerdicts([lucky, ...many.slice(1)]);
    expect(decisions[0]?.verdict).toBe('inconclusive'); // 0.01 × 10 = 0.1
  });
});

describe('exact counts (E6)', () => {
  it('compares counts directly when each side never varies', () => {
    expect(compareCounts([12, 12, 12], [14, 14, 14])).toEqual({
      kind: 'exact',
      base: 12,
      pr: 14,
      change: 2,
    });
    expect(compareCounts([3, 3], [3, 3])).toMatchObject({ change: 0 });
  });

  it('hands varying counts back to the timing analysis', () => {
    expect(compareCounts([12, 13, 12], [12, 12, 12])).toEqual({ kind: 'varies' });
    expect(compareCounts([], [1])).toEqual({ kind: 'varies' });
  });
});

describe('checkpoints and early stop (E7)', () => {
  const publicPoints = [20, 30, 40];
  const runThreshold = threshold({ floor: 0.03, runStandardError: 0.005 });
  const state = (overrides: Partial<BlockingMetricState>): BlockingMetricState => ({
    id: 'lcp',
    verdict: 'inconclusive',
    shift: 0,
    interval: { low: -0.02, high: 0.02 },
    threshold: runThreshold,
    ...overrides,
  });

  it('always stops at the last checkpoint', () => {
    expect(isFinalCheckpoint(40, publicPoints)).toBe(true);
    expect(earlyStop(40, publicPoints, [state({})])).toEqual({
      stop: true,
      reason: 'last-checkpoint',
    });
  });

  it('stops early once every blocking metric is decided', () => {
    const decided = [state({ verdict: 'pass' }), state({ id: 'cls', verdict: 'regression' })];
    expect(earlyStop(20, publicPoints, decided)).toEqual({ stop: true, reason: 'all-decided' });
    // A clear speed-up is decided too: more pairs can't make it block.
    const faster = state({
      verdict: 'improvement',
      shift: -0.2,
      interval: { low: -0.25, high: -0.15 },
    });
    expect(earlyStop(20, publicPoints, [faster])).toEqual({ stop: true, reason: 'all-decided' });
  });

  it('keeps going while a metric could still be decided', () => {
    // Upper half 0.04 now; × √(20/40) ≈ 0.028 by the end, under Δ = 0.03.
    const close = state({ interval: { low: -0.04, high: 0.04 } });
    expect(earlyStop(20, publicPoints, [close])).toEqual({ stop: false });
  });

  it('gives up at the first checkpoint when the noise is too high to ever pass', () => {
    const noisy = state({ interval: { low: -0.2, high: 0.2 } });
    expect(earlyStop(20, publicPoints, [noisy])).toEqual({
      stop: true,
      reason: 'noise-too-high',
      undecided: ['lcp'],
    });
    // Only at the first checkpoint: later ones run to the end.
    expect(earlyStop(30, publicPoints, [noisy])).toEqual({ stop: false });
  });
});
