/**
 * The small part of Playwright Test that flows can use (spec B1): `test`,
 * `test.step`, `test.describe`, `test.use` (only `storageState`), `expect`, and
 * the `page`, `context`, `browser` and `baseURL` fixtures. A flow file still runs
 * unchanged under `npx playwright test`; pairrun runs it with its own loop so it
 * controls the browser, the order of runs and what's measured.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Browser, BrowserContext, BrowserContextOptions, Page } from '@playwright/test';

export interface FlowFixtures {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly browser: Browser;
  readonly baseURL: string;
}

export type FlowBody = (fixtures: FlowFixtures) => Promise<void>;

/** Saved browser state: cookies and local storage, as Playwright's `storageState()` returns it. */
export type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

/**
 * Options a flow file sets with `test.use(…)`. pairrun supports `storageState`
 * only, which is what a flow needs to start logged out when the others start
 * logged in (spec B3): `test.use({ storageState: { cookies: [], origins: [] } })`.
 */
export interface FlowUse {
  readonly storageState?: StorageState;
}

/** One `test(...)` in a flow file. Its full title is the flow's name. */
export interface Flow {
  readonly name: string;
  readonly file: string;
  readonly body: FlowBody;
  /** What `test.use(…)` set for this flow's file or describe group. */
  readonly use: FlowUse;
}

export interface StepTiming {
  readonly name: string;
  /** ms since the run started. */
  readonly start: number;
  readonly duration: number;
}

/**
 * What the runner does around each top-level step (spec D2): tell the network
 * recorder where the step starts and ends, and end it with the settle wait.
 */
export interface StepHooks {
  /** A top-level step starts. */
  start(title: string): void;
  /** Its last line returned: the settle wait, which counts in the step. Skipped when it threw. */
  settle(): Promise<void>;
  /** The step is over, whether it passed or threw. */
  end(): void;
}

interface RunScope {
  readonly started: number;
  readonly steps: StepTiming[];
  readonly hooks: StepHooks | undefined;
  /** How many steps are open: only the outermost one gets the hooks. */
  depth: number;
}

const runScope = new AsyncLocalStorage<RunScope>();

/** Runs `body` with step timings recorded into `steps`, and `hooks` around each top-level step. */
export async function withStepRecorder<T>(
  steps: StepTiming[],
  body: () => Promise<T>,
  hooks?: StepHooks,
): Promise<T> {
  return runScope.run({ started: performance.now(), steps, hooks, depth: 0 }, body);
}

/**
 * Runs one step and records how long it took, even when it throws. This is
 * `test.step`; pairrun's own one-step flows (spec B4) use it too. A top-level
 * step ends with the settle wait (spec D2), so its requests and errors land in
 * it on every run; the wait is part of the step's duration.
 */
export async function runStep<T>(title: string, body: () => T | Promise<T>): Promise<T> {
  const scope = runScope.getStore();
  const start = performance.now();
  const hooks = scope?.depth === 0 ? scope.hooks : undefined;
  if (scope !== undefined) scope.depth++;
  hooks?.start(title);
  try {
    const value = await body();
    await hooks?.settle();
    return value;
  } finally {
    hooks?.end();
    if (scope !== undefined) {
      scope.depth--;
      const end = performance.now();
      scope.steps.push({ name: title, start: start - scope.started, duration: end - start });
    }
  }
}

/**
 * `test.describe`, in the forms Playwright documents: with a title, without
 * one, or with a title and details (tags, annotations), which pairrun ignores.
 */
export interface DescribeFunction {
  (title: string, body: () => void): void;
  (body: () => void): void;
  (title: string, details: unknown, body: () => void): void;
}

export interface TestFunction {
  (title: string, body: FlowBody): void;
  step: <T>(title: string, body: () => T | Promise<T>) => Promise<T>;
  describe: DescribeFunction;
  use: (options: Readonly<Record<string, unknown>>) => void;
}

/** Where `test(...)` calls go while a flow file is loading. */
export interface FlowTarget {
  readonly file: string;
  readonly flows: Flow[];
}

/** The `test.use` options of one file or describe group, filled in while the file loads. */
interface UseScope {
  storageState?: StorageState;
}

/**
 * A `test` that records each `test(...)` call into the current target. Calls
 * outside loading (no target) are an error.
 */
export function createTestFunction(target: () => FlowTarget | undefined): TestFunction {
  const titles: string[] = [];
  // Open describe groups, innermost last. The file's own scope is kept per target.
  const groups: UseScope[] = [];
  const fileScopes = new WeakMap<FlowTarget, UseScope>();
  const currentFile = (): string => target()?.file ?? 'a flow file';

  const fileScope = (current: FlowTarget): UseScope => {
    let scope = fileScopes.get(current);
    if (scope === undefined) {
      scope = {};
      fileScopes.set(current, scope);
    }
    return scope;
  };

  const test = ((title: string, body: FlowBody): void => {
    const current = target();
    if (current === undefined) {
      throw new Error(`pairrun: test("${title}") called outside of loading a flow file`);
    }
    const { file, flows } = current;
    if (typeof body !== 'function') {
      throw new Error(`pairrun: test("${title}") needs a function body (in ${file})`);
    }
    // Playwright applies test.use to its whole file or group, wherever the call
    // is, so the options are read once loading has finished, not now.
    const scopes = [fileScope(current), ...groups];
    flows.push({
      name: [...titles, title].join(' › '),
      file,
      body,
      get use(): FlowUse {
        return mergeScopes(scopes);
      },
    });
  }) as TestFunction;

  test.step = runStep;

  const describe = (...args: unknown[]): void => {
    // describe(body), describe(title, body) or describe(title, details, body).
    const title = typeof args[0] === 'string' ? args[0] : undefined;
    const body = args.at(-1);
    if (args.length === 0 || args.length > 3 || typeof body !== 'function') {
      throw new Error(
        `pairrun: test.describe(${title === undefined ? '' : `"${title}"`}…) needs a function body (in ${currentFile()})`,
      );
    }
    // A describe without a title groups its tests without adding to their names.
    if (title !== undefined) titles.push(title);
    groups.push({});
    try {
      (body as () => void)();
    } finally {
      if (title !== undefined) titles.pop();
      groups.pop();
    }
  };
  test.describe = describe;

  test.use = (options: Readonly<Record<string, unknown>>): void => {
    const current = target();
    if (current === undefined) {
      throw new Error('pairrun: test.use() called outside of loading a flow file');
    }
    const scope = groups.at(-1) ?? fileScope(current);
    for (const [key, value] of Object.entries(options)) {
      if (key !== 'storageState') {
        throw new Error(
          `pairrun: test.use({ ${key} }) isn't supported in flows yet (in ${current.file}). ` +
            'Only storageState is, for example test.use({ storageState: { cookies: [], origins: [] } }).',
        );
      }
      scope.storageState = checkStorageState(value, current.file);
    }
  };

  const unsupported = (name: string) => (): never => {
    throw new Error(
      `pairrun: test.${name} isn't supported in flows yet (in ${currentFile()}). ` +
        'Supported: test, test.step, test.describe, test.use({ storageState }), expect, and the page, context, browser and baseURL fixtures.',
    );
  };
  for (const name of ['only', 'skip', 'fixme', 'fail', 'slow', 'extend']) {
    Object.defineProperty(test, name, { value: unsupported(name) });
  }
  for (const name of ['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'setTimeout', 'info']) {
    Object.defineProperty(test, name, { value: unsupported(name) });
  }
  for (const name of ['configure', 'serial', 'parallel', 'only', 'skip', 'fixme']) {
    Object.defineProperty(describe, name, { value: unsupported(`describe.${name}`) });
  }
  return test;
}

/** The options of a flow's scopes, outermost first: inner groups win. */
function mergeScopes(scopes: readonly UseScope[]): FlowUse {
  let storageState: StorageState | undefined;
  for (const scope of scopes) storageState = scope.storageState ?? storageState;
  return storageState === undefined ? {} : { storageState };
}

/**
 * A storage state given inline, as `{ cookies: [...], origins: [...] }`. A file
 * path isn't supported: where Playwright looks for it depends on its config.
 */
function checkStorageState(value: unknown, file: string): StorageState {
  if (typeof value === 'string') {
    throw new Error(
      `pairrun: test.use({ storageState: '${value}' }) uses a file, which pairrun can't read yet (in ${file}). ` +
        "Give the state inline, or let pairrun.yml's auth.setup log in.",
    );
  }
  const state = value as { cookies?: unknown; origins?: unknown } | null;
  if (
    typeof state !== 'object' ||
    state === null ||
    !Array.isArray(state.cookies) ||
    !Array.isArray(state.origins)
  ) {
    throw new Error(
      `pairrun: test.use({ storageState }) needs { cookies: [...], origins: [...] } (in ${file}).`,
    );
  }
  return value as StorageState;
}
