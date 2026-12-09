#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';

import { main } from './main.js';

// Ctrl-C (or a stop from CI) aborts the comparison, which then stops the apps,
// removes its containers and checkouts, and exits with 130. A second Ctrl-C
// exits at once; the next comparison cleans up whatever was left.
const stop = new AbortController();
const onSignal = (): void => {
  if (stop.signal.aborted) process.exit(130);
  process.stderr.write('\npairrun: stopping and cleaning up (Ctrl-C again to quit at once)…\n');
  stop.abort();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

// Questions (init) only when someone is at a terminal to answer them. One
// reader per question: an open reader would take Ctrl-C from the handler above.
const ask = async (question: string): Promise<string> => {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  lines.on('SIGINT', () => {
    lines.close();
    process.stdout.write('\n');
    process.exit(130);
  });
  try {
    return await lines.question(question);
  } finally {
    lines.close();
  }
};
process.exitCode = await main(
  process.argv.slice(2),
  {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    ...(process.stdin.isTTY ? { ask } : {}),
  },
  stop.signal,
);
process.off('SIGINT', onSignal);
process.off('SIGTERM', onSignal);
