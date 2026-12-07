// Logging in and out. A session is a random token stored in the database and
// in the `session` cookie.

import { randomBytes } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { cache } from 'react';

import { db } from '@/db';
import { sessions, users } from '@/db/schema';
import { verifyPassword } from '@/lib/password';

const SESSION_COOKIE = 'session';

export interface User {
  id: number;
  email: string;
  name: string;
}

/** The session cookie's token, if it looks like one logIn made (64 hex digits). */
async function sessionToken(): Promise<string | undefined> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return value !== undefined && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
}

/** The logged-in user, or null. `cache` runs it once per request. */
export const getCurrentUser = cache(async (): Promise<User | null> => {
  const token = await sessionToken();
  if (token === undefined) return null;
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, token));
  return user ?? null;
});

/** Starts a session if the email and password match. Call from a server action. */
export async function logIn(email: string, password: string): Promise<boolean> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()));
  if (user === undefined || !(await verifyPassword(password, user.passwordHash))) return false;

  const token = randomBytes(32).toString('hex');
  await db.insert(sessions).values({ id: token, userId: user.id });
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 30, // 30 days
    // Not `secure`: the example runs on plain http, and Chrome drops secure
    // cookies on http hosts other than localhost (Docker service names, LAN IPs).
  });
  return true;
}

/** Ends the session. Call from a server action. */
export async function logOut(): Promise<void> {
  const token = await sessionToken();
  if (token !== undefined) await db.delete(sessions).where(eq(sessions.id, token));
  (await cookies()).delete(SESSION_COOKIE);
}
