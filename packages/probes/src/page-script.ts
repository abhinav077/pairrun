/**
 * The script injected into every page before the page's own scripts (spec D1.1).
 * It loads the `web-vitals` library and sends each metric back to Node through a
 * binding the collector exposes.
 */

import { readFile } from 'node:fs/promises';

/** Name of the function the page calls to report a metric. */
export const REPORT_BINDING = '__pairrunReport';

/** What the page sends for each metric update. */
export interface PageMetricReport {
  readonly name: string;
  readonly value: number;
  /** `performance.timeOrigin` of the document: tells page loads apart. */
  readonly timeOrigin: number;
  readonly url: string;
}

let cached: string | undefined;

/** The full init script: the web-vitals library plus the glue that reports to Node. */
export async function pageScript(): Promise<string> {
  if (cached !== undefined) return cached;
  // `web-vitals` resolves to dist/web-vitals.js; the browser build sits next to it.
  const library = new URL('web-vitals.iife.js', import.meta.resolve('web-vitals'));
  const source = await readFile(library, 'utf8');
  cached = `${source}\n${GLUE}`;
  return cached;
}

const GLUE = `
(() => {
  if (window.top !== window) return; // main frame only
  const report = (metric) => {
    const send = window[${JSON.stringify(REPORT_BINDING)}];
    if (typeof send !== 'function') return;
    send({
      name: metric.name,
      value: metric.value,
      timeOrigin: performance.timeOrigin,
      url: location.href,
    }).catch(() => {});
  };
  webVitals.onLCP(report, { reportAllChanges: true });
  webVitals.onCLS(report, { reportAllChanges: true });
  webVitals.onFCP(report);
  webVitals.onTTFB(report);
})();
`;
