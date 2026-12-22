import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RunQueries } from '@pairrun/probes';
import type { Browser } from '@playwright/test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runStep, type Flow, type FlowBody, type StorageState } from './flow-api.js';
import type { QueryRecorder } from './query-log.js';
import {
  catchStrayErrors,
  estimateRemainingMs,
  runComparison,
  type CheckpointEvent,
  type ComparisonResult,
  type RunRecord,
  type SideTarget,
} from './run-loop.js';

/**
 * A stand-in for Playwright's browser: just enough for the run loop, the
 * metrics collector and the third-party blocker. Flows here never touch the
 * page, so no real browser is needed.
 */
function fakeBrowser(
  evaluate: () => Promise<unknown> = () => Promise.resolve(undefined),
  onClose: () => void = () => undefined,
): {
  browser: Browser;
  contexts: { options: Record<string, unknown>; closed: boolean }[];
} {
  const contexts: { options: Record<string, unknown>; closed: boolean }[] = [];
  const browser = {
    newContext(options: Record<string, unknown>) {
      const record = { options, closed: false };
      contexts.push(record);
      const listeners = new Map<string, ((payload: unknown) => void)[]>();
      const page = {
        isClosed: () => record.closed,
        evaluate,
        screenshot: () => Promise.resolve(Buffer.alloc(0)),
      };
      return Promise.resolve({
        setDefaultTimeout: () => undefined,
        addInitScript: () => Promise.resolve(),
        exposeBinding: () => Promise.resolve(),
        route: () => Promise.resolve(),
        // Keeps the listeners, so a flow can fire network events with `emit`.
        on: (event: string, listener: (payload: unknown) => void) => {
          listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        },
        emit: (event: string, payload: unknown) => {
          for (const listener of listeners.get(event) ?? []) listener(payload);
        },
        newPage: () => Promise.resolve(page),
        pages: () => [page],
        tracing: { start: () => Promise.resolve(), stop: () => Promise.resolve() },
        close: async () => {
          record.closed = true;
          onClose();
          // Closing takes a moment, as in a real browser.
          await new Promise((done) => {
            setTimeout(done, 5);
          });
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

/** No waiting for the network to go quiet: the fake browser has no network. */
const FAST_SETTLE = { quietMs: 0, extraMs: 0 };

const pass: FlowBody = () => Promise.resolve();
const failOn =
  (side: 'base' | 'pr'): FlowBody =>
  ({ baseURL }) =>
    baseURL.includes(side) ? Promise.reject(new Error(`no button on ${side}`)) : Promise.resolve();

afterEach(() => {
  vi.useRealTimers();
});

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
      settle: FAST_SETTLE,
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

  it('starts the warm-ups and every pair with the other side when asked (E11k)', async () => {
    const { browser } = fakeBrowser();
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('home', pass)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:1' } },
      pairs: 2,
      firstSide: 'pr',
      diagnosticRuns: 1,
    });
    expect(result.runs.map((r) => `${r.kind} ${r.side} ${String(r.pair)}`)).toEqual([
      'warm-up pr -1',
      'warm-up base -1',
      'timing pr 0',
      'timing base 0',
      'timing base 1',
      'timing pr 1',
      'diagnostic base 0',
      'diagnostic pr 0',
    ]);
    expect(result.flows[0]?.status).toBe('measured');
  });

  it('records other sites during the warm-ups only, and puts the summary in the result (§13 C7)', async () => {
    const { browser } = fakeBrowser();
    const events: string[] = [];
    const summary = {
      hosts: [{ host: 'cdn.example', recorded: 1, replayed: 3, missed: 0 }],
      notes: [],
    };
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('home', pass)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:1' } },
      pairs: 2,
      onRun: (run) => events.push(`${run.kind} ${run.side}`),
      replay: {
        setRecording: (on) => events.push(on ? 'record' : 'replay only'),
        summary: () => summary,
      },
    });
    expect(events.slice(0, 4)).toEqual(['record', 'warm-up base', 'warm-up pr', 'replay only']);
    expect(events.filter((e) => e === 'record' || e === 'replay only')).toHaveLength(2);
    expect(result.replay).toEqual(summary);
  });

  it("sets each flow's status from its warm-ups, retrying a failed warm-up once (spec B)", async () => {
    const { browser } = fakeBrowser();
    let hiccups = 0;
    const hiccup: FlowBody = () =>
      hiccups++ === 0 ? Promise.reject(new Error('one-off')) : Promise.resolve();
    const result = await runComparison({
      settle: FAST_SETTLE,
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
      settle: FAST_SETTLE,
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

  it("shows a timing run's failure for what the timing runs decide, not a warm-up hiccup", async () => {
    const { browser } = fakeBrowser();
    let prRuns = 0;
    // The PR's first warm-up fails, its retry passes; then one timing run fails.
    const body: FlowBody = ({ baseURL }) => {
      if (!baseURL.includes('pr')) return Promise.resolve();
      prRuns++;
      if (prRuns === 1) return Promise.reject(new Error('warm-up hiccup'));
      if (prRuns === 4) return Promise.reject(new Error('real failure'));
      return Promise.resolve();
    };
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('home', body)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
      pairs: 10,
    });
    const [report] = result.flows;
    expect(report?.status).toBe('measured');
    expect(report?.failures).toEqual({ base: 0, pr: 1 });
    expect(report?.firstFailure.pr?.message).toBe('warm-up hiccup');
    expect(report?.firstTimingFailure).toEqual({ pr: { message: 'real failure' } });
  });

  it('fails a run that takes too long, and closes its browser context', async () => {
    const { browser, contexts } = fakeBrowser();
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('stuck', () => new Promise<void>(() => undefined))],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
      pairs: 2,
      runTimeoutMs: 20,
    });
    expect(result.flows[0]?.status).toBe('broken');
    expect(result.flows[0]?.firstFailure.base?.message).toMatch(/run timed out after 0.02 s/);
    expect(contexts.every((c) => c.closed)).toBe(true);
  });

  it("doesn't wait forever for a page's last paint", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // Every page hangs when asked for its last paint.
    const { browser } = fakeBrowser(() => new Promise(() => undefined));
    const state = { done: false };
    const comparison = runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('home', pass)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
      pairs: 2,
      diagnosticRuns: 0,
    }).finally(() => {
      state.done = true;
    });
    while (!state.done) await vi.advanceTimersByTimeAsync(5_000);
    const result = await comparison;
    // Six runs, each one waiting 5 s for its paint, well inside the 60 s run limit: all passed.
    expect(result.runs).toHaveLength(6);
    expect(result.runs.every((r) => r.failure === undefined)).toBe(true);
  });

  it('fails the current run on an error nothing awaited, instead of ending the process', async () => {
    const { browser, contexts } = fakeBrowser();
    // Vitest's own handlers would report the stray errors as test failures:
    // set them aside so only pairrun's see them, as in a real run.
    const vitestHandlers = {
      unhandledRejection: process.listeners('unhandledRejection'),
      uncaughtException: process.listeners('uncaughtException'),
    };
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('uncaughtException');
    try {
      const wait = (): Promise<void> =>
        new Promise((done) => {
          setTimeout(done, 50);
        });
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [
          // A Playwright call started without `await`, failing later.
          flow('forgot await', ({ baseURL }) => {
            if (baseURL.includes('pr')) void Promise.reject(new Error('no button on pr'));
            return wait();
          }),
          // An event handler that throws.
          flow('throws in a callback', ({ baseURL }) => {
            if (baseURL.includes('pr')) {
              setTimeout(() => {
                throw new Error('handler broke');
              }, 0);
            }
            return wait();
          }),
        ],
        sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
        pairs: 2,
      });
      expect(result.flows.map((f) => [f.name, f.status, f.firstFailure.pr?.message])).toEqual([
        ['forgot await', 'failed-in-pr', 'no button on pr'],
        ['throws in a callback', 'failed-in-pr', 'handler broke'],
      ]);
      expect(contexts.every((c) => c.closed)).toBe(true);
      // The handlers are gone once the comparison ends.
      expect(process.listenerCount('unhandledRejection')).toBe(0);
      expect(process.listenerCount('uncaughtException')).toBe(0);
    } finally {
      for (const listener of vitestHandlers.unhandledRejection) {
        process.on('unhandledRejection', listener);
      }
      for (const listener of vitestHandlers.uncaughtException) {
        process.on('uncaughtException', listener);
      }
    }
  });

  it("doesn't fail a passed run when closing its page rejects a call nothing awaited", async () => {
    // A real context's close rejects every call still waiting, such as a
    // waitForResponse that never matched, while the close is still going on.
    const waiting: (() => void)[] = [];
    const { browser } = fakeBrowser(undefined, () => {
      for (const reject of waiting.splice(0)) reject();
    });
    const handlers = process.listeners('unhandledRejection');
    const warnings = process.listeners('warning');
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('warning');
    const warned: string[] = [];
    process.on('warning', (warning) => warned.push(warning.message));
    try {
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [
          flow('home', () => {
            void new Promise<void>((_, reject) => {
              waiting.push(() => {
                reject(new Error('page.waitForResponse: Target page has been closed'));
              });
            });
            return Promise.resolve();
          }),
        ],
        sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
        pairs: 2,
        diagnosticRuns: 0,
      });
      expect(result.runs.every((r) => r.failure === undefined)).toBe(true);
      expect(warned.some((m) => m.includes('Target page has been closed'))).toBe(true);
    } finally {
      process.removeAllListeners('warning');
      for (const listener of handlers) process.on('unhandledRejection', listener);
      for (const listener of warnings) process.on('warning', listener);
    }
  });

  it('stops on Ctrl-C: cuts the run short, starts no other, and leaves the apps unfrozen', async () => {
    const { browser, contexts } = fakeBrowser();
    const stop = new AbortController();
    const hooks: string[] = [];
    const side = (name: 'base' | 'pr'): SideTarget => ({
      url: `http://${name}.test:1`,
      beforeRun: () => {
        hooks.push(`before ${name}`);
        return Promise.resolve({});
      },
      afterRun: () => {
        hooks.push(`after ${name}`);
        return Promise.resolve();
      },
    });
    const runs: RunRecord[] = [];
    let started = 0;
    const comparison = runComparison({
      settle: FAST_SETTLE,
      browser,
      // The third run (base's first timing run, after one warm-up per side) is stopped while it runs.
      flows: [
        flow('home', () => {
          started++;
          if (started === 3) stop.abort();
          return started === 3 ? new Promise<void>(() => undefined) : Promise.resolve();
        }),
      ],
      sides: { base: side('base'), pr: side('pr') },
      pairs: 2,
      onRun: (run) => runs.push(run),
      signal: stop.signal,
    });
    await expect(comparison).rejects.toThrow('pairrun: stopped');
    // Two runs finished and were recorded; the stopped one wasn't, and nothing ran after it.
    expect(runs).toHaveLength(2);
    expect(started).toBe(3);
    expect(hooks).toEqual(['before base', 'after base', 'before pr', 'after pr', 'before base']);
    expect(contexts.every((c) => c.closed)).toBe(true);
  });

  it("doesn't start at all when it's already stopped", async () => {
    const { browser, contexts } = fakeBrowser();
    const stop = new AbortController();
    stop.abort();
    await expect(
      runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('home', pass)],
        sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } },
        pairs: 2,
        signal: stop.signal,
      }),
    ).rejects.toThrow('pairrun: stopped');
    expect(contexts).toHaveLength(0);
  });

  it('shares one stray-error capture between nested users', () => {
    const before = process.listenerCount('unhandledRejection');
    const outer = catchStrayErrors();
    const inner = catchStrayErrors();
    // One listener for both, so an error isn't handled twice.
    expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
    inner.remove();
    inner.remove();
    expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
    outer.remove();
    expect(process.listenerCount('unhandledRejection')).toBe(before);
  });

  it('warns about an exception outside any run that no run was left to throw', () => {
    const vitest = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const strays = catchStrayErrors();
      for (const listener of process.listeners('uncaughtException')) {
        listener(new Error('late'), 'uncaughtException');
      }
      strays.remove();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/outside any run: late/));
    } finally {
      warn.mockRestore();
      for (const listener of vitest) process.on('uncaughtException', listener);
    }
  });

  describe('checkpoints (E7b, E7d)', () => {
    const sides = { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:2' } };
    const timingPairs = (result: ComparisonResult, flowName: string): number[] => [
      ...new Set(
        result.runs.filter((r) => r.kind === 'timing' && r.flow === flowName).map((r) => r.pair),
      ),
    ];

    it('stops at a checkpoint when decide says so, after whole rounds of flows', async () => {
      const { browser } = fakeBrowser();
      const seen: { pairs: number; flows: string[]; timing: number }[] = [];
      const events: CheckpointEvent[] = [];
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('home', pass), flow('cart', pass)],
        sides,
        pairs: 6,
        diagnosticRuns: 1,
        checkpoints: {
          at: [2, 4, 6],
          decide: (soFar) => {
            seen.push({
              pairs: soFar.pairs,
              flows: soFar.flows.map((f) => f.name),
              timing: soFar.runs.filter((r) => r.kind === 'timing').length,
            });
            return soFar.pairs === 4
              ? { stop: true, reason: 'all-decided', undecided: [] }
              : { stop: false, undecided: ['home · LCP'] };
          },
          onCheckpoint: (event) => events.push(event),
        },
      });
      // Every flow did each pair index on both sides before each checkpoint.
      expect(seen).toEqual([
        { pairs: 2, flows: ['home', 'cart'], timing: 8 },
        { pairs: 4, flows: ['home', 'cart'], timing: 16 },
      ]);
      expect(result.pairs).toBe(4);
      expect(timingPairs(result, 'home')).toEqual([0, 1, 2, 3]);
      expect(timingPairs(result, 'cart')).toEqual([0, 1, 2, 3]);
      expect(result.stop).toEqual({
        reason: 'all-decided',
        checkedAt: [2, 4],
        checkpoints: [2, 4, 6],
        undecided: [],
      });
      expect(events).toEqual([
        { pairs: 2, next: 4, undecided: ['home · LCP'] },
        { pairs: 4, reason: 'all-decided', undecided: [] },
      ]);
      // The ABBA order carries on across the checkpoint, and diagnostic runs come after.
      const order = result.runs
        .filter((r) => r.kind === 'timing' && r.flow === 'home')
        .map((r) => r.side);
      expect(order).toEqual(['base', 'pr', 'pr', 'base', 'base', 'pr', 'pr', 'base']);
      expect(result.runs.filter((r) => r.kind === 'diagnostic')).toHaveLength(4);
      expect(result.flows[0]?.runs).toEqual({ base: 4, pr: 4 });
    });

    it('runs to the last checkpoint, keeping only what is still open there', async () => {
      const { browser } = fakeBrowser();
      const asked: number[] = [];
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('home', pass)],
        sides,
        pairs: 4,
        diagnosticRuns: 0,
        checkpoints: {
          at: [2, 3, 4],
          decide: (soFar) => {
            asked.push(soFar.pairs);
            // At the last one, a stop says nothing: the run ends there anyway.
            return soFar.pairs === 4
              ? { stop: true, reason: 'all-decided', undecided: ['home · LCP'] }
              : { stop: false };
          },
        },
      });
      expect(asked).toEqual([2, 3, 4]);
      expect(result.pairs).toBe(4);
      expect(result.stop).toEqual({
        reason: 'last-checkpoint',
        checkedAt: [2, 3, 4],
        checkpoints: [2, 3, 4],
        undecided: ['home · LCP'],
      });
    });

    it('stops when the next checkpoint would end past the deadline', async () => {
      const { browser } = fakeBrowser();
      const events: CheckpointEvent[] = [];
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('home', pass)],
        sides,
        pairs: 40,
        diagnosticRuns: 0,
        checkpoints: {
          at: [2, 40],
          decide: () => ({ stop: false, undecided: ['home · LCP'] }),
          // Already past: whatever the runs take, 38 more pairs don't fit.
          deadline: Date.now() - 1,
          onCheckpoint: (event) => events.push(event),
        },
      });
      expect(result.pairs).toBe(2);
      expect(result.stop).toMatchObject({
        reason: 'time-cap',
        checkedAt: [2],
        undecided: ['home · LCP'],
      });
      expect(events).toEqual([{ pairs: 2, reason: 'time-cap', undecided: ['home · LCP'] }]);
    });

    it('judges flaky against the checkpoint reached so far', async () => {
      const { browser } = fakeBrowser();
      let prRuns = 0;
      // Passes its warm-up, then fails its 5th and 15th PR timing runs.
      const shaky: FlowBody = ({ baseURL }) => {
        if (!baseURL.includes('pr')) return Promise.resolve();
        prRuns++;
        return prRuns === 6 || prRuns === 16
          ? Promise.reject(new Error('flake'))
          : Promise.resolve();
      };
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('shaky', shaky)],
        sides,
        pairs: 20,
        diagnosticRuns: 0,
        // 1 failure allowed by 10 pairs, 2 by 20: never flaky.
        checkpoints: { at: [10, 20], decide: () => ({ stop: false }) },
      });
      expect(result.flows[0]?.status).toBe('measured');
      expect(result.flows[0]?.failures.pr).toBe(2);
      expect(result.pairs).toBe(20);
    });

    it('refuses checkpoints that are out of order or miss the planned pairs', async () => {
      const { browser } = fakeBrowser();
      const run = (at: number[]): Promise<unknown> =>
        runComparison({
          settle: FAST_SETTLE,
          browser,
          flows: [],
          sides,
          pairs: 40,
          checkpoints: { at, decide: () => ({ stop: false }) },
        });
      await expect(run([20, 30])).rejects.toThrow(/ending at pairs \(40\)/);
      await expect(run([30, 20, 40])).rejects.toThrow(/ascending/);
      await expect(run([])).rejects.toThrow(/checkpoints/);
      await expect(run([1, 40])).rejects.toThrow(/at least 2/);
    });
  });

  it('estimates the rest of a run from each flow’s median run (E7d)', () => {
    const runMs = new Map([
      ['home', 1_000],
      ['cart', 2_000],
    ]);
    // 10 more pairs: (1 s + 2 s) × 2 sides × 10 = 60 s; 2 diagnostic runs per side, 1.5× slower:
    // (1 + 2) × 2 × 2 × 1.5 = 18 s; memory on cart, 5 runs per side of 6 loops: 2 × 6 × 5 × 2 = 120 s.
    expect(
      estimateRemainingMs({
        runMs,
        morePairs: 10,
        diagnosticRuns: 2,
        memory: { flow: 'cart', runs: 5, loops: 6 },
      }),
    ).toBe(198_000);
    expect(estimateRemainingMs({ runMs, morePairs: 0, diagnosticRuns: 0 })).toBe(0);
    // A memory flow that isn't measured adds nothing.
    expect(
      estimateRemainingMs({
        runMs,
        morePairs: 0,
        diagnosticRuns: 0,
        memory: { flow: 'gone', runs: 5, loops: 6 },
      }),
    ).toBe(0);
    // The load run (§13 D5): 8 pairs and a warm-up, 2 sides, 5 s each: 90 s.
    expect(
      estimateRemainingMs({
        runMs,
        morePairs: 0,
        diagnosticRuns: 0,
        load: { pairs: 8, seconds: 5 },
      }),
    ).toBe(90_000);
  });

  it('refuses fewer than 2 pairs', async () => {
    const { browser } = fakeBrowser();
    await expect(
      runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [],
        sides: { base: { url: 'http://a.test' }, pr: { url: 'http://b.test' } },
        pairs: 1,
      }),
    ).rejects.toThrow(/at least 2/);
  });

  /** A whole request, fired on the fake context a flow got. */
  const fire = (context: unknown, url: string, resourceType?: string): void => {
    const { emit } = context as { emit: (event: string, payload: unknown) => void };
    const request = {
      method: () => 'GET',
      url: () => url,
      headers: () => ({ cookie: 'sid=secret', accept: '*/*' }),
      ...(resourceType === undefined ? {} : { resourceType: () => resourceType }),
    };
    emit('request', request);
    emit('response', {
      status: () => 200,
      headers: () => ({ 'set-cookie': 'sid=secret', 'content-type': 'text/html' }),
      request: () => request,
    });
    emit('requestfinished', request);
  };

  const stepped: FlowBody = async ({ context, baseURL }) => {
    fire(context, `${baseURL}/before`);
    await runStep('open shop', () => {
      fire(context, `${baseURL}/`);
      fire(context, `${baseURL}/api/cart?token=secret`);
    });
    await runStep('open product', async () => {
      await runStep('inner', () => {
        fire(context, `${baseURL}/products/7`);
      });
    });
  };

  it('files requests under the top-level step they were made in (D2)', async () => {
    const { browser } = fakeBrowser();
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('browse', stepped)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:1' } },
      pairs: 2,
    });
    for (const run of result.runs) {
      expect(run.metrics?.requests).toBe(4);
      expect(run.metrics?.steps?.map((s) => [s.step, s.requests.map((r) => r.key)])).toEqual([
        ['', ['GET /before']],
        ['open shop', ['GET /', 'GET /api/cart?token']],
        ['open product', ['GET /products/:id']],
      ]);
    }
  });

  it('ends each step with the settle wait, counted in the step', async () => {
    const { browser } = fakeBrowser();
    const result = await runComparison({
      settle: { quietMs: 40, extraMs: 20 },
      browser,
      flows: [flow('browse', stepped)],
      sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:1' } },
      pairs: 1,
      mode: 'quick',
    });
    const [first] = result.runs;
    const duration = (name: string): number =>
      first?.steps.find((step) => step.name === name)?.duration ?? 0;
    expect(duration('open shop')).toBeGreaterThanOrEqual(55);
    expect(duration('open product')).toBeGreaterThanOrEqual(55);
    // The nested step doesn't wait again.
    expect(duration('inner')).toBeLessThan(40);
  });

  /** A fake database probe: it writes down what the run loop asks of it. */
  const fakeQueries = (
    calls: string[],
    finish: () => Promise<RunQueries | undefined>,
  ): (() => QueryRecorder) => {
    return () => {
      calls.push('begin');
      return {
        mark: (step) => {
          calls.push(`mark "${step}"`);
        },
        finish: (requests) => {
          calls.push(`finish with ${requests.map((request) => request.key).join(', ')}`);
          return finish();
        },
      };
    };
  };

  const QUERIES: RunQueries = {
    steps: [{ step: 'open shop', queries: [{ sql: 'SELECT ?', count: 2, ms: 1 }], ms: 1 }],
  };

  it('marks every top-level step for the database probe, and adds its queries to the metrics (D3)', async () => {
    const { browser } = fakeBrowser();
    const calls: string[] = [];
    // The steps of `stepped`, then one request from the page's own code, which could run queries.
    const withApiCall: FlowBody = async (fixtures) => {
      await stepped(fixtures);
      fire(fixtures.context, `${fixtures.baseURL}/api/stock`, 'fetch');
    };
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('browse', withApiCall)],
      sides: {
        base: {
          url: 'http://base.test:1',
          queries: fakeQueries(calls, () => Promise.resolve(QUERIES)),
        },
        // A side without a database probe.
        pr: { url: 'http://pr.test:1', queries: () => undefined },
      },
      pairs: 1,
      mode: 'quick',
    });
    const [base, pr] = result.runs.filter((run) => run.kind === 'timing');
    expect(base?.metrics?.queries).toEqual(QUERIES);
    expect(pr?.metrics).toBeDefined();
    expect(pr?.metrics?.queries).toBeUndefined();
    // One warm-up and one timing run on base, each: a mark where a step starts, '' where it ends.
    const oneRun = [
      'begin',
      'mark "open shop"',
      'mark ""',
      'mark "open product"',
      'mark ""',
      // The requests that could have run queries (spec F1); files the page loads are left out.
      'finish with GET /api/stock',
    ];
    expect(calls).toEqual([...oneRun, ...oneRun]);
  });

  it('never fails a run because of the database probe', async () => {
    const { browser } = fakeBrowser();
    const broken = (): never => {
      throw new Error('the log is gone');
    };
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('browse', stepped)],
      sides: {
        // Starting the recording throws.
        base: { url: 'http://base.test:1', queries: broken },
        // Marking throws, and finishing rejects.
        pr: {
          url: 'http://pr.test:1',
          queries: () => ({
            mark: broken,
            finish: () => Promise.reject(new Error('the log is gone')),
          }),
        },
      },
      pairs: 1,
      mode: 'quick',
    });
    for (const run of result.runs) {
      expect(run.failure).toBeUndefined();
      expect(run.metrics?.requests).toBe(4);
      expect(run.metrics?.queries).toBeUndefined();
    }
  });

  it('stops the recording of a failed flow, and throws its queries away', async () => {
    const { browser } = fakeBrowser();
    const calls: string[] = [];
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('checkout', failOn('pr'))],
      sides: {
        base: { url: 'http://base.test:1' },
        pr: {
          url: 'http://pr.test:1',
          queries: fakeQueries(calls, () => Promise.resolve(QUERIES)),
        },
      },
      pairs: 1,
      mode: 'quick',
    });
    const failed = result.runs.filter((run) => run.side === 'pr');
    expect(failed.length).toBeGreaterThan(0);
    for (const run of failed) {
      expect(run.failure?.message).toMatch(/no button on pr/);
      expect(run.metrics).toBeUndefined();
    }
    expect(calls.filter((call) => call === 'begin').length).toBe(failed.length);
    expect(calls.filter((call) => call.startsWith('finish')).length).toBe(failed.length);
  });

  it('starts and takes server coverage around diagnostic runs only, and never fails a run for it (B6h)', async () => {
    const { browser } = fakeBrowser();
    const calls: string[] = [];
    const coverage = { ran: { 'src/a.ts': [[1, 3]] as [number, number][] }, loaded: ['src/a.ts'] };
    const profile = { durationMs: 10, samples: 40, busyMs: 9, functions: [], packages: {} };
    const result = await runComparison({
      settle: FAST_SETTLE,
      browser,
      flows: [flow('browse', stepped)],
      sides: {
        base: {
          url: 'http://base.test:1',
          beforeRun: () => {
            calls.push('before');
            return Promise.resolve({});
          },
          afterRun: () => {
            calls.push('after');
            return Promise.resolve();
          },
          serverCoverage: {
            start: () => {
              calls.push('start');
              return Promise.resolve();
            },
            take: () => {
              calls.push('take');
              return Promise.resolve({ coverage, profile });
            },
          },
        },
        pr: {
          url: 'http://pr.test:1',
          serverCoverage: {
            start: () => Promise.reject(new Error('no receiver')),
            take: () => Promise.reject(new Error('never asked')),
          },
        },
      },
      pairs: 2,
      diagnosticRuns: 1,
    });
    for (const run of result.runs) {
      expect(run.failure).toBeUndefined();
      expect(run.serverCoverage).toEqual(
        run.kind === 'diagnostic' && run.side === 'base' ? coverage : undefined,
      );
      expect(run.serverProfile).toEqual(
        run.kind === 'diagnostic' && run.side === 'base' ? profile : undefined,
      );
    }
    // Warm-up and 2 timing runs: no coverage; the diagnostic run: start after beforeRun, take before afterRun.
    expect(calls).toEqual([
      ...['before', 'after'],
      ...['before', 'after', 'before', 'after'],
      ...['before', 'start', 'take', 'after'],
    ]);
  });

  it('quick mode: no diagnostic runs, one run per side allowed, network files saved scrubbed', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'pairrun-quick-'));
    try {
      const { browser } = fakeBrowser();
      const result = await runComparison({
        settle: FAST_SETTLE,
        browser,
        flows: [flow('browse', stepped)],
        sides: { base: { url: 'http://base.test:1' }, pr: { url: 'http://pr.test:1' } },
        pairs: 1,
        mode: 'quick',
        outDir,
      });
      expect(result.runs.map((run) => `${run.kind} ${run.side}`)).toEqual([
        'warm-up base',
        'warm-up pr',
        'timing base',
        'timing pr',
      ]);
      // Warm-ups save nothing; each timing run saves its network file.
      expect(result.runs.map((run) => run.har !== undefined)).toEqual([false, false, true, true]);
      const har = result.runs[2]?.har ?? '';
      expect(existsSync(har)).toBe(true);
      const text = readFileSync(har, 'utf8');
      expect(text).not.toContain('secret');
      const { log } = JSON.parse(text) as {
        log: { entries: { _step: string; request: { url: string } }[] };
      };
      expect(log.entries.map((entry) => [entry._step, entry.request.url])).toEqual([
        ['', 'http://base.test:1/before'],
        ['open shop', 'http://base.test:1/'],
        ['open shop', 'http://base.test:1/api/cart'],
        ['open product', 'http://base.test:1/products/7'],
      ]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
