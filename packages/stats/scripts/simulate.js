// Simulation for the M1 demo: does the statistics engine behave as promised?
//
//   pnpm --filter @pairrun/stats simulate          (about 1.5 minutes)
//   pnpm --filter @pairrun/stats simulate --quick  (about 30 seconds, rougher numbers)
//
// It fakes paired page-load timings (2,000 ms, lognormal run-to-run noise plus a slow
// drift shared by both sides of a pair, like a busy shared machine) and checks:
//   1. A/A (nothing changed): false alarms before correction ≈ 5%.
//   2. The catch rate for real slowdowns of known sizes.
//   3. The smallest change caught 80% of the time, next to the table in 01-research.md.
//   4. The bootstrap interval covers the true shift 93–97% of the time (spec E10).
//
// Plain JavaScript on the built package, so it needs no extra tools: `pnpm build` first
// (the `simulate` script does that).

/* global console, process */

import {
  analyzePairs,
  createRandom,
  decideVerdicts,
  logShiftToPercent,
  normalSample,
  threshold,
  wilcoxonSignedRank,
} from '../dist/index.js';

const quick = process.argv.includes('--quick');
const RUNS = quick ? 200 : 1000;
const BASE_MS = 2000;
const random = createRandom(20261207);

/** Paired timings: per-pair drift shared by both sides, independent noise on each side. */
function simulatePairs(pairs, slowdown, cv, drift = 0.05) {
  const sigma = Math.sqrt(Math.log(1 + cv * cv));
  const base = [];
  const pr = [];
  for (let i = 0; i < pairs; i++) {
    const shared = drift * normalSample(random);
    base.push(BASE_MS * Math.exp(shared + sigma * normalSample(random)));
    pr.push(BASE_MS * (1 + slowdown) * Math.exp(shared + sigma * normalSample(random)));
  }
  return { base, pr };
}

function differences({ base, pr }) {
  return base.map((b, i) => Math.log(pr[i] / b));
}

/** Rate with a rough 95% margin, e.g. "5.1% ± 1.4". */
function rate(hits, total) {
  const p = hits / total;
  const margin = 1.96 * Math.sqrt((p * (1 - p)) / total);
  return `${(p * 100).toFixed(1)}% ± ${(margin * 100).toFixed(1)}`;
}

function pad(text, width) {
  return String(text).padStart(width);
}

function heading(text) {
  console.log(`\n${text}\n${'-'.repeat(text.length)}`);
}

// ---------------------------------------------------------------------------
heading(`1. A/A: nothing changed (${RUNS} runs, 30 pairs, 10% noise, shared drift)`);
{
  const counts = { regression: 0, improvement: 0, pass: 0, inconclusive: 0, warning: 0 };
  let rawAlarms = 0;
  for (let run = 0; run < RUNS; run++) {
    const data = simulatePairs(30, 0, 0.1);
    const analysis = analyzePairs(data.base, data.pr, { scale: 'log', seed: run });
    if (analysis.wilcoxon.pGreater < 0.05) rawAlarms++;
    const t = threshold({ floor: 0, runStandardError: analysis.standardError });
    const [decision] = decideVerdicts([
      {
        id: 'lcp',
        blocking: true,
        pWorse: analysis.wilcoxon.pGreater,
        pBetter: analysis.wilcoxon.pLess,
        shift: analysis.shift,
        interval: analysis.interval,
        delta: t.delta,
      },
    ]);
    counts[decision.verdict]++;
  }
  console.log(`False alarms before correction (p < 0.05):  ${rate(rawAlarms, RUNS)}   target ≈ 5%`);
  console.log(`Blocking regressions (full rule, Δ = 2.9·SE): ${rate(counts.regression, RUNS)}`);
  console.log(`Passes:        ${rate(counts.pass, RUNS)}`);
  console.log(`Inconclusive:  ${rate(counts.inconclusive, RUNS)}`);
  console.log(`Improvements:  ${rate(counts.improvement, RUNS)}`);
}

// ---------------------------------------------------------------------------
heading(`2. Catch rate: real slowdowns (${RUNS} runs per cell, 10% noise, shared drift)`);
{
  const slowdowns = [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.08, 0.1, 0.15];
  const sizes = [20, 30, 40];
  console.log(
    'Wilcoxon p < 0.05, one-sided. Last column: the full blocking rule at 40 pairs ' +
      '(significant AND whole interval above Δ = 2.9·SE).',
  );
  console.log(
    `${pad('slowdown', 9)}${sizes.map((n) => pad(`${n} pairs`, 11)).join('')}${pad('blocking@40', 13)}`,
  );
  const blockingRuns = quick ? 100 : 300;
  for (const slowdown of slowdowns) {
    const cells = sizes.map((pairs) => {
      let hits = 0;
      for (let run = 0; run < RUNS; run++) {
        const d = differences(simulatePairs(pairs, slowdown, 0.1));
        if (wilcoxonSignedRank(d).pGreater < 0.05) hits++;
      }
      return pad(`${((hits / RUNS) * 100).toFixed(1)}%`, 11);
    });
    let blocked = 0;
    for (let run = 0; run < blockingRuns; run++) {
      const data = simulatePairs(40, slowdown, 0.1);
      const analysis = analyzePairs(data.base, data.pr, { scale: 'log', seed: run });
      const t = threshold({ floor: 0, runStandardError: analysis.standardError });
      if (analysis.wilcoxon.pGreater < 0.05 && analysis.interval.low > t.delta) blocked++;
    }
    const blockedCell = pad(`${((blocked / blockingRuns) * 100).toFixed(1)}%`, 13);
    console.log(`${pad(`${(slowdown * 100).toFixed(0)}%`, 9)}${cells.join('')}${blockedCell}`);
  }
  console.log(`(blocking column uses ${blockingRuns} runs per cell: each needs a full bootstrap)`);
}

// ---------------------------------------------------------------------------
heading('3. Smallest slowdown caught 80% of the time, vs the research table');
{
  // The research table used Mann-Whitney, two-sided, α = 0.05, independent lognormal
  // samples at 2,000 ms. Same setup here, but with the paired Wilcoxon test.
  const research = {
    0.05: [97, 78, 67],
    0.1: [195, 158, 133],
    0.15: [302, 240, 203],
  };
  const reps = quick ? 300 : 1000;
  const catchRate = (pairs, slowdown, cv) => {
    let hits = 0;
    for (let run = 0; run < reps; run++) {
      const d = differences(simulatePairs(pairs, slowdown, cv, 0));
      if (wilcoxonSignedRank(d).pTwoSided < 0.05) hits++;
    }
    return hits / reps;
  };
  console.log(
    `${pad('noise', 6)}${pad('20 pairs', 20)}${pad('30 pairs', 20)}${pad('40 pairs', 20)}`,
  );
  for (const cv of [0.05, 0.1, 0.15]) {
    const cells = [20, 30, 40].map((pairs, column) => {
      let low = 0;
      let high = 0.5;
      for (let step = 0; step < 10; step++) {
        const mid = (low + high) / 2;
        if (catchRate(pairs, mid, cv) >= 0.8) high = mid;
        else low = mid;
      }
      const ms = Math.round(high * BASE_MS);
      return pad(`${ms} ms (was ${research[cv][column]})`, 20);
    });
    console.log(`${pad(`${cv * 100}%`, 6)}${cells.join('')}`);
  }
  console.log('Should be close: pairing with independent noise has about the same power as');
  console.log(
    'Mann-Whitney. Its real win is cancelling the shared drift, which this table leaves out.',
  );
}

// ---------------------------------------------------------------------------
heading(`4. Bootstrap coverage (${RUNS} runs, 30 pairs, 10% noise, true slowdown 5%)`);
{
  const trueShift = Math.log(1.05);
  let covered = 0;
  let width = 0;
  for (let run = 0; run < RUNS; run++) {
    const data = simulatePairs(30, 0.05, 0.1);
    const { interval } = analyzePairs(data.base, data.pr, { scale: 'log', seed: 10_000 + run });
    if (interval.low <= trueShift && trueShift <= interval.high) covered++;
    width += (interval.high - interval.low) / RUNS;
  }
  console.log(`95% interval covers the true shift: ${rate(covered, RUNS)}   target 93–97%`);
  console.log(`Average interval width: ±${logShiftToPercent(width / 2).toFixed(1)}%`);
}
