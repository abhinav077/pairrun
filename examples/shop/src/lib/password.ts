// Password hashing with scrypt from Node's standard library. Stored as
// `scrypt$<salt>$<hash>`, both hex. The seed script imports this file too.

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string,
  keyLength: number,
) => Promise<Buffer>;

const KEY_LENGTH = 64;

/** Hash a password. Pass a fixed `salt` only for repeatable seed data. */
export async function hashPassword(
  password: string,
  salt: string = randomBytes(16).toString('hex'),
): Promise<string> {
  const hash = await scryptAsync(password, salt, KEY_LENGTH);
  return `scrypt$${salt}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = await scryptAsync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * For a login with an email no account has: does the same work as
 * verifyPassword (one scrypt), so the answer takes as long, and its timing
 * doesn't reveal which emails have an account. Always false.
 */
export async function verifyWithoutAccount(password: string): Promise<false> {
  await scryptAsync(password, '0'.repeat(32), KEY_LENGTH); // a salt as long as a real one
  return false;
}
