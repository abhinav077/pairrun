import { describe, expect, it } from 'vitest';

import { createTestFunction, type Flow, type FlowTarget } from './flow-api.js';

const noop = (): Promise<void> => Promise.resolve();

describe('test.describe in the forms Playwright documents', () => {
  it('accepts a describe with no title, and one with details', () => {
    const flows: Flow[] = [];
    const target: FlowTarget = { file: 'f.ts', flows };
    const test = createTestFunction(() => target);
    const loggedOut = { cookies: [], origins: [] };
    test.describe(() => {
      test('home', noop);
      test.use({ storageState: loggedOut });
    });
    test.describe('shop', { tag: '@fast' }, () => {
      test('checkout', noop);
    });
    test('outside', noop);
    expect(flows.map((f) => [f.name, f.use.storageState])).toEqual([
      ['home', loggedOut], // test.use inside a describe without a title still applies to its group
      ['shop › checkout', undefined],
      ['outside', undefined],
    ]);
  });

  it('refuses a describe without a function body', () => {
    const target: FlowTarget = { file: 'f.ts', flows: [] };
    const test = createTestFunction(() => target) as unknown as {
      describe: (...args: unknown[]) => void;
    };
    expect(() => {
      test.describe('shop');
    }).toThrow(/test.describe\("shop"…\) needs a function body \(in f.ts\)/);
  });

  it('explains the describe modifiers it does not support', () => {
    const target: FlowTarget = { file: 'f.ts', flows: [] };
    const test = createTestFunction(() => target);
    const modifiers = test.describe as unknown as Record<string, () => void>;
    for (const name of ['configure', 'serial', 'parallel', 'only', 'skip', 'fixme']) {
      expect(() => {
        modifiers[name]?.();
      }).toThrow(`pairrun: test.describe.${name} isn't supported in flows yet (in f.ts)`);
    }
  });
});
