// Ready check: 200 once the app can reach its database. It doesn't need the
// tables, because pairrun starts the app first and seeds it after.

import { sql } from 'drizzle-orm';

import { db } from '@/db';

export async function GET(): Promise<Response> {
  try {
    await db.execute(sql`select 1`);
    return new Response('ok\n', { headers: { 'cache-control': 'no-store' } });
  } catch {
    return new Response('database unavailable\n', {
      status: 503,
      headers: { 'cache-control': 'no-store' },
    });
  }
}
