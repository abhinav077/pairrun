/**
 * Two-URL comparison (spec J4): someone else started the base and PR apps, and
 * pairrun runs each flow against both URLs with the shared loop (run-loop.ts).
 * There's no database to reset and no app to freeze; everything else is the
 * same as comparing two commits.
 */

import { launchBrowser } from './browser.js';
import { loadFlows } from './load-flows.js';
import { runComparison, type ComparisonResult, type RunRecord } from './run-loop.js';

export interface CompareOptions {
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly flowFile: string;
  readonly pairs: number;
  /** Hosts never blocked (C12). */
  readonly allow?: readonly string[];
  /** Where failure screenshots and traces are saved. */
  readonly outDir?: string;
  /** Called after every run, warm-ups and diagnostic runs included. */
  readonly onRun?: (run: RunRecord) => void;
}

export interface CompareRunResult extends ComparisonResult {
  /** "chromium 159.0…" or "chrome 158.0…". */
  readonly browser: string;
}

export async function compareUrls(options: CompareOptions): Promise<CompareRunResult> {
  const flows = await loadFlows(options.flowFile);
  const { browser, description } = await launchBrowser();
  try {
    const result = await runComparison({
      browser,
      flows,
      sides: { base: { url: options.baseUrl }, pr: { url: options.prUrl } },
      pairs: options.pairs,
      ...(options.allow === undefined ? {} : { allow: options.allow }),
      ...(options.outDir === undefined ? {} : { outDir: options.outDir }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
    });
    return { ...result, browser: description };
  } finally {
    await browser.close();
  }
}
