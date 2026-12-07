/**
 * `pairrun compare --base-url <url> --pr-url <url> --flow <file> [--pairs 20]`
 * (spec J4): runs the flows against both URLs, prints the comment, saves the
 * raw samples, and sets the exit code (spec J7).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { analyzeComparison, type ComparisonAnalysis, type Outcome } from '@pairrun/analysis';
import { formatComment } from '@pairrun/report';
import { compareUrls, type CompareRunResult, type RunRecord } from '@pairrun/runner';
import { logShiftToPercent } from '@pairrun/stats';

/** Exit codes (spec J7). */
export const EXIT = {
  pass: 0,
  regression: 1,
  inconclusive: 2,
  error: 3,
  config: 4,
} as const;

export const RESULT_SCHEMA = 1;
export const DEFAULT_PAIRS = 20;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface CompareArgs {
  readonly baseUrl: string;
  readonly prUrl: string;
  readonly flowFile: string;
  readonly pairs: number;
  readonly json: boolean;
  readonly outDir: string;
}

export const COMPARE_USAGE = `Usage: pairrun compare --base-url <url> --pr-url <url> --flow <file> [options]

Runs the flow against both URLs in alternating pairs and prints the verdict.

Options:
  --base-url <url>   the base version of the app
  --pr-url <url>     the PR version of the app
  --flow <file>      a Playwright test file; each test(...) is one flow
  --pairs <n>        number of base/PR pairs (default ${String(DEFAULT_PAIRS)})
  --out <dir>        where raw samples are saved (default .pairrun)
  --json             print the result as JSON instead of the comment
  -h, --help         show this help

Exit codes: 0 pass (or warnings only), 1 blocking regression, 2 inconclusive,
3 pairrun error, 4 bad options.`;

export function parseCompareArgs(argv: readonly string[]): CompareArgs | 'help' {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        'base-url': { type: 'string' },
        'pr-url': { type: 'string' },
        flow: { type: 'string' },
        pairs: { type: 'string' },
        out: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error));
  }
  const v = parsed.values;
  if (v.help === true) return 'help';

  const missing = (['base-url', 'pr-url', 'flow'] as const).filter((k) => v[k] === undefined);
  if (missing.length > 0) {
    throw new ConfigError(`Missing ${missing.map((k) => `--${k}`).join(', ')}`);
  }
  const pairs = v.pairs === undefined ? DEFAULT_PAIRS : Number(v.pairs);
  if (!Number.isInteger(pairs) || pairs < 2 || pairs > 1000) {
    throw new ConfigError(`--pairs must be a whole number from 2 to 1000, got "${v.pairs ?? ''}"`);
  }
  return {
    baseUrl: checkUrl('--base-url', v['base-url'] ?? ''),
    prUrl: checkUrl('--pr-url', v['pr-url'] ?? ''),
    flowFile: v.flow ?? '',
    pairs,
    json: v.json === true,
    outDir: v.out ?? '.pairrun',
  };
}

function checkUrl(flag: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${flag} is not a URL: "${value}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${flag} must be an http or https URL: "${value}"`);
  }
  return url.href;
}

export interface CompareIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export async function runCompare(args: CompareArgs, io: CompareIo): Promise<number> {
  const started = Date.now();
  const totalRuns = (args.pairs + 1) * 2; // per flow, warm-ups included
  const progress = (run: RunRecord): void => {
    const label = run.pair < 0 ? 'warm-up' : `pair ${String(run.pair + 1)}/${String(args.pairs)}`;
    const lcp = run.metrics.lcp === undefined ? '—' : `${String(Math.round(run.metrics.lcp))} ms`;
    io.stderr(
      `  [${String(run.sequence + 1).padStart(3)}/${String(totalRuns)}] ${run.flow} · ${label} · ${run.side.padEnd(4)} LCP ${lcp}\n`,
    );
  };

  io.stderr(`pairrun: ${String(args.pairs)} pairs, base ${args.baseUrl} vs PR ${args.prUrl}\n`);
  const result = await compareUrls({
    baseUrl: args.baseUrl,
    prUrl: args.prUrl,
    flowFile: args.flowFile,
    pairs: args.pairs,
    onRun: progress,
  });
  const analysis = analyzeComparison(result.runs, { seed: `${args.baseUrl} ${args.prUrl}` });
  const durationMs = Date.now() - started;
  const rawPath = saveResult(args, result, analysis, durationMs);

  if (args.json) {
    io.stdout(`${JSON.stringify(resultJson(args, result, analysis, durationMs), null, 2)}\n`);
  } else {
    io.stdout(
      formatComment(analysis, {
        pairs: result.pairs,
        browser: result.browser,
        baseUrl: args.baseUrl,
        prUrl: args.prUrl,
        durationMs,
        rawPath,
      }),
    );
    io.stdout(`\n${summaryLine(analysis)}\n`);
  }
  return exitCodeFor(analysis.outcome);
}

export function exitCodeFor(outcome: Outcome): number {
  return EXIT[outcome];
}

/** One plain line for the terminal, e.g. `⛔ LCP regression in "home page": +302 ms (+1,078%)`. */
export function summaryLine(analysis: ComparisonAnalysis): string {
  const regressions = analysis.results.filter(
    (r) => r.kind === 'timing' && r.verdict === 'regression',
  );
  if (regressions.length > 0) {
    return regressions
      .map((r) => {
        if (r.kind !== 'timing') return '';
        if (r.scale === 'diff')
          return `⛔ ${r.metric} regression in "${r.flow}": +${r.shift.toFixed(3)}`;
        const ms = Math.round(r.base * (Math.exp(r.shift) - 1));
        const pct = Math.round(logShiftToPercent(r.shift)).toLocaleString('en-US');
        return `⛔ ${r.metric} regression in "${r.flow}": +${ms.toLocaleString('en-US')} ms (+${pct}%)`;
      })
      .join('\n');
  }
  if (analysis.outcome === 'inconclusive') {
    return '❔ Inconclusive: not enough evidence either way (see the table above).';
  }
  const catches = analysis.results.flatMap((r) =>
    r.kind === 'timing' && r.metric === 'LCP'
      ? [`LCP ${logShiftToPercent(r.delta).toFixed(1)}% in "${r.flow}"`]
      : [],
  );
  return `✅ Pass. Smallest change this run could catch: ${catches.join(', ') || 'see the table above'}.`;
}

function resultJson(
  args: CompareArgs,
  result: CompareRunResult,
  analysis: ComparisonAnalysis,
  durationMs: number,
): unknown {
  return {
    schema: RESULT_SCHEMA,
    mode: 'urls',
    baseUrl: args.baseUrl,
    prUrl: args.prUrl,
    flowFile: args.flowFile,
    pairs: result.pairs,
    browser: result.browser,
    durationMs,
    outcome: analysis.outcome,
    results: analysis.results,
    skipped: analysis.skipped,
    runs: result.runs,
  };
}

/** Save every sample and the analysis, so every printed number can be traced (working rule 4). */
function saveResult(
  args: CompareArgs,
  result: CompareRunResult,
  analysis: ComparisonAnalysis,
  durationMs: number,
): string {
  const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\..+$/, '');
  const dir = join(args.outDir, `compare-${stamp}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'result.json');
  writeFileSync(
    file,
    `${JSON.stringify(resultJson(args, result, analysis, durationMs), null, 2)}\n`,
  );
  return relative(process.cwd(), file) || file;
}
