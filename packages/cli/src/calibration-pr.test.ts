import { describe, expect, it } from 'vitest';

import type { Calibration } from '@pairrun/analysis';
import { percentToLogShift } from '@pairrun/stats';

import {
  badgeJson,
  blockingSafety,
  falseAlarmBound,
  formatCalibrationPr,
  pairedSpreadPercent,
  smallestChange,
  type CalibrationPrInput,
} from './calibration-pr.js';

/** A calibration whose LCP paired spread is `spread` percent on each flow. */
function calibrationOf(flows: Record<string, number>, comparisons = 20): Calibration {
  return {
    comparisons,
    machineClasses: ['GitHub, 4 CPUs'],
    flows: Object.entries(flows).map(([flow, spread]) => ({
      flow,
      metrics: [
        {
          metric: 'LCP' as const,
          scale: 'log' as const,
          sdDiff: percentToLogShift(spread) * Math.SQRT2,
          comparisons,
        },
      ],
    })),
  };
}

const VERDICTS = { pairs: 20, comparisons: 20, falseBlocking: 0, falseWarning: 1, inconclusive: 6 };

describe('blockingSafety (E9c)', () => {
  it('is safe with 20 comparisons, no false ⛔ and every flow calibrated', () => {
    const safety = blockingSafety({
      calibration: calibrationOf({ home: 12 }),
      verdicts: VERDICTS,
      checkpoint: 20,
      measuredFlows: ['home'],
      private: false,
    });
    // A public repo's LCP spread doesn't matter: Δ grows with it, false alarms don't.
    expect(safety.safe).toBe(true);
    expect(safety.rules).toHaveLength(3);
  });

  it('names each rule that fails', () => {
    const safety = blockingSafety({
      calibration: calibrationOf({ home: 12, cart: 6 }, 15),
      verdicts: { ...VERDICTS, falseBlocking: 2 },
      checkpoint: 16,
      measuredFlows: ['home', 'cart', 'admin'],
      private: true,
    });
    expect(safety.safe).toBe(false);
    expect(safety.rules.filter((r) => !r.ok).map((r) => r.text)).toEqual([
      'Only 15 A/A comparisons finished; 20 are needed for a steady calibration',
      '2 of 20 comparisons of identical code got a false ⛔ at 16 pairs: blocking would fail PRs that changed nothing',
      'No LCP calibration for admin (measured in too few comparisons, or no LCP)',
      expect.stringMatching(/^LCP moves more than 10% from run to run on home 12%: /),
    ]);
  });

  it("isn't safe when no comparison reached the checkpoint", () => {
    const safety = blockingSafety({
      calibration: calibrationOf({ home: 5 }),
      verdicts: undefined,
      checkpoint: 20,
      measuredFlows: ['home'],
      private: false,
    });
    expect(safety.rules[1]).toEqual({
      ok: false,
      text: "No comparison ran 20 pairs, so false alarms couldn't be counted",
    });
  });
});

describe('numbers', () => {
  it('paired spread is sd(dᵢ)/√2 as a percentage', () => {
    expect(pairedSpreadPercent(percentToLogShift(10) * Math.SQRT2)).toBeCloseTo(10, 6);
  });

  it('bounds the false-alarm rate as G6 says: about 14% for 20 runs', () => {
    expect(falseAlarmBound(20)).toBe(14);
    expect(falseAlarmBound(100)).toBe(3);
  });

  it('Δ is the floor or 2.9 × sd / √n, whichever is bigger', () => {
    expect(smallestChange('lcp', 1, 5, 20)).toBeCloseTo(5, 6);
    // ln(1.2) × 2.9 / √20 = 0.118, so +12.6%.
    expect(smallestChange('lcp', 20, 5, 20)).toBeCloseTo(12.55, 2);
    expect(smallestChange('cls', 0.01, 0.02, 20)).toBe(0.02);
    expect(smallestChange('cls', 0.1, 0.02, 20)).toBeCloseTo((2.9 * 0.1) / Math.sqrt(20), 9);
  });
});

describe('badgeJson (G17)', () => {
  it('says calibrated, green when blocking is safe and yellow when not, grey before', () => {
    const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;
    expect(parse(badgeJson({ date: '2026-12-15', safe: true }))).toEqual({
      schemaVersion: 1,
      label: 'pairrun',
      message: 'calibrated 2026-12-15',
      color: 'brightgreen',
    });
    expect(parse(badgeJson({ date: '2026-12-15', safe: false }))['color']).toBe('yellow');
    expect(parse(badgeJson({}))).toMatchObject({ message: 'not calibrated', color: 'lightgrey' });
  });
});

describe('formatCalibrationPr (G16b)', () => {
  const input = (over: Partial<CalibrationPrInput> = {}): CalibrationPrInput => ({
    calibration: calibrationOf({ home: 6 }),
    info: { date: '2026-12-15', comparisons: 20, fingerprint: '0123456789abcdef' },
    before: { noise: { home: { lcp: 9 }, legacy: { lcp: 7 } } },
    after: { home: { lcp: 8.5, cls: 0.004 } },
    floors: {},
    defaultFloors: { lcp: 5, cls: 0.02, fcp: 5, ttfb: 10, main_thread_cpu: 5, server_cpu: 10 },
    safety: { safe: true, rules: [{ ok: true, text: '20 A/A comparisons finished' }] },
    verdicts: VERDICTS,
    checkpoint: 20,
    pairs: 20,
    blocking: false,
    configPath: 'pairrun.yml',
    badgePath: '.github/pairrun-badge.json',
    commit: 'abcdef1234',
    runUrl: 'https://github.com/o/r/actions/runs/1',
    ...over,
  });

  it('has a title, the verdict, the change table and the run link', () => {
    const { title, body } = formatCalibrationPr(input());
    expect(title).toBe('pairrun: calibration from 20 A/A comparisons (2026-12-15)');
    expect(body).toContain(
      'pairrun compared `abcdef1` with itself 20 times (GitHub, 4 CPUs, 20 pairs each)',
    );
    expect(body).toContain('### Is `blocking: on` safe? ✅ Yes');
    expect(body).toContain('probably below about 14%');
    expect(body).toContain('set `blocking: on` in a follow-up commit');
    expect(body).toContain('| home | LCP | 9% | 8.5% | 5.4% |');
    expect(body).toContain('| home | CLS | — | 0.004 | 0.02 |');
    expect(body).toContain('| legacy | LCP | 7% | — | — |');
    expect(body).toContain('- No longer calibrated: legacy');
    expect(body).toContain('0 false ⛔, 1 false ⚠️, 6 inconclusive');
    expect(body).toContain('as a run that ends at 20 pairs: 0 false ⛔');
    expect(body).toContain('the calibration\'s comparisons run exactly 20.)');
    expect(body).toContain('([run](https://github.com/o/r/actions/runs/1))');
  });

  it('tells a repo with blocking on when the calibration does not support it', () => {
    const { body } = formatCalibrationPr(
      input({
        blocking: true,
        safety: { safe: false, rules: [{ ok: false, text: 'Only 12 A/A comparisons finished' }] },
        verdicts: { ...VERDICTS, falseBlocking: 1 },
      }),
    );
    expect(body).toContain('### Is `blocking: on` safe? ❌ Not yet');
    expect(body).toContain('- ❌ Only 12 A/A comparisons finished');
    expect(body).toContain('consider `blocking: off`');
    expect(body).not.toContain('probably below about');
  });

  it("doesn't call every flow new on a first calibration", () => {
    const { body } = formatCalibrationPr(input({ before: { noise: {} } }));
    expect(body).not.toContain('Newly calibrated');
    expect(body).toContain('| home | LCP | — | 8.5% |');
  });
});
