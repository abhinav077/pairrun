import { describe, expect, it } from 'vitest';

import { Cleanup } from './cleanup.js';

describe('Cleanup', () => {
  it('runs every step once, newest first', async () => {
    const order: string[] = [];
    const cleanup = new Cleanup();
    cleanup.add('first', () => Promise.resolve(order.push('first')));
    cleanup.add('second', () => Promise.resolve(order.push('second')));
    await cleanup.runAll();
    await cleanup.runAll();
    expect(order).toEqual(['second', 'first']);
  });

  it('reports a step that fails and still runs the others', async () => {
    const order: string[] = [];
    const log: string[] = [];
    const cleanup = new Cleanup((line) => log.push(line));
    cleanup.add('stop the app', () => Promise.resolve(order.push('app')));
    cleanup.add('remove the containers', () => Promise.reject(new Error('docker is gone')));
    await cleanup.runAll();
    expect(order).toEqual(['app']);
    expect(log).toEqual(["pairrun: couldn't remove the containers: docker is gone"]);
  });

  it('lets a second call wait for the first, and runs steps added later', async () => {
    const order: string[] = [];
    let release = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleanup = new Cleanup();
    cleanup.add('slow', async () => {
      await slow;
      order.push('slow');
    });
    const first = cleanup.runAll();
    const second = cleanup.runAll();
    cleanup.add('late', () => Promise.resolve(order.push('late')));
    release();
    await Promise.all([first, second]);
    await cleanup.runAll();
    expect(order).toEqual(['slow', 'late']);
  });
});
