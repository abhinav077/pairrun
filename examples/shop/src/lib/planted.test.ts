import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parsePlant, REGRESSIONS } from './planted.ts';

test('nothing planted by default', () => {
  assert.deepEqual(parsePlant(undefined), []);
  assert.deepEqual(parsePlant(''), []);
  assert.deepEqual(parsePlant(' , '), []);
});

test('names separated by commas or spaces, returned in a fixed order', () => {
  assert.deepEqual(parsePlant('n-plus-one,slow-image'), ['slow-image', 'n-plus-one']);
  assert.deepEqual(parsePlant(' memory-leak  layout-shift, '), ['layout-shift', 'memory-leak']);
  assert.deepEqual(parsePlant('slow-image,slow-image'), ['slow-image']);
});

test('"all" switches everything on', () => {
  assert.deepEqual(parsePlant('all'), [...REGRESSIONS]);
});

test('an unknown name is an error that lists the known ones', () => {
  assert.throws(
    () => parsePlant('slow-images'),
    /Unknown planted regression in PLANT: slow-images/,
  );
  assert.throws(() => parsePlant('slow-image,typo'), /Use any of slow-image, layout-shift/);
});

test('a typo is an error even next to "all"', () => {
  assert.throws(
    () => parsePlant('all,slow-imgae'),
    /Unknown planted regression in PLANT: slow-imgae/,
  );
});
