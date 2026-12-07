import assert from 'node:assert/strict';
import { test } from 'node:test';

import { throttledStream } from './throttle.ts';

/** Reads a whole stream, noting how many milliseconds after `start` each chunk arrived. */
async function readAll(stream: ReadableStream<Uint8Array>, start = performance.now()) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const arrivals: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { chunks, arrivals, bytes: Buffer.concat(chunks) };
    chunks.push(value);
    arrivals.push(performance.now() - start);
  }
}

test('delivers every byte, in order, in chunks of at most 16 KiB', async () => {
  const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => i % 251);
  const { chunks, bytes: received } = await readAll(throttledStream(bytes, 1_000_000_000));
  assert.deepEqual(received, Buffer.from(bytes));
  assert.ok(chunks.every((chunk) => chunk.length <= 16 * 1024));
});

test('1 MB at 5 MB/s takes about 200 ms, spread out rather than all at the end', async () => {
  const start = performance.now();
  const stream = throttledStream(new Uint8Array(1_000_000), 5_000_000);
  const { bytes, arrivals } = await readAll(stream, start);
  const elapsed = performance.now() - start;

  assert.equal(bytes.length, 1_000_000);
  // Loose limits, so a busy CI machine doesn't make the test flaky.
  assert.ok(elapsed > 150 && elapsed < 500, `took ${elapsed.toFixed(0)} ms`);
  assert.ok((arrivals[0] ?? Infinity) < 100, `first chunk after ${arrivals[0]} ms`);
});

test('an empty body ends straight away', async () => {
  const { chunks } = await readAll(throttledStream(new Uint8Array(0)));
  assert.deepEqual(chunks, []);
});

test('stops when the reader cancels', async () => {
  // 10 MB at 5 MB/s would take 2 seconds.
  const start = performance.now();
  const reader = throttledStream(new Uint8Array(10_000_000)).getReader();
  const first = await reader.read();
  assert.equal(first.done, false);

  await reader.cancel();
  assert.deepEqual(await reader.read(), { done: true, value: undefined });
  assert.ok(performance.now() - start < 500);
});
