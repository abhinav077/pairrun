import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  DATA_MARKER,
  formatComment,
  historyRows,
  timingEntries,
  type CommentContext,
  type HistorySignal,
  type MergedResult,
} from './index.js';
import { historyLines, MAX_CREEP_LINES, type HistoryRow } from './history.js';

const timing = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 1000,
  pr: 1012,
  shift: Math.log(1.012),
  interval: { low: Math.log(0.99), high: Math.log(1.035) },
  delta: Math.log(1.05),
  floor: Math.log(1.05),
  verdict: 'inconclusive',
  pWorse: 0.2,
  pBetter: 0.8,
  ...overrides,
});

const analysisWith = (parts: Partial<ComparisonAnalysis>): ComparisonAnalysis => ({
  mode: 'full',
  results: [],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'inconclusive',
  skipped: [],
  notes: [],
  ...parts,
});

const context: CommentContext = {
  pairs: 20,
  browser: 'chrome 158',
  durationMs: 65_000,
  compared: {
    kind: 'commits',
    base: { ref: 'main', sha: 'a1b2c3d4e5f6' },
    pr: { ref: 'pr', sha: 'f6e5d4c3b2a1' },
    startMode: 'commands',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
  },
  github: { blocking: true, runUrl: 'https://github.com/o/r/actions/runs/1', commands: 'write' },
};

/** A merged PR that moved browse LCP by `percent`, with an interval ±`half` percent. */
const merged = (pr: number, percent: number, half = 2, flow = 'browse'): MergedResult => ({
  pr,
  timing: [
    {
      f: flow,
      m: 'LCP',
      s: Math.log(1 + percent / 100),
      lo: Math.log(1 + (percent - half) / 100),
      hi: Math.log(1 + (percent + half) / 100),
    },
  ],
});

describe('history (§13 H1–H4)', () => {
  it('keeps every timing result in the data line, with negative numbers intact', () => {
    const analysis = analysisWith({
      results: [timing({ shift: -0.0123456, interval: { low: -0.03, high: 0.005 } })],
    });
    expect(timingEntries(analysis)).toEqual([
      { f: 'browse', m: 'LCP', s: -0.0123, lo: -0.03, hi: 0.005 },
    ]);
    const line = formatComment(analysis, context)
      .split('\n')
      .find((l) => l.startsWith(DATA_MARKER));
    expect(line).toBeDefined();
    const data = JSON.parse((line ?? '').slice(DATA_MARKER.length, -' -->'.length)) as {
      mode: string;
      timing: unknown[];
    };
    expect(data.mode).toBe('full');
    expect(data.timing).toEqual([{ f: 'browse', m: 'LCP', s: -0.0123, lo: -0.03, hi: 0.005 }]);
  });

  it("can't be broken out of by a flow name", () => {
    const analysis = analysisWith({
      results: [timing({ flow: 'a --> [x](https://e.vil) @someone' })],
    });
    const line =
      formatComment(analysis, context)
        .split('\n')
        .find((l) => l.startsWith(DATA_MARKER)) ?? '';
    expect(line.slice(0, -4)).not.toContain('-->');
    expect(line).not.toContain('](');
    expect(line).not.toContain('@someone');
    const data = JSON.parse(line.slice(DATA_MARKER.length, -' -->'.length)) as {
      timing: { f: string }[];
    };
    expect(data.timing[0]?.f).toBe('a --> [x](https://e.vil) @someone');
  });

  it('adds up small changes that never blocked into creep, with an interval', () => {
    const analysis = analysisWith({ results: [timing()] });
    // Ten merged PRs of +1.5% each, every one inside a ±2% interval: none decided on its own.
    const rows = historyRows(
      analysis,
      Array.from({ length: 10 }, (_, i) => merged(i + 1, 1.5)),
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.prs).toBe(10);
    expect(Math.exp(row?.sum ?? 0) - 1).toBeCloseTo(0.16, 2);
    expect(row?.low).toBeGreaterThan(0);
    expect(row?.creep).toBe(true);
  });

  it('calls nothing creep when the sum is below the floor, the interval reaches zero, or too few PRs measured it', () => {
    const analysis = analysisWith({ results: [timing()] });
    // +0.4% each, tight intervals: clear of zero but 4% in all, under the 5% floor.
    const small = historyRows(
      analysis,
      Array.from({ length: 10 }, (_, i) => merged(i, 0.4, 0.1)),
    );
    expect(small[0]?.low).toBeGreaterThan(0);
    expect(small[0]?.creep).toBe(false);
    // Up and down: the interval spans zero.
    const mixed = historyRows(analysis, [merged(1, 4), merged(2, -4), merged(3, 3), merged(4, -2)]);
    expect(mixed[0]?.creep).toBe(false);
    // Two PRs measured this flow; the third ran another flow only.
    expect(historyRows(analysis, [merged(1, 9), merged(2, 9), merged(3, 9, 2, 'cart')])).toEqual(
      [],
    );
  });

  it('shows creep, the release check and the table in the comment, without changing the verdict', () => {
    const analysis = analysisWith({ results: [timing()] });
    const rows = historyRows(
      analysis,
      Array.from({ length: 10 }, (_, i) => merged(i + 1, 1.5)),
    );
    const history: HistorySignal = {
      looked: 20,
      withData: 12,
      rows,
      release: {
        date: '2026-12-21T04:30:00Z',
        base: 'v1.2.0',
        head: 'main',
        outcome: 'regression',
        regressions: 1,
        warnings: 2,
        url: 'https://github.com/o/r/issues/12',
      },
    };
    const without = formatComment(analysis, context);
    const comment = formatComment(analysis, { ...context, history });
    expect(comment).toContain(
      '📈 **Slow creep:** `browse` LCP +16.1% over the last 10 merged PRs together',
    );
    expect(comment).toContain('(95%: +9.0% to +23.5%); this PR: +1.2%');
    // The data line keeps no verdict per result, so the line claims nothing about blocks.
    expect(comment).not.toContain('blocked on it');
    expect(comment).toContain(
      '🏷️ Last release check (21 Dec): `main` vs `v1.2.0`: ⛔ 1 regression · [tracking issue](https://github.com/o/r/issues/12)',
    );
    expect(comment).toContain('<details><summary>History: 12 merged PRs with results, added up');
    expect(comment).toContain('| 📈 browse | LCP | 10 | +16.1% |');
    // Same headline either way.
    expect(comment.split('\n')[1]).toBe(without.split('\n')[1]);
  });

  it('shows the surest creeps first, at most three, and says the rest are in the table', () => {
    const row = (flow: string, low: number): HistoryRow => ({
      flow,
      metric: 'TTFB',
      scale: 'log',
      prs: 3,
      sum: low + 0.05,
      low,
      high: low + 0.1,
      thisPr: 0,
      creep: true,
    });
    const lines = historyLines(
      {
        looked: 5,
        withData: 3,
        rows: [row('a', 0.01), row('b', 0.3), row('c', 0.05), row('d', 0.2), row('e', 0.1)],
      },
      (s) => s,
    ).filter((l) => l.startsWith('📈'));
    expect(MAX_CREEP_LINES).toBe(3);
    expect(lines.map((l) => /`(\w)`/.exec(l)?.[1])).toEqual(['b', 'd', 'e', undefined]);
    expect(lines[3]).toBe(
      "📈 …and 2 more in the History table below. *Slow creep is a second signal, from merged PRs' results added up: it doesn't change the verdict.*",
    );
  });

  it('shows ids but no dismiss line in the release check issue', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      results: [timing({ verdict: 'regression', shift: Math.log(1.3) })],
    });
    const body = formatComment(analysis, {
      ...context,
      github: { blocking: false, runUrl: 'https://x/run', trend: true },
    });
    expect(body).toMatch(/\| `lcp-[0-9a-f]{6}` \|/);
    expect(body).not.toContain('/pairrun dismiss');
  });
});
