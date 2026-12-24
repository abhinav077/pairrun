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
    steps: [
      {
        step: '',
        requests: keys.map((key) => ({ key, count: 1, same: 1, bytes: 100 })),
        errors: [],
      },
    ],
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

/** The simulated runs of `pairs` pairs, split over machines of 10 pairs (spec §13 E11). */
function split(runs: readonly SampleRun[]): SampleRun[] {
  return runs.map((run) => ({ ...run, machine: 1 + Math.max(0, Math.floor(run.pair / 10)) }));
}

describe('a change too small to notice on a fast page (§13 E4b)', () => {
  /** 20 pairs around 50 ms where single runs move by several ms, as on a real fast page. */
  const fast = (slowerMs = 0, ms = 50): SampleRun[] =>
    simulate({ pairs: 20, baseLcp: ms, prLcp: ms }).map((run) => {
      const wobble = run.pair < 0 ? 0 : [-8, 6, 0, 9, -5, 3, 8, -6, 4, -2][run.pair % 10];
      const moved = run.side === 'pr' ? (wobble ?? 0) * (ms / 50) + slowerMs : 0;
      return { ...run, metrics: { ...run.metrics, lcp: ms + moved } };
    });
  const lcpOf = (runs: SampleRun[], floors?: { LCP: number }): TimingResult =>
    timing(
      analyzeComparison(runs, { seed: 'test', ...(floors === undefined ? {} : { floors }) })
        .results,
      'LCP',
    );

  it('gives 8 ms at the base page speed, and only where that is more than Δ', () => {
    expect(lcpOf(fast()).smallDelta).toBeCloseTo(Math.log(58 / 50), 12);
    expect(lcpOf(fast(0, 1000))).not.toHaveProperty('smallDelta');
  });

  it('passes noise that Δ alone leaves open, and still reports slowdowns', () => {
    const { smallDelta, smallUsed, ...rest } = lcpOf(fast(1));
    expect(rest.interval.high).toBeGreaterThan(rest.delta);
    expect(rest.interval.high).toBeLessThan(smallDelta ?? 0);
    expect(rest.verdict).toBe('pass');
    expect(smallUsed).toBe(true);
    expect(lcpOf(fast(16)).verdict).toBe('regression');
  });

  it("leaves the user's own thresholds.lcp alone", () => {
    const own = lcpOf(fast(1), { LCP: 5 });
    expect(own.verdict).toBe('inconclusive');
    expect(own).not.toHaveProperty('smallDelta');
  });
});

describe('several machines (E11)', () => {
  it('has nothing to say about machines that agree, and finds what is on all of them', () => {
    const same = analyzeComparison(split(simulate({ pairs: 40 })), { seed: 'test' });
    expect(same.outcome).toBe('pass');
    expect(same.notes).toEqual([]);
    const slow = analyzeComparison(split(simulate({ pairs: 40, prLcp: 700 })), { seed: 'test' });
    expect(timing(slow.results, 'LCP').verdict).toBe('regression');
    expect(slow.notes).toEqual([]);
  });

  it('names an odd machine, and neither blocks nor passes on it', () => {
    const runs = split(simulate({ pairs: 40 })).map((run) =>
      run.machine === 3 && run.side === 'pr'
        ? { ...run, metrics: { ...run.metrics, lcp: (run.metrics.lcp ?? 0) * 1.5 } }
        : run,
    );
    const { results, notes, outcome } = analyzeComparison(runs, { seed: 'test' });
    expect(timing(results, 'LCP').verdict).toBe('inconclusive');
    expect(outcome).toBe('inconclusive');
    expect(notes).toEqual([
      expect.stringMatching(
        /^Machine 3 disagrees with the others on LCP in "home": \+(4\d|5\d)% there \(10 pairs\), [+−±]\d% on the rest\./,
      ),
    ]);
    const two = analyzeComparison(
      runs.filter((run) => (run.machine ?? 0) > 2),
      { seed: 'test' },
    );
    expect(two.notes).toEqual([
      expect.stringMatching(/^The two machines disagree on LCP in "home": .* on the other\. All/),
    ]);
    // With a calibration, Δ is wider by as much as the interval.
    const calibrated = analyzeComparison(runs, { seed: 'test', noise: { home: { LCP: 0.05 } } });
    const plain = analyzeComparison(simulate({ pairs: 40 }), {
      seed: 'test',
      noise: { home: { LCP: 0.05 } },
      floors: { LCP: 0.1 },
    });
    expect(timing(calibrated.results, 'LCP').delta).toBeGreaterThan(
      2 * timing(plain.results, 'LCP').delta,
    );
  });

  it('judges a pass against the run’s own noise when the calibration is quieter (E11l)', () => {
    const noise = { home: { LCP: 0.001 } };
    const runs = simulate({ pairs: 40 });
    const pooled = timing(
      analyzeComparison(split(runs), { seed: 'test', noise, floors: { LCP: 0.1 } }).results,
      'LCP',
    );
    const own = timing(
      analyzeComparison(split(runs), { seed: 'test', floors: { LCP: 0.1 } }).results,
      'LCP',
    );
    expect(pooled.passDelta).toBeCloseTo(own.delta, 12);
    expect(pooled.passDelta).toBeGreaterThan(pooled.delta);
    // Without a calibration Δ is the run's own noise already, and one machine keeps E3.
    expect(own).not.toHaveProperty('passDelta');
    const alone = analyzeComparison(runs, { seed: 'test', noise, floors: { LCP: 0.1 } });
    expect(timing(alone.results, 'LCP')).not.toHaveProperty('passDelta');
  });

  it('looks for drift on each machine by itself', () => {
    // Machines of different speeds: over all runs in a row that looks like a trend.
    const speeds = split(simulate({ pairs: 40 })).map((run, sequence) => ({
      ...run,
      sequence,
      metrics: { ...run.metrics, lcp: (run.metrics.lcp ?? 0) * (run.machine ?? 1) },
    }));
    expect(analyzeComparison(speeds, { seed: 'test' }).notes).toEqual([]);
    const rising = speeds.map((run) =>
      run.machine === 2 ? { ...run, metrics: { ...run.metrics, lcp: 100 + run.pair * 40 } } : run,
    );
    expect(analyzeComparison(rising, { seed: 'test' }).notes).toEqual([
      expect.stringContaining('Environment drift: LCP in "home" (machine 2) rose'),
    ]);
  });
});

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

  it('reports a new request as a finding, and the changed count without a second warning', () => {
    const { results, findings, outcome } = analyzeComparison(
      simulate({ prRequests: ['GET /', 'GET /hero.png', 'GET /api/extra'] }),
      { seed: 'test' },
    );
    expect(findings).toEqual([
      {
        type: 'new-request',
        flow: 'home',
        step: '',
        verdict: 'warning',
        subject: 'GET /api/extra',
        base: '0×',
        pr: '1×',
      },
    ]);
    expect(results.find((r) => r.kind === 'count')).toMatchObject({
      base: 2,
      pr: 3,
      verdict: 'pass',
    });
    // A warning doesn't change the outcome (J7).
    expect(outcome).toBe('pass');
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

  it("takes Δ's noise term from the repo's calibration (G6) when it names the flow", () => {
    // sd(dᵢ) 0.2 over 20 pairs: 2.9 × 0.2 / √20 ≈ 0.13, above LCP's 5% floor.
    const { results } = analyzeComparison(simulate(), {
      seed: 't',
      noise: { home: { LCP: 0.2 } },
    });
    const lcp = timing(results, 'LCP');
    expect(lcp.delta).toBeCloseTo((2.9 * 0.2) / Math.sqrt(20), 10);
    expect(lcp.deltaFrom).toBe('calibration');
    // Metrics the block leaves out keep this run's own noise term.
    expect(timing(results, 'FCP').deltaFrom).toBeUndefined();
  });

  it('keeps the floor when the calibrated noise term is below it', () => {
    const { results } = analyzeComparison(simulate(), {
      seed: 't',
      noise: { home: { LCP: 0.001 } },
    });
    expect(timing(results, 'LCP').delta).toBeCloseTo(Math.log(1.05), 10);
    expect(timing(results, 'LCP').deltaFrom).toBe('calibration');
  });

  it('ignores calibration for other flows', () => {
    const { results } = analyzeComparison(simulate(), {
      seed: 't',
      noise: { checkout: { LCP: 0.2 } },
    });
    expect(timing(results, 'LCP').deltaFrom).toBeUndefined();
  });

  it('can turn a regression the run alone would call into a pass when calibration says the app is noisier', () => {
    const slower = simulate({ prLcp: 440 });
    expect(timing(analyzeComparison(slower, { seed: 't' }).results, 'LCP').verdict).toBe(
      'regression',
    );
    const calibrated = analyzeComparison(slower, { seed: 't', noise: { home: { LCP: 0.5 } } });
    expect(timing(calibrated.results, 'LCP').verdict).not.toBe('regression');
  });
});

/** What the runner reports about the simulated flow, "home". */
const flowOutcome = (overrides: Partial<FlowOutcome> = {}): FlowOutcome => ({
  name: 'home',
  status: 'measured',
  runs: { base: 20, pr: 20 },
  failures: { base: 0, pr: 0 },
  firstFailure: {},
  firstTimingFailure: {},
  ...overrides,
});

describe('flows that did not simply run on both sides (spec B)', () => {
  it('warns when a PR run failed, and still compares the pairs that ran', () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          failures: { base: 0, pr: 1 },
          firstTimingFailure: { pr: { message: 'Timeout 30000ms exceeded', screenshot: 'f.png' } },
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

  it("shows a timing run's error for a measured flow, not a warm-up that passed on retry", () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          failures: { base: 0, pr: 1 },
          firstFailure: { pr: { message: 'warm-up hiccup', screenshot: 'w.png' } },
          firstTimingFailure: { pr: { message: 'real failure', screenshot: 't.png' } },
        }),
        flowOutcome({
          name: 'cart',
          status: 'flaky',
          runs: { base: 6, pr: 6 },
          failures: { base: 0, pr: 2 },
          firstFailure: { pr: { message: 'warm-up hiccup' } },
          firstTimingFailure: { pr: { message: 'flake' } },
        }),
      ],
    });
    expect(analysis.flowIssues.map((i) => [i.flow, i.kind, i.failure])).toEqual([
      ['home', 'failed-in-pr', { message: 'real failure', screenshot: 't.png' }],
      ['cart', 'flaky', { message: 'flake' }],
    ]);
  });

  it("doesn't compare a flaky flow, and calls the run inconclusive", () => {
    const analysis = analyzeComparison(simulate(), {
      seed: 'test',
      flows: [
        flowOutcome({
          status: 'flaky',
          runs: { base: 6, pr: 6 },
          failures: { base: 0, pr: 3 },
          firstTimingFailure: { pr: { message: 'boom' } },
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
          // A warm-up hiccup before the timing runs isn't the error shown.
          firstFailure: { base: { message: 'warm-up hiccup' } },
          firstTimingFailure: { base: { message: 'hiccup' } },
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

  it("doesn't let a flow vanish when all its pairs were left out: the run is inconclusive", () => {
    const steady = simulate({ pairs: 4 });
    const checkout = simulate({ pairs: 4 }).map((run) => ({ ...run, flow: 'checkout' }));
    const analysis = analyzeComparison([...steady, ...checkout], {
      seed: 'test',
      dropPairs: [0, 1, 2, 3].map((pair) => ({ flow: 'checkout', pair })),
    });
    expect(analysis.skipped).toEqual(['checkout · every metric: 0 usable pairs']);
    expect(analysis.results.every((r) => r.flow === 'home')).toBe(true);
    expect(analysis.outcome).toBe('inconclusive');
  });

  it('names a measured flow that has fewer than 2 pairs, or no runs at all', () => {
    const onePair = simulate({ pairs: 3 }).filter((run) => run.pair !== 1 && run.pair !== 2);
    const analysis = analyzeComparison(onePair, {
      seed: 'test',
      flows: [flowOutcome(), flowOutcome({ name: 'account', runs: { base: 0, pr: 0 } })],
    });
    expect(analysis.skipped).toEqual([
      'home · every metric: 1 usable pair',
      'account · every metric: 0 usable pairs',
    ]);
    expect(analysis.results).toEqual([]);
    expect(analysis.outcome).toBe('inconclusive');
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

  it("doesn't call opposite trends environment drift, nor say pairing cancels them", () => {
    const { notes } = analyzeComparison(drifting({ base: -20, pr: 20 }), { seed: 'test' });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(
      /^LCP in "home" moved in opposite directions with run order: it fell on base and rose on PR/,
    );
    expect(notes[0]).not.toMatch(/Environment drift|Pairing cancels/);
    expect(describeDrift({ flow: 'f', metric: 'LCP', tau: { base: 0.5, pr: -0.6 } })).toBe(
      'LCP in "f" moved in opposite directions with run order: it rose on base and fell on PR (τ +0.50 base, −0.60 PR). The difference between base and PR changed over the run, and pairing doesn\'t cancel that, so read this metric\'s result with care.',
    );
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
      mode: 'full',
      results: [],
      findings: [],
      links: [],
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
