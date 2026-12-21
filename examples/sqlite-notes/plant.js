// Plants for pairrun's own CI (spec §13 M24), as the code changes a developer would make:
//
//   node examples/sqlite-notes/plant.js server-leak     # every list request keeps all 4,000 notes
//   node examples/sqlite-notes/plant.js slow-function   # the list is sorted 60,000 times over
//
// Run it on a branch, then commit: pairrun should name the changed code in its causes.

import console from 'node:console';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const file = fileURLToPath(new URL('server.js', import.meta.url));

const PLANTS = {
  'server-leak': [
    {
      find: 'async function notesPage() {\n',
      replace:
        '/** Every note, kept per request for a search box that never shipped. Never emptied. */\nconst searchIndex = [];\n\nasync function notesPage() {\n',
    },
    {
      find: "  const notes = db.prepare('SELECT id, title FROM notes ORDER BY id LIMIT 20').all();\n",
      replace:
        "  const notes = db.prepare('SELECT id, title FROM notes ORDER BY id LIMIT 20').all();\n  searchIndex.push(db.prepare('SELECT id, title, body FROM notes').all());\n",
    },
  ],
  'slow-function': [
    {
      find: 'async function notesPage() {\n',
      replace: `/** The notes in order, sorted again and again. */
function rankNotes(notes) {
  let ranked = notes;
  for (let round = 0; round < 60_000; round++) {
    ranked = [...ranked].sort((a, b) => a.id - b.id);
  }
  return ranked;
}

async function notesPage() {
`,
    },
    { find: '  const items = notes\n', replace: '  const items = rankNotes(notes)\n' },
  ],
};

const names = process.argv.slice(2);
if (names.length === 0 || names.some((name) => !(name in PLANTS))) {
  console.error(`Usage: node plant.js <${Object.keys(PLANTS).join('|')}>...`);
  process.exit(4);
}
let text = readFileSync(file, 'utf8');
for (const name of names) {
  for (const { find, replace } of PLANTS[name]) {
    if (text.split(find).length !== 2) {
      console.error(`${name}: expected the text once in server.js: ${JSON.stringify(find)}`);
      process.exit(1);
    }
    text = text.replace(find, replace);
  }
}
writeFileSync(file, text);
