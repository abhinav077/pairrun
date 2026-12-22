import { describe, expect, it } from 'vitest';

import {
  BisectSearch,
  judgeShift,
  type BisectCommit,
  type BisectTarget,
  type StepVerdict,
} from './bisect.js';

const commits = (kinds: string): BisectCommit[] =>
  Array.from(kinds, (k, i) => ({
    sha: `sha${String(i + 1)}`,
    subject: `commit ${String(i + 1)}`,
    kind: k === 'm' ? 'merge' : k === 'i' ? 'ignored' : 'commit',
  }));

const finding = (key = 'n1'): BisectTarget => ({
  key,
  id: `id-${key}`,
  name: key,
  flow: 'browse',
  finding: 'n-plus-one',
});
const lcp: BisectTarget = {
  key: 'lcp',
  id: 'id-lcp',
  name: 'LCP in "browse"',
  flow: 'browse',
  timing: { metric: 'LCP', scale: 'log', base: 100, shift: 0.4 },
};

/** Runs the search with `at` answering each step; returns the commits measured. */
function run(
  search: BisectSearch,
  at: (index: number, target: BisectTarget) => StepVerdict['verdict'] | 'build' | [string, number],
): number[] {
  const measured: number[] = [];
  for (let step = search.next(); step !== undefined; step = search.next()) {
    const { index, targets } = step;
    measured.push(index);
    const answers = targets.map((target) => ({ target, answer: at(index, target) }));
    if (answers.some(({ answer }) => answer === 'build')) {
      search.skip(index, 'build');
      continue;
    }
    search.record(
      index,
      answers.map(({ target, answer }) =>
        typeof answer === 'string'
          ? { key: target.key, verdict: answer as StepVerdict['verdict'] }
          : {
              key: target.key,
              verdict: answer[0] as StepVerdict['verdict'],
              shift: answer[1],
            },
      ),
    );
  }
  return measured;
}

/** Bad from commit `n` on. */
const from = (n: number) => (index: number) => (index >= n ? 'bad' : 'good');

describe('BisectSearch', () => {
  it('names every possible commit of 6 in at most 3 steps', () => {
    for (let cause = 1; cause <= 6; cause++) {
      const search = new BisectSearch(commits('cccccc'), [finding()]);
      const measured = run(search, from(cause));
      expect(measured.length).toBeLessThanOrEqual(3);
      expect(search.answers()).toEqual([
        {
          key: 'n1',
          id: 'id-n1',
          name: 'n1',
          found: {
            index: cause,
            sha: `sha${String(cause)}`,
            subject: `commit ${String(cause)}`,
          },
        },
      ]);
    }
  });

  it('takes about log2 steps for 100 commits', () => {
    for (const cause of [1, 37, 64, 100]) {
      const search = new BisectSearch(commits('c'.repeat(100)), [finding()]);
      expect(run(search, from(cause)).length).toBeLessThanOrEqual(7);
      expect(search.answers()[0]?.found?.index).toBe(cause);
    }
  });

  it('never measures the head, which is known to be bad', () => {
    const search = new BisectSearch(commits('cc'), [finding()]);
    expect(run(search, () => 'good')).toEqual([1]);
    expect(search.answers()[0]?.found?.index).toBe(2);
  });

  it('tries a neighbour when a commit does not build, and still finds the cause', () => {
    const search = new BisectSearch(commits('cccccc'), [finding()]);
    const measured = run(search, (i) => (i === 3 ? 'build' : from(5)(i)));
    expect(measured[0]).toBe(3);
    const [answer] = search.answers();
    expect(answer?.found?.index).toBe(5);
    expect(answer?.others).toBeUndefined();
  });

  it('says which skipped commits it could not rule out', () => {
    const search = new BisectSearch(commits('cmcc'), [finding()]);
    const measured = run(search, (i) => (i === 3 ? 'build' : from(4)(i)));
    expect(measured).not.toContain(2);
    expect(search.answers()[0]).toMatchObject({
      found: { index: 4 },
      others: [
        { index: 2, sha: 'sha2', why: 'merge' },
        { index: 3, sha: 'sha3', why: 'build' },
      ],
    });
  });

  it('names a merge commit when nothing else is left', () => {
    const search = new BisectSearch(commits('ccm'), [finding()]);
    run(search, () => 'good');
    expect(search.answers()[0]?.found).toMatchObject({ index: 3, merge: true });
  });

  it('leaves out commits that change only ignored files, and keeps the numbering', () => {
    const search = new BisectSearch(commits('iciiic'), [finding()]);
    expect(run(search, () => 'bad')).toEqual([2]);
    expect(search.answers()[0]?.found?.index).toBe(2);
  });

  it('skips a commit only for the target whose flow could not run', () => {
    const search = new BisectSearch(commits('ccc'), [finding('a'), finding('b')]);
    run(search, (i, t) => (t.key === 'a' && i === 1 ? 'skipped' : from(t.key === 'a' ? 3 : 1)(i)));
    const [a, b] = search.answers();
    expect(a?.found?.index).toBe(3);
    expect(a?.others).toBeUndefined();
    expect(b?.found?.index).toBe(1);
  });

  it('finds two problems from two commits, sharing steps', () => {
    const search = new BisectSearch(commits('c'.repeat(8)), [finding('a'), finding('b')]);
    const measured = run(search, (i, t) => from(t.key === 'a' ? 2 : 7)(i));
    expect(search.answers().map((a) => a.found?.index)).toEqual([2, 7]);
    // 3 each on their own; the first step serves both.
    expect(measured.length).toBeLessThanOrEqual(5);
  });

  it('says how much was slower before and after the named commit (two causes)', () => {
    // Commit 2 adds 0.12, commit 4 adds 0.18, commit 6 adds 0.1.
    const shift = (i: number): number => (i >= 6 ? 0.4 : i >= 4 ? 0.3 : i >= 2 ? 0.12 : 0);
    const search = new BisectSearch(commits('cccccc'), [lcp]);
    run(search, (i) => [shift(i) > 0.2 ? 'bad' : 'good', shift(i)]);
    const [answer] = search.answers();
    expect(answer?.found?.index).toBe(4);
    expect(answer?.before).toBeCloseTo(0.12);
    expect(answer?.after).toBeCloseTo(0.1);
  });

  it('does not mention a small part elsewhere: that is noise', () => {
    const search = new BisectSearch(commits('cccc'), [lcp]);
    run(search, (i) => (i >= 3 ? ['bad', 0.37] : ['good', 0.03]));
    expect(search.answers()[0]).not.toHaveProperty('before');
    expect(search.answers()[0]).not.toHaveProperty('after');
  });

  it('stops at a commit with part of the slowdown and says how much', () => {
    const search = new BisectSearch(commits('cccccc'), [lcp]);
    expect(run(search, () => ['partial', 0.2])).toEqual([3]);
    expect(search.answers()[0]).toMatchObject({ parts: { index: 3, sha: 'sha3', shift: 0.2 } });
    expect(search.answers()[0]).not.toHaveProperty('found');
  });

  it('works around one unclear commit, and gives a range after two', () => {
    const once = new BisectSearch(commits('cccccc'), [lcp]);
    run(once, (i) => (i === 3 ? 'unclear' : from(5)(i)));
    expect(once.answers()[0]?.found?.index).toBe(5);

    const noisy = new BisectSearch(commits('cccccc'), [lcp]);
    expect(run(noisy, () => 'unclear')).toHaveLength(2);
    expect(noisy.answers()[0]).toMatchObject({ range: { from: 0, to: 6, why: 'noise' } });
  });

  it('gives the range left when it is stopped early', () => {
    const search = new BisectSearch(commits('cccccc'), [finding()]);
    search.record(search.next()?.index ?? 0, [{ key: 'n1', verdict: 'good' }]);
    expect(search.answers()[0]).toMatchObject({ range: { from: 3, to: 6, why: 'stopped' } });
  });

  it('never goes past its step limit, whatever does not build', () => {
    const search = new BisectSearch(commits('c'.repeat(64)), [finding()]);
    expect(run(search, () => 'build')).toHaveLength(search.maxSteps);
    expect(search.maxSteps).toBe(14);
    expect(search.answers()[0]?.range).toEqual({ from: 0, to: 64, why: 'stopped' });
  });
});

describe('judgeShift', () => {
  const around = (value: number, n: number, spread = 0.02): number[] =>
    Array.from(
      { length: n },
      (_, i) => value + spread * (i - (n - 1) / 2) * (i % 2 === 0 ? 1 : 1.1),
    );

  it('decides a clear commit with 8 pairs, not with 7', () => {
    expect(judgeShift(around(0.4, 8), 0.4, false)).toBe('bad');
    expect(judgeShift(around(0, 8), 0.4, false)).toBe('good');
    expect(judgeShift(around(0.4, 7), 0.4, false)).toBeUndefined();
  });

  it('decides 8 pairs of times rounded to 4 ms, where some differences are equal', () => {
    // Measured on the laptop demo: commit 3 of 6, before the slow image.
    const rounded = [-0.07, 0, 0.14, 0.25, -0.27, 0.14, 0, -0.07];
    expect(judgeShift(rounded, 1.946, false)).toBe('good');
    expect(
      judgeShift(
        rounded.map((d) => d + 1.946),
        1.946,
        false,
      ),
    ).toBe('bad');
  });

  it('puts a commit with a little of the slowdown on the good side', () => {
    expect(judgeShift(around(0.08, 8), 0.4, false)).toBe('good');
  });

  it('calls half of the slowdown partial, only at the last checkpoint', () => {
    expect(judgeShift(around(0.2, 20, 0.005), 0.4, false)).toBeUndefined();
    expect(judgeShift(around(0.2, 20, 0.005), 0.4, true)).toBe('partial');
  });

  it('calls noise unclear', () => {
    expect(judgeShift(around(0.2, 20, 0.2), 0.4, true)).toBe('unclear');
  });

  it('handles CLS, where most differences are exactly equal', () => {
    expect(judgeShift(Array<number>(8).fill(0), 0.15, false)).toBe('good');
    expect(judgeShift(Array<number>(8).fill(0.15), 0.15, false)).toBe('bad');
  });
});
