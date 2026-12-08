import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  createTestFunction,
  flowStatus,
  pairOrder,
  urlFlow,
  withStepRecorder,
  type Flow,
  type FlowTarget,
  type StepTiming,
} from './index.js';
import { errorMessage } from './run-loop.js';

describe('pairOrder', () => {
  it('alternates base-first and PR-first pairs: base, PR, PR, base, base, PR…', () => {
    const sequence = [0, 1, 2, 3].flatMap((pair) => pairOrder(pair));
    expect(sequence).toEqual(['base', 'pr', 'pr', 'base', 'base', 'pr', 'pr', 'base']);
  });
});

describe('flowStatus (spec B)', () => {
  it('reads the warm-ups as the table says', () => {
    expect(flowStatus(true, true)).toBe('measured');
    expect(flowStatus(true, false)).toBe('failed-in-pr');
    expect(flowStatus(false, true)).toBe('new-ui');
    expect(flowStatus(false, false)).toBe('broken');
  });
});

describe('errorMessage', () => {
  it("keeps the error's first lines, without colours or Playwright's call log", () => {
    const error = new Error(
      '\u001b[31mTimeout 30000ms exceeded.\u001b[39m\n\nwaiting for locator\nCall log:\n  - waiting for #buy',
    );
    expect(errorMessage(error)).toBe('Timeout 30000ms exceeded. · waiting for locator');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(new Error('x'.repeat(600)))).toHaveLength(500);
  });
});

describe('urlFlow (spec B4)', () => {
  it('is a one-step flow named after its path, with no options', () => {
    const flow = urlFlow('/products', 'pairrun.yml');
    expect(flow).toMatchObject({ name: '/products', file: 'pairrun.yml', use: {} });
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

  it('calls the hooks around top-level steps only, and skips the settle wait when a step throws', async () => {
    const test = createTestFunction(() => undefined);
    const calls: string[] = [];
    const hooks = {
      start: (title: string) => calls.push(`start ${title}`),
      settle: () => {
        calls.push('settle');
        return Promise.resolve();
      },
      end: () => calls.push('end'),
    };
    await withStepRecorder(
      [],
      async () => {
        await test.step('outer', async () => {
          await test.step('inner', () => undefined);
        });
        await test
          .step('fails', () => {
            throw new Error('no button');
          })
          .catch(() => undefined);
      },
      hooks,
    );
    expect(calls).toEqual(['start outer', 'settle', 'end', 'start fails', 'end']);
  });

  it('applies test.use({ storageState }) to its whole file or group, wherever it is', () => {
    const flows: Flow[] = [];
    const target: FlowTarget = { file: 'f.ts', flows };
    const test = createTestFunction(() => target);
    const loggedOut = { cookies: [], origins: [] };
    const other = { cookies: [], origins: [{ origin: 'http://x', localStorage: [] }] };
    test('first', noop);
    test.describe('group', () => {
      test('inner', noop);
      test.use({ storageState: other });
    });
    test.use({ storageState: loggedOut }); // after the tests, as Playwright allows
    expect(flows.map((f) => [f.name, f.use.storageState])).toEqual([
      ['first', loggedOut],
      ['group › inner', other],
    ]);
  });

  it('refuses test.use options other than an inline storageState', () => {
    const target: FlowTarget = { file: 'f.ts', flows: [] };
    const test = createTestFunction(() => target);
    expect(() => {
      test.use({ viewport: { width: 1, height: 1 } });
    }).toThrow(/test.use\(\{ viewport \}\) isn't supported/);
    expect(() => {
      test.use({ storageState: 'auth.json' });
    }).toThrow(/uses a file/);
    expect(() => {
      createTestFunction(() => undefined).use({ storageState: { cookies: [], origins: [] } });
    }).toThrow(/outside of loading/);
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

  it("loads pairrun.yml's flows: files with test.use, and pages (B4); same names get their file's", () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-flows-'));
    writeFileSync(
      join(dir, 'a.spec.ts'),
      `import { test } from '@playwright/test';
test('home', async () => {});
test.use({ storageState: { cookies: [], origins: [] } });
`,
    );
    writeFileSync(
      join(dir, 'b.spec.ts'),
      `import { test } from '@playwright/test';
test('home', async () => {});
`,
    );
    const sources = [
      { kind: 'file', file: join(dir, 'a.spec.ts') },
      { kind: 'file', file: join(dir, 'b.spec.ts') },
      { kind: 'url', url: '/about' },
    ];
    const script = `
const { loadFlowSources } = await import(${JSON.stringify(dist)});
const flows = await loadFlowSources(${JSON.stringify(sources)}, 'pairrun.yml');
console.log(JSON.stringify(flows.map((f) => [f.name, f.use.storageState ?? null])));
`;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(JSON.parse(output.trim().split('\n').pop() ?? '')).toEqual([
      ['a.spec.ts › home', { cookies: [], origins: [] }],
      ['b.spec.ts › home', null],
      ['/about', null],
    ]);
  });
});
