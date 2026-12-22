// One pool of Postgres connections for the whole server.
import console from 'node:console';
import process from 'node:process';

import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  application_name: 'library',
});

// The database may close a waiting connection (a restart, or pairrun resetting the data between
// runs). The pool opens a new one; without this listener Node would treat it as a crash.
pool.on('error', (error) => {
  console.warn(`[library] An idle database connection closed: ${error.message}`);
});
