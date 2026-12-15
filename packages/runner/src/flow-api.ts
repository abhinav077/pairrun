/**
 * The part of Playwright Test that flows can use (specs B1, B1c–B1f, D2b): `test`
 * with its hooks, modifiers, `test.step`, `test.describe`, `test.use`,
 * `test.extend` and `test.info()`, `expect`, and Playwright's built-in fixtures.
 * A flow file still runs unchanged under `npx playwright test`; pairrun runs it
 * with its own loop so it controls the browser, the order of runs and what's
 * measured.
 *
 * Loading a file declares its tests (each `test(...)` is one flow); running a
 * flow sets up its fixtures and runs its hooks around the test, in Playwright's
 * order. pairrun resets the app before every run, so `beforeAll`/`afterAll` and
 * worker fixtures run in every run, not once per side.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as playwright from '@playwright/test';
import type {
  APIRequestContext,
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Page,
} from '@playwright/test';

import {
  FixtureInstance,
  FixturePool,
  fixtureParameterNames,
  readFixtureDefs,
  type BuiltinSource,
  type BuiltinValue,
} from './flow-fixtures.js';
import {
  checkOption,
  flowUse,
  optionValue,
  OPTION_FIXTURES,
  type FlowUse,
} from './flow-options.js';

export type { FlowUse, StorageState } from './flow-options.js';

/** What the runner hands a flow for one run: the measured page and its context. */
export interface FlowFixtures {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly browser: Browser;
  readonly baseURL: string;
  /**
   * The options the runner opened `context` with. Other contexts and the `request`
   * fixture get the same ones (as in Playwright). Default: `{ baseURL }`.
   */
  readonly contextOptions?: BrowserContextOptions;
}

export type FlowBody = (fixtures: FlowFixtures) => Promise<void>;

/** One `test(...)` in a flow file. Its full title is the flow's name. */
export interface Flow {
  readonly name: string;
  readonly file: string;
  readonly body: FlowBody;
  /** What `test.use(…)` set for this flow's file or describe groups, checked. */
  readonly use: FlowUse;
}

/** Something about a flow file, with where it is ("/repo/perf/x.spec.ts:12"). */
export interface FlowIssue {
  readonly message: string;
  readonly where?: string;
}

/** Where `test(...)` calls go while a flow file is loading. */
export interface FlowTarget {
  readonly file: string;
  readonly flows: Flow[];
  /**
   * Refused features (spec A6c). When given, loading collects them all and goes
   * on; without it, the first one throws.
   */
  readonly problems?: FlowIssue[];
  /** Parts of the file pairrun leaves out or ignores (a skipped test, `trace`). */
  readonly notes?: FlowIssue[];
}

// ---------------------------------------------------------------- steps (D2)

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
  /** A top-level step starts (or, with steps started together, the joint step "a + b"). */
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
  /** The top-level steps open now, and the group they form (spec D2b). */
  readonly open: object[];
  group: string[];
}

const runScope = new AsyncLocalStorage<RunScope>();
/** Set inside a step's body: a step that starts there is nested, whatever runs alongside. */
const insideStep = new AsyncLocalStorage<true>();

/** Runs `body` with step timings recorded into `steps`, and `hooks` around each top-level step. */
export async function withStepRecorder<T>(
  steps: StepTiming[],
  body: () => Promise<T>,
  hooks?: StepHooks,
): Promise<T> {
  return runScope.run({ started: performance.now(), steps, hooks, open: [], group: [] }, () =>
    insideStep.exit(body),
  );
}

/**
 * Runs one step and records how long it took, even when it throws. This is
 * `test.step`; pairrun's own one-step flows (spec B4) use it too. A top-level
 * step ends with the settle wait (spec D2), so its requests and errors land in
 * it on every run; the wait is part of the step's duration.
 *
 * Top-level steps that overlap (`Promise.all`) share one joint step "a + b"
 * for requests and errors (D2b): the browser doesn't say which made a request.
 * The group settles and ends when its last step ends; each keeps its own time.
 */
export async function runStep<T>(title: string, body: () => T | Promise<T>): Promise<T> {
  const scope = runScope.getStore();
  const start = performance.now();
  const topLevel = scope !== undefined && insideStep.getStore() === undefined;
  const token = {};
  if (topLevel) {
    if (scope.open.length === 0) scope.group = [title];
    else scope.group.push(title);
    scope.open.push(token);
    scope.hooks?.start(scope.group.join(' + '));
  }
  try {
    const value = await insideStep.run(true, body);
    if (topLevel && scope.open.length === 1) await scope.hooks?.settle();
    return value;
  } finally {
    if (topLevel) {
      scope.open.splice(scope.open.indexOf(token), 1);
      if (scope.open.length === 0) {
        scope.hooks?.end();
        scope.group = [];
      }
    }
    if (scope !== undefined) {
      const end = performance.now();
      scope.steps.push({ name: title, start: start - scope.started, duration: end - start });
    }
  }
}

// ------------------------------------------------------------- declarations

type HookKind = 'beforeAll' | 'beforeEach' | 'afterEach' | 'afterAll';
type HookFunction = (fixtures: Record<string, unknown>, info: TestInfo) => unknown;

interface Hook {
  readonly kind: HookKind;
  readonly title: string | undefined;
  readonly fn: HookFunction;
  readonly deps: readonly string[];
  readonly pool: FixturePool;
}

interface SkipCondition {
  readonly modifier: 'skip' | 'fixme';
  readonly condition: boolean | ((options: Record<string, unknown>) => unknown);
  readonly reason: string | undefined;
  readonly where: string | undefined;
}

interface Suite {
  readonly title: string | undefined;
  readonly parent: Suite | undefined;
  readonly uses: Map<string, unknown>;
  readonly hooks: Hook[];
  readonly conditions: SkipCondition[];
  /** `describe.skip` / `describe.fixme`. */
  readonly skipped: 'skip' | 'fixme' | undefined;
  readonly only: boolean;
}

interface Declared {
  readonly titles: readonly string[];
  readonly suite: Suite;
  readonly fn: (fixtures: Record<string, unknown>, info: TestInfo) => unknown;
  readonly deps: readonly string[];
  readonly pool: FixturePool;
  readonly where: string | undefined;
  readonly skipped: 'skip' | 'fixme' | undefined;
  readonly only: boolean;
}

interface FileState {
  readonly root: Suite;
  readonly declared: Declared[];
}

type DescribeBody = () => void;

/**
 * `test.describe`, in the forms Playwright documents: with a title, without
 * one, or with a title and details (tags, annotations), which pairrun ignores.
 */
export interface DescribeFunction {
  (title: string, body: DescribeBody): void;
  (body: DescribeBody): void;
  (title: string, details: unknown, body: DescribeBody): void;
  only: (...args: unknown[]) => void;
  skip: (...args: unknown[]) => void;
  fixme: (...args: unknown[]) => void;
  parallel: (...args: unknown[]) => void;
  serial: (...args: unknown[]) => void;
  configure: (options: { mode?: string; retries?: number; timeout?: number }) => void;
}

// Fixture types are the flow's own business; pairrun only passes them through.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TestBody = (fixtures: any, info: TestInfo) => unknown;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HookBody = (fixtures: any, info: TestInfo) => unknown;

export interface TestFunction {
  (title: string, body: TestBody): void;
  (title: string, details: unknown, body: TestBody): void;
  only: (...args: unknown[]) => void;
  skip: (...args: unknown[]) => void;
  fixme: (...args: unknown[]) => void;
  fail: (...args: unknown[]) => void;
  slow: (...args: unknown[]) => void;
  setTimeout: (timeout: number) => void;
  step: {
    <T>(title: string, body: () => T | Promise<T>, options?: unknown): Promise<T>;
    skip: (title: string, body: () => unknown, options?: unknown) => Promise<void>;
  };
  describe: DescribeFunction;
  use: (options: Readonly<Record<string, unknown>>) => void;
  extend: (fixtures: Readonly<Record<string, unknown>>) => TestFunction;
  beforeEach: (...args: [HookBody] | [string, HookBody]) => void;
  afterEach: (...args: [HookBody] | [string, HookBody]) => void;
  beforeAll: (...args: [HookBody] | [string, HookBody]) => void;
  afterAll: (...args: [HookBody] | [string, HookBody]) => void;
  info: () => TestInfo;
  expect: typeof playwright.expect;
}

const states = new WeakMap<FlowTarget, FileState>();

function newSuite(
  parent: Suite | undefined,
  title: string | undefined,
  skipped?: 'skip' | 'fixme',
  only = false,
): Suite {
  return { title, parent, uses: new Map(), hooks: [], conditions: [], skipped, only };
}

/** Thrown inside a run by `test.skip()` / `testInfo.skip()`. */
class SkippedInRun extends Error {}

const SERIAL_MESSAGE =
  "serial mode isn't supported: serial tests depend on the ones before them, and pairrun runs each test on its own, on a freshly reset app. Move the shared setup into a beforeEach";

/**
 * A `test` that records each `test(...)` call into the current target. Calls
 * outside loading (no target) are an error. `finishFlows` turns what a file
 * declared into its flows.
 */
export function createTestFunction(target: () => FlowTarget | undefined): TestFunction {
  // Open describe groups, innermost last. The file's own suite is kept per target.
  const stack: Suite[] = [];

  const state = (current: FlowTarget): FileState => {
    let found = states.get(current);
    if (found === undefined) {
      found = { root: newSuite(undefined, undefined), declared: [] };
      states.set(current, found);
    }
    return found;
  };
  const loading = (what: string): FlowTarget => {
    const current = target();
    if (current === undefined) {
      throw new Error(`pairrun: ${what} called outside of loading a flow file`);
    }
    return current;
  };
  const suite = (current: FlowTarget): Suite => stack.at(-1) ?? state(current).root;
  const problem = (current: FlowTarget, message: string): void => {
    report(current, 'problem', message, callerLocation());
  };

  const make = (pool: FixturePool): TestFunction => {
    const declare = (
      what: string,
      args: readonly unknown[],
      mark: { skipped?: 'skip' | 'fixme'; only?: boolean } = {},
    ): void => {
      const title = args[0];
      const fn = args.length === 3 ? args[2] : args[1];
      const current = loading(`${what}("${String(title)}")`);
      if (typeof title !== 'string' || typeof fn !== 'function' || args.length > 3) {
        throw new Error(
          `pairrun: ${what}("${String(title)}") needs a title and a function body (in ${current.file})`,
        );
      }
      const where = callerLocation();
      let deps: string[] = [];
      try {
        deps = fixtureParameterNames(fn as TestBody);
      } catch (error) {
        report(current, 'problem', `test("${title}"): ${messageOf(error)}`, where);
      }
      state(current).declared.push({
        titles: [...titlesOf(suite(current)), title],
        suite: suite(current),
        fn: fn as Declared['fn'],
        deps,
        pool,
        where,
        skipped: mark.skipped,
        only: mark.only ?? false,
      });
    };

    const test = ((...args: unknown[]): void => {
      declare('test', args);
    }) as TestFunction;

    test.only = (...args: unknown[]): void => {
      declare('test.only', args, { only: true });
    };

    // test.skip / test.fixme: a skipped test, a condition for the file or group, or (in a run) a skip now.
    const modifier =
      (name: 'skip' | 'fixme') =>
      (...args: unknown[]): void => {
        const info = testInfoScope.getStore();
        if (info !== undefined) {
          info[name](
            args.length === 0 ? true : (args[0] as boolean),
            typeof args[1] === 'string' ? args[1] : undefined,
          );
          return;
        }
        if (typeof args[0] === 'string' && typeof args.at(-1) === 'function') {
          declare(`test.${name}`, args, { skipped: name });
          return;
        }
        const current = loading(`test.${name}()`);
        const condition = args.length === 0 ? true : args[0];
        if (typeof condition !== 'boolean' && typeof condition !== 'function') {
          problem(current, `test.${name}() takes a condition (true/false, or a function)`);
          return;
        }
        suite(current).conditions.push({
          modifier: name,
          condition: condition as SkipCondition['condition'],
          reason: typeof args[1] === 'string' ? args[1] : undefined,
          where: callerLocation(),
        });
      };
    test.skip = modifier('skip');
    test.fixme = modifier('fixme');

    test.fail = (): void => {
      const message =
        "test.fail isn't supported: a test that is expected to fail can't be measured";
      const current = target();
      if (current === undefined) throw new Error(`pairrun: ${message}`);
      problem(current, message);
    };
    // pairrun has its own time limit per run.
    test.slow = (): void => undefined;
    test.setTimeout = (): void => undefined;

    const step = (<T>(title: string, body: () => T | Promise<T>): Promise<T> =>
      runStep(title, body)) as TestFunction['step'];
    step.skip = (): Promise<void> => Promise.resolve();
    test.step = step;

    const describeWith =
      (mark: { skipped?: 'skip' | 'fixme'; only?: boolean; serial?: boolean } = {}) =>
      (...args: unknown[]): void => {
        // describe(body), describe(title, body) or describe(title, details, body).
        const title = typeof args[0] === 'string' ? args[0] : undefined;
        const body = args.at(-1);
        const current = target();
        if (args.length === 0 || args.length > 3 || typeof body !== 'function') {
          throw new Error(
            `pairrun: test.describe(${title === undefined ? '' : `"${title}"`}…) needs a function body (in ${current?.file ?? 'a flow file'})`,
          );
        }
        if (current === undefined) {
          throw new Error('pairrun: test.describe() called outside of loading a flow file');
        }
        if (mark.serial === true) problem(current, SERIAL_MESSAGE);
        stack.push(newSuite(suite(current), title, mark.skipped, mark.only));
        try {
          (body as DescribeBody)();
        } finally {
          stack.pop();
        }
      };
    const describe = describeWith() as DescribeFunction;
    describe.only = describeWith({ only: true });
    describe.skip = describeWith({ skipped: 'skip' });
    describe.fixme = describeWith({ skipped: 'fixme' });
    describe.parallel = describeWith();
    describe.serial = describeWith({ serial: true });
    describe.configure = (options) => {
      const current = loading('test.describe.configure()');
      // Retries and time limits are pairrun's own; parallel or default mode changes nothing here.
      if (options.mode === 'serial') problem(current, SERIAL_MESSAGE);
    };
    test.describe = describe;

    test.use = (options: Readonly<Record<string, unknown>>): void => {
      const current = loading('test.use()');
      const where = callerLocation();
      const scope = suite(current);
      for (const [key, value] of Object.entries(options)) {
        const issue = checkOption(key, value, (name) => pool.isOption(name));
        if (issue !== undefined) report(current, issue.kind, issue.message, where);
        if (issue?.kind !== 'problem') scope.uses.set(key, value);
      }
    };

    test.extend = (fixtures: Readonly<Record<string, unknown>>): TestFunction => {
      const current = target();
      try {
        return make(pool.extend(readFixtureDefs(fixtures)));
      } catch (error) {
        const message = `test.extend: ${messageOf(error)}`;
        if (current === undefined) throw new Error(`pairrun: ${message}`, { cause: error });
        problem(current, message);
        return make(pool);
      }
    };

    const hook =
      (kind: HookKind) =>
      (...args: unknown[]): void => {
        const current = loading(`test.${kind}()`);
        const title = typeof args[0] === 'string' ? args[0] : undefined;
        const fn = args.at(-1);
        if (typeof fn !== 'function') {
          throw new Error(`pairrun: test.${kind}() needs a function (in ${current.file})`);
        }
        let deps: string[] = [];
        try {
          deps = fixtureParameterNames(fn as HookFunction);
        } catch (error) {
          problem(current, `test.${kind}: ${messageOf(error)}`);
        }
        suite(current).hooks.push({ kind, title, fn: fn as HookFunction, deps, pool });
      };
    test.beforeEach = hook('beforeEach');
    test.afterEach = hook('afterEach');
    test.beforeAll = hook('beforeAll');
    test.afterAll = hook('afterAll');

    test.info = (): TestInfo => {
      const info = testInfoScope.getStore();
      if (info === undefined) {
        throw new Error('pairrun: test.info() can only be called during a run');
      }
      return info;
    };
    test.expect = playwright.expect;
    return test;
  };

  return make(new FixturePool());
}

/**
 * The flows a file declared, once it has loaded: `test.only` followed, skipped
 * tests left out (with a note), fixture names checked. Problems go to the
 * target (or throw, without a problems list). Adds the flows to `current.flows`.
 */
export function finishFlows(current: FlowTarget): Flow[] {
  const state = states.get(current);
  states.delete(current);
  if (state === undefined) return [];
  const builtinNames = new Set<string>([...BUILTIN_TEST, ...BUILTIN_WORKER, ...OPTION_FIXTURES]);
  const isOnly = (test: Declared): boolean => test.only || chain(test.suite).some((s) => s.only);
  const anyOnly = state.declared.some(isOnly);
  const flows: Flow[] = [];
  let skipped = 0;
  for (const test of state.declared) {
    if (anyOnly && !isOnly(test)) continue;
    const name = test.titles.join(' › ');
    const suites = chain(test.suite);
    const merged = new Map<string, unknown>();
    for (const s of suites) for (const [key, value] of s.uses) merged.set(key, value);
    const hooks = suites.flatMap((s) => s.hooks);
    let pool = test.pool;
    for (const hook of hooks) pool = pool.withMissingFrom(hook.pool);
    const use = flowUse(merged, (option) => pool.isOption(option));
    // test.use({ option: value }) replaces an option fixture's default.
    const options = Object.entries(use.fixtureOptions ?? {});
    if (options.length > 0) {
      pool = pool.extend(
        options.map(([option, value]) => ({
          name: option,
          scope: pool.layers(option).at(-1)?.scope ?? 'test',
          auto: false,
          option: true,
          value,
          deps: [],
        })),
      );
    }

    const skip = skipReason(test, suites, use, current);
    if (skip !== undefined) {
      skipped++;
      report(current, 'note', `"${name}" is left out: ${skip}`, test.where);
      continue;
    }

    const known = new Set([...builtinNames, ...pool.names()]);
    const unknown = new Set<string>();
    for (const dep of test.deps) if (!known.has(dep)) unknown.add(dep);
    for (const hook of hooks) for (const dep of hook.deps) if (!known.has(dep)) unknown.add(dep);
    for (const fixture of pool.names()) {
      for (const def of pool.layers(fixture)) {
        for (const dep of def.deps) if (!known.has(dep)) unknown.add(dep);
      }
    }
    for (const dep of unknown) {
      report(
        current,
        'problem',
        `"${name}" asks for a fixture named "${dep}", which isn't defined (pairrun's own: ${[...BUILTIN_TEST, ...BUILTIN_WORKER].join(', ')}, the test.use options, and test.extend's)`,
        test.where,
      );
    }
    flows.push({
      name,
      file: current.file,
      use,
      body: (fixtures) => runDeclared(test, suites, pool, use, current.file, fixtures),
    });
  }
  if (flows.length === 0 && skipped > 0) {
    report(current, 'problem', 'every test in this file is skipped, so it has no flows', undefined);
  }
  current.flows.push(...flows);
  return flows;
}

function skipReason(
  test: Declared,
  suites: readonly Suite[],
  use: FlowUse,
  current: FlowTarget,
): string | undefined {
  if (test.skipped !== undefined) return `test.${test.skipped}`;
  for (const s of suites) {
    if (s.skipped !== undefined) return `test.describe.${s.skipped}`;
  }
  for (const s of suites) {
    for (const condition of s.conditions) {
      let met: unknown = condition.condition;
      if (typeof condition.condition === 'function') {
        try {
          met = condition.condition(conditionFixtures(use));
        } catch (error) {
          report(
            current,
            'problem',
            `test.${condition.modifier}(condition) threw: ${messageOf(error)}`,
            condition.where,
          );
          met = false;
        }
      }
      if (met) {
        const reason = condition.reason === undefined ? '' : ` (${condition.reason})`;
        return `test.${condition.modifier}${reason}`;
      }
    }
  }
  return undefined;
}

/** What a skip condition's function sees: browserName and the option fixtures. */
function conditionFixtures(use: FlowUse): Record<string, unknown> {
  const values: Record<string, unknown> = { browserName: 'chromium', ...use.fixtureOptions };
  for (const name of OPTION_FIXTURES) values[name] = optionValue(use, name);
  return values;
}

/** The suites from the file's down to this one. */
function chain(suite: Suite): Suite[] {
  const suites: Suite[] = [];
  for (let s: Suite | undefined = suite; s !== undefined; s = s.parent) suites.unshift(s);
  return suites;
}

function titlesOf(suite: Suite): string[] {
  return chain(suite).flatMap((s) => (s.title === undefined ? [] : [s.title]));
}

function report(
  current: FlowTarget,
  kind: 'problem' | 'note',
  message: string,
  where: string | undefined,
): void {
  const list = kind === 'problem' ? current.problems : current.notes;
  if (list !== undefined) {
    list.push(where === undefined ? { message } : { message, where });
    return;
  }
  if (kind === 'note') return;
  throw new Error(`pairrun: ${message} (in ${where ?? current.file})`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ----------------------------------------------------- where a call came from

const OWN_FILES = new Set(
  ['flow-api', 'flow-fixtures', 'flow-options', 'load-flows'].flatMap((name) => [
    `${name}.ts`,
    `${name}.js`,
  ]),
);
const OWN_DIR = dirname(fileURLToPath(import.meta.url));

/** "file:line" of the first caller outside pairrun's flow code and Node, if any. */
function callerLocation(): string | undefined {
  // Put back exactly as found; it's never called through this name.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_error, sites) => sites;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder, callerLocation);
    const sites = holder.stack as NodeJS.CallSite[] | undefined;
    for (const site of sites ?? []) {
      const name = site.getFileName();
      // V8 gives null for code with no file (eval), whatever the types say.
      if (typeof name !== 'string' || name.startsWith('node:')) continue;
      const path = name.startsWith('file:') ? fileURLToPath(name.replace(/\?.*$/, '')) : name;
      if (dirname(path) === OWN_DIR && OWN_FILES.has(basename(path))) continue;
      if (path.includes('/node_modules/')) continue;
      return `${path}:${String(site.getLineNumber() ?? 0)}`;
    }
    return undefined;
  } finally {
    Error.prepareStackTrace = original;
  }
}

// --------------------------------------------------------------- testInfo

/** The parts of Playwright's TestInfo a flow can use during a run (spec B1e). */
export interface TestInfo {
  readonly title: string;
  readonly titlePath: readonly string[];
  readonly file: string;
  readonly project: { readonly name: string; readonly use: Record<string, unknown> };
  readonly retry: number;
  readonly workerIndex: number;
  readonly parallelIndex: number;
  readonly repeatEachIndex: number;
  readonly annotations: { type: string; description?: string }[];
  readonly tags: readonly string[];
  readonly attachments: unknown[];
  readonly outputDir: string;
  readonly timeout: number;
  outputPath: (...parts: string[]) => string;
  attach: (name: string, options?: unknown) => Promise<void>;
  skip: (condition?: boolean, reason?: string) => void;
  fixme: (condition?: boolean, reason?: string) => void;
  slow: () => void;
  setTimeout: (timeout: number) => void;
}

const testInfoScope = new AsyncLocalStorage<TestInfo>();

function makeTestInfo(titles: readonly string[], file: string): TestInfo {
  const outputDir = join(dirname(file), 'test-results', 'pairrun');
  const skipper =
    (what: string) =>
    (condition?: boolean, reason?: string): void => {
      if (condition === false) return;
      throw new SkippedInRun(
        `the flow skipped itself (test.${what}${reason === undefined ? '' : `: ${reason}`}), so pairrun can't measure it`,
      );
    };
  return {
    title: titles.at(-1) ?? '',
    titlePath: [file, ...titles],
    file,
    project: { name: 'pairrun', use: {} },
    retry: 0,
    workerIndex: 0,
    parallelIndex: 0,
    repeatEachIndex: 0,
    annotations: [],
    tags: [],
    attachments: [],
    outputDir,
    timeout: 0,
    outputPath: (...parts) => join(outputDir, ...parts),
    attach: () => Promise.resolve(),
    skip: skipper('skip'),
    fixme: skipper('fixme'),
    slow: () => undefined,
    setTimeout: () => undefined,
  };
}

// ------------------------------------------------------------------ a run

const BUILTIN_WORKER = ['browser', 'browserName', 'playwright'] as const;
const BUILTIN_TEST = ['page', 'context', 'baseURL', 'request'] as const;
const REQUEST_OPTIONS = [
  'baseURL',
  'extraHTTPHeaders',
  'httpCredentials',
  'ignoreHTTPSErrors',
  'storageState',
  'userAgent',
] as const;

/** One run of a declared test: its fixtures, its hooks and the test, in Playwright's order. */
async function runDeclared(
  test: Declared,
  suites: readonly Suite[],
  pool: FixturePool,
  use: FlowUse,
  file: string,
  run: FlowFixtures,
): Promise<void> {
  const info = makeTestInfo(test.titles, file);
  const contextOptions = run.contextOptions ?? { baseURL: run.baseURL };
  const opened: BrowserContext[] = [];
  const browser = trackingBrowser(run.browser, contextOptions, opened);
  const builtins = builtinSource(run, use, browser, contextOptions);
  const worker = new FixtureInstance('worker', pool, builtins, info);
  const main = new FixtureInstance('test', pool, builtins, info, worker);
  const errors: unknown[] = [];
  const attempt = async (
    label: string | undefined,
    work: () => Promise<unknown>,
  ): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      errors.push(label === undefined ? error : labelled(label, error));
      return false;
    }
  };
  const runHook = async (hook: Hook, fixtures: FixtureInstance): Promise<void> => {
    await hook.fn(await fixtures.resolve(hook.deps), info);
  };
  const hookLabel = (hook: Hook): string =>
    hook.title === undefined ? `in ${hook.kind}` : `in ${hook.kind} "${hook.title}"`;
  // beforeAll/afterAll get their own test fixtures (their own context), as in Playwright.
  const ownFixtures = async (hook: Hook): Promise<void> => {
    const own = new FixtureInstance('hook', pool, builtins, info, worker);
    try {
      await runHook(hook, own);
    } finally {
      await own.teardown();
    }
  };
  const ofKind = (suite: Suite, kind: HookKind): Hook[] =>
    suite.hooks.filter((h) => h.kind === kind);

  await testInfoScope.run(info, async () => {
    const started: Suite[] = [];
    try {
      let ok = await attempt('setting up the worker fixtures', () =>
        worker.resolve(pool.autoFixtures('worker')),
      );
      for (const suite of suites) {
        if (!ok) break;
        started.push(suite);
        for (const hook of ofKind(suite, 'beforeAll')) {
          ok = await attempt(hookLabel(hook), () => ownFixtures(hook));
          if (!ok) break;
        }
      }
      if (ok) {
        ok = await attempt('setting up the fixtures', () =>
          main.resolve(pool.autoFixtures('test')),
        );
        for (const suite of suites) {
          if (!ok) break;
          for (const hook of ofKind(suite, 'beforeEach')) {
            ok = await attempt(hookLabel(hook), () => runHook(hook, main));
            if (!ok) break;
          }
        }
        if (ok) {
          await attempt(undefined, async () => {
            await test.fn(await main.resolve(test.deps), info);
          });
        }
        for (const suite of [...suites].reverse()) {
          for (const hook of ofKind(suite, 'afterEach')) {
            await attempt(hookLabel(hook), () => runHook(hook, main));
          }
        }
      }
      await attempt('tearing down the fixtures', () => main.teardown());
      for (const suite of started.reverse()) {
        for (const hook of ofKind(suite, 'afterAll')) {
          await attempt(hookLabel(hook), () => ownFixtures(hook));
        }
      }
    } finally {
      await attempt('tearing down the worker fixtures', () => worker.teardown());
      // Contexts the flow opened itself (browser.newContext) are closed with the run.
      await Promise.allSettled(opened.map((context) => context.close()));
    }
  });
  if (errors.length > 0) throw errors[0];
}

/** The error, with where it happened in front ("in beforeEach "log in": …"). */
function labelled(label: string, error: unknown): unknown {
  if (error instanceof SkippedInRun) return error;
  if (error instanceof Error) {
    error.message = `${label}: ${error.message}`;
    return error;
  }
  return new Error(`${label}: ${String(error)}`);
}

/**
 * The browser a flow sees: `newContext` and `newPage` get the flow's options
 * and baseURL (as Playwright's do), and what they open is closed with the run.
 */
function trackingBrowser(
  browser: Browser,
  defaults: BrowserContextOptions,
  opened: BrowserContext[],
): Browser {
  const newContext = async (options: BrowserContextOptions = {}): Promise<BrowserContext> => {
    const context = await browser.newContext({ ...defaults, ...options });
    opened.push(context);
    return context;
  };
  const newPage = async (options: BrowserContextOptions = {}): Promise<Page> => {
    const context = await newContext(options);
    const page = await context.newPage();
    // Like Playwright's browser.newPage(): closing the page closes its context.
    page.once('close', () => {
      void context.close().catch(() => undefined);
    });
    return page;
  };
  return new Proxy(browser, {
    get(target, property) {
      if (property === 'newContext') return newContext;
      if (property === 'newPage') return newPage;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

function builtinSource(
  run: FlowFixtures,
  use: FlowUse,
  browser: Browser,
  contextOptions: BrowserContextOptions,
): BuiltinSource {
  const requestOptions: Record<string, unknown> = {};
  for (const key of REQUEST_OPTIONS) {
    const value = (contextOptions as Record<string, unknown>)[key];
    if (value !== undefined) requestOptions[key] = value;
  }
  const testNames = new Set<string>(BUILTIN_TEST);
  return {
    workerNames: new Set(BUILTIN_WORKER),
    names: new Set<string>([...BUILTIN_TEST, ...BUILTIN_WORKER, ...OPTION_FIXTURES]),
    async get(name, instance): Promise<BuiltinValue | undefined> {
      switch (name) {
        case 'browser':
          return { value: browser };
        case 'browserName':
          return { value: 'chromium' };
        case 'playwright':
          return { value: playwright };
      }
      if (instance.kind === 'worker' && testNames.has(name)) {
        throw new Error(
          `a worker fixture asked for the test fixture "${name}"; worker fixtures only see browser, browserName, playwright and other worker fixtures`,
        );
      }
      switch (name) {
        case 'baseURL':
          return { value: run.baseURL };
        case 'context': {
          if (instance.kind === 'test') return { value: run.context };
          const context = await browser.newContext();
          return { value: context, teardown: () => context.close() };
        }
        case 'page': {
          if (instance.kind === 'test') return { value: run.page };
          const context = (await instance.get('context')) as BrowserContext;
          return { value: await context.newPage() };
        }
        case 'request': {
          const request: APIRequestContext = await playwright.request.newContext(requestOptions);
          return { value: request, teardown: () => request.dispose() };
        }
      }
      if (OPTION_FIXTURES.includes(name)) return { value: optionValue(use, name) };
      return undefined;
    },
  };
}
