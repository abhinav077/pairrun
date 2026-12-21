/**
 * Two-URL comparison (spec J4): someone else started the base and PR apps, and
 * pairrun runs each flow against both URLs with the shared loop (run-loop.ts).
 * There's no database to reset and no app to freeze; everything else is the
 * same as comparing two commits.
 *
 * `signal` stops it early (Ctrl-C): the browser closes at once, so the run in
 * progress ends, and the promise rejects with the signal's reason.
 */

import { launchBrowser } from './browser.js';
import { loadFlows } from './load-flows.js';
import type { MemoryEvidenceWanted, MemoryReport, MemoryRunRecord } from './memory-loop.js';
import type { LoadConfig } from '@pairrun/config';

import type { BurstResult } from './load.js';
import { replayChromeArgs, startReplayServer } from './replay.js';
import { hostResolverRules } from './study.js';
import {
  runComparison,
  type CheckpointOptions,
  type ComparisonResult,
  type RunMode,
  type RunRecord,
} from './run-loop.js';

export interface CompareOptions {
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly flowFile: string;
  /** Pairs to run; with checkpoints, the last checkpoint. */
  readonly pairs: number;
  /** Checkpoints (spec E7b): stop early when the answer is clear. Full mode only. */
  readonly checkpoints?: CheckpointOptions;
  /** `quick`: counts only (spec J6). Default `full`. */
  readonly mode?: RunMode;
  /** Hosts never blocked (C12). */
  readonly allow?: readonly string[];
  /** The load run's settings (spec §13 D5), when there's one. */
  readonly load?: LoadConfig;
  /** Other sites blocked (C12, the default) or recorded and replayed (spec §13 C7). */
  readonly thirdParty?: 'block' | 'replay';
  /** Where failure screenshots and traces are saved. */
  readonly outDir?: string;
  /** Called after every run, warm-ups and diagnostic runs included. */
  readonly onRun?: (run: RunRecord) => void;
  /** The memory check (D4.1) on the file's first flow. Full mode only. Default true. */
  readonly memory?: boolean;
  /** Called after every memory run. */
  readonly onMemoryRun?: (run: MemoryRunRecord) => void;
  /** Called after every load burst (§13 D5). */
  readonly onLoadBurst?: (burst: BurstResult) => void;
  /** Where growth is suspected after the memory runs, an evidence run records what stays (§13 F4). */
  readonly memoryEvidence?: (report: MemoryReport) => MemoryEvidenceWanted;
  /** Stops the comparison early (Ctrl-C). */
  readonly signal?: AbortSignal;
}

export interface CompareRunResult extends ComparisonResult {
  /** "chromium 159.0…" or "chrome 158.0…". */
  readonly browser: string;
}

export async function compareUrls(options: CompareOptions): Promise<CompareRunResult> {
  const { signal } = options;
  signal?.throwIfAborted();
  const flows = await loadFlows(options.flowFile);
  signal?.throwIfAborted();
  // pairrun handles Ctrl-C itself when it's given a signal, the same way for
  // both modes, instead of letting Playwright end the whole process.
  // Other sites are blocked by name (C12): everything but the two apps' hosts and --allow.
  const appHosts = [options.baseUrl, options.prUrl].map((url) => new URL(url).hostname);
  const keep = [...new Set([...appHosts, ...(options.allow ?? [])])];
  // With replay (§13 C7), other sites' ports 443 and 80 go to the replay server instead.
  const replay = options.thirdParty === 'replay' ? await startReplayServer() : undefined;
  const launched = await launchBrowser({
    handleSignals: signal === undefined,
    args: replay === undefined ? [hostResolverRules(keep)] : replayChromeArgs(replay, keep),
  }).catch(async (error: unknown) => {
    await replay?.close();
    throw error;
  });
  const { browser, description } = launched;
  const closeBrowser = (): void => {
    void browser.close();
  };
  signal?.addEventListener('abort', closeBrowser, { once: true });
  try {
    signal?.throwIfAborted();
    const result = await runComparison({
      browser,
      flows,
      sides: { base: { url: options.baseUrl }, pr: { url: options.prUrl } },
      pairs: options.pairs,
      block: 'dns',
      ...(replay === undefined ? {} : { replay }),
      ...(options.load === undefined ? {} : { load: options.load }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.allow === undefined ? {} : { allow: options.allow }),
      ...(options.outDir === undefined ? {} : { outDir: options.outDir }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      ...(options.checkpoints === undefined || options.mode === 'quick'
        ? {}
        : { checkpoints: options.checkpoints }),
      ...(options.memory === false || flows[0] === undefined
        ? {}
        : {
            memory: {
              flow: flows[0],
              ...(options.memoryEvidence === undefined
                ? {}
                : { wantEvidence: options.memoryEvidence }),
            },
          }),
      ...(options.onMemoryRun === undefined ? {} : { onMemoryRun: options.onMemoryRun }),
      ...(options.onLoadBurst === undefined ? {} : { onLoadBurst: options.onLoadBurst }),
      ...(signal === undefined ? {} : { signal }),
    });
    // A run cut short by Ctrl-C is not a result.
    signal?.throwIfAborted();
    return { ...result, browser: description };
  } finally {
    signal?.removeEventListener('abort', closeBrowser);
    await browser.close();
    await replay?.close();
  }
}
