import { describe, expect, it } from 'vitest';

import {
  analyzeLoad,
  failuresVerdict,
  slowerEndpoints,
  type LoadBurst,
  type LoadSamples,
  type LoadSide,
} from './load.js';

/** A burst with these numbers; the endpoints' medians follow p50 unless given. */
function burst(
  side: 'base' | 'pr',
  pair: number,
  p95: number,
  extra: Partial<LoadBurst> = {},
): LoadBurst {
  return {
    side,
    pair,
    requests: 1000,
    p50: p95 / 2,
    p95,
    rps: 200,
    failed: 0,
    clientErrors: 0,
    endpoints: { 'GET /api/a': p95 / 2, 'GET /api/b': p95 / 3 },
    ...extra,
  };
}

/** Warm-ups, then `pairs` pairs: base's p95 around `base`, the PR's `ratio` times it. */
function samples(base: number, ratio: number, pairs = 8, wobble = 0.03): LoadSamples {
  const bursts: LoadBurst[] = [burst('base', -1, 500), burst('pr', -1, 500)];
  for (let pair = 0; pair < pairs; pair++) {
    // A little noise that differs per pair, the same on both sides of it.
    const noise = 1 + wobble * Math.sin(pair * 1.7);
    const prNoise = 1 + wobble * Math.cos(pair * 2.3);
    bursts.push(burst('base', pair, base * noise), burst('pr', pair, base * ratio * prNoise));
  }
  return {
    connections: 8,
    seconds: 5,
    endpoints: ['GET /api/a', 'GET /api/b'],
    flows: ['home'],
    bursts,
  };
}

describe('analyzeLoad', () => {
  it('warns when the PR is clearly slower under load, and names the slower endpoints', () => {
    const { result, notes } = analyzeLoad(samples(20, 3), 'seed');
    expect(notes).toEqual([]);
    expect(result).toMatchObject({
      connections: 8,
      seconds: 5,
      endpoints: 2,
      flows: ['home'],
      pairs: 8,
      verdict: 'warning',
      failures: 'pass',
    });
    expect(result?.base.p95).toBeCloseTo(20, 0);
    expect(result?.pr.p95).toBeCloseTo(60, 0);
    expect(Math.exp(result?.shift ?? 0)).toBeCloseTo(3, 0);
    expect(result?.delta).toBeCloseTo(Math.log(1.3), 2);
    expect(result?.slower.map((e) => e.endpoint)).toEqual(['GET /api/a', 'GET /api/b']);
    // The warm-ups are left out of the totals.
    expect(result?.base.requests).toBe(8000);
  });

  it('passes the same speed, and anything less than 5 ms slower however many percent', () => {
    expect(analyzeLoad(samples(20, 1), 's').result?.verdict).toBe('pass');
    // 2 ms → 6 ms is 3×, but only 4 ms.
    expect(analyzeLoad(samples(2, 3), 's').result?.verdict).toBe('pass');
  });

  it('is unclear when the PR is a little slower and the pairs disagree', () => {
    const noisy = samples(40, 1.2, 8, 0.5);
    expect(analyzeLoad(noisy, 's').result?.verdict).toBe('inconclusive');
  });

  it('needs 4 pairs with bursts on both sides, and says why it has none', () => {
    const few = samples(20, 3, 3);
    expect(analyzeLoad(few, 's')).toEqual({
      notes: [
        "Under load wasn't compared: 3 pairs of bursts had answers on both sides, and it needs 4.",
      ],
    });
    expect(analyzeLoad({ ...few, bursts: [], stopped: 'the flows made no calls' }, 's')).toEqual({
      notes: ["The load run didn't run: the flows made no calls."],
    });
  });

  it("leaves out a pair whose burst couldn't run, and says so", () => {
    const given = samples(20, 3, 6);
    const bursts = given.bursts.map((b) =>
      b.side === 'base' && b.pair === 2 ? { ...b, requests: 0, failure: 'reset failed' } : b,
    );
    const { result, notes } = analyzeLoad({ ...given, bursts }, 's');
    expect(result?.pairs).toBe(5);
    expect(notes).toEqual([
      "Under load: 1 burst couldn't run (reset failed); its pair was left out.",
    ]);
  });

  it('notes calls made on one side only, and a PR whose answers are mostly 4xx', () => {
    const given = samples(20, 1);
    const bursts = given.bursts.map((b) => (b.side === 'pr' ? { ...b, clientErrors: 900 } : b));
    const { notes } = analyzeLoad(
      { ...given, bursts, oneSided: ['GET /api/new', 'GET /api/x', 'GET /api/y', 'GET /api/z'] },
      's',
    );
    expect(notes).toEqual([
      'Under load: `GET /api/new`, `GET /api/x`, `GET /api/y` and 1 more were called on one side only, so not loaded.',
      "Under load, most of the PR's answers were 4xx (7200 of 8000): the endpoints may need a login or a token the load run doesn't send (it sends only the saved login's cookies).",
    ]);
  });

  it('warns about failures on their own, even when the speed is the same', () => {
    const given = samples(20, 1);
    const bursts = given.bursts.map((b) =>
      b.side === 'pr' && b.pair >= 0 ? { ...b, failed: 40 } : b,
    );
    const { result } = analyzeLoad({ ...given, bursts }, 's');
    expect(result?.verdict).toBe('pass');
    expect(result?.failures).toBe('warning');
    expect(result?.pr.failed).toBe(320);
  });
});

describe('failuresVerdict', () => {
  const side = (requests: number, failed: number): LoadSide => ({
    p50: 1,
    p95: 2,
    rps: 1,
    requests,
    failed,
    clientErrors: 0,
  });

  it('warns at 1% of the PR’s requests and more than twice base’s plus 5', () => {
    expect(failuresVerdict(side(1000, 0), side(1000, 10))).toBe('warning');
    expect(failuresVerdict(side(1000, 0), side(1000, 9))).toBe('pass'); // under 1%
    expect(failuresVerdict(side(10_000, 0), side(400, 5))).toBe('pass'); // not more than 5
    expect(failuresVerdict(side(1000, 10), side(1000, 25))).toBe('pass'); // not more than 2×10+5
    expect(failuresVerdict(side(1000, 10), side(1000, 26))).toBe('warning');
    // Base's failures are scaled to the PR's request count: a slower PR sending less isn't excused.
    expect(failuresVerdict(side(4000, 8), side(1000, 16))).toBe('warning');
    expect(failuresVerdict(side(1000, 0), side(0, 0))).toBe('pass');
  });
});

describe('slowerEndpoints', () => {
  it('names endpoints 1.3× and 5 ms slower or more, most extra first, at most 3', () => {
    const base = [burst('base', 0, 0, { endpoints: { a: 10, b: 10, c: 10, d: 10, e: 2, f: 10 } })];
    const pr = [burst('pr', 0, 0, { endpoints: { a: 13, b: 40, c: 20, d: 30, e: 6, f: 50 } })];
    expect(slowerEndpoints(base, pr)).toEqual([
      { endpoint: 'f', base: 10, pr: 50 },
      { endpoint: 'b', base: 10, pr: 40 },
      { endpoint: 'd', base: 10, pr: 30 },
    ]);
    // 10 → 13 is under 1.3×'s 5 ms; 2 → 6 is 3× but 4 ms.
  });
});
