// The shop's pictures. There are no image files: each picture is painted in
// code from its name (so the same name always gives the same picture) and
// saved as a PNG the first time someone asks for it. Nothing here touches the
// database.
//
// Every picture can be served two ways. The normal URL is a small compressed
// PNG. The "-original" URL has exactly the same pixels saved uncompressed
// (over 1 MB), like an upload nobody optimised. The planted "slow image"
// regression links the original.

import { createHash } from 'node:crypto';

import { encodePng } from './png.ts';
import type { RgbImage } from './png.ts';

export const HERO = { width: 1200, height: 480 } as const;
export const PRODUCT_IMAGE = { width: 800, height: 600 } as const;
export const PRODUCT_THUMB = { width: 320, height: 240 } as const;

/** The home page banner. `original: true` links the big, unoptimised file. */
export function heroImageUrl(options?: { original?: boolean }): string {
  return options?.original ? '/images/hero-original.png' : '/images/hero.png';
}

/** A product's main picture. `original: true` links the big, unoptimised file. */
export function productImageUrl(slug: string, options?: { original?: boolean }): string {
  const ending = options?.original ? '-original' : '';
  return `/images/products/${slug}${ending}.png`;
}

/** A small version of a product's picture, for lists. */
export function productThumbUrl(slug: string): string {
  return `/images/products/${slug}-thumb.png`;
}

// A product slug: lowercase letters and digits, in words joined by single dashes.
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// The kinds of product file, told apart by how the file name ends. Longer
// endings are checked first, so 'blanket-thumb.png' is the thumb of 'blanket'
// (which means a slug shouldn't itself end in '-thumb' or '-original').
const PRODUCT_FILES = [
  { ending: '-thumb.png', size: PRODUCT_THUMB, compress: true },
  { ending: '-original.png', size: PRODUCT_IMAGE, compress: false },
  { ending: '.png', size: PRODUCT_IMAGE, compress: true },
] as const;

// PNGs made so far, by path. Painting takes a moment, so each picture is made
// once. Any slug gets a picture, so made-up URLs could grow the cache without
// end; starting over when it gets this big keeps memory in check.
const CACHE_LIMIT_BYTES = 100_000_000;
const cache = new Map<string, Buffer>();
let cachedBytes = 0;

/**
 * The PNG for a path under /images/, like 'hero.png' or
 * 'products/wool-camp-blanket-thumb.png'. Undefined if there's no such picture.
 */
export function findImage(path: string): Buffer | undefined {
  const cached = cache.get(path);
  if (cached) return cached;

  const png = makeImage(path);
  if (!png) return undefined;
  if (cachedBytes + png.length > CACHE_LIMIT_BYTES) {
    cache.clear();
    cachedBytes = 0;
  }
  cache.set(path, png);
  cachedBytes += png.length;
  return png;
}

function makeImage(path: string): Buffer | undefined {
  if (path === 'hero.png' || path === 'hero-original.png') {
    return encodePng(paintHero(HERO.width, HERO.height), { compress: path === 'hero.png' });
  }

  if (!path.startsWith('products/')) return undefined;
  const file = path.slice('products/'.length);
  const kind = PRODUCT_FILES.find(({ ending }) => file.endsWith(ending));
  if (!kind) return undefined;
  const slug = file.slice(0, -kind.ending.length);
  if (!SLUG.test(slug)) return undefined;
  const image = paintProduct(slug, kind.size.width, kind.size.height);
  return encodePng(image, { compress: kind.compress });
}

// --- Painting ---------------------------------------------------------------

/** Red, green and blue, each from 0 to 255. */
type Colour = readonly [number, number, number];

/** The home page banner: a pale sun over two rows of rolling hills. */
function paintHero(width: number, height: number): RgbImage {
  const hue = 360 * pick('hero', 'hue');
  const skyTop = hsl(hue, 0.5, 0.78);
  const skyLow = hsl(hue + 30, 0.6, 0.92);
  const sun = hsl(hue + 45, 0.9, 0.97);
  const farHills = hsl(hue + 60, 0.25, 0.7);
  const nearHills = hsl(hue + 80, 0.3, 0.52);

  const sunX = width * 0.7;
  const sunY = height * 0.42;
  const sunRadius = height * 0.16;
  const blur = height * 0.006;

  // Each line of hills is two sine waves added together, so it rolls gently
  // without looking regular. `count` is how many waves fit across the
  // picture; `shift` slides them sideways.
  const wave = (x: number, count: number, shift: number) =>
    Math.sin(2 * Math.PI * ((count * x) / width + shift));
  const farTop = (x: number) =>
    height * (0.6 + 0.07 * wave(x, 1.2, 0.65) + 0.025 * wave(x, 3.1, 0.7));
  const nearTop = (x: number) =>
    height * (0.78 + 0.06 * wave(x, 0.8, 0.6) + 0.02 * wave(x, 2.3, 0.8));

  return paint(width, height, (x, y) => {
    let colour = mix(skyTop, skyLow, y / height);
    colour = mix(colour, sun, cover(distance(x, y, sunX, sunY) - sunRadius, blur * 2));
    colour = mix(colour, farHills, cover(farTop(x) - y, blur));
    colour = mix(colour, nearHills, cover(nearTop(x) - y, blur));
    return colour;
  });
}

/** A product picture: two soft, overlapping circles on a gentle gradient. */
function paintProduct(slug: string, width: number, height: number): RgbImage {
  // Two hues close together on the colour wheel, so they always go well together.
  const hue = 360 * pick(slug, 'hue');
  const otherHue = hue + 35 + 55 * pick(slug, 'other hue');
  const backTop = hsl(hue, 0.35, 0.93);
  const backBottom = hsl(otherHue, 0.4, 0.85);
  const bigColour = hsl(hue, 0.45, 0.62);
  const smallColour = hsl(otherHue, 0.5, 0.55);

  // The small circle sits to the left or right of the big one, a little up or
  // down. Sizes are fractions of the height, so a thumb is the same picture.
  const side = pick(slug, 'side') < 0.5 ? -1 : 1;
  const lift = pick(slug, 'lift') - 0.5;
  const middle = width / 2;
  const big = { x: middle - side * 0.11 * height, y: height * (0.5 - 0.2 * lift), r: 0.3 * height };
  const small = {
    x: middle + side * 0.2 * height,
    y: height * (0.5 + 0.4 * lift),
    r: 0.17 * height,
  };
  const blur = height * 0.012;

  return paint(width, height, (x, y) => {
    let colour = mix(backTop, backBottom, y / height);
    colour = mix(colour, bigColour, cover(distance(x, y, big.x, big.y) - big.r, blur));
    // The small circle is see-through, so where they overlap makes a third colour.
    const smallCover = cover(distance(x, y, small.x, small.y) - small.r, blur);
    colour = mix(colour, smallColour, 0.8 * smallCover);
    return colour;
  });
}

/** Makes an image by asking `colourAt` for the colour of every pixel. */
function paint(
  width: number,
  height: number,
  colourAt: (x: number, y: number) => Colour,
): RgbImage {
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Ask for the middle of the pixel, so edges come out even.
      const [red, green, blue] = colourAt(x + 0.5, y + 0.5);
      const i = (y * width + x) * 3;
      pixels[i] = Math.round(red);
      pixels[i + 1] = Math.round(green);
      pixels[i + 2] = Math.round(blue);
    }
  }
  return { width, height, pixels };
}

/** The straight-line distance between two points. */
function distance(x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * How much a shape covers a point `distance` pixels outside its edge
 * (negative means inside): 1 inside, 0 outside, with a smooth blend `blur`
 * pixels wide across the edge, which makes the shape look soft.
 */
function cover(distance: number, blur: number): number {
  const t = Math.min(Math.max(0.5 - distance / blur, 0), 1);
  return t * t * (3 - 2 * t);
}

/** Blends from colour `a` (amount 0) to colour `b` (amount 1). */
function mix(a: Colour, b: Colour, amount: number): Colour {
  // Most pixels are wholly outside or inside a shape: skip the sums for them.
  if (amount <= 0) return a;
  if (amount >= 1) return b;
  return [
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount,
  ];
}

/**
 * A colour from a hue (0 to 360 degrees round the colour wheel), saturation
 * and lightness (0 to 1). Nice, soft colours are easier to pick this way than
 * in RGB. This is the standard HSL to RGB formula.
 */
function hsl(hue: number, saturation: number, lightness: number): Colour {
  const a = saturation * Math.min(lightness, 1 - lightness);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    return 255 * (lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [channel(0), channel(8), channel(4)];
}

/** A number from 0 to 1 that looks random, but is always the same for the same name and purpose. */
function pick(name: string, purpose: string): number {
  const hash = createHash('sha256').update(`${name}/${purpose}`).digest();
  return hash.readUInt32BE(0) / 2 ** 32;
}
