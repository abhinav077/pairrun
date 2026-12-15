/**
 * Loads a flow file (a plain Playwright test file) and returns its flows.
 *
 * The file imports `test` and `expect` from `@playwright/test`. A module hook
 * points that import at pairrun's own `test` (flow-api.ts) instead, with every
 * other export of the real package passed through (spec B1f), so the file needs
 * no changes. TypeScript flow files load through Node's built-in type stripping
 * (Node 22.18+); relative imports without an extension (`./helpers`) are found
 * as Playwright finds them.
 */

import { existsSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { devices, expect } from '@playwright/test';

import {
  createTestFunction,
  finishFlows,
  runStep,
  type Flow,
  type FlowIssue,
  type FlowTarget,
  type TestFunction,
} from './flow-api.js';

const VIRTUAL_URL = 'pairrun:flow-api';
const API_KEY = Symbol.for('pairrun.flowApi');
/** The real package's ES module entry, so the virtual module can pass its other exports through. */
const REAL_URL = pathToFileURL(
  join(
    dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')),
    'index.mjs',
  ),
).href;

interface FlowApi {
  test: TestFunction;
  expect: typeof expect;
  devices: typeof devices;
}

/** Module source that hands the current FlowApi to the flow file. */
const VIRTUAL_SOURCE = `
const api = globalThis[Symbol.for('pairrun.flowApi')];
if (!api) throw new Error('pairrun: flow loaded outside pairrun');
// Everything else the real package exports (request, chromium, selectors, defineConfig…).
export * from ${JSON.stringify(REAL_URL)};
// One shared module: \`test\` stays the same object; loadFlows sets where calls go.
export const test = api.test;
export const expect = api.expect;
export default api.test;
`;

/** Tried in this order for a relative import without an extension, as Playwright does. */
const EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '/index.ts', '/index.mts', '/index.js'];

let target: FlowTarget | undefined;
let installed = false;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A relative import from a flow (or its helpers) that Node can't find as
 * written: `./helpers` for helpers.ts, or `./helpers.js` for helpers.ts.
 */
function findRelative(specifier: string, parentURL: string | undefined): string | undefined {
  if (parentURL?.startsWith('file:') !== true || parentURL.includes('/node_modules/')) {
    return undefined;
  }
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const base = resolve(fileURLToPath(new URL('.', parentURL)), specifier);
  const candidates = /\.[cm]?js$/.test(base)
    ? [base.replace(/\.([cm]?)js$/, '.$1ts')]
    : EXTENSIONS.map((extension) => base + extension);
  const found = candidates.find(isFile);
  return found === undefined ? undefined : pathToFileURL(found).href;
}

/** Install the module hook and the shared API once per process. */
function install(): void {
  if (installed) return;
  installed = true;
  const api: FlowApi = { test: createTestFunction(() => target), expect, devices };
  (globalThis as Record<symbol, unknown>)[API_KEY] = api;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const fromPackage = context.parentURL?.includes('/node_modules/') ?? false;
      if (specifier === '@playwright/test' && !fromPackage) {
        return { url: VIRTUAL_URL, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const found = findRelative(specifier, context.parentURL);
        if (found === undefined) throw aliasHint(error, specifier);
        return { url: found, shortCircuit: true };
      }
    },
    load(url, context, nextLoad) {
      if (url === VIRTUAL_URL) {
        return { format: 'module', source: VIRTUAL_SOURCE, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

/** A TypeScript path alias (`@/lib/x`, `~/x`) can't be found: say so plainly. */
function aliasHint(error: unknown, specifier: string): unknown {
  if (!/^[@~#]\//.test(specifier) || !(error instanceof Error)) return error;
  error.message = `${error.message}. pairrun loads flow files with Node, which doesn't know TypeScript path aliases (tsconfig "paths") like "${specifier}": import that file with a relative path instead`;
  return error;
}

/** What loading a flow file found: its flows, the features pairrun refuses, and what it ignores. */
export interface FlowFile {
  readonly flows: Flow[];
  readonly problems: FlowIssue[];
  readonly notes: FlowIssue[];
}

/**
 * Loads `file` and reports everything about it (spec A6c): flows, refused
 * features with their lines, notes. Throws only when the file can't be loaded.
 */
export async function inspectFlowFile(file: string): Promise<FlowFile> {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`Flow file not found: ${path}`);

  install();
  const loaded: FlowTarget = { file: path, flows: [], problems: [], notes: [] };
  target = loaded;
  try {
    // A query string makes every call load the file afresh, so its test() calls run again.
    await import(`${pathToFileURL(path).href}?pairrun=${String(Date.now())}`);
  } finally {
    target = undefined;
  }
  const flows = finishFlows(loaded);
  return { flows, problems: loaded.problems ?? [], notes: loaded.notes ?? [] };
}

/** "perf/x.spec.ts:12" for a problem's place, relative to `base` (the working folder) when inside it. */
export function shortWhere(where: string, base = process.cwd()): string {
  const shown = relative(base, where);
  return shown.startsWith('..') ? where : shown;
}

/**
 * Load `file` and return the flows (`test(...)` calls) it declares, in order.
 * Stops with every refused feature listed (spec A6c).
 */
export async function loadFlows(file: string): Promise<Flow[]> {
  const path = resolve(file);
  const { flows, problems } = await inspectFlowFile(path);
  if (problems.length > 0) {
    const lines = problems.map(
      (p) => `  - ${p.where === undefined ? '' : `${shortWhere(p.where)}: `}${p.message}`,
    );
    throw new Error(
      `${path} uses Playwright features pairrun doesn't support:\n${lines.join('\n')}\nSee guide/flows.md for what flows can use.`,
    );
  }
  if (flows.length === 0) {
    throw new Error(`No flows in ${path}: it should call test("name", async ({ page }) => …)`);
  }
  return flows;
}

/** Where flows come from: a flow file, or a page to open (a `url:` entry in pairrun.yml). */
export type FlowSource =
  { readonly kind: 'file'; readonly file: string } | { readonly kind: 'url'; readonly url: string };

/**
 * Loads the flows of every source, in order. When two files have a flow with
 * the same name, both get their file's name in front ("browse.spec.ts › home"),
 * so every flow has its own name in the results.
 */
export async function loadFlowSources(
  sources: readonly FlowSource[],
  configFile: string,
): Promise<Flow[]> {
  const flows: Flow[] = [];
  for (const source of sources) {
    if (source.kind === 'url') flows.push(urlFlow(source.url, configFile));
    else flows.push(...(await loadFlows(source.file)));
  }
  const count = new Map<string, number>();
  for (const flow of flows) count.set(flow.name, (count.get(flow.name) ?? 0) + 1);
  const named = flows.map((flow) =>
    (count.get(flow.name) ?? 0) > 1 ? renamed(flow, `${basename(flow.file)} › ${flow.name}`) : flow,
  );
  const seen = new Set<string>();
  for (const flow of named) {
    if (seen.has(flow.name)) throw new Error(`The flow "${flow.name}" is listed twice`);
    seen.add(flow.name);
  }
  return named;
}

/** A copy of `flow` with another name. Keeps `use`, which is read when needed. */
function renamed(flow: Flow, name: string): Flow {
  return {
    name,
    file: flow.file,
    body: flow.body,
    get use() {
      return flow.use;
    },
  };
}

/**
 * A one-step flow for a page (spec B4): open it, wait until the network is
 * quiet, scroll to the bottom so lazy content loads, and wait again. It clicks
 * nothing, so it has no INP.
 */
export function urlFlow(path: string, configFile: string): Flow {
  return {
    name: path,
    file: configFile,
    use: {},
    body: async ({ page }) => {
      await runStep('load', async () => {
        await page.goto(path, { waitUntil: 'networkidle' });
        // A string, because this package is compiled without the DOM types.
        await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
        await page.waitForLoadState('networkidle');
      });
    },
  };
}
