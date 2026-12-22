import { describe, expect, it } from 'vitest';

import type { MergedResult } from './history.js';
import { resultsPage, trendSeries, type PageEntry } from './results-page.js';

const entry = (parts: Partial<PageEntry> = {}): PageEntry => ({
  run: 100,
  pr: 7,
  title: 'Bigger pictures',
  sha: 'abcdef0123',
  date: '2026-12-22T04:00:00.000Z',
  outcome: 'regression',
  regressions: 1,
  warnings: 0,
  problems: ['LCP regression in "browse": +302 ms (+20%)'],
  ...parts,
});

const merged = (pr: number, s: number, m = 'LCP', f = 'browse'): MergedResult => ({
  pr,
  timing: [{ f, m, s, lo: s - 0.0196, hi: s + 0.0196 }],
});

const site = { repo: 'octo/shop', serverUrl: 'https://github.com', entries: [], merged: [] };

describe('the results page (§13 G10d)', () => {
  it('lists each PR once, newest result first, with its earlier runs folded', () => {
    const html = resultsPage({
      ...site,
      entries: [
        entry({ run: 1, date: '2026-12-20T04:00:00.000Z', outcome: 'pass', problems: [] }),
        entry({
          run: 3,
          pr: 8,
          title: 'Later',
          date: '2026-12-23T04:00:00.000Z',
          warnings: 2,
          outcome: 'inconclusive',
        }),
        entry({ run: 2 }),
      ],
    });
    expect(html.match(/pull\/\d+/g)).toEqual(['pull/8', 'pull/7']);
    expect(html).toContain('⚠️ 2 warnings');
    expect(html).toContain('<a href="runs/2/">22 Dec 2026</a>');
    expect(html).toMatch(/1 earlier<\/summary><ul><li><a href="runs\/1\/">.*✅ Pass/);
    expect(html).toContain('starts once 3 merged pull requests');
  });

  it('writes everything from a PR as text, and allows no scripts', () => {
    const evil = '<script>alert(1)</script><img src=x onerror="x">';
    const html = resultsPage({
      ...site,
      entries: [entry({ title: evil, problems: [evil], sha: evil, date: evil })],
      merged: [1, 2, 3].map((pr) => merged(pr, 0.01, evil, `"${evil}`)),
      release: {
        date: evil,
        base: evil,
        head: evil,
        outcome: evil,
        regressions: 0,
        warnings: 0,
        url: `"${evil}`,
      },
    });
    expect(html).not.toMatch(/<script|<img/);
    expect(html).not.toContain('href=""');
    expect(html).toContain("default-src 'none'");
  });

  it("calls it creep only when the sum also reaches the metric's floor (H3)", () => {
    const small = (pr: number, fl?: number): MergedResult => ({
      pr,
      timing: [{ f: 'browse', m: 'LCP', s: 0.02, lo: 0.015, hi: 0.025, ...(fl && { fl }) }],
    });
    const html = (fl?: number): string =>
      resultsPage({ ...site, merged: [3, 2, 1].map((pr) => small(pr, fl)) });
    expect(html(0.1)).not.toContain('📈 <strong>');
    expect(html(0.05)).toContain('📈 <strong>');
    expect(html(0.05)).toContain('probably got slower');
  });

  it('adds the merged PRs up, oldest first, from 3 on', () => {
    const history = [merged(12, 0.03), merged(11, 0.02), merged(10, 0.01)];
    expect(trendSeries(history.slice(1))).toEqual([]);
    const [series] = trendSeries(history);
    expect(series?.points.map((p) => [p.pr, Number(p.sum.toFixed(4))])).toEqual([
      [10, 0.01],
      [11, 0.03],
      [12, 0.06],
    ]);
    const last = series?.points.at(-1);
    // Three standard errors of 0.01, added in squares.
    expect((last?.high ?? 0) - (last?.sum ?? 0)).toBeCloseTo(1.96 * 0.01 * Math.sqrt(3), 6);
    const html = resultsPage({ ...site, merged: history });
    expect(html).toContain('<strong>browse · LCP</strong> +6.2% over 3 PRs');
    expect(html).toContain('<td>#12</td><td>+3.0%</td><td>+6.2%</td>');
    expect(html).toContain('📈 <strong>');
    const flat = [1, 2, 3].map((pr) => merged(pr, 0, 'CLS'));
    const still = resultsPage({ ...site, merged: flat });
    expect(still).not.toContain('<svg');
    expect(still).toContain('<td>CLS</td>');
    // A broken line in a comment is left out.
    expect(trendSeries([...history, merged(9, Number.NaN)])[0]?.points).toHaveLength(3);
  });
});
