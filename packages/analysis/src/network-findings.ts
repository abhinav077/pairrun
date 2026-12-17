/**
 * What the PR changed on the network and which errors it added (spec D2),
 * from the exact counts each run recorded per step. There are no statistics
 * here: a finding is reported only when it shows in **every** PR run and in
 * **no** base run (errors: in at least half of the PR runs and no base run),
 * so one odd run on either side never makes a finding.
 *
 * - N+1 API calls (D2.3): 5 or more `fetch`/XHR requests to one URL in a step
 *   where base made at most 1. Blocks. Files the page loads (scripts, images)
 *   never count: a PR that splits its code into more chunks is not an N+1.
 * - Duplicate requests (D2.2): the very same request made twice or more in a
 *   step, more often than on base.
 * - New and removed requests (D2.1), and more or fewer of one.
 * - Transfer size (D2.4): every PR run downloads more in a step than every
 *   base run, by at least 10% and 50 KB. Text responses over 1 KB without
 *   compression, and a lost `Cache-Control` or `ETag` header.
 * - New third-party domains (D2.5).
 * - Large render-blocking files (D2.6): a request key whose styles and scripts
 *   blocked the first paint with at least 50 KB in every PR run, new, or grown
 *   by 10% and 10 KB over every base run. Never blocks.
 * - New errors (D2.7). Uncaught exceptions block.
 */

import type { ErrorKind, RequestCount, RunMetrics, StepNetwork } from '@pairrun/probes';

import type { Cause } from './causes.js';
import { median } from './median.js';
import { renamedFiles, withRenamedFiles } from './renamed-files.js';

export type FindingType =
  | 'n-plus-one'
  | 'duplicate-request'
  | 'new-request'
  | 'more-requests'
  | 'removed-request'
  | 'fewer-requests'
  | 'transfer-size'
  | 'uncompressed'
  | 'lost-caching'
  | 'new-domain'
  | 'render-blocking'
  | 'new-error'
  | 'query-n-plus-one'
  | 'more-queries'
  | 'server-n-plus-one'
  | 'more-server-calls'
  | 'slow-query';

/** `regression` blocks; `warning` doesn't; `info` is only worth knowing (a removed request). */
export type FindingVerdict = 'regression' | 'warning' | 'info';

export interface Finding {
  readonly type: FindingType;
  readonly flow: string;
  /** The step's title; `''` when the flow has no steps, or it happened outside them. */
  readonly step: string;
  readonly verdict: FindingVerdict;
  /**
   * What it's about: a request (`GET /api/cart`), a host, an error message, or a query's
   * shape (`SELECT * FROM ratings WHERE product_id = ?`).
   */
  readonly subject: string;
  /** What each side did, in a few words: `1×`, `6×`, `120 KB`, `in 3 of 3 runs`. */
  readonly base: string;
  readonly pr: string;
  /** For `new-error`: which kind. */
  readonly errorKind?: ErrorKind;
  /** For `lost-caching`: the header that went missing. */
  readonly header?: 'Cache-Control' | 'ETag';
  /** For the database findings (D3; query-findings.ts): the request the queries ran during. */
  readonly route?: string;
  /**
   * For database findings from spans (spec §13 D3.5, D6d): the database, `mysql`, `sqlite`…
   * Missing for the Postgres log's.
   */
  readonly system?: string;
  /**
   * For the database findings: how many more queries the PR's typical run made than base's
   * (for the server-call findings, D6e: how many more calls).
   */
  readonly extraQueries?: number;
  /** For the database findings: how much longer they took, in ms (D3's "took"). */
  readonly extraMs?: number;
  /** For `slow-query` (spec §13 D3.3): PR's median time per execution over base's. */
  readonly slower?: number;
  /**
   * For `slow-query` (D3.4): how Postgres's plan changed, when both sides' plans were read and
   * differ. A new full scan makes the finding block.
   */
  readonly plan?: {
    readonly newFullScans: readonly { readonly relation: string; readonly was: string }[];
    /** In words: "full scan on `reviews` (was index `reviews_product_id_idx`)". */
    readonly text: string;
  };
  /** The changed line it most likely came from (F2, F6), when the PR's diff is known. */
  readonly cause?: Cause;
}

/** N+1 API calls (D2.3): this many requests or more, where base made at most N_PLUS_ONE_BASE. */
export const N_PLUS_ONE_MIN = 5;
export const N_PLUS_ONE_BASE = 1;
/** Transfer size (D2.4): a step must grow by at least this share and this many bytes. */
export const TRANSFER_SHARE = 0.1;
export const TRANSFER_BYTES = 50_000;
/** Render-blocking files (D2.6): at least this many bytes in every PR run… */
export const RENDER_BLOCKING_BYTES = 50_000;
/** …and, when base had some, more than every base run by this share and these bytes. */
export const RENDER_BLOCKING_SHARE = 0.1;
export const RENDER_BLOCKING_GROWTH = 10_000;
/** New errors (D2.7): in at least this share of the PR's runs. */
export const ERROR_SHARE = 0.5;

/** The findings of one flow, from the runs both sides completed. */
export function networkFindings(
  flow: string,
  baseRuns: readonly RunMetrics[],
  prRuns: readonly RunMetrics[],
): Finding[] {
  // Results saved before M6 have no steps: nothing to compare.
  if (baseRuns.length === 0 || prRuns.length === 0) return [];
  if (![...baseRuns, ...prRuns].every((run) => run.steps !== undefined)) return [];
  // A build file whose hash didn't look like one, renamed by the PR, is one file.
  const renamed = renamedFiles(baseRuns, prRuns);
  const base = withRenamedFiles(baseRuns, renamed);
  const pr = withRenamedFiles(prRuns, renamed);
  const steps = stepNames([...base, ...pr]);
  const newHosts = newDomains(base, pr);

  const findings: Finding[] = [];
  for (const host of newHosts) {
    const step = steps.find((name) => pr.some((run) => hostsIn(run, name).has(host))) ?? '';
    const runs = `in ${String(pr.length)} of ${String(pr.length)} runs`;
    findings.push({
      type: 'new-domain',
      flow,
      step,
      verdict: 'warning',
      subject: host,
      base: 'never',
      pr: runs,
    });
  }
  for (const step of steps) {
    const baseSteps = base.map((run) => stepOf(run, step));
    const prSteps = pr.map((run) => stepOf(run, step));
    findings.push(
      ...requestFindings(flow, step, baseSteps, prSteps, newHosts),
      ...transferFindings(flow, step, baseSteps, prSteps),
    );
  }
  findings.push(...errorFindings(flow, steps, base, pr));
  return findings;
}

/**
 * Steps whose settle wait gave up in some run (a page that keeps polling), with
 * the number of runs: their counts may differ from run to run.
 */
export function unsettledSteps(
  runs: readonly RunMetrics[],
): { readonly step: string; readonly runs: number }[] {
  const counts = new Map<string, number>();
  for (const run of runs) {
    for (const step of run.steps ?? []) {
      if (step.unsettled === true) counts.set(step.step, (counts.get(step.step) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([step, count]) => ({ step, runs: count }));
}

/** Every step any run went through, in the order they first appear. */
function stepNames(runs: readonly RunMetrics[]): string[] {
  const names: string[] = [];
  for (const run of runs) {
    for (const step of run.steps ?? []) {
      if (!names.includes(step.step)) names.push(step.step);
    }
  }
  return names;
}

function stepOf(run: RunMetrics, step: string): StepNetwork {
  return run.steps?.find((s) => s.step === step) ?? { step, requests: [], errors: [] };
}

function hostsIn(run: RunMetrics, step?: string): Set<string> {
  const hosts = new Set<string>();
  for (const s of run.steps ?? []) {
    if (step !== undefined && s.step !== step) continue;
    for (const request of s.requests) {
      if (request.host !== undefined) hosts.add(request.host);
    }
  }
  return hosts;
}

/** Hosts every PR run asked for and no base run did (D2.5), sorted. */
function newDomains(base: readonly RunMetrics[], pr: readonly RunMetrics[]): string[] {
  const inBase = new Set(base.flatMap((run) => [...hostsIn(run)]));
  const prHosts = pr.map((run) => hostsIn(run));
  return [...(prHosts[0] ?? [])]
    .filter((host) => !inBase.has(host) && prHosts.every((hosts) => hosts.has(host)))
    .sort();
}

function requestFindings(
  flow: string,
  step: string,
  base: readonly StepNetwork[],
  pr: readonly StepNetwork[],
  newHosts: readonly string[],
): Finding[] {
  const find = (side: readonly StepNetwork[], key: string): (RequestCount | undefined)[] =>
    side.map((s) => s.requests.find((r) => r.key === key));
  const keys = [...new Set([...base, ...pr].flatMap((s) => s.requests.map((r) => r.key)))].sort();
  const findings: Finding[] = [];

  for (const key of keys) {
    const b = find(base, key);
    const p = find(pr, key);
    const counts = (side: readonly (RequestCount | undefined)[]): number[] =>
      side.map((r) => r?.count ?? 0);
    const same = (side: readonly (RequestCount | undefined)[]): number[] =>
      side.map((r) => r?.same ?? 0);
    const [minBase, maxBase] = range(counts(b));
    const [minPr, maxPr] = range(counts(p));
    const finding = (type: FindingType, verdict: FindingVerdict, extra = {}): Finding => ({
      type,
      flow,
      step,
      verdict,
      subject: key,
      base: times(minBase, maxBase),
      pr: times(minPr, maxPr),
      ...extra,
    });

    const host = p.find((r) => r !== undefined)?.host;
    const api = p.every((r) => r?.api === true);
    if (api && minPr >= N_PLUS_ONE_MIN && maxBase <= N_PLUS_ONE_BASE) {
      findings.push(finding('n-plus-one', 'regression'));
    } else if (Math.min(...same(p)) >= 2 && Math.max(...same(b)) < Math.min(...same(p))) {
      findings.push(finding('duplicate-request', 'warning'));
    } else if (minPr >= 1 && maxBase === 0) {
      // A request to a new domain is already reported as that.
      if (host === undefined || !newHosts.includes(host)) {
        findings.push(finding('new-request', 'warning'));
      }
    } else if (minPr > maxBase) {
      findings.push(finding('more-requests', 'warning'));
    } else if (minBase >= 1 && maxPr === 0) {
      findings.push(finding('removed-request', 'info'));
    } else if (maxPr < minBase) {
      findings.push(finding('fewer-requests', 'info'));
    }

    // Compression and caching (D2.4): only for requests both sides make in every run.
    if (minPr === 0) continue;
    const every = (side: readonly (RequestCount | undefined)[], flag: keyof RequestCount) =>
      side.every((r) => r?.[flag] === true);
    const none = (side: readonly (RequestCount | undefined)[], flag: keyof RequestCount) =>
      side.every((r) => r?.[flag] !== true);
    if (every(p, 'uncompressed') && none(b, 'uncompressed')) {
      findings.push({
        ...finding('uncompressed', 'warning'),
        base: minBase === 0 ? 'not requested' : 'compressed',
        pr: 'not compressed',
      });
    }
    const blocking = renderBlocking(b, p);
    if (blocking !== undefined)
      findings.push({ ...finding('render-blocking', 'warning'), ...blocking });
    if (minBase === 0) continue;
    for (const [flag, header] of [
      ['cacheControl', 'Cache-Control'],
      ['etag', 'ETag'],
    ] as const) {
      // A PR response that failed or never came is an error, not a lost header.
      if (every(b, flag) && none(p, flag) && every(p, 'cacheable')) {
        findings.push({
          ...finding('lost-caching', 'warning', { header }),
          base: `has ${header}`,
          pr: `no ${header}`,
        });
      }
    }
  }
  return findings;
}

/**
 * A large render-blocking file (D2.6): what the two sides show, or nothing. A side's run
 * without the key counts as 0 bytes, so one PR run under the line never makes a finding.
 */
function renderBlocking(
  base: readonly (RequestCount | undefined)[],
  pr: readonly (RequestCount | undefined)[],
): { base: string; pr: string } | undefined {
  const bytes = (side: readonly (RequestCount | undefined)[]): number[] =>
    side.map((r) => r?.blockingBytes ?? 0);
  const baseBytes = bytes(base);
  const prBytes = bytes(pr);
  const least = Math.min(...prBytes);
  if (least < RENDER_BLOCKING_BYTES) return undefined;
  const most = Math.max(...baseBytes);
  const isNew = baseBytes.every((n) => n === 0);
  const grew =
    least >= most * (1 + RENDER_BLOCKING_SHARE) && least - most >= RENDER_BLOCKING_GROWTH;
  if (!isNew && !grew) return undefined;
  return {
    base: isNew ? '—' : formatBytes(median(baseBytes)),
    pr: `${formatBytes(median(prBytes))}, blocks first paint`,
  };
}

/** Transfer size (D2.4): every PR run above every base run, by a clear margin. */
function transferFindings(
  flow: string,
  step: string,
  base: readonly StepNetwork[],
  pr: readonly StepNetwork[],
): Finding[] {
  const bytes = (side: readonly StepNetwork[]): number[] =>
    side.map((s) => s.requests.reduce((sum, r) => sum + r.bytes, 0));
  const baseBytes = bytes(base);
  const prBytes = bytes(pr);
  if (Math.min(...prBytes) <= Math.max(...baseBytes)) return [];
  const from = median(baseBytes);
  const to = median(prBytes);
  if (to - from < Math.max(TRANSFER_SHARE * from, TRANSFER_BYTES)) return [];
  return [
    {
      type: 'transfer-size',
      flow,
      step,
      verdict: 'warning',
      subject: 'Bytes downloaded',
      base: formatBytes(from),
      pr: formatBytes(to),
    },
  ];
}

/**
 * New errors (D2.7): in at least half of the PR's runs and in no base run, in
 * any step; and in at least 2 runs when there are 2 or more, so one odd run
 * (a message with a changing number in it) never blocks. Each is reported in
 * the step where the PR raised it most often.
 */
function errorFindings(
  flow: string,
  steps: readonly string[],
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): Finding[] {
  const id = (kind: ErrorKind, message: string): string => `${kind}\u0000${message}`;
  const inBase = new Set(
    base.flatMap((run) =>
      (run.steps ?? []).flatMap((s) => s.errors.map((e) => id(e.kind, e.message))),
    ),
  );
  interface Seen {
    readonly kind: ErrorKind;
    readonly message: string;
    /** Runs that raised it, per step. */
    readonly runsByStep: Map<string, number>;
    runs: number;
  }
  const seen = new Map<string, Seen>();
  for (const run of pr) {
    const inThisRun = new Set<string>();
    for (const step of run.steps ?? []) {
      for (const error of step.errors) {
        const key = id(error.kind, error.message);
        const entry: Seen = seen.get(key) ?? {
          kind: error.kind,
          message: error.message,
          runsByStep: new Map(),
          runs: 0,
        };
        seen.set(key, entry);
        entry.runsByStep.set(step.step, (entry.runsByStep.get(step.step) ?? 0) + 1);
        if (!inThisRun.has(key)) entry.runs++;
        inThisRun.add(key);
      }
    }
  }
  const findings: Finding[] = [];
  for (const [key, entry] of seen) {
    const needed = Math.max(Math.ceil(ERROR_SHARE * pr.length), Math.min(2, pr.length));
    if (inBase.has(key) || entry.runs < needed) continue;
    const step = [...entry.runsByStep.entries()].sort(
      ([a, runsA], [b, runsB]) => runsB - runsA || steps.indexOf(a) - steps.indexOf(b),
    )[0]?.[0];
    findings.push({
      type: 'new-error',
      flow,
      step: step ?? '',
      verdict: entry.kind === 'exception' ? 'regression' : 'warning',
      subject: entry.message,
      base: 'never',
      pr: `in ${String(entry.runs)} of ${String(pr.length)} runs`,
      errorKind: entry.kind,
    });
  }
  return findings.sort(
    (a, b) => steps.indexOf(a.step) - steps.indexOf(b.step) || (a.subject < b.subject ? -1 : 1),
  );
}

function range(values: readonly number[]): [number, number] {
  return [Math.min(...values), Math.max(...values)];
}

/** `2×`, or `2–3×` when the runs differ. */
export function times(min: number, max: number): string {
  return min === max ? `${String(min)}×` : `${String(min)}–${String(max)}×`;
}

/** `850 B`, `120 KB`, `1.6 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${String(Math.round(bytes))} B`;
  if (bytes < 1_000_000) return `${String(Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
