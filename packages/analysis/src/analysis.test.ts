import type { RunMetrics } from '@pairrun/probes';
import { createRandom, normalSample } from '@pairrun/stats';
import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  median,
  type MetricResult,
  type SampleRun,
  type TimingResult,
} from './index.js';

/** Simulated runs: LCP around `baseLcp` and `prLcp` with ~3% noise. */
function simulate(
  options: {
    pairs?: number;
    baseLcp?: number;
    prLcp?: number;
    prCls?: number;
    prRequests?: readonly string[];
    seed?: number;
  } = {},
): SampleRun[] {
  const random = createRandom(options.seed ?? 1);
  const noisy = (value: number): number => value * Math.exp(0.03 * normalSample(random));
  const metrics = (lcp: number, cls: number, keys: readonly string[]): RunMetrics => ({
    lcp: noisy(lcp),
    cls,
    fcp: noisy(100),
    ttfb: noisy(20),
    requests: keys.length,
    requestKeys: keys,
  });
  const baseKeys = ['GET /', 'GET /hero.png'];
  const runs: SampleRun[] = [
    { flow: 'home', side: 'base', pair: -1, metrics: metrics(9999, 0, baseKeys) }, // warm-up
  ];
  for (let pair = 0; pair < (options.pairs ?? 20); pair++) {
    runs.push({
      flow: 'home',
      side: 'base',
      pair,
      metrics: metrics(options.baseLcp ?? 400, 0, baseKeys),
    });
    runs.push({
      flow: 'home',
      side: 'pr',
      pair,
      metrics: metrics(options.prLcp ?? 400, options.prCls ?? 0, options.prRequests ?? baseKeys),
    });
  }
  return runs;
}

const timing = (results: readonly MetricResult[], metric: string): TimingResult => {
  const found = results.find((r) => r.kind === 'timing' && r.metric === metric);
  if (found?.kind !== 'timing') throw new Error(`no ${metric}`);
  return found;
};

describe('analyzeComparison', () => {
  it('flags a planted 300 ms LCP delay as a blocking regression', () => {
    const { results, outcome } = analyzeComparison(simulate({ prLcp: 700 }), { seed: 'test' });
    const lcp = timing(results, 'LCP');
    expect(lcp.verdict).toBe('regression');
    expect(lcp.pairs).toBe(20);
    expect(lcp.pr - lcp.base).toBeGreaterThan(250);
    expect(outcome).toBe('regression');
  });

  it('passes identical sides, CLS included, and ignores warm-ups', () => {
    const { results, outcome } = analyzeComparison(simulate(), { seed: 'test' });
    expect(timing(results, 'LCP').verdict).toBe('pass');
    expect(timing(results, 'LCP').base).toBeLessThan(1000); // the 9,999 ms warm-up is ignored
    expect(timing(results, 'CLS').verdict).toBe('pass');
    expect(outcome).toBe('pass');
  });

  it('gives the same intervals for the same seed', () => {
    const runs = simulate({ prLcp: 420 });
    const a = timing(analyzeComparison(runs, { seed: 'abc' }).results, 'LCP');
    const b = timing(analyzeComparison(runs, { seed: 'abc' }).results, 'LCP');
    expect(a.interval).toEqual(b.interval);
  });

  it('reports a changed request count and the new request', () => {
    const { results } = analyzeComparison(
      simulate({ prRequests: ['GET /', 'GET /hero.png', 'GET /api/extra'] }),
      { seed: 'test' },
    );
    expect(results.find((r) => r.kind === 'count')).toMatchObject({
      base: 2,
      pr: 3,
      added: ['GET /api/extra'],
      removed: [],
      verdict: 'warning',
    });
  });

  it('is inconclusive when the blocking metric is missing', () => {
    const clean = simulate().map((run) => {
      const metrics: RunMetrics = { ...run.metrics };
      delete (metrics as { lcp?: number }).lcp;
      return { ...run, metrics };
    });
    const analysis = analyzeComparison(clean, { seed: 'test' });
    expect(analysis.skipped).toEqual(['home · LCP: 0 usable pairs']);
    expect(analysis.outcome).toBe('inconclusive');
  });

  it('honours a custom floor', () => {
    const { results } = analyzeComparison(simulate(), { seed: 't', floors: { LCP: 50 } });
    expect(timing(results, 'LCP').delta).toBeCloseTo(Math.log(1.5), 10);
  });
});

describe('median', () => {
  it('handles odd, even and empty lists', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});
