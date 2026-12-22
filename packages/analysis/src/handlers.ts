/**
 * Slower request handlers (spec §13 D6g): which of the app's routes took longer on the server,
 * from the SERVER spans the app sends. Like the profiles (F3), it only says *where* a
 * regression that the paired statistics already found comes from; no verdict is made here.
 */

import type { HandlerTime } from '@pairrun/probes';

import { median } from './median.js';
import { SLOWER_MIN_MS, SLOWER_MIN_SHARE } from './profiles.js';

/** At most this many are kept, the most extra time per run first. */
export const MAX_SLOWER_HANDLERS = 3;

export interface SlowerHandler {
  /** `GET /projects/{id}`. */
  readonly route: string;
  readonly fn?: string;
  /** The handler's first line in the PR, when its spans name it. */
  readonly file?: string;
  readonly line?: number;
  /** Time per request, the median over the runs, ms. */
  readonly base: number;
  readonly pr: number;
}

/** Each run's handlers; a route counts when at least two runs of each side had it. */
export function slowerHandlers(
  base: readonly (readonly HandlerTime[])[],
  pr: readonly (readonly HandlerTime[])[],
): SlowerHandler[] {
  const before = perRequest(base);
  const after = perRequest(pr);
  const found: { readonly handler: SlowerHandler; readonly extra: number }[] = [];
  for (const [route, now] of after) {
    const was = before.get(route);
    if (was === undefined || was.times.length < 2 || now.times.length < 2) continue;
    const handler = {
      route,
      ...(now.last.fn === undefined ? {} : { fn: now.last.fn }),
      ...(now.last.source ?? {}),
      base: median(was.times),
      pr: median(now.times),
    };
    const extra = handler.pr - handler.base;
    if (extra < SLOWER_MIN_MS || extra < SLOWER_MIN_SHARE * handler.base) continue;
    found.push({ handler, extra: extra * median(now.counts) });
  }
  return found
    .sort((a, b) => b.extra - a.extra)
    .slice(0, MAX_SLOWER_HANDLERS)
    .map(({ handler }) => handler);
}

interface RouteTimes {
  readonly times: number[];
  readonly counts: number[];
  last: HandlerTime;
}

function perRequest(runs: readonly (readonly HandlerTime[])[]): Map<string, RouteTimes> {
  const routes = new Map<string, RouteTimes>();
  for (const handler of runs.flat()) {
    if (handler.count === 0) continue;
    const entry = routes.get(handler.route) ?? { times: [], counts: [], last: handler };
    entry.times.push(handler.ms / handler.count);
    entry.counts.push(handler.count);
    entry.last = handler;
    routes.set(handler.route, entry);
  }
  return routes;
}
