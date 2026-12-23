/**
 * Collects one run's metrics from a browser context: page-speed metrics from
 * `web-vitals` (D1.1), and the requests and errors of each step (D2), which
 * its NetworkRecorder gathers.
 *
 * The context is described structurally, so this package doesn't depend on
 * Playwright and can be tested with a fake.
 */

import {
  NetworkRecorder,
  type RecordableContext,
  type RecordableRequest,
  type StepNetwork,
} from './network-recorder.js';
import type { RunQueries, RunServerCalls } from './queries.js';
import { pageScript, REPORT_BINDING, type PageMetricReport } from './page-script.js';
import type { HandlerTime } from './spans.js';

export type CollectableRequest = RecordableRequest;
/** The parts of a Playwright `BrowserContext` the collector uses. */
export type CollectableContext = RecordableContext;

export interface RunMetrics {
  /** Largest Contentful Paint of the flow's first page load, in ms. */
  readonly lcp?: number;
  /** Cumulative Layout Shift, summed over the flow's page loads. 0 if nothing shifted. */
  readonly cls: number;
  readonly fcp?: number;
  readonly ttfb?: number;
  /**
   * Main-thread CPU time of the run's pages, in ms (D1.6): set by the runner, Linux only.
   * Counts work, not waiting.
   */
  readonly mainThreadCpu?: number;
  /** The app server's CPU time during the run, in ms (D1.7): set by the runner, Linux only. */
  readonly serverCpu?: number;
  /** Number of http(s) requests the pages made. */
  readonly requests: number;
  /**
   * The requests and errors of each step (D2), in the order the steps ran. Missing in
   * results saved before M6.
   */
  readonly steps?: readonly StepNetwork[];
  /**
   * The step in which the flow's first page load started: the load LCP, FCP and TTFB are
   * from (spec F5). `''` when it started outside any step.
   */
  readonly loadStep?: string;
  /**
   * The database queries of each step (D3): set by the runner, when the app has a database or
   * sent database spans (D6d; those queries carry `system`).
   */
  readonly queries?: RunQueries;
  /** The server's outgoing calls of each step (spec §13 D6e), from spans. */
  readonly serverCalls?: RunServerCalls;
  /** How long the app's request handlers took, from its own spans (spec §13 D6g). */
  readonly handlers?: readonly HandlerTime[];
  /** What spans the run had (D6f): set when the side had a receiver. */
  readonly spans?: SpanSummary;
}

/** The spans of one run, in short (D6f). */
export interface SpanSummary {
  /** Spans received in the run's window. */
  readonly count: number;
  /** Each database system seen, and whose spans were kept: `app` or `pairrun`. */
  readonly systems: Readonly<Record<string, 'app' | 'pairrun'>>;
  /** Whose call spans were kept, when there were any. */
  readonly calls?: 'app' | 'pairrun';
}

export class RunCollector {
  readonly #reports: PageMetricReport[] = [];
  /** Per page load (its `timeOrigin`): the step in progress when its first report arrived. */
  readonly #loadSteps = new Map<number, string>();
  /** The run's requests and errors; the runner tells it where each step starts and ends. */
  readonly network: NetworkRecorder;

  /** `appOrigin` is the side's own origin, e.g. `http://localhost:3001`. */
  constructor(appOrigin: string, options: { readonly har?: boolean } = {}) {
    this.network = new NetworkRecorder(appOrigin, options);
  }

  /** Call on a fresh context, before any page opens. */
  async attach(context: CollectableContext): Promise<void> {
    await context.exposeBinding(REPORT_BINDING, (_source, arg) => {
      if (isReport(arg)) this.record(arg);
    });
    await context.addInitScript({ content: await pageScript() });
    await this.network.attach(context);
  }

  /** Record a metric report directly (used by tests). */
  record(report: PageMetricReport): void {
    // A load's first report (TTFB or FCP) arrives while the step that started it is still
    // running: the step's settle wait outlasts it.
    if (!this.#loadSteps.has(report.timeOrigin)) {
      this.#loadSteps.set(report.timeOrigin, this.network.currentStep);
    }
    if (
      report.name === 'LCP' &&
      afterLoadStep(this.#loadSteps.get(report.timeOrigin), this.network.currentStep)
    ) {
      return;
    }
    this.#reports.push(report);
  }

  async metrics(): Promise<RunMetrics> {
    const network = await this.network.result();
    const firstLoad = Math.min(...this.#reports.map((r) => r.timeOrigin));
    const latest = (name: string, timeOrigin: number): number | undefined =>
      this.#reports.findLast((r) => r.name === name && r.timeOrigin === timeOrigin)?.value;

    const loads = [...new Set(this.#reports.map((r) => r.timeOrigin))];
    const cls = loads.reduce((sum, load) => sum + (latest('CLS', load) ?? 0), 0);
    const lcp = latest('LCP', firstLoad);
    const fcp = latest('FCP', firstLoad);
    const ttfb = latest('TTFB', firstLoad);
    const loadStep = this.#loadSteps.get(firstLoad);
    return {
      ...(lcp === undefined ? {} : { lcp }),
      cls,
      ...(fcp === undefined ? {} : { fcp }),
      ...(ttfb === undefined ? {} : { ttfb }),
      requests: network.requests,
      steps: network.steps,
      ...(loadStep === undefined ? {} : { loadStep }),
    };
  }
}

/**
 * Whether a later step than the one that loaded the page is running. The browser ends a page's LCP
 * at the first click or key, but not when a script scrolls: something further down could then become
 * the page's "largest" long after it loaded.
 */
export function afterLoadStep(loadStep: string | undefined, step: string): boolean {
  return loadStep !== undefined && loadStep !== '' && step !== '' && step !== loadStep;
}

function isReport(value: unknown): value is PageMetricReport {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r['name'] === 'string' &&
    typeof r['value'] === 'number' &&
    typeof r['timeOrigin'] === 'number' &&
    typeof r['url'] === 'string'
  );
}
