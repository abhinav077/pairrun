/**
 * What the calibration workflow says about a new calibration (spec E9c, G16b,
 * G17): whether `blocking: on` is now safe, the PR that writes it, and the
 * badge file.
 */

import type { Calibration, VerdictCounts } from '@pairrun/analysis';
import type { CalibrationInfo, NoiseLevels, NoiseMetric } from '@pairrun/config';
import { logShiftToPercent, NOISE_MULTIPLIER, percentToLogShift } from '@pairrun/stats';

/** G6: 20 A/A comparisons. */
export const SAFE_COMPARISONS = 20;
/** C14: on private repos LCP blocks only when one run's spread is 10% or less. */
export const PRIVATE_LCP_SPREAD = 10;

export interface SafetyRule {
  readonly ok: boolean;
  readonly text: string;
}

export interface Safety {
  readonly safe: boolean;
  readonly rules: readonly SafetyRule[];
}

export interface SafetyInput {
  readonly calibration: Calibration;
  /** The A/A verdicts at `checkpoint` pairs, analysed with this calibration; undefined if none ran that far. */
  readonly verdicts: VerdictCounts | undefined;
  readonly checkpoint: number;
  /** Flows measured in at least one comparison. */
  readonly measuredFlows: readonly string[];
  readonly private: boolean;
}

/** E9c: is `blocking: on` safe with this calibration? Each rule, met or not. */
export function blockingSafety(input: SafetyInput): Safety {
  const { calibration: c, verdicts, checkpoint } = input;
  const rules: SafetyRule[] = [];
  rules.push(
    c.comparisons >= SAFE_COMPARISONS
      ? { ok: true, text: `${String(c.comparisons)} A/A comparisons finished` }
      : {
          ok: false,
          text: `Only ${String(c.comparisons)} A/A comparisons finished; ${String(SAFE_COMPARISONS)} are needed for a steady calibration`,
        },
  );
  if (verdicts === undefined) {
    rules.push({
      ok: false,
      text: `No comparison ran ${String(checkpoint)} pairs, so false alarms couldn't be counted`,
    });
  } else if (verdicts.falseBlocking === 0) {
    rules.push({
      ok: true,
      text: `No false ⛔ in ${String(verdicts.comparisons)} comparisons of identical code at ${String(checkpoint)} pairs, analysed with this calibration`,
    });
  } else {
    rules.push({
      ok: false,
      text: `${String(verdicts.falseBlocking)} of ${String(verdicts.comparisons)} comparisons of identical code got a false ⛔ at ${String(checkpoint)} pairs: blocking would fail PRs that changed nothing`,
    });
  }
  const lcpOf = (flow: string) =>
    c.flows.find((f) => f.flow === flow)?.metrics.find((m) => m.metric === 'LCP');
  const missing = input.measuredFlows.filter((flow) => lcpOf(flow) === undefined);
  rules.push(
    missing.length === 0
      ? { ok: true, text: 'Every measured flow has a calibrated LCP' }
      : {
          ok: false,
          text: `No LCP calibration for ${list(missing)} (measured in too few comparisons, or no LCP)`,
        },
  );
  if (input.private) {
    const spreads = c.flows.flatMap(({ flow }) => {
      const lcp = lcpOf(flow);
      return lcp === undefined ? [] : [{ flow, spread: pairedSpreadPercent(lcp.sdDiff) }];
    });
    const high = spreads.filter((s) => s.spread > PRIVATE_LCP_SPREAD);
    const shown = (items: typeof spreads) =>
      items.map((s) => `${s.flow} ${formatPercent(s.spread)}`).join(', ');
    rules.push(
      high.length === 0
        ? {
            ok: true,
            text: `LCP moves ${String(PRIVATE_LCP_SPREAD)}% or less from run to run on every flow (private repositories' 2-CPU machines): ${shown(spreads)}`,
          }
        : {
            ok: false,
            text: `LCP moves more than ${String(PRIVATE_LCP_SPREAD)}% from run to run on ${shown(high)}: on private repositories' 2-CPU machines LCP stays warn-only until it's 10% or less`,
          },
    );
  }
  return { safe: rules.every((r) => r.ok), rules };
}

/** How much one run moves once its paired neighbour is taken away: sd(dᵢ)/√2, as a percentage. */
export function pairedSpreadPercent(sdDiff: number): number {
  return logShiftToPercent(sdDiff / Math.SQRT2);
}

/**
 * G6: with no false alarm in n runs, the 95% upper bound of the false-alarm rate
 * (1 − 0.05^(1/n)), as a whole percentage: about 14% for 20.
 */
export function falseAlarmBound(n: number): number {
  return Math.round(100 * (1 - 0.05 ** (1 / n)));
}

/** The badge file (G17), for shields.io's endpoint badge. */
export function badgeJson(state: { readonly date?: string; readonly safe?: boolean }): string {
  const badge =
    state.date === undefined
      ? { message: 'not calibrated', color: 'lightgrey' }
      : {
          message: `calibrated ${state.date}`,
          color: state.safe === true ? 'brightgreen' : 'yellow',
        };
  return `${JSON.stringify({ schemaVersion: 1, label: 'pairrun', ...badge }, null, 2)}\n`;
}

export interface CalibrationPrInput {
  readonly calibration: Calibration;
  readonly info: CalibrationInfo;
  readonly before: { readonly noise: NoiseLevels; readonly calibration?: CalibrationInfo };
  readonly after: NoiseLevels;
  /** pairrun.yml's thresholds as floors, lowercase names; missing = default. */
  readonly floors: Readonly<Partial<Record<NoiseMetric, number>>>;
  readonly defaultFloors: Readonly<Record<NoiseMetric, number>>;
  readonly safety: Safety;
  readonly verdicts: VerdictCounts | undefined;
  readonly checkpoint: number;
  readonly pairs?: number;
  readonly blocking: boolean;
  readonly configPath: string;
  readonly badgePath?: string;
  readonly commit?: string;
  readonly runUrl?: string;
}

const METRIC_ORDER: readonly NoiseMetric[] = [
  'lcp',
  'cls',
  'fcp',
  'ttfb',
  'main_thread_cpu',
  'server_cpu',
];
const METRIC_LABELS: Readonly<Record<NoiseMetric, string>> = {
  lcp: 'LCP',
  cls: 'CLS',
  fcp: 'FCP',
  ttfb: 'TTFB',
  main_thread_cpu: 'Main-thread CPU',
  server_cpu: 'Server CPU',
};

/** G16b: the calibration PR's title and body. */
export function formatCalibrationPr(input: CalibrationPrInput): {
  readonly title: string;
  readonly body: string;
} {
  const { info, safety, checkpoint, verdicts } = input;
  const title = `pairrun: calibration from ${String(info.comparisons)} A/A comparisons (${info.date})`;
  const commit = input.commit === undefined ? 'this repository' : `\`${input.commit.slice(0, 7)}\``;
  const machines = input.calibration.machineClasses.join('; ') || 'unknown machines';
  const pairs = input.pairs === undefined ? '' : `, ${String(input.pairs)} pairs each`;
  const lines: string[] = [
    '## pairrun calibration',
    '',
    `pairrun compared ${commit} with itself ${String(info.comparisons)} times (${machines}${pairs}) to measure how much each number moves when nothing changed. This PR writes that into \`${input.configPath}\` (\`noise:\` and \`calibration:\`)${input.badgePath === undefined ? '' : ` and updates the badge (\`${input.badgePath}\`)`}. With it, the smallest change pairrun reports comes from these ${String(info.comparisons)} comparisons instead of each PR's own pairs.`,
    '',
    `### Is \`blocking: on\` safe? ${safety.safe ? '✅ Yes' : '❌ Not yet'}`,
    '',
    ...safety.rules.map((r) => `- ${r.ok ? '✅' : '❌'} ${r.text}`),
    '',
  ];
  if (verdicts?.falseBlocking === 0) {
    lines.push(
      `> ${String(verdicts.comparisons)} comparisons without a false alarm show the false-alarm rate is probably below about ${String(falseAlarmBound(verdicts.comparisons))}%, not that it's 0.`,
      '',
    );
  }
  lines.push(nextStep(input), '');

  lines.push('### What changed', '', ...changeTable(input), '');
  const beforeFlows = Object.keys(input.before.noise);
  const afterFlows = Object.keys(input.after);
  const gained = afterFlows.filter((f) => !beforeFlows.includes(f));
  const lost = beforeFlows.filter((f) => !afterFlows.includes(f));
  if (gained.length > 0 || lost.length > 0) {
    if (beforeFlows.length > 0 && gained.length > 0) {
      lines.push(`- Newly calibrated: ${list(gained)}.`);
    }
    if (lost.length > 0) {
      lines.push(
        `- No longer calibrated: ${list(lost)} (not measured in enough comparisons, or no longer a flow): their PR runs use their own pairs again.`,
      );
    }
    lines.push('');
  }
  if (input.before.calibration !== undefined) {
    lines.push(
      `The previous calibration was from ${input.before.calibration.date} (${String(input.before.calibration.comparisons)} comparisons).`,
      '',
    );
  }

  if (verdicts !== undefined) {
    lines.push(
      `### The ${String(verdicts.comparisons)} comparisons at ${String(checkpoint)} pairs`,
      '',
      `Each one analysed with this calibration as a run that ends at ${String(checkpoint)} pairs: ${String(verdicts.falseBlocking)} false ⛔, ${String(verdicts.falseWarning)} false ⚠️, ${String(verdicts.inconclusive)} inconclusive. Identical code should pass, so any ⛔ or ⚠️ is a false alarm. (A PR run is stricter at ${String(checkpoint)} pairs, where it only stops early on a very clear result, and can go on to more pairs; the calibration's comparisons run exactly ${String(checkpoint)}.)`,
      '',
    );
  }
  const run = input.runUrl === undefined ? '' : ` ([run](${input.runUrl}))`;
  lines.push(
    `<sub>Opened by pairrun's calibration workflow${run}. It changes only \`noise:\`, \`calibration:\` and the badge; open PRs use the new calibration as soon as this is merged. pairrun calibrates again when the flows or the app setup change, or when this calibration gets old.</sub>`,
  );
  return { title, body: `${lines.join('\n')}\n` };
}

function nextStep(input: CalibrationPrInput): string {
  if (input.safety.safe) {
    return input.blocking
      ? '`blocking` is already on: a ⛔ regression fails the `pairrun` check.'
      : 'To let a ⛔ regression fail the `pairrun` check, set `blocking: on` in a follow-up commit after merging this. pairrun never turns it on by itself.';
  }
  return input.blocking
    ? "⚠️ `blocking` is on, but this calibration doesn't support it yet: consider `blocking: off` until a calibration says it's safe. Merging this still makes the smallest change pairrun reports steadier."
    : "Keep `blocking` off for now: regressions are still reported, they just don't fail the check. Merging this still makes the smallest change pairrun reports steadier.";
}

function changeTable(input: CalibrationPrInput): string[] {
  const { checkpoint } = input;
  const rows = [
    `| Flow | Metric | Before | Now | Smallest change caught at ${String(checkpoint)} pairs |`,
    '| --- | --- | --- | --- | --- |',
  ];
  const flows = [
    ...new Set([...Object.keys(input.before.noise), ...Object.keys(input.after)]),
  ].sort((a, b) => a.localeCompare(b));
  for (const flow of flows) {
    const before = input.before.noise[flow] ?? {};
    const after = input.after[flow] ?? {};
    for (const metric of METRIC_ORDER) {
      const was = before[metric];
      const now = after[metric];
      if (was === undefined && now === undefined) continue;
      const floor = input.floors[metric] ?? input.defaultFloors[metric];
      const delta =
        now === undefined
          ? '—'
          : formatSpread(metric, smallestChange(metric, now, floor, checkpoint));
      rows.push(
        `| ${escapeCell(flow)} | ${METRIC_LABELS[metric]} | ${was === undefined ? '—' : formatSpread(metric, was)} | ${now === undefined ? '—' : formatSpread(metric, now)} | ${delta} |`,
      );
    }
  }
  return rows.length === 2 ? ['Nothing was calibrated.'] : rows;
}

/** Δ (E3) at n pairs for a calibrated spread, in pairrun.yml's units: max(floor, 2.9 × sd / √n). */
export function smallestChange(
  metric: NoiseMetric,
  spread: number,
  floor: number,
  pairs: number,
): number {
  if (metric === 'cls') return Math.max(floor, (NOISE_MULTIPLIER * spread) / Math.sqrt(pairs));
  const noise = (NOISE_MULTIPLIER * percentToLogShift(spread)) / Math.sqrt(pairs);
  return logShiftToPercent(Math.max(percentToLogShift(floor), noise));
}

function formatSpread(metric: NoiseMetric, value: number): string {
  return metric === 'cls' ? String(Number(value.toFixed(3))) : formatPercent(value);
}

function formatPercent(value: number): string {
  return `${String(Number(value.toFixed(1)))}%`;
}

function escapeCell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}
