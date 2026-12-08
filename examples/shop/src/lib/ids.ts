// Checks for values from URLs and cookies, before they reach a query. A value
// Postgres can't hold (an id over 2,147,483,647, a NUL byte) would otherwise be
// a database error, and the visitor would get a 500 instead of a 404.

/** The largest value of a Postgres `integer`, the type of every id column. */
const MAX_ID = 2_147_483_647;

/**
 * The value as a row id, or null: a whole number from 1 to MAX_ID, given as a
 * number or as plain digits. Other spellings ('0x10', '1e3', ' 5 ', '05') are
 * refused, so each id has one URL.
 */
export function parseId(value: unknown): number | null {
  const id = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
  return typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= MAX_ID ? id : null;
}

/** Product and category slugs: lowercase letters, digits and dashes. */
export function isSlug(value: string): boolean {
  return /^[a-z0-9-]+$/.test(value);
}
