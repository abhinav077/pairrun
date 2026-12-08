import type { RunMetrics } from '@pairrun/probes';
import { createRandom, normalSample } from '@pairrun/stats';
import { describe, expect, it } from 'vitest';

import {
  analyzeComparison,
  appFailureAnalysis,
  describeDrift,
  flakySide,
  median,
  type FlowOutcome,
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

/** What the runner reports about the simulated flow, "home". */
const flowOutcome = (overrides: Partial<FlowOutcome> = {}): FlowOutcome => ({
  name: 'home',
  status: 'measured',
  runs: { base: 20, pr: 20 },
  failures: { base: 0, pr: 0 },
  firstFailure: {},
  ...overrides,
});

describe('flows that did not simply run on both sides (spec B)', () => {
  it('warns when a PR run failed, and still compares the pairs that ran', () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          failures: { base: 0, pr: 1 },
          firstFailure: { pr: { message: 'Timeout 30000ms exceeded', screenshot: 'f.png' } },
        }),
      ],
    });
    expect(analysis.flowIssues).toEqual([
      {
        kind: 'failed-in-pr',
        flow: 'home',
        verdict: 'warning',
        runs: { base: 20, pr: 20 },
        failures: { base: 0, pr: 1 },
        failure: { message: 'Timeout 30000ms exceeded', screenshot: 'f.png' },
      },
    ]);
    expect(timing(analysis.results, 'LCP').verdict).toBe('pass');
    expect(analysis.outcome).toBe('pass'); // a warning doesn't change the exit code (J7)
  });

  it("doesn't compare a flaky flow, and calls the run inconclusive", () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          status: 'flaky',
          runs: { base: 6, pr: 6 },
          failures: { base: 0, pr: 3 },
          firstFailure: { pr: { message: 'boom' } },
        }),
      ],
    });
    expect(analysis.results).toEqual([]);
    expect(analysis.flowIssues[0]).toMatchObject({
      kind: 'flaky',
      verdict: 'inconclusive',
      failure: { message: 'boom' },
    });
    expect(analysis.outcome).toBe('inconclusive');
  });

  it('skips new-UI and broken flows; with nothing measured, the run is inconclusive', () => {
    const analysis = analyzeComparison([], {
      seed: 'test',
      flows: [
        flowOutcome({
          status: 'new-ui',
          runs: { base: 0, pr: 0 },
          firstFailure: { base: { message: 'no #buy' } },
        }),
        flowOutcome({ name: 'cart', status: 'broken', runs: { base: 0, pr: 0 } }),
        flowOutcome({
          name: 'login',
          status: 'failed-in-pr',
          runs: { base: 0, pr: 0 },
          firstFailure: { pr: { message: 'no form' } },
        }),
      ],
    });
    expect(analysis.flowIssues.map((i) => [i.flow, i.kind, i.verdict, i.failure?.message])).toEqual(
      [
        ['home', 'new-ui', 'skipped', 'no #buy'],
        ['cart', 'broken', 'skipped', undefined],
        ['login', 'failed-in-pr', 'warning', 'no form'],
      ],
    );
    expect(analysis.outcome).toBe('inconclusive');
  });

  it('notes base runs that failed now and then', () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          failures: { base: 1, pr: 0 },
          firstFailure: { base: { message: 'hiccup' } },
        }),
      ],
    });
    expect(analysis.flowIssues).toEqual([]);
    expect(analysis.notes).toContain(
      '"home" failed in 1 of 20 base runs; those pairs were left out. First error: hiccup',
    );
  });

  it('blames the side with the larger share of failures for a flaky flow', () => {
    expect(flakySide({ runs: { base: 20, pr: 3 }, failures: { base: 3, pr: 3 } })).toBe('pr');
    expect(flakySide({ runs: { base: 3, pr: 20 }, failures: { base: 3, pr: 1 } })).toBe('base');
  });
});

describe('pairs left out because the machine was off speed (C13)', () => {
  it('drops exactly those pairs and says so', () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      dropPairs: [
        { flow: 'home', pair: 3 },
        { flow: 'home', pair: 7 },
      ],
    });
    expect(timing(analysis.results, 'LCP').pairs).toBe(18);
    expect(analysis.notes[0]).toMatch(/^2 pairs left out: the CPU speed check just before them/);
  });
});

describe('drift check (C9)', () => {
  /** Runs in sequence order, with `step` ms added per pair on the chosen sides. */
  const drifting = (step: Partial<Record<'base' | 'pr', number>>): SampleRun[] =>
    simulate().map((run) => {
      if (run.pair < 0) return run;
      const lcp = (run.metrics.lcp ?? 0) + run.pair * (step[run.side] ?? 0);
      return { ...run, sequence: run.pair * 2, metrics: { ...run.metrics, lcp } };
    });

  it('says nothing when the values are steady', () => {
    expect(analyzeComparison(simulate(), { seed: 'test' }).notes).toEqual([]);
  });

  it('calls a trend on both sides environment drift', () => {
    const { notes } = analyzeComparison(drifting({ base: 20, pr: 20 }), { seed: 'test' });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Environment drift: LCP in "home" rose with run order on both sides/);
  });

  it("calls a trend on one side that side's own behaviour", () => {
    const { notes } = analyzeComparison(drifting({ pr: 20 }), { seed: 'test' });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^LCP in "home" rose with run order on PR only/);
  });

  it('words falling values and each side', () => {
    expect(describeDrift({ flow: 'f', metric: 'TTFB', tau: { base: -0.4 } })).toBe(
      'TTFB in "f" fell with run order on base only (τ −0.40), not on PR: likely base\'s own behaviour, such as something that grows with each run.',
    );
  });
});

describe('appFailureAnalysis', () => {
  it('is a regression with nothing measured (C1)', () => {
    expect(appFailureAnalysis({ stage: 'build', message: 'npm run build exited with 1' })).toEqual({
      results: [],
      flowIssues: [],
      outcome: 'regression',
      skipped: [],
      notes: [],
      appFailure: { stage: 'build', message: 'npm run build exited with 1' },
    });
  });
});

describe('median', () => {
  it('handles odd, even and empty lists', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});
