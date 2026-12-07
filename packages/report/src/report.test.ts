import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import { COMMENT_MARKER, escape, formatChange, formatComment, formatValue } from './index.js';

const lcp = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'home page',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 30,
  pr: 330,
  shift: Math.log(11),
  interval: { low: Math.log(10), high: Math.log(12) },
  delta: Math.log(1.05),
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
  ...overrides,
});

const context = {
  pairs: 20,
  browser: 'chrome 158',
  baseUrl: 'http://localhost:3001',
  prUrl: 'http://localhost:3002',
  durationMs: 65_000,
  rawPath: '.pairrun/run/samples.json',
};

describe('formatComment', () => {
  it('puts a regression in the visible table, with the marker and headline', () => {
    const analysis: ComparisonAnalysis = {
      outcome: 'regression',
      skipped: [],
      results: [
        lcp(),
        {
          kind: 'count',
          flow: 'home page',
          metric: 'Requests',
          runs: 20,
          base: 2,
          pr: 2,
          added: [],
          removed: [],
          verdict: 'pass',
        },
      ],
    };
    const text = formatComment(analysis, context);
    expect(text.startsWith(`${COMMENT_MARKER}\n## pairrun · ⛔ 1 regression · ✅ 1 passed`)).toBe(
      true,
    );
    expect(text).toContain(
      '| ⛔ | home page | LCP | 30 ms | 330 ms | +1,000% (+300 ms) (+900% … +1,100%) | Regression |',
    );
    expect(text).toContain('1 passed · smallest change this run could catch');
    expect(text).toContain('Took 1 min 5 s');
  });

  it('folds passes away with the smallest catchable change', () => {
    const analysis: ComparisonAnalysis = {
      outcome: 'pass',
      skipped: [],
      results: [
        lcp({ verdict: 'pass', shift: 0.01, interval: { low: -0.02, high: 0.03 }, pr: 30 }),
      ],
    };
    const text = formatComment(analysis, context);
    expect(text).toContain('## pairrun · ✅ 1 passed');
    expect(text).not.toContain('| | Flow · step | Metric | Base |');
    expect(text).toContain('| ✅ | home page | LCP | +1% (±0 ms) (−2% … +3%) | 5.0% |');
  });

  it('shows new requests and skipped metrics', () => {
    const analysis: ComparisonAnalysis = {
      outcome: 'inconclusive',
      skipped: ['home page · LCP: 0 usable pairs'],
      results: [
        {
          kind: 'count',
          flow: 'home page',
          metric: 'Requests',
          runs: 20,
          base: 2,
          pr: 3,
          added: ['GET /api/x'],
          removed: [],
          verdict: 'warning',
        },
      ],
    };
    const text = formatComment(analysis, context);
    expect(text).toContain('⚠️ 1 warning · ❔ 1 inconclusive');
    expect(text).toContain(
      '| ⚠️ | home page | Requests | 2 | 3 | +1 (every run)<br>new `GET /api/x` | Requests changed |',
    );
    expect(text).toContain('❔ Not measured: home page · LCP: 0 usable pairs');
  });
});

describe('formatting helpers', () => {
  it('formats CLS changes on the absolute scale', () => {
    const cls = lcp({
      metric: 'CLS',
      unit: 'score',
      scale: 'diff',
      shift: 0.05,
      interval: { low: 0.03, high: 0.07 },
    });
    expect(formatChange(cls)).toBe('+0.050 (+0.030 … +0.070)');
    expect(formatValue(0.1, 'score')).toBe('0.100');
    expect(formatValue(1910.4, 'ms')).toBe('1,910 ms');
  });

  it('escapes text that could break the table or forge HTML', () => {
    expect(escape('a|b <!-- pairrun --> `x`')).toBe("a\\|b &lt;!-- pairrun --&gt; 'x'");
  });
});
