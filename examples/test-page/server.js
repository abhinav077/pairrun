// A tiny page for trying pairrun: one heading and a large hero image, which is
// the page's Largest Contentful Paint. DELAY_MS holds the image back, which
// plants an LCP regression of about that size.
//
//   PORT=3001 node examples/test-page/server.js
//   PORT=3002 DELAY_MS=300 node examples/test-page/server.js

import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';
import { deflateSync } from 'node:zlib';

const port = Number(process.env.PORT ?? 3000);
const delayMs = Number(process.env.DELAY_MS ?? 0);

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>pairrun test page</title>
    <style>
      body { font-family: sans-serif; margin: 2rem; }
      img { display: block; }
    </style>
  </head>
  <body>
    <h1>Test page</h1>
    <img id="hero" src="/hero.png" width="800" height="400" alt="Hero" />
  </body>
</html>
`;

const hero = makePng(800, 400);

const server = createServer((request, response) => {
  if (request.url === '/') {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(html);
  } else if (request.url === '/hero.png') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      response.end(hero);
    }, delayMs);
  } else {
    response.writeHead(404).end();
  }
});

server.listen(port, () => {
  process.stdout.write(`test page on http://localhost:${port} (image delay ${delayMs} ms)\n`);
});

/** A gradient PNG, built by hand so the page needs no image files. */
function makePng(width, height) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3); // filter byte 0, then RGB
    for (let x = 0; x < width; x++) {
      row[1 + x * 3] = (x * 255) / width;
      row[2 + x * 3] = (y * 255) / height;
      row[3 + x * 3] = 160;
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
