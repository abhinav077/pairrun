/**
 * Two-URL comparison (spec J4): run each flow against the base URL and the PR
 * URL in alternating pairs (C3), with one discarded warm-up per side (C4) and a
 * fresh browser context for every run (C5).
 */

import { RunCollector, type RunMetrics } from '@pairrun/probes';
import type { Browser, Page } from '@playwright/test';

import { launchBrowser } from './browser.js';
import { withStepRecorder, type Flow, type StepTiming } from './flow-api.js';
import { loadFlows } from './load-flows.js';

export type Side = 'base' | 'pr';

export interface RunRecord {
  readonly flow: string;
  readonly side: Side;
  /** Pair index from 0, or -1 for the warm-up run. */
  readonly pair: number;
  /** Position in the whole sequence of runs, from 0. */
  readonly sequence: number;
  readonly metrics: RunMetrics;
  readonly steps: readonly StepTiming[];
  /** Wall time of the whole run, ms. */
  readonly duration: number;
}

export interface CompareOptions {
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly flowFile: string;
  readonly pairs: number;
  /** Called after every run, warm-ups included. */
  readonly onRun?: (run: RunRecord) => void;
}

export interface CompareRunResult {
  readonly flows: readonly string[];
  readonly browser: string;
  readonly pairs: number;
  /** Every run in order, warm-ups included (pair -1). */
  readonly runs: readonly RunRecord[];
}

/**
 * The side order for each pair: base first on even pairs, PR first on odd ones,
 * which gives the ABBA sequence base, PR, PR, base, base, PR… (spec C3).
 */
export function pairOrder(pair: number): readonly [Side, Side] {
  return pair % 2 === 0 ? ['base', 'pr'] : ['pr', 'base'];
}

export class FlowFailedError extends Error {
  constructor(
    readonly flow: string,
    readonly side: Side,
    readonly url: string,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Flow "${flow}" failed on ${side} (${url}): ${reason}`, { cause });
    this.name = 'FlowFailedError';
  }
}

export async function compareUrls(options: CompareOptions): Promise<CompareRunResult> {
  if (!Number.isInteger(options.pairs) || options.pairs < 2) {
    throw new Error(`--pairs must be a whole number of at least 2, got ${String(options.pairs)}`);
  }
  const urls: Record<Side, string> = { base: options.baseUrl, pr: options.prUrl };
  const flows = await loadFlows(options.flowFile);
  const { browser, description } = await launchBrowser();
  const runs: RunRecord[] = [];

  const run = async (flow: Flow, side: Side, pair: number): Promise<void> => {
    const record = await runOnce(browser, flow, side, urls[side], pair, runs.length);
    runs.push(record);
    options.onRun?.(record);
  };

  try {
    for (const flow of flows) {
      await run(flow, 'base', -1);
      await run(flow, 'pr', -1);
    }
    for (let pair = 0; pair < options.pairs; pair++) {
      for (const flow of flows) {
        for (const side of pairOrder(pair)) await run(flow, side, pair);
      }
    }
  } finally {
    await browser.close();
  }
  return { flows: flows.map((f) => f.name), browser: description, pairs: options.pairs, runs };
}

async function runOnce(
  browser: Browser,
  flow: Flow,
  side: Side,
  url: string,
  pair: number,
  sequence: number,
): Promise<RunRecord> {
  const context = await browser.newContext({ baseURL: url });
  context.setDefaultTimeout(30_000);
  const collector = new RunCollector(new URL(url).origin);
  const steps: StepTiming[] = [];
  const started = performance.now();
  try {
    await collector.attach(context);
    const page = await context.newPage();
    try {
      await withStepRecorder(steps, () => flow.body({ page, context, browser, baseURL: url }));
    } catch (error) {
      throw new FlowFailedError(flow.name, side, url, error);
    }
    await settle(context.pages());
  } finally {
    await context.close();
  }
  return {
    flow: flow.name,
    side,
    pair,
    sequence,
    metrics: collector.metrics(),
    steps,
    duration: performance.now() - started,
  };
}

/** Let the last paint happen and its metric reports reach Node. */
async function settle(pages: readonly Page[]): Promise<void> {
  for (const page of pages) {
    if (page.isClosed()) continue;
    // A string, because this package is compiled without the DOM types.
    await page.evaluate(
      'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0))))',
    );
  }
}
