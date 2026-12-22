// The library's pages: plain HTML, made on the server.
const escape = (text) =>
  String(text).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c,
  );

export const page = (title, body) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(title)}</title>
    <link rel="icon" href="data:," />
    <style>
      body { font: 16px/1.5 system-ui, sans-serif; max-width: 44rem; margin: 2rem auto; padding: 0 1rem; }
      nav { display: flex; gap: 1rem; }
      label { display: block; margin: 0.5rem 0; }
    </style>
  </head>
  <body>
    <nav><a href="/">Books</a> <a href="/loans">My loans</a></nav>
    <main><h1>${escape(title)}</h1>${body}</main>
  </body>
</html>`;

export const booksPage = (books) =>
  page(
    'Books',
    `<ul>${books
      .map(
        (book) =>
          `<li><a href="/books/${String(book.id)}">${escape(book.title)}</a> by ${escape(book.author)}, ${String(book.year)}</li>`,
      )
      .join('')}</ul>`,
  );

export const bookPage = (book) =>
  page(
    book.title,
    `<p>By ${escape(book.author)}, ${String(book.year)}</p><p>${escape(book.summary)}</p>`,
  );

export const loansPage = (reader, loans) =>
  page(
    `${reader.name}'s loans`,
    `<ul>${loans
      .map(
        (loan) =>
          `<li><a href="/books/${String(loan.id)}">${escape(loan.title)}</a>, due ${escape(loan.due)}</li>`,
      )
      .join('')}</ul>`,
  );

export const loginPage = (problem) =>
  page(
    'Log in',
    `${problem === undefined ? '' : `<p role="alert">${escape(problem)}</p>`}
    <form method="post" action="/login">
      <label>Email <input name="email" type="email" autocomplete="username" required /></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required /></label>
      <button>Log in</button>
    </form>`,
  );
