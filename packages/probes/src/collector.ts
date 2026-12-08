/**
 * Collects one run's metrics from a browser context: page-speed metrics from
 * `web-vitals` (D1.1) and the requests the pages made (D2.1).
 *
 * The context is described structurally, so this package doesn't depend on
 * Playwright and can be tested with a fake.
 */

import { requestKey } from './normalize-url.js';
import { pageScript, REPORT_BINDING, type PageMetricReport } from './page-script.js';

export interface CollectableRequest {
  method(): string;
  url(): string;
}

/** The parts of a Playwright `BrowserContext` the collector uses. */
export interface CollectableContext {
  exposeBinding(
    name: string,
    callback: (source: unknown, arg: unknown) => unknown,
  ): Promise<unknown>;
  addInitScript(script: { content: string }): Promise<unknown>;
  on(event: 'request', listener: (request: CollectableRequest) => void): unknown;
}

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
  /** Number of requests the pages made. */
  readonly requests: number;
  /** Normalised `METHOD url` of each request, in order (D2.1). */
  readonly requestKeys: readonly string[];
}

export class RunCollector {
  readonly #appOrigin: string;
  readonly #reports: PageMetricReport[] = [];
  readonly #requestKeys: string[] = [];

  /** `appOrigin` is the side's own origin, e.g. `http://localhost:3001`. */
  constructor(appOrigin: string) {
    this.#appOrigin = appOrigin;
  }

  /** Call on a fresh context, before any page opens. */
  async attach(context: CollectableContext): Promise<void> {
    await context.exposeBinding(REPORT_BINDING, (_source, arg) => {
      if (isReport(arg)) this.#reports.push(arg);
    });
    await context.addInitScript({ content: await pageScript() });
    context.on('request', (request) => {
      this.#requestKeys.push(requestKey(request.method(), request.url(), this.#appOrigin));
    });
  }

  /** Record a metric report directly (used by tests). */
  record(report: PageMetricReport): void {
    this.#reports.push(report);
  }

  metrics(): RunMetrics {
    const firstLoad = Math.min(...this.#reports.map((r) => r.timeOrigin));
    const latest = (name: string, timeOrigin: number): number | undefined =>
      this.#reports.findLast((r) => r.name === name && r.timeOrigin === timeOrigin)?.value;

    const loads = [...new Set(this.#reports.map((r) => r.timeOrigin))];
    const cls = loads.reduce((sum, load) => sum + (latest('CLS', load) ?? 0), 0);
    const lcp = latest('LCP', firstLoad);
    const fcp = latest('FCP', firstLoad);
    const ttfb = latest('TTFB', firstLoad);
    return {
      ...(lcp === undefined ? {} : { lcp }),
      cls,
      ...(fcp === undefined ? {} : { fcp }),
      ...(ttfb === undefined ? {} : { ttfb }),
      requests: this.#requestKeys.length,
      requestKeys: [...this.#requestKeys],
    };
  }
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
