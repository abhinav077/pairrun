// A tiny notes app on node:sqlite, with no OpenTelemetry setup of its own: pairrun's Node
// preload turns its queries and its calls to a ratings service into spans (spec §13 D6), so
// an N+1 here is found from the server's side.
//
//   PORT=3001 node examples/sqlite-notes/server.js
//
// The ratings service runs in the same process on a port of its own, standing in for an API
// the app calls. CI plants an N+1 query and an N+1 outgoing call on a branch and checks that
// pairrun finds both, with their lines.

import { createServer } from 'node:http';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';

// Node's own fetch (undici), whose calls the preload sees through diagnostics_channel.
const { fetch } = globalThis;

const port = Number(process.env.PORT ?? 3000);

// The notes live in memory: every start has the same 4,000 notes, so there's nothing to reset.
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);
  CREATE TABLE tags (note_id INTEGER NOT NULL, name TEXT NOT NULL);
`);
const insertNote = db.prepare('INSERT INTO notes (id, title, body) VALUES (?, ?, ?)');
const insertTag = db.prepare('INSERT INTO tags (note_id, name) VALUES (?, ?)');
const TAGS = ['home', 'work', 'ideas', 'reading', 'errands'];
for (let id = 1; id <= 4000; id++) {
  insertNote.run(id, `Note ${String(id)}`, `What note ${String(id)} says.`);
  insertTag.run(id, TAGS[id % TAGS.length] ?? 'home');
  insertTag.run(id, TAGS[(id + 2) % TAGS.length] ?? 'work');
}

// The ratings service: one note's stars, or many notes' at once.
const stars = (id) => (id % 5) + 1;
const ratings = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://ratings');
  response.setHeader('content-type', 'application/json');
  const one = /^\/ratings\/(\d+)$/.exec(url.pathname);
  if (one !== null) return response.end(JSON.stringify(stars(Number(one[1]))));
  const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).map(Number);
  response.end(JSON.stringify(Object.fromEntries(ids.map((id) => [id, stars(id)]))));
});
await new Promise((resolve) => ratings.listen(0, '127.0.0.1', () => resolve(undefined)));
const address = ratings.address();
const ratingsUrl = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}`;

/** Every listed note's tags, in one query. */
function tagsFor(notes) {
  const ids = notes.map((note) => note.id);
  const rows = db
    .prepare(`SELECT note_id, name FROM tags WHERE note_id IN (${ids.map(() => '?').join(', ')})`)
    .all(...ids);
  const tags = Object.fromEntries(ids.map((id) => [id, []]));
  for (const row of rows) tags[row.note_id]?.push(row.name);
  return tags;
}

/** One note's tags. */
function tagsOf(id) {
  return db
    .prepare('SELECT name FROM tags WHERE note_id = ?')
    .all(id)
    .map((row) => row.name);
}

/** Every listed note's stars, in one call. */
async function ratingsFor(notes) {
  const response = await fetch(
    `${ratingsUrl}/ratings?ids=${notes.map((note) => note.id).join(',')}`,
  );
  return response.json();
}

/** One note's stars. */
async function ratingOf(id) {
  const response = await fetch(`${ratingsUrl}/ratings/${String(id)}`);
  return response.json();
}

const escape = (text) =>
  String(text).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c,
  );

const page = (title, body) => `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>${escape(title)}</title></head>
  <body><h1>${escape(title)}</h1>${body}</body>
</html>`;

async function notesPage() {
  const notes = db.prepare('SELECT id, title FROM notes ORDER BY id LIMIT 20').all();
  const tags = tagsFor(notes);
  const stars = await ratingsFor(notes);
  const items = notes
    .map(
      (note) =>
        `<li><a href="/notes/${String(note.id)}">${escape(note.title)}</a> ${escape((tags[note.id] ?? []).join(', '))} ${'★'.repeat(stars[note.id] ?? 0)}</li>`,
    )
    .join('');
  return page('Notes', `<ul>${items}</ul>`);
}

async function notePage(id) {
  const note = db.prepare('SELECT id, title, body FROM notes WHERE id = ?').get(id);
  if (note === undefined) return undefined;
  const tags = tagsOf(id);
  const rating = await ratingOf(id);
  return page(
    note.title,
    `<p>${escape(note.body)}</p><p>${escape(tags.join(', '))}</p><p>${'★'.repeat(rating)}</p><a href="/">All notes</a>`,
  );
}

createServer((request, response) => {
  const url = request.url ?? '/';
  if (url === '/healthz') return response.end('ok');
  const note = /^\/notes\/(\d+)$/.exec(url);
  const render = url === '/' ? notesPage() : note === null ? undefined : notePage(Number(note[1]));
  if (render === undefined) {
    response.statusCode = 404;
    return response.end('not found');
  }
  render.then(
    (html) => {
      if (html === undefined) response.statusCode = 404;
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(html ?? 'not found');
    },
    (error) => {
      response.statusCode = 500;
      response.end(String(error));
    },
  );
}).listen(port);
