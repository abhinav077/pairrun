// Creates the tables and the same data every time: 60 authors, 600 books, one reader, 5 loans.
import console from 'node:console';

import { hashPassword } from './books.js';
import { pool } from './db.js';

await pool.query(`
  DROP TABLE IF EXISTS sessions, loans, readers, books, authors;
  CREATE TABLE authors (id integer PRIMARY KEY, name text NOT NULL);
  CREATE TABLE books (
    id integer PRIMARY KEY,
    title text NOT NULL,
    author_id integer NOT NULL REFERENCES authors,
    year integer NOT NULL,
    summary text NOT NULL
  );
  CREATE INDEX books_by_year ON books (year DESC, id);
  CREATE TABLE readers (
    id integer PRIMARY KEY,
    email text NOT NULL UNIQUE,
    name text NOT NULL,
    salt text NOT NULL,
    password text NOT NULL
  );
  CREATE TABLE sessions (token text PRIMARY KEY, reader_id integer NOT NULL REFERENCES readers);
  CREATE TABLE loans (
    reader_id integer NOT NULL REFERENCES readers,
    book_id integer NOT NULL REFERENCES books,
    due text NOT NULL,
    PRIMARY KEY (reader_id, book_id)
  );
  INSERT INTO authors SELECT n, 'Author ' || n FROM generate_series(1, 60) AS n;
  INSERT INTO books
    SELECT n, 'Book ' || n, 1 + (n * 7) % 60, 1900 + n % 120, 'What book ' || n || ' is about.'
      FROM generate_series(1, 600) AS n;
`);
// The demo login the flows use (login.setup.ts). It opens nothing but this example's own data.
const salt = 'library-demo';
await pool.query(
  'INSERT INTO readers (id, email, name, salt, password) VALUES (1, $1, $2, $3, $4)',
  ['demo@example.com', 'Demo Reader', salt, hashPassword('library-demo-password', salt)],
);
await pool.query(`
  INSERT INTO loans SELECT 1, n * 11, '2030-01-' || lpad((n * 5)::text, 2, '0')
    FROM generate_series(1, 5) AS n;
`);
await pool.end();
console.log('Seeded 600 books.');
