// A tiny PNG encoder that uses only Node's standard library. The shop paints
// its pictures in code (see images.ts), and this saves the pixels as a PNG.
//
// The same pixels can be saved two ways, like a photo before and after
// someone optimises it: `compress: true` gives a small file, and
// `compress: false` keeps every pixel as it is (3 bytes each), so the file is
// about as big as the raw image.

import { crc32, deflateSync } from 'node:zlib';

/** An image as RGB bytes: 3 per pixel, row by row from the top-left corner. */
export interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

// Every PNG file starts with these 8 bytes.
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Each row starts with a byte that says how the row was filtered (prepared
// for compression).
const FILTER_NONE = 0;
const FILTER_SUB = 1;

export function encodePng(image: RgbImage, options: { compress: boolean }): Buffer {
  const { width, height, pixels } = image;
  const rowLength = width * 3;
  if (pixels.length !== rowLength * height) {
    throw new Error(`A ${width}x${height} image needs ${rowLength * height} bytes of pixels`);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // 8 bits per channel, colour type 2 (RGB), standard compression and
  // filtering, not interlaced.
  header.set([8, 2, 0, 0, 0], 8);

  const rows = Buffer.alloc((rowLength + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * rowLength, (y + 1) * rowLength);
    const start = y * (rowLength + 1);
    if (options.compress) {
      // Sub filter: store each byte as the difference from the same channel
      // of the pixel to its left. Smooth colours turn into long runs of
      // zeros, which zlib shrinks to almost nothing.
      rows[start] = FILTER_SUB;
      for (let i = 0; i < rowLength; i++) {
        const left = i < 3 ? 0 : (row[i - 3] ?? 0);
        // Keep the low 8 bits, so -1 becomes 255, as PNG expects.
        rows[start + 1 + i] = ((row[i] ?? 0) - left) & 0xff;
      }
    } else {
      rows[start] = FILTER_NONE;
      rows.set(row, start + 1);
    }
  }

  // Level 0 stores the bytes without compressing them at all.
  const data = deflateSync(rows, { level: options.compress ? 9 : 0 });

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', data),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A PNG chunk: data length, 4-letter type, data, then a checksum of type and data. */
function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
