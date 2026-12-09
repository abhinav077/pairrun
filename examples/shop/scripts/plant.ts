// Plants regressions as real code changes, so two git commits can be compared
// and pairrun's cause finder has the real lines in its diff (spec F2, F6):
//
//   git switch -c plant-n-plus-one
//   npm run plant -- n-plus-one
//   git commit -am "Plant the N+1"
//
// scripts/plant-edits.ts lists each edit. Run it on clean code: an edit that
// can't find its text stops everything before any file is written.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REGRESSIONS, type Regression } from '../src/lib/planted.ts';
import { applyEdits, PLANTS_IN_CODE, type Edit } from './plant-edits.ts';

const shop = fileURLToPath(new URL('..', import.meta.url));
const names = process.argv.slice(2);
const usable = REGRESSIONS.filter((name) => PLANTS_IN_CODE[name] !== undefined);
if (names.length === 0) {
  console.error(`Usage: npm run plant -- <name>…\nNames: ${usable.join(', ')}`);
  process.exit(4);
}
const unknown = names.filter((name) => !(usable as readonly string[]).includes(name));
if (unknown.length > 0) {
  console.error(`Can't plant in code: ${unknown.join(', ')}. Use any of ${usable.join(', ')}.`);
  process.exit(4);
}

const byFile = new Map<string, Edit[]>();
for (const name of names as Regression[]) {
  for (const edit of PLANTS_IN_CODE[name]?.edits ?? []) {
    byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
  }
}
// Every file is edited in memory first, so a failed edit writes nothing.
const results = [...byFile].map(([file, edits]) => {
  const path = join(shop, file);
  return { file, path, text: applyEdits(readFileSync(path, 'utf8'), edits) };
});
for (const { path, text } of results) writeFileSync(path, text);
console.log(`Planted ${names.join(', ')} in ${results.map((r) => r.file).join(', ')}.`);
