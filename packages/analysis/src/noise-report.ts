/**
 * The noise report (spec H2, H7): from A/A comparisons (the same commit on
 * both sides), how much each metric moves from run to run, how much pairing
 * removes, the smallest change pairrun could catch at each checkpoint, and
 * how often the verdicts were wrong (any regression in an A/A run is a false
 * alarm). `pairrun calibrate-report` prints it.
 *
 * Spread is measured on the log scale, where a spread of 0.05 is about 5% of
 * the typical value (CLS, which can be 0, on its own scale):
 * - **One run's spread**: the standard deviation of one side's values, so how
 *   much a single run moves. Without pairing, comparing a base run with a PR
 *   run has √2 times this spread.
 * - **Paired spread**: the standard deviation of the paired differences dᵢ
 *   divided by √2, on the same footing: how much a run moves once its
 *   neighbouring run of the other side is taken away. Pairing helps when this
 *   is smaller than one run's spread.
 * - **Δ at n pairs**: max(floor, 2.9 × sd(dᵢ) / √n), as spec E3 sets it from a
 *   run's own pairs.
 * - **Caught 80% of the time**: the shift the blocking rule (E4: the whole 95%
 *   interval above Δ) catches in 80% of runs, by the normal approximation:
 *   Δ + (1.96 + 0.84) × SE. The lenient rule (estimate above Δ, significant at
 *   5% one-sided) needs Δ + 0.84 × SE, and at least (1.64 + 0.84) × SE.
 */

import type { RunMetrics } from '@pairrun/probes';
import {
  CHECKPOINTS,
  logShiftToPercent,
  NOISE_MULTIPLIER,
  percentToLogShift,
} from '@pairrun/stats';

import {
  analyzeComparison,
  TIMING_METRICS,
  type AnalyzeComparisonOptions,
  type ComparisonAnalysis,
  type SampleRun,
  type TimingMetricName,
} from './analyze-comparison.js';
import type { FlowOutcome } from './flow-issues.js';

/** One A/A comparison, as `pairrun compare --json` saved it in result.json. */
export interface NoiseInput {
  /** Which machine ran it, e.g. `machine-3` or the folder given: settings are compared per machine. */
  readonly machine: string;
  /** The kind of machine, e.g. `GitHub, 4 CPUs (AMD EPYC 7763)` or `local, 8 CPUs (…)`. */
  readonly machineClass: string;
  /** `commands` or `compose`. */
  readonly startMode: string;
  /** The study switches' label, e.g. `default` or `pause=off`. */
  readonly study: string;
  readonly runs: readonly NoiseRun[];
  readonly droppedPairs: readonly { readonly flow: string; readonly pair: number }[];
  /**
   * The pairs a run stopped after `n` pairs would have left out (C13: its speed checks so far,
   * against their own median). Used to analyse the verdicts again at each checkpoint; without it,
   * `droppedPairs` (decided on the full run) is used.
   */
  readonly droppedPairsAt?: (
    n: number,
  ) => readonly { readonly flow: string; readonly pair: number }[];
  /** What happened to each flow; flows that weren't measured are left out of the spreads. */
  readonly flows: readonly FlowOutcome[];
}

export interface NoiseRun {
  readonly flow: string;
  readonly side: 'base' | 'pr';
  readonly kind: string;
  readonly pair: number;
  readonly sequence?: number;
  /** Set when the comparison's pairs were split over several machines (§13 E11). */
  readonly machine?: number;
  readonly metrics?: RunMetrics;
}

/** The checkpoints the report shows: every one public and private repos use (E7). */
export const REPORT_CHECKPOINTS: readonly number[] = [
  ...new Set([...CHECKPOINTS.private, ...CHECKPOINTS.public]),
].sort((a, b) => a - b);

/** z for the blocking rule's interval edge (95% two-sided) and for 80% power. */
const Z_INTERVAL = 1.96;
const Z_POWER = 0.84;
const Z_ONE_SIDED = 1.645;

/** One group's numbers for one metric. */
export interface MetricNoise {
  readonly metric: TimingMetricName;
  readonly scale: 'log' | 'diff';
  readonly unit: 'ms' | 'score';
  readonly blocking: boolean;
  /** Default floor (D1), on the difference scale. */
  readonly floor: number;
  /** How many (comparison, flow) cells went into it, and their pairs in total. */
  readonly cells: number;
  readonly pairs: number;
  /** The median value over every run, in the metric's unit. */
  readonly typical: number;
  /** Medians over cells: one run's spread, and the paired spread (both per run; see top). */
  readonly oneRun: number;
  readonly paired: number;
  /** sd(dᵢ): median over cells and the 90th percentile (a noisy run). */
  readonly sdDiff: number;
  readonly sdDiffP90: number;
  /** Mean shift between the two sides over all pairs (should be 0 in A/A), and its t statistic. */
  readonly sideBias: number;
  readonly sideBiasT: number;
  /** Mean of ln(second / first) within a pair, and its t: whether running second is faster. */
  readonly orderEffect: number;
  readonly orderEffectT: number;
  /** Per checkpoint, from the median sd(dᵢ): Δ, and the shifts caught 80% of the time. */
  readonly atPairs: readonly {
    readonly pairs: number;
    readonly delta: number;
    readonly caughtBlocking: number;
    readonly caughtLenient: number;
  }[];
}

/** The verdicts of a group's comparisons, analysed again on their first n pairs. */
export interface VerdictCounts {
  readonly pairs: number;
  readonly comparisons: number;
  /** Comparisons with any blocking regression (false alarms in A/A). */
  readonly falseBlocking: number;
  /** Comparisons with any warning-level regression of a timing metric. */
  readonly falseWarning: number;
  /** Comparisons whose outcome was inconclusive. */
  readonly inconclusive: number;
}

export interface NoiseGroup {
  readonly machineClass: string;
  readonly startMode: string;
  readonly study: string;
  readonly comparisons: number;
  readonly machines: number;
  readonly metrics: readonly MetricNoise[];
  readonly verdicts: readonly VerdictCounts[];
}

/** How a study setting changed the paired spread against `default`, on the same machines. */
export interface SettingEffect {
  readonly machineClass: string;
  readonly startMode: string;
  readonly study: string;
  readonly metric: TimingMetricName;
  /** Machines that ran both this setting and default. */
  readonly machines: number;
  /** Geometric mean over those machines of sd(dᵢ, setting) / sd(dᵢ, default): below 1 is steadier. */
  readonly ratio: number;
  /** The same for the typical value: does the setting make the metric itself faster or slower? */
  readonly levelRatio: number;
}

export interface NoiseReport {
  readonly groups: readonly NoiseGroup[];
  readonly effects: readonly SettingEffect[];
}

export interface NoiseReportOptions {
  /** Checkpoints to re-analyse at (default REPORT_CHECKPOINTS). */
  readonly checkpoints?: readonly number[];
  /** Skip re-analysing verdicts (faster; the counts are then empty). */
  readonly skipVerdicts?: boolean;
  /**
   * Re-analyse the verdicts with this calibration and these floors, as a PR run with them in
   * pairrun.yml would (E9c). Default: each comparison's own pairs and the default floors.
   */
  readonly noise?: AnalyzeComparisonOptions['noise'];
  readonly floors?: AnalyzeComparisonOptions['floors'];
}

/** The spreads and verdicts of one cell: one comparison, one flow, one metric. */
interface Cell {
  readonly input: NoiseInput;
  readonly flow: string;
  readonly metric: (typeof TIMING_METRICS)[number];
  /** dᵢ in pair order. */
  readonly diffs: readonly number[];
  /** ln(second / first) within each pair (log) or second − first (diff). */
  readonly orderDiffs: readonly number[];
  /** Each side's values on the difference scale (log or raw). */
  readonly base: readonly number[];
  readonly pr: readonly number[];
  readonly values: readonly number[];
}

export function noiseReport(
  inputs: readonly NoiseInput[],
  options: NoiseReportOptions = {},
): NoiseReport {
  const cells = inputs.flatMap(cellsOf);
  const groups = groupBy(inputs, (i) => groupKey(i)).map(([, members]) => {
    const [first] = members;
    const groupCells = cells.filter((c) => groupKey(c.input) === groupKey(first));
    return {
      machineClass: first.machineClass,
      startMode: first.startMode,
      study: first.study,
      comparisons: members.length,
      machines: new Set(members.map((m) => m.machine)).size,
      metrics: TIMING_METRICS.flatMap((spec) => {
        const metricCells = groupCells.filter((c) => c.metric.name === spec.name);
        return metricCells.length === 0 ? [] : [metricNoise(spec, metricCells)];
      }),
      verdicts:
        options.skipVerdicts === true
          ? []
          : (options.checkpoints ?? REPORT_CHECKPOINTS).flatMap((n) => {
              const counts = verdictCounts(members, n, options);
              return counts === undefined ? [] : [counts];
            }),
    };
  });
  return { groups: sortGroups(groups), effects: settingEffects(cells) };
}

function groupKey(input: NoiseInput): string {
  return `${input.machineClass}\u0000${input.startMode}\u0000${input.study}`;
}

/** Default first, then the others by name, within each machine class and start mode. */
function sortGroups(groups: NoiseGroup[]): NoiseGroup[] {
  return [...groups].sort(
    (a, b) =>
      a.machineClass.localeCompare(b.machineClass) ||
      a.startMode.localeCompare(b.startMode) ||
      Number(b.study === 'default') - Number(a.study === 'default') ||
      a.study.localeCompare(b.study),
  );
}

/**
 * A repo's calibration (G6): per flow and metric, how much one pair's difference dᵢ spreads over
 * the A/A comparisons, for pairrun.yml's `noise` block. Δ's noise term then becomes
 * 2.9 × sd ÷ √pairs (E3), the same in every run, instead of each run's own, noisier estimate.
 */
export interface Calibration {
  readonly comparisons: number;
  readonly machineClasses: readonly string[];
  readonly flows: readonly {
    readonly flow: string;
    readonly metrics: readonly {
      readonly metric: TimingMetricName;
      readonly scale: 'log' | 'diff';
      /** Pooled sd of dᵢ, √(mean of each comparison's variance), on the difference scale. */
      readonly sdDiff: number;
      readonly comparisons: number;
    }[];
  }[];
}

/** A flow and metric needs this many A/A comparisons to get a line in the `noise` block. */
export const MIN_CALIBRATION_COMPARISONS = 5;
/** What G6 asks for: 20 A/A runs. Fewer get a warning in the block. */
export const CALIBRATION_COMPARISONS = 20;

/** pairrun.yml's names for the metrics in a `noise` block. */
export const NOISE_KEYS: Readonly<Record<TimingMetricName, string>> = {
  LCP: 'lcp',
  CLS: 'cls',
  FCP: 'fcp',
  TTFB: 'ttfb',
  'Main-thread CPU': 'main_thread_cpu',
  'Server CPU': 'server_cpu',
};

export function calibration(inputs: readonly NoiseInput[]): Calibration {
  const cells = inputs.flatMap(cellsOf);
  const flows = [...new Set(cells.map((c) => c.flow))].sort((a, b) => a.localeCompare(b));
  return {
    comparisons: inputs.length,
    machineClasses: [...new Set(inputs.map((i) => i.machineClass))].sort(),
    flows: flows.flatMap((flow) => {
      const metrics = TIMING_METRICS.flatMap((spec) => {
        const variances = cells
          .filter((c) => c.flow === flow && c.metric.name === spec.name)
          .map((c) => variance(c.diffs))
          .filter(Number.isFinite);
        if (variances.length < MIN_CALIBRATION_COMPARISONS) return [];
        return [
          {
            metric: spec.name,
            scale: spec.scale,
            sdDiff: Math.sqrt(mean(variances)),
            comparisons: variances.length,
          },
        ];
      });
      return metrics.length === 0 ? [] : [{ flow, metrics }];
    }),
  };
}

/**
 * The `noise` block to paste into pairrun.yml. Times are percentages rounded up to 0.1%, CLS an
 * absolute value rounded up to 0.001, so rounding never makes Δ smaller.
 */
export function formatNoiseBlock(c: Calibration, date: string): string {
  const lines = [
    `# From pairrun calibrate-report on ${date}: ${String(c.comparisons)} A/A comparisons on ${c.machineClasses.join('; ') || 'unknown machines'}.`,
    "# How much one pair's difference spreads; pairrun turns it into the smallest change it reports.",
    '# Run the calibration again when the app or the machines change a lot.',
  ];
  if (c.comparisons < CALIBRATION_COMPARISONS) {
    lines.push(
      `# Only ${String(c.comparisons)} comparisons: ${String(CALIBRATION_COMPARISONS)} give a steadier calibration.`,
    );
  }
  if (c.machineClasses.length > 1) {
    lines.push(
      '# These comparisons ran on more than one kind of machine: calibrate on the machines the PRs run on.',
    );
  }
  if (c.flows.length === 0) {
    lines.push(
      `# No flow had ${String(MIN_CALIBRATION_COMPARISONS)} or more comparisons with timings, so there's nothing to write yet.`,
    );
    return lines.join('\n');
  }
  lines.push('noise:');
  for (const { flow, metrics } of c.flows) {
    lines.push(`  ${JSON.stringify(flow)}:`);
    for (const m of metrics) {
      const value =
        m.scale === 'log'
          ? JSON.stringify(`${String(Math.max(0.1, roundUp(logShiftToPercent(m.sdDiff), 1)))}%`)
          : String(Math.min(1, roundUp(m.sdDiff, 3)));
      lines.push(`    ${NOISE_KEYS[m.metric]}: ${value}`);
    }
  }
  return lines.join('\n');
}

/** Rounds up to `digits` decimals, ignoring float dust (6.1000000001 stays 6.1). */
function roundUp(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.ceil(Number((value * scale).toFixed(6))) / scale;
}

/** Every measured flow's cells in one comparison: timing runs only, dropped pairs left out. */
function cellsOf(input: NoiseInput): Cell[] {
  const dropped = new Set(input.droppedPairs.map((d) => `${d.flow}\u0000${String(d.pair)}`));
  const measured = new Set(input.flows.filter((f) => f.status === 'measured').map((f) => f.name));
  const cells: Cell[] = [];
  for (const flow of measured) {
    const runs = input.runs.filter(
      (r) =>
        r.flow === flow &&
        r.kind === 'timing' &&
        r.metrics !== undefined &&
        !dropped.has(`${flow}\u0000${String(r.pair)}`),
    );
    const byPair = new Map<number, NoiseRun[]>();
    for (const run of runs) byPair.set(run.pair, [...(byPair.get(run.pair) ?? []), run]);
    for (const spec of TIMING_METRICS) {
      const transform = (v: number): number => (spec.scale === 'log' ? Math.log(v) : v);
      const usable = (v: number | undefined): v is number =>
        v !== undefined && (spec.scale === 'diff' || v > 0);
      const diffs: number[] = [];
      const orderDiffs: number[] = [];
      const base: number[] = [];
      const pr: number[] = [];
      const values: number[] = [];
      for (const pair of [...byPair.keys()].sort((a, b) => a - b)) {
        const both = byPair.get(pair) ?? [];
        const b = both.find((r) => r.side === 'base');
        const p = both.find((r) => r.side === 'pr');
        const bv = b?.metrics?.[spec.key];
        const pv = p?.metrics?.[spec.key];
        if (b === undefined || p === undefined || !usable(bv) || !usable(pv)) continue;
        const [first, second] = (b.sequence ?? 0) < (p.sequence ?? 0) ? [bv, pv] : [pv, bv];
        diffs.push(transform(pv) - transform(bv));
        orderDiffs.push(transform(second) - transform(first));
        base.push(transform(bv));
        pr.push(transform(pv));
        values.push(bv, pv);
      }
      if (diffs.length >= 3)
        cells.push({ input, flow, metric: spec, diffs, orderDiffs, base, pr, values });
    }
  }
  return cells;
}

function metricNoise(spec: (typeof TIMING_METRICS)[number], cells: readonly Cell[]): MetricNoise {
  const floor = spec.scale === 'log' ? percentToLogShift(spec.floor) : spec.floor;
  const sdDiffs = cells.map((c) => sd(c.diffs));
  const sdDiff = quantile(sdDiffs, 0.5);
  const allDiffs = cells.flatMap((c) => c.diffs);
  const allOrder = cells.flatMap((c) => c.orderDiffs);
  return {
    metric: spec.name,
    scale: spec.scale,
    unit: spec.unit,
    blocking: spec.blocking,
    floor,
    cells: cells.length,
    pairs: allDiffs.length,
    typical: quantile(
      cells.flatMap((c) => c.values),
      0.5,
    ),
    oneRun: quantile(
      cells.map((c) => Math.sqrt((variance(c.base) + variance(c.pr)) / 2)),
      0.5,
    ),
    paired: sdDiff / Math.SQRT2,
    sdDiff,
    sdDiffP90: quantile(sdDiffs, 0.9),
    sideBias: mean(allDiffs),
    sideBiasT: tStatistic(perComparison(cells, (c) => c.diffs)),
    orderEffect: mean(allOrder),
    orderEffectT: tStatistic(perComparison(cells, (c) => c.orderDiffs)),
    atPairs: REPORT_CHECKPOINTS.map((n) => {
      const se = sdDiff / Math.sqrt(n);
      const delta = Math.max(floor, NOISE_MULTIPLIER * se);
      return {
        pairs: n,
        delta,
        caughtBlocking: delta + (Z_INTERVAL + Z_POWER) * se,
        caughtLenient: Math.max(delta + Z_POWER * se, (Z_ONE_SIDED + Z_POWER) * se),
      };
    }),
  };
}

/**
 * One mean per comparison, over all its flows' pairs: the flows of one comparison ran on the
 * same machine at the same time, so they aren't independent; comparisons are.
 */
function perComparison(
  cells: readonly Cell[],
  values: (cell: Cell) => readonly number[],
): number[] {
  const byInput = new Map<NoiseInput, number[]>();
  for (const cell of cells)
    byInput.set(cell.input, [...(byInput.get(cell.input) ?? []), ...values(cell)]);
  return [...byInput.values()].map(mean);
}

/**
 * Analyses each comparison again on its first `n` pairs, as pairrun would at that checkpoint.
 * Flow statuses are the full run's: they're decided by the warm-ups, except "flaky", which a run
 * might have reached only later (rare in A/A).
 */
function verdictCounts(
  members: readonly NoiseInput[],
  n: number,
  options: NoiseReportOptions = {},
): VerdictCounts | undefined {
  const analyses: ComparisonAnalysis[] = [];
  for (const input of members) {
    const samples: SampleRun[] = input.runs.flatMap((r) =>
      r.kind === 'timing' && r.pair < n && r.metrics !== undefined
        ? [
            {
              flow: r.flow,
              side: r.side,
              pair: r.pair,
              ...(r.sequence === undefined ? {} : { sequence: r.sequence }),
              ...(r.machine === undefined ? {} : { machine: r.machine }),
              metrics: r.metrics,
            },
          ]
        : [],
    );
    const maxPair = Math.max(-1, ...samples.map((s) => s.pair));
    if (maxPair + 1 < n) continue; // this comparison ran fewer pairs
    analyses.push(
      analyzeComparison(samples, {
        seed: `${input.machine} ${input.study} ${String(n)}`,
        flows: input.flows,
        dropPairs: input.droppedPairsAt?.(n) ?? input.droppedPairs.filter((d) => d.pair < n),
        ...(options.noise === undefined ? {} : { noise: options.noise }),
        ...(options.floors === undefined ? {} : { floors: options.floors }),
      }),
    );
  }
  if (analyses.length === 0) return undefined;
  // A blocking metric that got worse is a regression; any other timing metric, a warning (E4).
  const timing = (a: ComparisonAnalysis, blocking: boolean): boolean =>
    a.results.some(
      (r) =>
        r.kind === 'timing' &&
        r.blocking === blocking &&
        r.verdict === (blocking ? 'regression' : 'warning'),
    );
  return {
    pairs: n,
    comparisons: analyses.length,
    falseBlocking: analyses.filter((a) => timing(a, true)).length,
    falseWarning: analyses.filter((a) => timing(a, false)).length,
    inconclusive: analyses.filter((a) => a.outcome === 'inconclusive').length,
  };
}

/** Each non-default setting's paired spread against default's, machine by machine. */
function settingEffects(cells: readonly Cell[]): SettingEffect[] {
  const effects: SettingEffect[] = [];
  const key = (c: Cell): string => `${c.input.machineClass}\u0000${c.input.startMode}`;
  for (const [, classCells] of groupBy(cells, key)) {
    const [first] = classCells;
    const studies = [...new Set(classCells.map((c) => c.input.study))].filter(
      (s) => s !== 'default',
    );
    for (const study of studies.sort()) {
      for (const spec of TIMING_METRICS) {
        const ratios: number[] = [];
        const levels: number[] = [];
        const machines = new Set(classCells.map((c) => c.input.machine));
        for (const machine of machines) {
          const pick = (s: string): Cell[] =>
            classCells.filter(
              (c) =>
                c.input.machine === machine && c.input.study === s && c.metric.name === spec.name,
            );
          const withSetting = pick(study);
          const withDefault = pick('default');
          if (withSetting.length === 0 || withDefault.length === 0) continue;
          const sdOf = (list: Cell[]): number =>
            quantile(
              list.map((c) => sd(c.diffs)),
              0.5,
            );
          const levelOf = (list: Cell[]): number =>
            quantile(
              list.flatMap((c) => c.values),
              0.5,
            );
          if (sdOf(withDefault) > 0 && sdOf(withSetting) > 0) {
            ratios.push(Math.log(sdOf(withSetting) / sdOf(withDefault)));
          }
          if (levelOf(withDefault) > 0 && levelOf(withSetting) > 0) {
            levels.push(Math.log(levelOf(withSetting) / levelOf(withDefault)));
          }
        }
        if (ratios.length === 0) continue;
        effects.push({
          machineClass: first.input.machineClass,
          startMode: first.input.startMode,
          study,
          metric: spec.name,
          machines: ratios.length,
          ratio: Math.exp(mean(ratios)),
          levelRatio: levels.length === 0 ? Number.NaN : Math.exp(mean(levels)),
        });
      }
    }
  }
  return effects;
}

// ---------------------------------------------------------------------------
// Printing

/** A metric's spread as text: `4.1%` on the log scale, `0.003` for CLS. */
export function formatSpread(value: number, scale: 'log' | 'diff'): string {
  if (!Number.isFinite(value)) return '—';
  return scale === 'log' ? `${logShiftToPercent(value).toFixed(1)}%` : value.toFixed(3);
}

/** A shift at a typical value: `5.0% (21 ms)`, or `0.020` for CLS. */
function formatShift(shift: number, metric: MetricNoise): string {
  if (metric.scale === 'diff') return shift.toFixed(3);
  const ms = metric.typical * (Math.exp(shift) - 1);
  return `${logShiftToPercent(shift).toFixed(1)}% (${String(Math.round(ms))} ms)`;
}

/** The report as Markdown: one section per machine class and start mode. */
export function formatNoiseReport(report: NoiseReport): string {
  const lines: string[] = ['# pairrun noise report', ''];
  lines.push(
    'A/A comparisons: the same commit on both sides, so every difference is noise. Spreads are per run; "paired" is what is left once the neighbouring run of the other side is taken away. Δ is the smallest change a run could catch (spec E3); "caught 80%" is the shift the blocking rule catches in 4 of 5 runs.',
    '',
  );
  for (const group of report.groups) {
    lines.push(
      `## ${group.machineClass} · ${group.startMode === 'compose' ? 'Docker Compose' : 'plain commands'} · ${group.study}`,
      '',
      `${plural(group.comparisons, 'comparison')} on ${plural(group.machines, 'machine')}.`,
      '',
      tableRow([
        'Metric',
        'Typical',
        'One run',
        'Paired',
        'Noisy run (p90)',
        'Side bias',
        'Order effect',
        ...REPORT_CHECKPOINTS.map((n) => `Δ at ${String(n)}`),
        ...CAUGHT_AT.map((n) => `Caught 80% at ${String(n)}`),
      ]),
      tableRow([...Array<string>(7 + REPORT_CHECKPOINTS.length + CAUGHT_AT.length).fill('---')]),
    );
    for (const m of group.metrics) {
      const at = (n: number): (typeof m.atPairs)[number] | undefined =>
        m.atPairs.find((a) => a.pairs === n);
      const typical =
        m.unit === 'ms' ? `${String(Math.round(m.typical))} ms` : m.typical.toFixed(3);
      lines.push(
        tableRow([
          m.metric,
          typical,
          formatSpread(m.oneRun, m.scale),
          formatSpread(m.paired, m.scale),
          formatSpread(m.sdDiffP90 / Math.SQRT2, m.scale),
          `${signedSpread(m.sideBias, m.scale)} (t ${formatT(m.sideBiasT)})`,
          `${signedSpread(m.orderEffect, m.scale)} (t ${formatT(m.orderEffectT)})`,
          ...REPORT_CHECKPOINTS.map((n) => formatShift(at(n)?.delta ?? Number.NaN, m)),
          ...CAUGHT_AT.map((n) => formatShift(at(n)?.caughtBlocking ?? Number.NaN, m)),
        ]),
      );
    }
    if (group.verdicts.length > 0) {
      lines.push(
        '',
        '| Pairs | Comparisons | False ⛔ | False ⚠️ | Inconclusive |',
        '| --- | --- | --- | --- | --- |',
      );
      for (const v of group.verdicts) {
        lines.push(
          `| ${String(v.pairs)} | ${String(v.comparisons)} | ${String(v.falseBlocking)} | ${String(v.falseWarning)} | ${String(v.inconclusive)} |`,
        );
      }
    }
    lines.push('');
  }
  if (report.effects.length > 0) {
    lines.push(
      '## Each setting against default, on the same machines',
      '',
      "Paired spread with the setting ÷ paired spread with default (below 1: steadier), and the typical value ÷ default's (below 1: faster).",
      '',
      '| Machines | Start | Setting | Metric | Spread ratio | Level ratio | Machines compared |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const e of report.effects) {
      lines.push(
        `| ${e.machineClass} | ${e.startMode} | ${e.study} | ${e.metric} | ${e.ratio.toFixed(2)} | ${Number.isFinite(e.levelRatio) ? e.levelRatio.toFixed(2) : '—'} | ${String(e.machines)} |`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** A t statistic, or — when there were too few comparisons to have one. */
function formatT(t: number): string {
  return Number.isFinite(t) ? t.toFixed(1) : '—';
}

/** The last checkpoint of private repos (24) and the middle one of public repos (30). */
const CAUGHT_AT = [24, 30] as const;

function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function signedSpread(value: number, scale: 'log' | 'diff'): string {
  const text = formatSpread(value, scale);
  return value > 0 ? `+${text}` : text;
}

// ---------------------------------------------------------------------------
// Small statistics helpers

function mean(values: readonly number[]): number {
  return values.length === 0 ? Number.NaN : values.reduce((s, v) => s + v, 0) / values.length;
}

function variance(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return Number.NaN;
  const m = mean(values);
  return values.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1);
}

function sd(values: readonly number[]): number {
  return Math.sqrt(variance(values));
}

/** Mean ÷ its standard error: around ±2 or beyond means the mean probably isn't 0. */
function tStatistic(values: readonly number[]): number {
  const finite = values.filter(Number.isFinite);
  if (finite.length < 2) return Number.NaN;
  const se = sd(finite) / Math.sqrt(finite.length);
  return se === 0 ? 0 : mean(finite) / se;
}

/** Linear-interpolated quantile; NaN for no values. */
export function quantile(values: readonly number[], q: number): number {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return Number.NaN;
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const a = sorted[low] ?? Number.NaN;
  const b = sorted[high] ?? Number.NaN;
  return a + (b - a) * (position - low);
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): [string, [T, ...T[]]][] {
  const groups = new Map<string, [T, ...T[]]>();
  for (const item of items) {
    const k = key(item);
    const list = groups.get(k);
    if (list === undefined) groups.set(k, [item]);
    else list.push(item);
  }
  return [...groups.entries()];
}

function plural(n: number, word: string): string {
  return `${String(n)} ${word}${n === 1 ? '' : 's'}`;
}
