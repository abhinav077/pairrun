import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isSlug, parseId } from './ids.ts';

test('ids are whole numbers that fit a Postgres integer', () => {
  assert.equal(parseId('42'), 42);
  assert.equal(parseId(7), 7);
  assert.equal(parseId('2147483647'), 2_147_483_647);
});

test('anything else is not an id', () => {
  for (const value of [
    null,
    undefined,
    '',
    'abc',
    '0',
    '-3',
    '1.5',
    '2147483648',
    '9007199254740993',
    '0x10',
    '1e3',
    ' 5 ',
    '05',
    '3.0',
    true,
    [3],
    1.5,
    0,
  ]) {
    assert.equal(parseId(value), null, `parseId(${JSON.stringify(value)})`);
  }
});

test('slugs are lowercase letters, digits and dashes', () => {
  assert.equal(isSlug('enamel-coffee-pot'), true);
  assert.equal(isSlug('\u0000'), false);
  assert.equal(isSlug('Enamel'), false);
  assert.equal(isSlug(''), false);
});
