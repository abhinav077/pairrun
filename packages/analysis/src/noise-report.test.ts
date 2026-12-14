import type { RunMetrics } from '@pairrun/probes';
import { createRandom, normalSample } from '@pairrun/stats';
import { describe, expect, it } from 'vitest';

import type { FlowOutcome } from './flow-issues.js';
import {
  calibration,
  formatNoiseBlock,
  formatNoiseReport,
  noiseReport,
  quantile,
  type NoiseInput,
  type NoiseRun,
} from './noise-report.js';

const flow = (name: string): FlowOutcome => ({
  name,
  status: 'measured',
  runs: { base: 40, pr: 40 },
  failures: { base: 0, pr: 0 },
  firstFailure: {},
  firstTimingFailure: {},
});

interface Simulation {
  readonly machine?: string;
  readonly study?: string;
  readonly pairs?: number;
  readonly seed?: number;
  /** Spread shared by both runs of a pair (pairing removes it), on the log scale. */
  readonly shared?: number;
  /** Each run's own spread, which pairing can't remove. */
  readonly own?: number;
  /** Added to every PR run (log scale): a real slowdown. */
  readonly prShift?: number;
  /** Added to the second run of each pair: an order effect. */
  readonly second?: number;
}

/** An A/A comparison of one flow with LCP around 400 ms and the spreads asked for. */
function simulate(options: Simulation = {}): NoiseInput {
  const random = createRandom(options.seed ?? 1);
  const runs: NoiseRun[] = [];
  const pairs = options.pairs ?? 40;
  let sequence = 0;
  for (let pair = 0; pair < pairs; pair++) {
    const shared = normalSample(random) * (options.shared ?? 0);
    const order = pair % 2 === 0 ? (['base', 'pr'] as const) : (['pr', 'base'] as const);
    order.forEach((side, position) => {
      const log =
        Math.log(400) +
        shared +
        normalSample(random) * (options.own ?? 0) +
        (side === 'pr' ? (options.prShift ?? 0) : 0) +
        (position === 1 ? (options.second ?? 0) : 0);
      const metrics: RunMetrics = {
        lcp: Math.exp(log),
        cls: 0,
        mainThreadCpu: 200,
        requests: 3,
      };
      runs.push({ flow: 'home', side, kind: 'timing', pair, sequence: sequence++, metrics });
    });
  }
  return {
    machine: options.machine ?? 'machine-1',
    machineClass: 'GitHub, 4 CPUs',
    startMode: 'commands',
    study: options.study ?? 'default',
    runs,
    droppedPairs: [],
    flows: [flow('home')],
  };
}

const lcpOf = (input: NoiseInput[], options = {}) => {
  const report = noiseReport(input, { skipVerdicts: true, ...options });
  const metric = report.groups[0]?.metrics.find((m) => m.metric === 'LCP');
  if (metric === undefined) throw new Error('no LCP');
  return metric;
};

describe('noiseReport: spreads', () => {
  it('finds one run spread and the paired spread, and pairing removes the shared part', () => {
    // Shared 0.10, own 0.03: one run moves sqrt(0.1² + 0.03²) ≈ 0.104; paired ≈ 0.03.
    const inputs = [1, 2, 3, 4, 5].map((seed) => simulate({ seed, shared: 0.1, own: 0.03 }));
    const lcp = lcpOf(inputs);
    expect(lcp.cells).toBe(5);
    expect(lcp.pairs).toBe(200);
    expect(lcp.oneRun).toBeGreaterThan(0.085);
    expect(lcp.oneRun).toBeLessThan(0.125);
    expect(lcp.paired).toBeGreaterThan(0.024);
    expect(lcp.paired).toBeLessThan(0.036);
    expect(lcp.typical).toBeGreaterThan(370);
    expect(lcp.typical).toBeLessThan(430);
  });

  it('sets Δ from the spread and the floor, as spec E3 does', () => {
    const lcp = lcpOf([simulate({ own: 0.1 })]);
    // sd(d) ≈ 0.1·√2 ≈ 0.141; at 20 pairs the noise term 2.9 × 0.141 / √20 ≈ 0.092 beats the 5% floor.
    const at20 = lcp.atPairs.find((a) => a.pairs === 20);
    expect(at20?.delta).toBeCloseTo((2.9 * lcp.sdDiff) / Math.sqrt(20), 10);
    expect(at20?.caughtBlocking).toBeCloseTo(
      (at20?.delta ?? 0) + 2.8 * (lcp.sdDiff / Math.sqrt(20)),
      10,
    );
    // With almost no noise, Δ is the 5% floor.
    const quiet = lcpOf([simulate({ own: 0.001 })]);
    expect(quiet.atPairs.every((a) => Math.abs(a.delta - Math.log(1.05)) < 1e-12)).toBe(true);
    // The checkpoints of both kinds of repo are there.
    expect(quiet.atPairs.map((a) => a.pairs)).toEqual([16, 20, 24, 30, 40]);
  });

  it('shows a side bias and an order effect when there is one', () => {
    const inputs = [1, 2, 3, 4].map((seed) => simulate({ seed, own: 0.02, prShift: 0.05 }));
    const biased = lcpOf(inputs);
    expect(biased.sideBias).toBeGreaterThan(0.04);
    expect(biased.sideBias).toBeLessThan(0.06);
    expect(biased.sideBiasT).toBeGreaterThan(5);
    expect(Math.abs(biased.orderEffectT)).toBeLessThan(3);

    const second = lcpOf([1, 2, 3, 4].map((seed) => simulate({ seed, own: 0.02, second: -0.04 })));
    expect(second.orderEffect).toBeGreaterThan(-0.05);
    expect(second.orderEffect).toBeLessThan(-0.03);
    expect(Math.abs(second.sideBias)).toBeLessThan(0.01);
  });

  it('leaves out dropped pairs, runs without numbers, unmeasured flows and warm-ups', () => {
    const input = simulate({ own: 0.05, pairs: 10 });
    const extra: NoiseRun[] = [
      {
        flow: 'home',
        side: 'base',
        kind: 'warm-up',
        pair: -1,
        metrics: { cls: 0, lcp: 9e9, requests: 0 },
      },
      {
        flow: 'broken',
        side: 'base',
        kind: 'timing',
        pair: 0,
        metrics: { cls: 0, lcp: 1, requests: 0 },
      },
      {
        flow: 'broken',
        side: 'pr',
        kind: 'timing',
        pair: 0,
        metrics: { cls: 0, lcp: 1e6, requests: 0 },
      },
    ];
    const lcp = lcpOf([
      {
        ...input,
        runs: [...input.runs.filter((r) => !(r.pair === 3 && r.side === 'pr')), ...extra],
        droppedPairs: [{ flow: 'home', pair: 5 }],
        flows: [...input.flows, { ...flow('broken'), status: 'broken' }],
      },
    ]);
    expect(lcp.pairs).toBe(8); // 10, minus pair 3 (no PR run) and pair 5 (dropped)
    expect(lcp.cells).toBe(1);
  });
});

describe('noiseReport: settings and verdicts', () => {
  it("compares each setting's paired spread with default's, machine by machine", () => {
    const inputs = [1, 2, 3].flatMap((m) => [
      simulate({ machine: `machine-${String(m)}`, seed: m, own: 0.04 * m }),
      simulate({
        machine: `machine-${String(m)}`,
        seed: 10 + m,
        study: 'cpuset=on',
        own: 0.02 * m,
      }),
    ]);
    const report = noiseReport(inputs, { skipVerdicts: true });
    expect(report.groups.map((g) => g.study)).toEqual(['default', 'cpuset=on']);
    const effect = report.effects.find((e) => e.study === 'cpuset=on' && e.metric === 'LCP');
    expect(effect?.machines).toBe(3);
    expect(effect?.ratio).toBeGreaterThan(0.35);
    expect(effect?.ratio).toBeLessThan(0.7);
    expect(effect?.levelRatio).toBeCloseTo(1, 1);
  });

  it('counts false alarms and inconclusive results at each checkpoint a comparison reached', () => {
    const steady = [1, 2, 3].map((seed) => simulate({ seed, own: 0.01 }));
    const slower = simulate({ seed: 9, own: 0.01, prShift: 0.3 });
    const short = simulate({ seed: 4, own: 0.01, pairs: 20 });
    const report = noiseReport([...steady, slower, short], { checkpoints: [20, 40] });
    const verdicts = report.groups[0]?.verdicts;
    expect(verdicts?.map((v) => [v.pairs, v.comparisons])).toEqual([
      [20, 5],
      [40, 4],
    ]);
    expect(verdicts?.every((v) => v.falseBlocking === 1)).toBe(true);
    expect(verdicts?.every((v) => v.inconclusive === 0)).toBe(true);
  });

  it('counts a non-blocking metric that got slower as a false warning, not a false block', () => {
    const inputs = [1, 2].map((seed) => {
      const input = simulate({ seed, own: 0.01 });
      return {
        ...input,
        runs: input.runs.map((r) =>
          r.metrics === undefined
            ? r
            : {
                ...r,
                metrics: { ...r.metrics, ttfb: (r.side === 'pr' ? 130 : 100) + (r.pair % 3) },
              },
        ),
      };
    });
    const [at40] = noiseReport(inputs, { checkpoints: [40] }).groups[0]?.verdicts ?? [];
    expect(at40).toMatchObject({ comparisons: 2, falseWarning: 2, falseBlocking: 0 });
  });

  it('prints a table per group and the settings table', () => {
    const inputs = [simulate({ own: 0.05 }), simulate({ study: 'pause=off', own: 0.05, seed: 2 })];
    const text = formatNoiseReport(noiseReport(inputs, { checkpoints: [20] }));
    expect(text).toContain('## GitHub, 4 CPUs · plain commands · default');
    expect(text).toContain('## GitHub, 4 CPUs · plain commands · pause=off');
    expect(text).toMatch(/\| LCP \| 4\d\d ms \| \d+\.\d% \|/);
    expect(text).toContain('| 20 | 1 | 0 |');
    expect(text).toContain('| GitHub, 4 CPUs | commands | pause=off | LCP |');
  });
});

describe('calibration (G6)', () => {
  const runs = (count: number, own = 0.05): NoiseInput[] =>
    Array.from({ length: count }, (_, i) => simulate({ seed: i + 1, own, pairs: 20 }));

  it("pools each comparison's variance of dᵢ per flow and metric", () => {
    const c = calibration(runs(20));
    expect(c.comparisons).toBe(20);
    expect(c.machineClasses).toEqual(['GitHub, 4 CPUs']);
    const lcp = c.flows[0]?.metrics.find((m) => m.metric === 'LCP');
    // Each run has its own spread 0.05, so dᵢ = two runs' difference spreads 0.05 × √2.
    expect(lcp?.sdDiff).toBeGreaterThan(0.05 * Math.SQRT2 * 0.85);
    expect(lcp?.sdDiff).toBeLessThan(0.05 * Math.SQRT2 * 1.15);
    expect(lcp?.comparisons).toBe(20);
  });

  it('needs at least 5 comparisons for a line', () => {
    expect(calibration(runs(4)).flows).toEqual([]);
    expect(formatNoiseBlock(calibration(runs(4)), '2026-12-15')).toContain(
      "there's nothing to write yet",
    );
  });

  it('prints a block that rounds up, and warns about fewer than 20 comparisons', () => {
    const block = formatNoiseBlock(
      {
        comparisons: 10,
        machineClasses: ['GitHub, 4 CPUs'],
        flows: [
          {
            flow: 'check: out',
            metrics: [
              { metric: 'LCP', scale: 'log', sdDiff: Math.log(1.0612), comparisons: 10 },
              { metric: 'CLS', scale: 'diff', sdDiff: 0.0031, comparisons: 10 },
              { metric: 'Main-thread CPU', scale: 'log', sdDiff: 0, comparisons: 10 },
            ],
          },
        ],
      },
      '2026-12-15',
    );
    expect(block).toContain('# From pairrun calibrate-report on 2026-12-15: 10 A/A comparisons');
    expect(block).toContain('# Only 10 comparisons: 20 give a steadier calibration.');
    expect(block.split('\n').slice(-5)).toEqual([
      'noise:',
      '  "check: out":',
      '    lcp: "6.2%"',
      '    cls: 0.004',
      '    main_thread_cpu: "0.1%"',
    ]);
  });
});

describe('quantile', () => {
  it('interpolates, and ignores values that are not numbers', () => {
    expect(quantile([3, 1, 2, Number.NaN], 0.5)).toBe(2);
    expect(quantile([1, 2, 3, 4], 0.9)).toBeCloseTo(3.7, 10);
    expect(quantile([], 0.5)).toBeNaN();
  });
});
