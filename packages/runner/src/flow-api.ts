/**
 * The small part of Playwright Test that flows can use (spec B1): `test`,
 * `test.step`, `test.describe`, `expect`, and the `page`, `context`, `browser`
 * and `baseURL` fixtures. A flow file still runs unchanged under
 * `npx playwright test`; pairrun runs it with its own loop so it controls the
 * browser, the order of runs and what's measured.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Browser, BrowserContext, Page } from '@playwright/test';

export interface FlowFixtures {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly browser: Browser;
  readonly baseURL: string;
}

export type FlowBody = (fixtures: FlowFixtures) => Promise<void>;

/** One `test(...)` in a flow file. Its full title is the flow's name. */
export interface Flow {
  readonly name: string;
  readonly file: string;
  readonly body: FlowBody;
}

export interface StepTiming {
  readonly name: string;
  /** ms since the run started. */
  readonly start: number;
  readonly duration: number;
}

interface RunScope {
  readonly started: number;
  readonly steps: StepTiming[];
}

const runScope = new AsyncLocalStorage<RunScope>();

/** Runs `body` with step timings recorded into `steps`. */
export async function withStepRecorder<T>(steps: StepTiming[], body: () => Promise<T>): Promise<T> {
  return runScope.run({ started: performance.now(), steps }, body);
}

export interface TestFunction {
  (title: string, body: FlowBody): void;
  step: <T>(title: string, body: () => T | Promise<T>) => Promise<T>;
  describe: (title: string, body: () => void) => void;
}

/** Where `test(...)` calls go while a flow file is loading. */
export interface FlowTarget {
  readonly file: string;
  readonly flows: Flow[];
}

/**
 * A `test` that records each `test(...)` call into the current target. Calls
 * outside loading (no target) are an error.
 */
export function createTestFunction(target: () => FlowTarget | undefined): TestFunction {
  const titles: string[] = [];
  const currentFile = (): string => target()?.file ?? 'a flow file';
  const test = ((title: string, body: FlowBody): void => {
    const current = target();
    if (current === undefined) {
      throw new Error(`pairrun: test("${title}") called outside of loading a flow file`);
    }
    const { file, flows } = current;
    if (typeof body !== 'function') {
      throw new Error(`pairrun: test("${title}") needs a function body (in ${file})`);
    }
    flows.push({ name: [...titles, title].join(' › '), file, body });
  }) as TestFunction;

  test.step = async <T>(title: string, body: () => T | Promise<T>): Promise<T> => {
    const scope = runScope.getStore();
    const start = performance.now();
    try {
      return await body();
    } finally {
      if (scope !== undefined) {
        const end = performance.now();
        scope.steps.push({ name: title, start: start - scope.started, duration: end - start });
      }
    }
  };

  test.describe = (title: string, body: () => void): void => {
    titles.push(title);
    try {
      body();
    } finally {
      titles.pop();
    }
  };

  const unsupported = (name: string) => (): never => {
    throw new Error(
      `pairrun: test.${name} isn't supported in flows yet (in ${currentFile()}). ` +
        'Supported: test, test.step, test.describe, expect, and the page, context, browser and baseURL fixtures.',
    );
  };
  for (const name of ['only', 'skip', 'fixme', 'fail', 'slow', 'use', 'extend']) {
    Object.defineProperty(test, name, { value: unsupported(name) });
  }
  for (const name of ['beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'setTimeout', 'info']) {
    Object.defineProperty(test, name, { value: unsupported(name) });
  }
  return test;
}
