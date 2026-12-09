import { describe, expect, it } from 'vitest';

import { htmlReport, type HtmlRun } from './html.js';

const runs: HtmlRun[] = [0, 1, 2].flatMap((pair) => [
  { flow: 'home', side: 'base', kind: 'timing', pair, metrics: { lcp: 100 + pair, cls: 0 } },
  { flow: 'home', side: 'pr', kind: 'timing', pair, metrics: { lcp: 150 + pair, cls: 0 } },
]);

describe('htmlReport', () => {
  const html = htmlReport({
    title: 'pairrun · ⛔ 1 regression',
    comment:
      '<!-- pairrun {"x":1} -->\n## pairrun\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n<script>alert(1)</script>\n\n<details><summary>More</summary>\n\nhidden\n\n</details>\n<details open onclick=x>',
    runs: [
      ...runs,
      { flow: 'home', side: 'base', kind: 'warm-up', pair: -1, metrics: { lcp: 9999 } },
    ],
    screenshots: [{ label: 'home · PR', src: 'data:image/png;base64,AAAA' }],
  });

  it('is one file with no scripts and nothing from elsewhere', () => {
    expect(html).toContain("default-src 'none'; img-src data:");
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('pairrun {"x":1}');
    expect(html).toContain('<details><summary>More</summary>');
    expect(html).toContain('&lt;details open onclick=x>');
  });

  it('renders the comment as HTML', () => {
    expect(html).toContain('<table>');
    expect(html).toContain('<h2>pairrun</h2>');
  });

  it('charts every timing run, not the warm-ups', () => {
    expect(html.match(/<circle/g)).toHaveLength(12); // LCP and CLS, 6 runs each
    expect(html).not.toContain('9999');
    expect(html).toContain('pairs 1–3');
    expect(html).toContain('<img src="data:image/png;base64,AAAA" alt="home · PR">');
  });
});
