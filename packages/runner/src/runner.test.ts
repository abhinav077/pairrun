import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  createTestFunction,
  pairOrder,
  withStepRecorder,
  type Flow,
  type FlowTarget,
  type StepTiming,
} from './index.js';

describe('pairOrder', () => {
  it('alternates base-first and PR-first pairs: base, PR, PR, base, base, PR…', () => {
    const sequence = [0, 1, 2, 3].flatMap((pair) => pairOrder(pair));
    expect(sequence).toEqual(['base', 'pr', 'pr', 'base', 'base', 'pr', 'pr', 'base']);
  });
});

describe('createTestFunction', () => {
  const noop = (): Promise<void> => Promise.resolve();

  it('records flows with describe titles while a file is loading', () => {
    const flows: Flow[] = [];
    let target: FlowTarget | undefined = { file: 'f.ts', flows };
    const test = createTestFunction(() => target);
    test('home', noop);
    test.describe('shop', () => {
      test('checkout', noop);
    });
    target = undefined;
    expect(flows.map((f) => f.name)).toEqual(['home', 'shop › checkout']);
    expect(() => {
      test('late', noop);
    }).toThrow(/outside of loading/);
  });

  it('times test.step inside a run and passes the value through', async () => {
    const test = createTestFunction(() => undefined);
    const steps: StepTiming[] = [];
    const value = await withStepRecorder(steps, () => test.step('load', () => 42));
    expect(value).toBe(42);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.name).toBe('load');
    expect(steps[0]?.duration).toBeGreaterThanOrEqual(0);
  });

  it('records a step even when it throws', async () => {
    const test = createTestFunction(() => undefined);
    const steps: StepTiming[] = [];
    await expect(
      withStepRecorder(steps, () =>
        test.step('boom', () => {
          throw new Error('boom');
        }),
      ),
    ).rejects.toThrow('boom');
    expect(steps.map((s) => s.name)).toEqual(['boom']);
  });

  it('explains unsupported Playwright features', () => {
    const test = createTestFunction(() => undefined) as unknown as Record<string, () => void>;
    expect(() => {
      test['beforeEach']?.();
    }).toThrow(/test.beforeEach isn't supported/);
  });
});

// loadFlows uses a Node module hook, which Vitest's own module loader bypasses,
// so it's tested in a plain Node process against the built package.
const dist = fileURLToPath(new URL('../dist/index.js', import.meta.url));

describe.skipIf(!existsSync(dist))('loadFlows (built package, plain Node)', () => {
  it('loads a TypeScript flow that imports @playwright/test', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-flow-'));
    const flowFile = join(dir, 'flow.ts');
    writeFileSync(
      flowFile,
      `import { expect, test } from '@playwright/test';
const title: string = 'home';
test(title, async ({ page }) => { expect(page).toBeDefined(); });
test.describe('cart', () => { test('add', async () => {}); });
`,
    );
    const script = `
const { loadFlows } = await import(${JSON.stringify(dist)});
const first = await loadFlows(${JSON.stringify(flowFile)});
const again = await loadFlows(${JSON.stringify(flowFile)});
console.log(JSON.stringify([first.map((f) => f.name), again.length]));
`;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(JSON.parse(output.trim().split('\n').pop() ?? '')).toEqual([['home', 'cart › add'], 2]);
  });
});
