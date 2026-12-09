import { describe, expect, it } from 'vitest';

import { parseDiff } from './diff.js';

// git -c core.quotePath=false diff --src-prefix=a/ --dst-prefix=b/ -U3 -M (the runner's prDiff)
const SAMPLE = [
  'diff --git a/added.ts b/added.ts',
  'new file mode 100644',
  'index 0000000..92d5444',
  '--- /dev/null',
  '+++ b/added.ts',
  '@@ -0,0 +1 @@',
  '+fresh',
  'diff --git a/old.ts b/new name.ts',
  'similarity index 57%',
  'rename from old.ts',
  'rename to new name.ts',
  'index 814f4a4..4cb29ea 100644',
  '--- a/old.ts',
  '+++ b/new name.ts\t',
  '@@ -1,2 +1,3 @@',
  ' one',
  ' two',
  '+three',
  'diff --git a/x.ts b/x.ts',
  'index 92dfa21..bcc77f3 100644',
  '--- a/x.ts',
  '+++ b/x.ts',
  '@@ -1,10 +1,10 @@',
  ' a',
  '-b',
  '+B',
  ' c',
  ' d',
  ' e',
  ' f',
  ' g',
  '-h',
  ' i',
  ' j',
  '+k',
  '',
].join('\n');

describe('parseDiff', () => {
  const diff = parseDiff(SAMPLE);

  it('reads added, renamed and changed files with their new paths', () => {
    expect(diff.files.map((f) => [f.path, f.status, f.oldPath])).toEqual([
      ['added.ts', 'added', undefined],
      ['new name.ts', 'renamed', 'old.ts'],
      ['x.ts', 'modified', undefined],
    ]);
  });

  it("keeps the PR's line numbers of added and changed lines", () => {
    expect(diff.files[0]?.added).toEqual([{ line: 1, text: 'fresh' }]);
    expect(diff.files[1]?.added).toEqual([{ line: 3, text: 'three' }]);
    expect(diff.files[2]?.added).toEqual([
      { line: 2, text: 'B' },
      { line: 10, text: 'k' },
    ]);
  });

  it('marks where a deletion with nothing in its place was: the line after it', () => {
    // "h" went from between g (7) and i (now 8).
    expect(diff.files[2]?.deletedAt).toEqual([8]);
    // b was replaced by B: not a bare deletion.
    expect(diff.files[1]?.deletedAt).toEqual([]);
  });

  it('keeps each hunk with its context lines', () => {
    const hunk = diff.files[2]?.hunks[0];
    expect([hunk?.start, hunk?.end]).toEqual([1, 10]);
    expect(hunk?.lines.map((l) => l.text).join('')).toBe('aBcdefgijk');
  });

  it('reads quoted paths and deleted files', () => {
    const text = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      'deleted file mode 100644',
      '--- "a/caf\\303\\251.ts"',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n');
    expect(parseDiff(text).files).toEqual([
      { path: 'café.ts', status: 'deleted', added: [], deletedAt: [1], hunks: [expect.anything()] },
    ]);
  });

  it('ignores binary files and empty input', () => {
    expect(parseDiff('').files).toEqual([]);
    const binary = [
      'diff --git a/x.png b/x.png',
      'index 1..2 100644',
      'Binary files a/x.png and b/x.png differ',
    ];
    expect(parseDiff(binary.join('\n')).files).toEqual([
      { path: 'x.png', status: 'modified', added: [], deletedAt: [], hunks: [] },
    ]);
  });
});
