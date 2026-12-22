import type { BisectAnswer, Bisection, ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  bisectDetails,
  bisectLines,
  bisectTargets,
  formatComment,
  problems,
  type CommentContext,
} from './index.js';

const lcp = (overrides: Partial<TimingResult> = {}): TimingResult => ({
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 100,
  pr: 400,
  shift: Math.log(4),
  interval: { low: 1.3, high: 1.5 },
  delta: 0.05,
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
  ...overrides,
});

const analysis = (parts: Partial<ComparisonAnalysis> = {}): ComparisonAnalysis => ({
  mode: 'full',
  results: [lcp()],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'regression',
  skipped: [],
  notes: [],
  ...parts,
});

const sha = (c: string) => c.repeat(40);
const answer = (parts: Partial<BisectAnswer> = {}): BisectAnswer => ({
  key: 'timing|browse|LCP',
  id: 'lcp-123456',
  name: 'LCP in "browse"',
  timing: { metric: 'LCP', scale: 'log', base: 100, shift: Math.log(4) },
  ...parts,
});
const found = { index: 4, sha: sha('a'), subject: 'Use the original photo' };
const bisection = (answers: BisectAnswer[], parts: Partial<Bisection> = {}): Bisection => ({
  commits: 6,
  steps: [],
  answers,
  durationMs: 240_000,
  ...parts,
});

describe('bisectTargets (F7b)', () => {
  it('takes only the ⛔ problems, with their keys', () => {
    const a = analysis({ results: [lcp(), lcp({ flow: 'login', verdict: 'pass' })] });
    expect(bisectTargets(a)).toEqual([
      expect.objectContaining({
        key: 'timing|browse|LCP',
        name: 'LCP in "browse"',
        flow: 'browse',
        timing: { metric: 'LCP', scale: 'log', base: 100, shift: Math.log(4) },
      }),
    ]);
    expect(bisectTargets(a)[0]?.id).toMatch(/^lcp-[0-9a-f]{6}$/);
    expect(problems(a).map((p) => p.key)).toContain('timing|browse|LCP');
  });

  it("has none when the PR's app failed", () => {
    expect(bisectTargets(analysis({ appFailure: { stage: 'build', message: 'x' } }))).toEqual([]);
  });
});

describe('bisectLines (F7g)', () => {
  const line = (a: Partial<BisectAnswer>, parts: Partial<Bisection> = {}) =>
    bisectLines(bisection([answer(a)], parts))[0];

  it('names the commit', () => {
    expect(line({ found })).toBe(
      '🔎 **LCP in "browse"** introduced in `aaaaaaa` (commit 4 of 6): *Use the original photo*.',
    );
  });

  it('adds commits that could not be measured, and what came before and after', () => {
    const text = line({
      found,
      others: [{ index: 3, sha: sha('b'), why: 'build' }],
      before: Math.log(1.9),
      after: Math.log(1.25),
    });
    expect(text).toContain(
      "or in `bbbbbbb` just before it, which couldn't be measured (didn't build).",
    );
    const two = [
      { index: 2, sha: sha('c'), why: 'merge' as const },
      { index: 3, sha: sha('b'), why: 'build' as const },
    ];
    expect(line({ found, others: two })).toContain(
      "or in one of these just before it, which couldn't be measured: `ccccccc` (merge commit), `bbbbbbb` (didn't build).",
    );
    expect(text).toContain('Earlier commits had already added about +90 of +300 ms.');
    expect(text).toContain('Later commits added the rest: about +80 of +300 ms.');
  });

  it('says when it came in parts, or the search ended early', () => {
    expect(line({ parts: { index: 3, sha: sha('c'), shift: Math.log(2) } })).toContain(
      'could not be pinned to one commit: about +100 of +300 ms was there by `ccccccc` (commit 3 of 6)',
    );
    expect(line({ range: { from: 2, to: 5, why: 'noise' } })).toContain(
      'after commit 2 and up to commit 5 of 6: too noisy',
    );
    expect(line({ range: { from: 0, to: 3, why: 'stopped' } }, { stopped: 'time' })).toContain(
      'in the first 3 of 6 commits: the time budget',
    );
  });

  it('puts problems with the same answer on one line, and leaves dismissed ones out', () => {
    const two = bisection([
      answer({ found }),
      answer({ found, id: 'cls-1', key: 'timing|browse|CLS', name: 'CLS in "browse"' }),
    ]);
    expect(bisectLines(two)).toHaveLength(1);
    expect(bisectLines(two)[0]).toContain('**LCP in "browse"; CLS in "browse"**');
    expect(bisectLines(two, new Set(['lcp-123456']))[0]).toContain('🔎 **CLS in "browse"**');
    expect(bisectLines(two, new Set(['lcp-123456', 'cls-1']))).toEqual([]);
  });

  it("shows a commit message as text: no Markdown, HTML, mentions or links of its author's", () => {
    const subject = '</details>\n# Hi @octo ![x](http://e.example/x) `a` *b*';
    const text = line({ found: { ...found, subject } }) ?? '';
    expect(text).not.toContain('</details>');
    expect(text).not.toContain('![x](');
    expect(text).not.toMatch(/(^|\s)@octo/);
    expect(text).not.toContain('\n');
    const table = bisectDetails(
      bisection([answer({ found })], {
        steps: [{ index: 4, sha: sha('a'), subject: 'a | b\n<img>', durationMs: 1, results: [] }],
      }),
    ).join('\n');
    expect(table).not.toContain('<img>');
    expect(table).not.toContain('a | b');
  });

  it('says why nothing was searched', () => {
    expect(bisectLines(bisection([], { nothing: 'one-commit' }))).toEqual([
      '🔎 Not bisected: the PR has only one commit.',
    ]);
  });
});

describe('the comment', () => {
  const context: CommentContext = {
    pairs: 20,
    browser: 'chrome 158',
    durationMs: 65_000,
    rawPath: 'result.json',
    compared: {
      kind: 'commits',
      base: { ref: 'main', sha: sha('1') },
      pr: { ref: 'pr', sha: sha('2') },
      startMode: 'commands',
      machine: { cpuModel: 'x', vcpus: 4, runner: 'github-hosted' },
    },
  };
  const github = { blocking: false, runUrl: 'https://x.example', commands: 'write' as const };
  const HINT = 'comment `/pairrun bisect`';

  it('offers to bisect a ⛔ on a PR with several commits, where commands work', () => {
    expect(formatComment(analysis(), { ...context, prCommits: 6, github })).toContain(HINT);
    expect(formatComment(analysis(), { ...context, prCommits: 1, github })).not.toContain(HINT);
    expect(formatComment(analysis(), { ...context, prCommits: 6 })).not.toContain(HINT);
    const off = { ...github, commands: 'off' as const };
    expect(formatComment(analysis(), { ...context, prCommits: 6, github: off })).not.toContain(
      HINT,
    );
    const pass = analysis({ results: [lcp({ verdict: 'pass' })], outcome: 'pass' });
    expect(formatComment(pass, { ...context, prCommits: 6, github })).not.toContain(HINT);
  });

  it('has the line and the folded steps, and no offer any more', () => {
    const done = bisection([answer({ found })], {
      steps: [
        {
          index: 3,
          sha: sha('b'),
          subject: 'Before',
          pairs: 8,
          durationMs: 1,
          results: [{ key: 'timing|browse|LCP', verdict: 'good', shift: 0.01 }],
        },
        {
          index: 5,
          sha: sha('d'),
          subject: 'Broken',
          durationMs: 1,
          skipped: 'build',
          results: [],
        },
      ],
    });
    const text = formatComment(analysis(), { ...context, prCommits: 6, bisection: done, github });
    expect(text).toContain('introduced in `aaaaaaa` (commit 4 of 6)');
    expect(text).toContain('How the commit was found (2 steps, 4 minutes)');
    expect(text).toContain("skipped: didn't build");
    expect(text).toContain('not there yet (+1%)');
    expect(text).not.toContain(HINT);
  });
});
