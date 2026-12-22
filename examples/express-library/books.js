// The library's queries.
import { Buffer } from 'node:buffer';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { pool } from './db.js';

/** The newest books, one page of them. */
export async function newestBooks(limit) {
  const { rows } = await pool.query(
    'SELECT id, title, author_id, year FROM books ORDER BY year DESC, id LIMIT $1',
    [limit],
  );
  return rows;
}

export async function bookById(id) {
  const { rows } = await pool.query(
    'SELECT id, title, author_id, year, summary FROM books WHERE id = $1',
    [id],
  );
  return rows[0];
}

/** Many authors' names at once, by id. */
export async function authorsByIds(ids) {
  const { rows } = await pool.query('SELECT id, name FROM authors WHERE id = ANY($1)', [ids]);
  return new Map(rows.map((row) => [row.id, row.name]));
}

export async function authorById(id) {
  const { rows } = await pool.query('SELECT name FROM authors WHERE id = $1', [id]);
  return rows[0]?.name;
}

export async function loansOf(readerId) {
  const { rows } = await pool.query(
    `SELECT books.id, books.title, loans.due
       FROM loans JOIN books ON books.id = loans.book_id
      WHERE loans.reader_id = $1
      ORDER BY loans.due, books.id`,
    [readerId],
  );
  return rows;
}

export const hashPassword = (password, salt) => scryptSync(password, salt, 32).toString('hex');

/** The new session's token, or undefined when the email or password is wrong. */
export async function logIn(email, password) {
  const { rows } = await pool.query('SELECT id, salt, password FROM readers WHERE email = $1', [
    email,
  ]);
  const [reader] = rows;
  if (reader === undefined) return undefined;
  const given = Buffer.from(hashPassword(password, reader.salt));
  if (!timingSafeEqual(given, Buffer.from(reader.password))) return undefined;
  const token = randomBytes(24).toString('hex');
  await pool.query('INSERT INTO sessions (token, reader_id) VALUES ($1, $2)', [token, reader.id]);
  return token;
}

export async function readerOf(token) {
  if (token === undefined) return undefined;
  const { rows } = await pool.query(
    `SELECT readers.id, readers.name
       FROM sessions JOIN readers ON readers.id = sessions.reader_id
      WHERE sessions.token = $1`,
    [token],
  );
  return rows[0];
}
