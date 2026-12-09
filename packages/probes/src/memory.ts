/**
 * The memory probe (D4.1): how much JavaScript memory a page holds once the
 * garbage collector has freed everything it can. Read through the Chrome
 * DevTools Protocol, so Chromium only.
 */

/** The small part of a Playwright CDPSession the probe uses. */
export interface HeapSession {
  send(method: 'HeapProfiler.collectGarbage'): Promise<unknown>;
  send(method: 'Runtime.getHeapUsage'): Promise<{ usedSize: number; totalSize: number }>;
}

/** Bytes in a MB. Memory sizes are powers of 2, so this is 1024², as in `machine.ts`. */
export const BYTES_PER_MB = 1024 * 1024;

/**
 * Forces garbage collection, then reads the page's used JS heap, in MB.
 * Collected twice: objects with finalizers or weak references are often only
 * freed by a second pass, and the extra pass costs a few milliseconds.
 */
export async function measureHeap(session: HeapSession): Promise<number> {
  await session.send('HeapProfiler.collectGarbage');
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize } = await session.send('Runtime.getHeapUsage');
  return usedSize / BYTES_PER_MB;
}
