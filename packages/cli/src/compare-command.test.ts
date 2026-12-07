import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import { ConfigError, EXIT, exitCodeFor, main, parseCompareArgs, summaryLine } from './index.js';

const required = ['--base-url', 'http://localhost:3001', '--pr-url', 'http://localhost:3002'];

describe('parseCompareArgs', () => {
  it('reads the options, with 20 pairs and .pairrun by default', () => {
    expect(parseCompareArgs([...required, '--flow', 'flow.ts'])).toEqual({
      baseUrl: 'http://localhost:3001/',
      prUrl: 'http://localhost:3002/',
      flowFile: 'flow.ts',
      pairs: 20,
      json: false,
      outDir: '.pairrun',
    });
    expect(
      parseCompareArgs([...required, '--flow', 'f.ts', '--pairs', '30', '--json', '--out', 'x']),
    ).toMatchObject({ pairs: 30, json: true, outDir: 'x' });
  });

  it('rejects missing, unknown and bad options', () => {
    expect(() => parseCompareArgs(required)).toThrow(/Missing --flow/);
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--pairs', '1'])).toThrow(
      ConfigError,
    );
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--pairs', '2.5'])).toThrow(
      /whole number/,
    );
    expect(() => parseCompareArgs([...required, '--flow', 'f', '--nope'])).toThrow(ConfigError);
    expect(() =>
      parseCompareArgs(['--base-url', 'ftp://x', '--pr-url', 'http://y', '--flow', 'f']),
    ).toThrow(/http or https/);
  });

  it('asks for help', () => {
    expect(parseCompareArgs(['--help'])).toBe('help');
  });
});

describe('main', () => {
  const capture = (): { out: string[]; err: string[]; io: Parameters<typeof main>[1] } => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) } };
  };

  it('returns the config exit code with usage for bad input', async () => {
    const c = capture();
    expect(await main(['compare', '--flow', 'f'], c.io)).toBe(EXIT.config);
    expect(c.err.join('')).toContain('Missing --base-url, --pr-url');
    expect(await main(['frobnicate'], c.io)).toBe(EXIT.config);
  });

  it('prints help', async () => {
    const c = capture();
    expect(await main(['compare', '--help'], c.io)).toBe(EXIT.pass);
    expect(c.out.join('')).toContain('Exit codes: 0 pass');
  });

  it('reports a missing flow file as a pairrun error', async () => {
    const c = capture();
    const code = await main([...['compare', ...required], '--flow', '/no/such/flow.ts'], c.io);
    expect(code).toBe(EXIT.error);
    expect(c.err.join('')).toContain('Flow file not found');
  });
});

describe('outcome and summary', () => {
  const lcp: TimingResult = {
    kind: 'timing',
    flow: 'home page',
    metric: 'LCP',
    unit: 'ms',
    scale: 'log',
    blocking: true,
    pairs: 20,
    base: 25,
    pr: 325,
    shift: Math.log(13),
    interval: { low: Math.log(12), high: Math.log(14) },
    delta: Math.log(1.05),
    verdict: 'regression',
    pWorse: 0,
    pBetter: 1,
  };

  it('maps outcomes to exit codes (J7)', () => {
    expect(exitCodeFor('pass')).toBe(0);
    expect(exitCodeFor('regression')).toBe(1);
    expect(exitCodeFor('inconclusive')).toBe(2);
  });

  it('names the regression and its size in ms', () => {
    const analysis: ComparisonAnalysis = { outcome: 'regression', skipped: [], results: [lcp] };
    expect(summaryLine(analysis)).toBe('⛔ LCP regression in "home page": +300 ms (+1,200%)');
  });

  it('says what a pass could have caught', () => {
    const analysis: ComparisonAnalysis = {
      outcome: 'pass',
      skipped: [],
      results: [{ ...lcp, verdict: 'pass' }],
    };
    expect(summaryLine(analysis)).toBe(
      '✅ Pass. Smallest change this run could catch: LCP 5.0% in "home page".',
    );
  });
});
