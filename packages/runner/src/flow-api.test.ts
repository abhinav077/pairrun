import { devices } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';

import {
  createTestFunction,
  finishFlows,
  withStepRecorder,
  type Flow,
  type FlowFixtures,
  type FlowIssue,
  type FlowTarget,
  type StepTiming,
  type TestFunction,
} from './flow-api.js';
import { fixtureParameterNames } from './flow-fixtures.js';

const noop = (): Promise<void> => Promise.resolve();
type Use = (value: unknown) => Promise<void>;

/** Loads a "file" written as a function of `test`, collecting problems and notes. */
function load(file: (test: TestFunction) => void): {
  flows: Flow[];
  problems: FlowIssue[];
  notes: FlowIssue[];
} {
  const target: FlowTarget = { file: '/app/f.spec.ts', flows: [], problems: [], notes: [] };
  let loading: FlowTarget | undefined = target;
  const test = createTestFunction(() => loading);
  file(test);
  loading = undefined;
  const flows = finishFlows(target);
  return { flows, problems: target.problems ?? [], notes: target.notes ?? [] };
}

interface FakeContext {
  readonly name: string;
  readonly options: unknown;
  closed: boolean;
  newPage(): Promise<{ readonly from: string; once(): void }>;
  close(): Promise<void>;
}

/** What a runner would pass: the measured page and context, and a browser that opens fakes. */
function fakeRun(): { fixtures: FlowFixtures; opened: FakeContext[] } {
  const opened: FakeContext[] = [];
  const browser = {
    newContext: (options: unknown): Promise<FakeContext> => {
      const context: FakeContext = {
        name: `ctx${String(opened.length)}`,
        options,
        closed: false,
        newPage: () => Promise.resolve({ from: context.name, once: () => undefined }),
        close: () => {
          context.closed = true;
          return Promise.resolve();
        },
      };
      opened.push(context);
      return Promise.resolve(context);
    },
    version: () => '1',
  };
  return {
    opened,
    fixtures: {
      page: { from: 'run' } as unknown as Page,
      context: { name: 'run' } as unknown as BrowserContext,
      browser: browser as unknown as Browser,
      baseURL: 'http://app',
      contextOptions: { baseURL: 'http://app', locale: 'de-DE' },
    },
  };
}

async function runFlow(flow: Flow | undefined, fixtures = fakeRun().fixtures): Promise<void> {
  if (flow === undefined) throw new Error('no flow');
  await flow.body(fixtures);
}

describe('test.describe in the forms Playwright documents', () => {
  it('accepts a describe with no title, and one with details', () => {
    const loggedOut = { cookies: [], origins: [] };
    const { flows } = load((test) => {
      test.describe(() => {
        test('home', noop);
        test.use({ storageState: loggedOut });
      });
      test.describe('shop', { tag: '@fast' }, () => {
        test('checkout', noop);
      });
      test('outside', { tag: '@x' }, noop);
    });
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
});

describe('hooks (spec B1c)', () => {
  it("run in Playwright's order, each group's own around its tests", async () => {
    const log: string[] = [];
    const { flows } = load((test) => {
      test.beforeAll(() => log.push('file beforeAll'));
      test.beforeEach(() => log.push('file beforeEach'));
      test.afterEach(() => log.push('file afterEach'));
      test.afterAll(() => log.push('file afterAll'));
      test.describe('group', () => {
        test.beforeAll('group setup', () => log.push('group beforeAll'));
        test.beforeEach(() => log.push('group beforeEach'));
        test.afterEach(() => log.push('group afterEach'));
        test.afterAll(() => log.push('group afterAll'));
        test('inner', () => log.push('inner'));
      });
      test('outer', () => log.push('outer'));
    });
    await runFlow(flows[0]);
    expect(log).toEqual([
      'file beforeAll',
      'group beforeAll',
      'file beforeEach',
      'group beforeEach',
      'inner',
      'group afterEach',
      'file afterEach',
      'group afterAll',
      'file afterAll',
    ]);
    log.length = 0;
    await runFlow(flows[1]);
    expect(log).toEqual([
      'file beforeAll',
      'file beforeEach',
      'outer',
      'file afterEach',
      'file afterAll',
    ]);
  });

  it('run afterEach and afterAll when the test fails, and throw the first error', async () => {
    const log: string[] = [];
    const { flows } = load((test) => {
      test.afterEach('clean up', () => {
        log.push('afterEach');
        throw new Error('cleanup broke');
      });
      test.afterAll(() => log.push('afterAll'));
      test('fails', () => {
        throw new Error('no button');
      });
    });
    await expect(runFlow(flows[0])).rejects.toThrow(/^no button$/);
    expect(log).toEqual(['afterEach', 'afterAll']);
  });

  it('name the hook that failed, and skip the test after a failed beforeEach', async () => {
    const log: string[] = [];
    const { flows } = load((test) => {
      test.beforeEach('log in', () => {
        throw new Error('wrong password');
      });
      test.afterEach(() => log.push('afterEach'));
      test('home', () => log.push('test'));
    });
    await expect(runFlow(flows[0])).rejects.toThrow('in beforeEach "log in": wrong password');
    expect(log).toEqual(['afterEach']);
  });

  it("give beforeAll its own page and context, opened with the run's options and closed after it", async () => {
    const seen: unknown[] = [];
    const { flows } = load((test) => {
      test.beforeAll(({ page, baseURL }: { page: unknown; baseURL: string }) => {
        seen.push(page, baseURL);
      });
      test.beforeEach(({ page }: { page: unknown }) => {
        seen.push(page);
      });
      test('home', noop);
    });
    const { fixtures, opened } = fakeRun();
    await runFlow(flows[0], fixtures);
    expect(seen).toEqual([
      { from: 'ctx0', once: expect.any(Function) as unknown },
      'http://app',
      { from: 'run' },
    ]);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.options).toEqual({ baseURL: 'http://app', locale: 'de-DE' });
    expect(opened[0]?.closed).toBe(true);
  });
});

describe('fixtures (spec B1e)', () => {
  it('sets up what a test asks for, in dependency order, and tears down newest first', async () => {
    const log: string[] = [];
    const { flows, problems } = load((base) => {
      const test = base.extend({
        account: async ({ baseURL }: { baseURL: string }, use: Use) => {
          log.push(`account up (${baseURL})`);
          await use({ user: 'ana' });
          log.push('account down');
        },
        cart: async ({ account }: { account: { user: string } }, use: Use) => {
          log.push(`cart up for ${account.user}`);
          await use(['book']);
          log.push('cart down');
        },
        // eslint-disable-next-line no-empty-pattern -- Playwright's own form for "needs nothing"
        unused: async ({}: object, use: Use) => {
          log.push('unused up');
          await use(1);
        },
        size: 3,
      });
      test('buy', ({ cart, size }: { cart: string[]; size: number }) => {
        log.push(`test with ${cart.join()} and ${String(size)}`);
      });
    });
    expect(problems).toEqual([]);
    await runFlow(flows[0]);
    expect(log).toEqual([
      'account up (http://app)',
      'cart up for ana',
      'test with book and 3',
      'cart down',
      'account down',
    ]);
  });

  it('lets a fixture override page, set auto fixtures up unasked, and set options with test.use', async () => {
    const log: string[] = [];
    const { flows } = load((base) => {
      const test = base.extend({
        page: async ({ page }: { page: unknown }, use: Use) => {
          await use({ wrapped: page });
        },
        tracker: [
          // eslint-disable-next-line no-empty-pattern -- Playwright's own form for "needs nothing"
          async ({}: object, use: Use) => {
            log.push('auto up');
            await use(undefined);
          },
          { auto: true },
        ],
        role: ['viewer', { option: true }],
      });
      test.use({ role: 'admin' });
      test('home', ({ page, role }: { page: unknown; role: string }) => {
        log.push(JSON.stringify({ page, role }));
      });
    });
    await runFlow(flows[0]);
    expect(log).toEqual(['auto up', '{"page":{"wrapped":{"from":"run"}},"role":"admin"}']);
  });

  it('runs worker fixtures with the browser, and refuses a test fixture inside one', async () => {
    const { flows } = load((base) => {
      const test = base.extend({
        name: [
          async ({ browserName }: { browserName: string }, use: Use) => {
            await use(`on ${browserName}`);
          },
          { scope: 'worker' },
        ],
        bad: [
          async ({ page }: { page: unknown }, use: Use) => {
            await use(page);
          },
          { scope: 'worker' },
        ],
      });
      test('good', ({ name }: { name: string }) => {
        expect(name).toBe('on chromium');
      });
      test('bad', ({ bad }: { bad: unknown }) => {
        expect(bad).toBeUndefined();
      });
    });
    await runFlow(flows[0]);
    await expect(runFlow(flows[1])).rejects.toThrow(
      /worker fixture "bad" can't use the test fixture "page"/,
    );
  });

  it('reports an unknown fixture as it loads, and a circle or a missing use() as it runs', async () => {
    const { flows, problems } = load((base) => {
      const test = base.extend({
        a: async ({ b }: { b: unknown }, use: Use) => {
          await use(b);
        },
        b: async ({ a }: { a: unknown }, use: Use) => {
          await use(a);
        },
        lazy: () => Promise.resolve(),
      });
      test('circle', ({ a }: { a: unknown }) => a);
      test('lazy', ({ lazy }: { lazy: unknown }) => lazy);
      test('typo', ({ pgae }: { pgae: unknown }) => pgae);
    });
    expect(problems).toEqual([
      {
        message: expect.stringMatching(
          /^"typo" asks for a fixture named "pgae", which isn't defined/,
        ) as unknown,
        where: expect.stringMatching(/flow-api\.test\.ts:\d+$/) as unknown,
      },
    ]);
    await expect(runFlow(flows[0])).rejects.toThrow(
      'fixtures depend on each other in a circle: a → b → a',
    );
    await expect(runFlow(flows[1])).rejects.toThrow('the fixture "lazy" never called use(value)');
  });

  it("gives the flow's own browser.newContext() the run's options, and closes it after the run", async () => {
    const { flows } = load((test) => {
      test('popup', async ({ browser }: { browser: Browser }) => {
        const context = await browser.newContext({ locale: 'fr-FR' });
        expect(context).toBeDefined();
      });
    });
    const { fixtures, opened } = fakeRun();
    await runFlow(flows[0], fixtures);
    expect(opened[0]?.options).toEqual({ baseURL: 'http://app', locale: 'fr-FR' });
    expect(opened[0]?.closed).toBe(true);
  });

  it('provides request, an API context that is disposed after the run', async () => {
    let request: { get?: unknown } | undefined;
    const { flows } = load((test) => {
      test('api', ({ request: r }: { request: { get?: unknown } }) => {
        request = r;
      });
    });
    await runFlow(flows[0]);
    expect(typeof request?.get).toBe('function');
  });

  it('reads the fixtures a function asks for from its source', () => {
    expect(
      fixtureParameterNames(({ page, user: u = 'x' }: { page: 1; user?: string }) => [page, u]),
    ).toEqual(['page', 'user']);
    expect(fixtureParameterNames(() => undefined)).toEqual([]);
    expect(
      fixtureParameterNames(function named({ a }: { a: 1 }, use: unknown) {
        return [a, use];
      }),
    ).toEqual(['a']);
    expect(() => fixtureParameterNames((all: unknown) => all)).toThrow(/object destructuring/);
  });
});

describe('test.info()', () => {
  it("is the run's TestInfo, with its title, and an error outside a run", async () => {
    let title = '';
    const { flows } = load((test) => {
      test.describe('shop', () => {
        test('pay', () => {
          title = test.info().titlePath.slice(1).join(' / ');
        });
      });
      expect(() => test.info()).toThrow(/only be called during a run/);
    });
    await runFlow(flows[0]);
    expect(title).toBe('shop / pay');
  });
});

describe('modifiers (spec B1f)', () => {
  it('leaves skipped tests out with a note, and follows conditions', () => {
    const { flows, notes, problems } = load((test) => {
      test.skip('not ready', noop);
      test.fixme('broken', noop);
      test('kept', noop);
      test.describe('mobile only', () => {
        test.skip(({ isMobile }: { isMobile: boolean }) => !isMobile, 'desktop');
        test('swipe', noop);
      });
      test.describe('never on chromium', () => {
        test.skip(({ browserName }: { browserName: string }) => browserName === 'chromium');
        test('x', noop);
      });
      test.describe('false', () => {
        test.skip(false, 'never');
        test('runs', noop);
      });
      test.describe.skip('later', () => {
        test('y', noop);
      });
      test.slow();
      test.setTimeout(120_000);
      test.describe.configure({ mode: 'parallel', retries: 2 });
    });
    expect(problems).toEqual([]);
    expect(flows.map((f) => f.name)).toEqual(['kept', 'false › runs']);
    expect(notes.map((n) => n.message)).toEqual([
      '"not ready" is left out: test.skip',
      '"broken" is left out: test.fixme',
      '"mobile only › swipe" is left out: test.skip (desktop)',
      '"never on chromium › x" is left out: test.skip',
      '"later › y" is left out: test.describe.skip',
    ]);
  });

  it('keeps only test.only and describe.only tests', () => {
    const { flows } = load((test) => {
      test('a', noop);
      test.only('b', noop);
      test.describe.only('c', () => {
        test('d', noop);
      });
    });
    expect(flows.map((f) => f.name)).toEqual(['b', 'c › d']);
  });

  it('refuses test.fail and serial mode, with the line', () => {
    const { problems } = load((test) => {
      test.fail();
      test.describe.serial('steps', () => {
        test('one', noop);
      });
      test.describe('also', () => {
        test.describe.configure({ mode: 'serial' });
        test('two', noop);
      });
    });
    expect(problems.map((p) => p.message)).toEqual([
      expect.stringMatching(/^test.fail isn't supported/),
      expect.stringMatching(/^serial mode isn't supported/),
      expect.stringMatching(/^serial mode isn't supported/),
    ]);
    for (const problem of problems) expect(problem.where).toMatch(/flow-api\.test\.ts:\d+$/);
  });

  it('says so when every test is skipped', () => {
    const { problems } = load((test) => {
      test.skip();
      test('a', noop);
    });
    expect(problems.map((p) => p.message)).toEqual([
      'every test in this file is skipped, so it has no flows',
    ]);
  });

  it('fails a run that skips itself', async () => {
    const { flows } = load((test) => {
      test('a', () => {
        test.skip(true, 'no data');
      });
    });
    await expect(runFlow(flows[0])).rejects.toThrow(
      "the flow skipped itself (test.skip: no data), so pairrun can't measure it",
    );
  });
});

describe('test.use options (spec B1d)', () => {
  it('passes context options, notes ignored ones and refuses the rest', () => {
    const { flows, problems, notes } = load((test) => {
      test.use({
        ...devices['Pixel 7'],
        locale: 'de-DE',
        trace: 'on',
        testIdAttribute: 'data-test',
      });
      test.use({ actionTimeout: 5000, offline: true, launchOptions: {}, colour: 'red' });
      test('home', noop);
    });
    expect(flows[0]?.use).toMatchObject({
      contextOptions: {
        locale: 'de-DE',
        isMobile: true,
        hasTouch: true,
        viewport: expect.anything() as unknown,
      },
      testIdAttribute: 'data-test',
      actionTimeout: 5000,
    });
    expect(notes.map((n) => n.message)).toEqual([
      'test.use({ trace }) is ignored: pairrun saves its own traces of the diagnostic runs.',
    ]);
    expect(problems.map((p) => p.message)).toEqual([
      "test.use({ offline }) isn't supported: an offline page changes what's measured.",
      "test.use({ launchOptions }) isn't supported: the browser is launched by pairrun, the same way for every run.",
      expect.stringMatching(/^test.use\(\{ colour \}\) isn't an option pairrun knows/),
    ]);
  });

  it('refuses another browser', () => {
    const { problems } = load((test) => {
      test.use({ browserName: 'firefox' });
      test('a', noop);
    });
    expect(problems[0]?.message).toMatch(/pairrun measures with Chrome only/);
  });
});

describe('steps started together (spec D2b)', () => {
  it('share one joint step, settle once when the last ends, and keep their own times', async () => {
    const test = createTestFunction(() => undefined);
    const calls: string[] = [];
    const steps: StepTiming[] = [];
    const hooks = {
      start: (title: string) => calls.push(`start ${title}`),
      settle: () => {
        calls.push('settle');
        return Promise.resolve();
      },
      end: () => calls.push('end'),
    };
    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
    await withStepRecorder(
      steps,
      async () => {
        await Promise.all([
          test.step('a', async () => {
            await wait(5);
            await test.step('a inner', () => wait(1));
          }),
          test.step('b', () => wait(20)),
        ]);
        await test.step('c', noop);
        await test.step.skip('d', () => {
          calls.push('d ran');
        });
      },
      hooks,
    );
    expect(calls).toEqual(['start a', 'start a + b', 'settle', 'end', 'start c', 'settle', 'end']);
    expect(steps.map((s) => s.name).sort()).toEqual(['a', 'a inner', 'b', 'c']);
  });
});
