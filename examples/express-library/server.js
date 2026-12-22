// A small library on Express and Postgres: a list of books, a book's page, a login and the
// reader's loans. Nothing here is set up for pairrun: it counts the queries in Postgres's own
// log and finds the line behind each one by itself (spec §13 M29).
import console from 'node:console';
import process from 'node:process';

import express from 'express';

import {
  authorById,
  authorsByIds,
  bookById,
  loansOf,
  logIn,
  newestBooks,
  readerOf,
} from './books.js';
import { bookPage, booksPage, loansPage, loginPage, page } from './pages.js';

const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false }));

app.get('/healthz', (_request, response) => {
  response.type('text').send('ok');
});

app.get('/', async function listBooks(_request, response) {
  const books = await newestBooks(30);
  const authors = await authorsByIds(books.map((book) => book.author_id));
  const rows = books.map((book) => ({ ...book, author: authors.get(book.author_id) }));
  response.send(booksPage(rows));
});

app.get('/books/:id', async function showBook(request, response) {
  const id = Number(request.params.id);
  const book = Number.isSafeInteger(id) ? await bookById(id) : undefined;
  if (book === undefined) return response.status(404).send(page('No such book', ''));
  response.send(bookPage({ ...book, author: await authorById(book.author_id) }));
});

app.get('/login', (_request, response) => {
  response.send(loginPage());
});

app.post('/login', async function submitLogin(request, response) {
  const { email, password } = request.body ?? {};
  const token = await logIn(String(email ?? ''), String(password ?? ''));
  if (token === undefined) {
    return response.status(401).send(loginPage('Wrong email or password.'));
  }
  response.cookie('session', token, { httpOnly: true, sameSite: 'lax' }).redirect(303, '/loans');
});

app.get('/loans', async function listLoans(request, response) {
  const token = /(?:^|;\s*)session=([0-9a-f]+)/.exec(request.headers.cookie ?? '')?.[1];
  const reader = await readerOf(token);
  if (reader === undefined) return response.redirect(303, '/login');
  response.send(loansPage(reader, await loansOf(reader.id)));
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`The library is on http://localhost:${String(port)}`);
});
