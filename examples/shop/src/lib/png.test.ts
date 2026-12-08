import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';

import {
  findImage,
  HERO,
  heroImageUrl,
  PRODUCT_IMAGE,
  PRODUCT_THUMB,
  productImageUrl,
  productThumbUrl,
} from './images.ts';
import { encodePng } from './png.ts';
import type { RgbImage } from './png.ts';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Reads a PNG made by encodePng back into pixels, checking its structure on the way. */
function decodePng(png: Buffer): RgbImage {
  assert.deepEqual([...png.subarray(0, 8)], SIGNATURE);

  let width = 0;
  let height = 0;
  const types: string[] = [];
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    const checksum = crc32(png.subarray(at + 4, at + 8 + length));
    assert.equal(png.readUInt32BE(at + 8 + length), checksum, `${type} checksum`);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.deepEqual([...body.subarray(8)], [8, 2, 0, 0, 0]);
    }
    if (type === 'IDAT') data.push(body);
    types.push(type);
    at += 12 + length;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);

  // Undo the filters: Sub (1) added the left neighbour back, None (0) didn't change anything.
  const rows = inflateSync(Buffer.concat(data));
  const rowLength = width * 3;
  assert.equal(rows.length, (rowLength + 1) * height);
  const pixels = new Uint8Array(rowLength * height);
  for (let y = 0; y < height; y++) {
    const filter = rows[y * (rowLength + 1)];
    assert.ok(filter === 0 || filter === 1, `row ${y} has filter ${filter}`);
    for (let i = 0; i < rowLength; i++) {
      const value = rows[y * (rowLength + 1) + 1 + i] ?? 0;
      const left = filter === 1 && i >= 3 ? (pixels[y * rowLength + i - 3] ?? 0) : 0;
      pixels[y * rowLength + i] = (value + left) & 0xff;
    }
  }
  return { width, height, pixels };
}

/** The path findImage expects, from a URL like '/images/hero.png'. */
function pathOf(url: string): string {
  assert.ok(url.startsWith('/images/'), url);
  return url.slice('/images/'.length);
}

function image(path: string): Buffer {
  const png = findImage(path);
  assert.ok(png, `no image for ${path}`);
  return png;
}

// A small image whose bytes jump around, so the Sub filter has to wrap below 0 and above 255.
const bumpy: RgbImage = {
  width: 7,
  height: 5,
  pixels: Uint8Array.from({ length: 7 * 5 * 3 }, (_, i) => (i * 97 + 13) % 256),
};

test('starts with the PNG signature and a header with the size', () => {
  const png = encodePng(bumpy, { compress: true });
  assert.deepEqual([...png.subarray(0, 8)], SIGNATURE);
  assert.equal(png.readUInt32BE(8), 13); // the header's length
  assert.equal(png.toString('latin1', 12, 16), 'IHDR');
  assert.equal(png.readUInt32BE(16), 7);
  assert.equal(png.readUInt32BE(20), 5);
});

test('decodes back to the exact pixels, compressed or not', () => {
  for (const compress of [true, false]) {
    const decoded = decodePng(encodePng(bumpy, { compress }));
    assert.equal(decoded.width, 7);
    assert.equal(decoded.height, 5);
    assert.deepEqual(decoded.pixels, bumpy.pixels);
  }
});

test('refuses pixels that do not match the size', () => {
  const pixels = new Uint8Array(2 * 2 * 3 - 1);
  assert.throws(() => encodePng({ width: 2, height: 2, pixels }, { compress: true }), /needs 12/);
});

test('the hero is small, its original is big, and both have the same pixels', () => {
  const small = image('hero.png');
  const big = image('hero-original.png');
  assert.ok(small.length < 100_000, `hero.png is ${small.length} bytes`);
  assert.ok(big.length > 1_500_000, `hero-original.png is ${big.length} bytes`);

  const pixels = decodePng(small);
  assert.equal(pixels.width, HERO.width);
  assert.equal(pixels.height, HERO.height);
  assert.deepEqual(decodePng(big), pixels);
});

test('product pictures and thumbs have the right sizes', () => {
  const slug = 'wool-camp-blanket';
  const picture = decodePng(image(pathOf(productImageUrl(slug))));
  assert.deepEqual([picture.width, picture.height], [PRODUCT_IMAGE.width, PRODUCT_IMAGE.height]);
  const original = decodePng(image(pathOf(productImageUrl(slug, { original: true }))));
  assert.deepEqual(original, picture);
  const thumb = decodePng(image(pathOf(productThumbUrl(slug))));
  assert.deepEqual([thumb.width, thumb.height], [PRODUCT_THUMB.width, PRODUCT_THUMB.height]);
});

test('every link the helpers make finds a picture', () => {
  assert.equal(heroImageUrl(), '/images/hero.png');
  assert.equal(heroImageUrl({ original: true }), '/images/hero-original.png');
  assert.equal(productImageUrl('enamel-mug'), '/images/products/enamel-mug.png');
  assert.equal(productThumbUrl('enamel-mug'), '/images/products/enamel-mug-thumb.png');
  for (const url of [heroImageUrl(), productImageUrl('mug-2'), productThumbUrl('mug-2')]) {
    assert.ok(findImage(pathOf(url)), url);
  }
});

test('different products get different pictures', () => {
  const mug = decodePng(image('products/enamel-mug-thumb.png'));
  const teapot = decodePng(image('products/ceramic-teapot-thumb.png'));
  assert.notDeepEqual(mug.pixels, teapot.pixels);
});

test('anything else is not found', () => {
  const bad = [
    '../etc/passwd',
    'products/Bad_Slug.png',
    'nope.png',
    '',
    'hero',
    'hero.jpg',
    'hero-thumb.png',
    'products/.png',
    'products/-thumb.png',
    'products/two--dashes.png',
    'products/trailing-.png',
    'products/a/b.png',
    'products/mug.png/x',
    'products/mug-thumb-original.png/',
  ];
  for (const path of bad) assert.equal(findImage(path), undefined, path);
});

test('a picture is made once, then served from memory', () => {
  assert.equal(findImage('products/mug.png'), findImage('products/mug.png'));
});
