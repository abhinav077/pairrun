// Sends bytes no faster than a real network link would. On localhost even a
// huge image arrives almost instantly, so the cost of a big file would never
// show up in a measurement. Pacing the response makes size cost time again.

import { setTimeout as sleep } from 'node:timers/promises';

export const BYTES_PER_SECOND = 5_000_000; // 40 Mbit/s, a good home connection

const CHUNK_SIZE = 16 * 1024;

/**
 * A stream of `bytes` that finishes when a link of `bytesPerSecond` would
 * have delivered them. Each 16 KiB chunk is released when the link would have
 * sent its last byte.
 */
export function throttledStream(
  bytes: Uint8Array,
  bytesPerSecond = BYTES_PER_SECOND,
): ReadableStream<Uint8Array> {
  // Aborted if the reader cancels (the browser went away), so a pending wait
  // stops at once.
  const cancelled = new AbortController();
  let startedAt = 0;
  let sent = 0;

  return new ReadableStream<Uint8Array>({
    start() {
      startedAt = performance.now();
    },

    // Called each time the reader is ready for another chunk.
    async pull(controller) {
      if (sent === bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(sent + CHUNK_SIZE, bytes.length);

      // Each wait is measured from the start, not from the previous chunk, so
      // timers that fire a little late don't add up.
      const dueAt = startedAt + (end / bytesPerSecond) * 1000;
      const wait = dueAt - performance.now();
      if (wait > 0) {
        try {
          await sleep(wait, undefined, { signal: cancelled.signal });
        } catch {
          return; // cancelled while waiting: send nothing more
        }
      }

      controller.enqueue(bytes.subarray(sent, end));
      sent = end;
      if (sent === bytes.length) controller.close();
    },

    cancel() {
      cancelled.abort();
    },
  });
}
