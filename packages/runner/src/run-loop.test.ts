import type { Browser } from '@playwright/test';
import { describe, expect, it } from 'vitest';

import type { Flow, FlowBody, StorageState } from './flow-api.js';
import { runComparison, type RunRecord, type SideTarget } from './run-loop.js';

/**
 * A stand-in for Playwright's browser: just enough for the run loop, the
 * metrics collector and the third-party blocker. Flows here never touch the
 * page, so no real browser is needed.
 */
function fakeBrowser(): {
  browser: Browser;
  contexts: { options: Record<string, unknown>; closed: boolean }[];
} {
  const contexts: { options: Record<string, unknown>; closed: boolean }[] = [];
  const browser = {
    newContext(options: Record<string, unknown>) {
      const record = { options, closed: false };
      contexts.push(record);
      const page = {
        isClosed: () => record.closed,
        evaluate: () => Promise.resolve(undefined),
        screenshot: () => Promise.resolve(Buffer.alloc(0)),
      };
      return Promise.resolve({
        setDefaultTimeout: () => undefined,
        addInitScript: () => Promise.resolve(),
        exposeBinding: () => Promise.resolve(),
        route: () => Promise.resolve(),
        on: () => undefined,
        newPage: () => Promise.resolve(page),
        pages: () => [page],
        tracing: { start: () => Promise.resolve(), stop: () => Promise.resolve() },
        close: () => {
          record.closed = true;
          return Promise.resolve();
        },
      });
    },
  };
  return { browser: browser as unknown as Browser, contexts };
}

const flow = (name: string, body: FlowBody, use: Flow['use'] = {}): Flow => ({
  name,
  file: 'flows.spec.ts',
  body,
  use,
});

const pass: FlowBody = () => Promise.resolve();
const failOn =
  (side: 'base' | 'pr'): FlowBody =>
  ({ baseURL }) =>
    baseURL.includes(side) ? Promise.reject(new Error(`no button on ${side}`)) : Promise.resolve();

describe('runComparison', () => {
  it('runs warm-ups, ABBA timing pairs and diagnostic runs, with hooks around each', async () => {
    const { browser, contexts } = fakeBrowser();
    const hooks: string[] = [];
    const side = (name: 'base' | 'pr', storageState?: StorageState): SideTarget => ({
      url: `http://${name}.test:1`,
      ...(storageState === undefined ? {} : { storageState }),
      beforeRun: () => {
        hooks.push(`before ${name}`);
        return Promise.resolve({ resetMs: 5 });
      },
      afterRun: () => {
        hooks.push(`after ${name}`);
        return Promise.resolve();
      },
    });
    const login: StorageState = { cookies: [], origins: [{ origin: 'x', localStorage: [] }] };
    const loggedOut: StorageState = { cookies: [], origins: [] };
    const runs: RunRecord[] = [];
    const result = await runComparison({
      browser,
      flows: [flow('home', pass), flow('login', pass, { storageState: loggedOut })],
      sides: { base: side('base', login), pr: side('pr', login) },
      pairs: 2,
      onRun: (run) => runs.push(run),
    });

    const order = result.runs.map((r) => `${r.kind} ${r.flow} ${r.side} ${String(r.pair)}`);
    expect(order).toEqual([
      'warm-up home base -1',
      'warm-up home pr -1',
      'warm-up login base -1',
      'warm-up login pr -1',
      'timing home base 0',
      'timing home pr 0',
      'timing login base 0',
      'timing login pr 0',
      'timing home pr 1',
      'timing home base 1',
      'timing login pr 1',
      'timing login base 1',
      'diagnostic home base 0',
      'diagnostic home pr 0',
      'diagnostic home pr 1',
      'diagnostic home base 1',
      'diagnostic login base 0',
      'diagnostic login pr 0',
      'diagnostic login pr 1',
      'diagnostic login base 1',
    ]);
    expect(runs).toEqual(result.runs);
    expect(result.runs.map((r) => r.sequence)).toEqual(result.runs.map((_, i) => i));
    expect(result.runs.every((r) => r.resetMs === 5 && r.metrics !== undefined)).toBe(true);
    expect(result.flows.map((f) => [f.name, f.status, f.runs, f.failures])).toEqual([
      ['home', 'measured', { base: 2, pr: 2 }, { base: 0, pr: 0 }],
      ['login', 'measured', { base: 2, pr: 2 }, { base: 0, pr: 0 }],
    ]);
    expect(result.speedChecks.map((c) => `${c.flow} ${String(c.pair)}`)).toEqual([
      'home 0',
      'login 0',
      'home 1',
      'login 1',
    ]);
    // Every run: unfreeze before, freeze after, and a context of its own, closed afterwards.
    expect(hooks).toHaveLength(2 * result.runs.length);
    expect(hooks.slice(0, 4)).toEqual(['before base', 'after base', 'before pr', 'after pr']);
    expect(contexts).toHaveLength(result.runs.length);
    expect(contexts.every((c) => c.closed)).toBe(true);
    // The saved login, unless the flow opts out with test.use.
    expect(contexts[0]?.options).toMatchObject({
      baseURL: 'http://base.test:1',
      storageState: login,
    });
    expect(contexts[2]?.options).toMatchObject({ storageState: loggedOut });
  });

  it("sets each flow's status from its warm-ups, retrying a failed warm-up once (spec B)", async () => {
    const { browser } = fakeBrowser();
    let hiccups = 0;
    const hiccup: FlowBody = () =>
      hiccups++ === 0 ? Promise.reject(new Error('one-off')) : Promise.resolve();
    const result = await runComparison({
      browser,
      flows: [
        flow('new', failOn('base')),
        flow('changed', failOn('pr')),
        flow('broken', () => Promise.reject(new Error('gone'))),
        flow('hiccup', hiccup),
      ],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
      pairs: 2,
    });
    expect(result.flows.map((f) => [f.name, f.status])).toEqual([
      ['new', 'new-ui'],
      ['changed', 'failed-in-pr'],
      ['broken', 'broken'],
      ['hiccup', 'measured'],
    ]);
    const changed = result.flows[1];
    expect(changed?.firstFailure.pr?.message).toBe('no button on pr');
    expect(changed?.firstFailure.pr?.screenshot).toBeUndefined(); // no outDir: nothing saved
    // Two warm-ups for each failing side, one retry for the hiccup, and only "hiccup" is timed.
    const warmUps = result.runs.filter((r) => r.kind === 'warm-up');
    expect(warmUps.map((r) => `${r.flow} ${r.side}`)).toEqual([
      'new base',
      'new base',
      'new pr',
      'changed base',
      'changed pr',
      'changed pr',
      'broken base',
      'broken base',
      'broken pr',
      'broken pr',
      'hiccup base',
      'hiccup base',
      'hiccup pr',
    ]);
    const timed = new Set(result.runs.filter((r) => r.kind !== 'warm-up').map((r) => r.flow));
    expect([...timed]).toEqual(['hiccup']);
  });

  it('stops a flow once more than 10% of a side’s runs failed: flaky', async () => {
    const { browser } = fakeBrowser();
    let prRuns = 0;
    // Passes its warm-up, then fails every other PR run.
    const shaky: FlowBody = ({ baseURL }) =>
      baseURL.includes('pr') && prRuns++ > 0 && prRuns % 2 === 0
        ? Promise.reject(new Error('flake'))
        : Promise.resolve();
    const result = await runComparison({
      browser,
      flows: [flow('shaky', shaky)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
      pairs: 10, // 10% of 10 is 1 failure allowed; the second one makes it flaky
    });
    const [report] = result.flows;
    expect(report?.status).toBe('flaky');
    expect(report?.failures.pr).toBe(2);
    expect(report?.firstFailure.pr?.message).toBe('flake');
    expect(result.runs.some((r) => r.kind === 'diagnostic')).toBe(false);
    const last = result.runs.at(-1);
    expect(last?.kind === 'timing' && last.failure !== undefined).toBe(true);
  });

  it('refuses fewer than 2 pairs', async () => {
    const { browser } = fakeBrowser();
    await expect(
      runComparison({
        browser,
        flows: [],
        sides: { base: { url: 'http://a.test' }, pr: { url: 'http://b.test' } },
        pairs: 1,
      }),
    ).rejects.toThrow(/at least 2/);
  });
});
