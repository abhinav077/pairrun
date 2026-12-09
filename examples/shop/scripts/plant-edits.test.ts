import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { REGRESSIONS } from '../src/lib/planted.ts';
import { applyEdits, PLANTS_IN_CODE, type Edit } from './plant-edits.ts';

const shop = fileURLToPath(new URL('..', import.meta.url));

test('every regression pairrun detects can be planted in code', () => {
  // slow-click needs INP, which pairrun doesn't measure yet.
  assert.deepEqual(
    REGRESSIONS.filter((name) => PLANTS_IN_CODE[name] === undefined),
    ['slow-click'],
  );
});

test("each plant's edits apply to today's code, and leave the expected line", () => {
  for (const [name, plant] of Object.entries(PLANTS_IN_CODE)) {
    const byFile = new Map<string, Edit[]>();
    for (const edit of plant.edits) byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
    for (const [file, edits] of byFile) {
      const before = readFileSync(join(shop, file), 'utf8');
      const after = applyEdits(before, edits);
      assert.notEqual(after, before, name);
      if (file === plant.expect.file) assert.ok(after.includes(plant.expect.line), name);
    }
    assert.ok(byFile.has(plant.expect.file), name);
  }
});

test('plants that touch the same file can be combined', () => {
  const edits = [
    ...(PLANTS_IN_CODE['console-error']?.edits ?? []),
    ...(PLANTS_IN_CODE['uncaught-error']?.edits ?? []),
  ];
  const file = join(shop, 'src/components/ViewTracker.tsx');
  assert.doesNotThrow(() => applyEdits(readFileSync(file, 'utf8'), edits));
});

test('an edit whose text is missing or repeated is refused', () => {
  const edit = (find: string): Edit => ({ file: 'x', find, replace: '' });
  assert.throws(() => applyEdits('abc', [edit('z')]), /exactly one/);
  assert.throws(() => applyEdits('aa', [edit('a')]), /exactly one/);
  assert.equal(applyEdits('abc', [edit('b')]), 'ac');
});
