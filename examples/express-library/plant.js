// Plants for pairrun's CI (spec §13 M29), as the code changes a developer would make:
//
//   npm run plant -- n-plus-one     # the list asks for each book's author on its own
//   npm run plant -- slow-handler   # the list is ranked by a slow scoring loop
//
// Run it on a branch, then commit: pairrun should name the changed lines.
import console from 'node:console';
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const file = fileURLToPath(new URL('server.js', import.meta.url));

const PLANTS = {
  'n-plus-one': [
    {
      find: `  const authors = await authorsByIds(books.map((book) => book.author_id));
  const rows = books.map((book) => ({ ...book, author: authors.get(book.author_id) }));
`,
      replace: `  const rows = [];
  for (const book of books) {
    rows.push({ ...book, author: await authorById(book.author_id) });
  }
`,
    },
  ],
  'slow-handler': [
    {
      find: "app.get('/', async function listBooks(",
      replace: `/** How well a title matches the reader's taste, one letter at a time. */
function score(title) {
  let total = 0;
  for (let round = 0; round < 1_200_000; round++) {
    total = (total * 31 + title.charCodeAt(round % title.length)) % 1_000_003;
  }
  return total;
}

app.get('/', async function listBooks(`,
    },
    {
      find: '  response.send(booksPage(rows));\n',
      replace:
        '  rows.sort((a, b) => b.year - a.year);\n  for (const row of rows) row.score = score(row.title);\n  response.send(booksPage(rows));\n',
    },
  ],
};

const names = process.argv.slice(2);
if (names.length === 0 || names.some((name) => !(name in PLANTS))) {
  console.error(`Usage: npm run plant -- <${Object.keys(PLANTS).join('|')}>...`);
  process.exit(4);
}
let text = readFileSync(file, 'utf8');
for (const name of names) {
  for (const { find, replace } of PLANTS[name]) {
    if (text.split(find).length !== 2) {
      console.error(`${name}: expected the text once in server.js: ${JSON.stringify(find)}`);
      process.exit(1);
    }
    text = text.replace(find, () => replace);
  }
}
writeFileSync(file, text);
