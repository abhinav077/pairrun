// The database connection. Every query in the app goes through `db`.

import type { Logger } from 'drizzle-orm/logger';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import * as schema from './schema';

/** With LOG_QUERIES=1, prints every query, so an N+1 is easy to see. */
class QueryLogger implements Logger {
  logQuery(query: string, params: unknown[]): void {
    const values = params.length > 0 ? ` -- ${JSON.stringify(params)}` : '';
    console.log(`[db] ${query}${values}`);
  }
}

function createPool(): pg.Pool {
  // Creating a pool doesn't connect yet, so `next build` works without a database.
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    // Shows up in Postgres logs, so the app's queries can be told apart.
    application_name: 'shop',
    max: 10,
  });
  // A connection waiting in the pool can be closed by the database: a restart,
  // or pairrun resetting the database between runs. The pool drops it and the
  // next query opens a new one; without this listener, Node treats it as a crash.
  pool.on('error', (error) => {
    console.warn(`[shop] An idle database connection closed: ${error.message}`);
  });
  return pool;
}

// One pool per server process. `next dev` reloads modules; this keeps the pool.
const cache = globalThis as typeof globalThis & { shopPool?: pg.Pool };
const pool = (cache.shopPool ??= createPool());

export const db = drizzle({
  client: pool,
  schema,
  logger: process.env.LOG_QUERIES === '1' ? new QueryLogger() : false,
});
