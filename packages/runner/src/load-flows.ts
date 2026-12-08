/**
 * Loads a flow file (a plain Playwright test file) and returns its flows.
 *
 * The file imports `test` and `expect` from `@playwright/test`. A module hook
 * points that import at pairrun's own `test` (flow-api.ts) instead, so the file
 * needs no changes. TypeScript flow files load through Node's built-in type
 * stripping (Node 22.18+).
 */

import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { devices, expect } from '@playwright/test';

import {
  createTestFunction,
  runStep,
  type Flow,
  type FlowTarget,
  type TestFunction,
} from './flow-api.js';

const VIRTUAL_URL = 'pairrun:flow-api';
const API_KEY = Symbol.for('pairrun.flowApi');

interface FlowApi {
  test: TestFunction;
  expect: typeof expect;
  devices: typeof devices;
}

/** Module source that hands the current FlowApi to the flow file. */
const VIRTUAL_SOURCE = `
const api = globalThis[Symbol.for('pairrun.flowApi')];
if (!api) throw new Error('pairrun: flow loaded outside pairrun');
// One shared module: \`test\` stays the same object; loadFlows sets where calls go.
export const test = api.test;
export const expect = api.expect;
export const devices = api.devices;
export default api.test;
`;

let target: FlowTarget | undefined;
let installed = false;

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
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === VIRTUAL_URL) {
        return { format: 'module', source: VIRTUAL_SOURCE, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

/** Load `file` and return the flows (`test(...)` calls) it declares, in order. */
export async function loadFlows(file: string): Promise<Flow[]> {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`Flow file not found: ${path}`);

  install();
  const flows: Flow[] = [];
  target = { file: path, flows };
  try {
    // A query string makes every call load the file afresh, so its test() calls run again.
    await import(`${pathToFileURL(path).href}?pairrun=${String(Date.now())}`);
  } finally {
    target = undefined;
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
