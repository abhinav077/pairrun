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
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { devices, expect } from '@playwright/test';

import { createTestFunction, type Flow, type FlowTarget, type TestFunction } from './flow-api.js';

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
