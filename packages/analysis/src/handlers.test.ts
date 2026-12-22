import type { HandlerTime } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import {
  attachCauses,
  parseDiff,
  slowerHandlers,
  type ComparisonAnalysis,
  type TimingResult,
} from './index.js';

const home = (ms: number, count = 1): HandlerTime => ({
  route: 'GET /',
  count,
  ms: ms * count,
  source: { file: 'tasks/views.py', line: 20 },
  fn: 'project_list',
});

describe('slower request handlers (D6g)', () => {
  it('compares the time per request, the median over the runs', () => {
    const base = [[home(9)], [home(8, 2)], [home(40)]];
    const pr = [[home(70)], [home(74)], [home(72, 3)]];
    expect(slowerHandlers(base, pr)).toEqual([
      { route: 'GET /', fn: 'project_list', file: 'tasks/views.py', line: 20, base: 9, pr: 72 },
    ]);
  });

  it('leaves out small changes, new routes, and routes seen once', () => {
    expect(slowerHandlers([[home(9)], [home(9)]], [[home(13)], [home(13)]])).toEqual([]);
    expect(slowerHandlers([[home(100)], [home(100)]], [[home(115)], [home(115)]])).toEqual([]);
    expect(slowerHandlers([[], []], [[home(90)], [home(90)]])).toEqual([]);
    expect(slowerHandlers([[home(9)]], [[home(90)]])).toEqual([]);
  });

  it('puts the most extra time in a run first, and works without code attributes', () => {
    const often = (ms: number): HandlerTime => ({ route: 'GET /api', count: 10, ms: ms * 10 });
    const found = slowerHandlers(
      [
        [home(10), often(10)],
        [home(10), often(10)],
      ],
      [
        [home(60), often(30)],
        [home(60), often(30)],
      ],
    );
    expect(found.map((handler) => handler.route)).toEqual(['GET /api', 'GET /']);
    expect(found[0]).toEqual({ route: 'GET /api', base: 10, pr: 30 });
  });

  it('ties a worse TTFB to the changed line nearest to the handler', () => {
    const diff = parseDiff(`diff --git a/app/tasks/views.py b/app/tasks/views.py
--- a/app/tasks/views.py
+++ b/app/tasks/views.py
@@ -24,2 +24,4 @@ def project_list(request):
     rows = []
+    for row in rows:
+        row["score"] = score(row["name"])
     return render(request, "projects.html", {"projects": rows})
`);
    const ttfb = { kind: 'timing', flow: 'list', metric: 'TTFB', verdict: 'warning', shift: 1 };
    const analysis = {
      results: [
        ttfb as unknown as TimingResult,
        { ...ttfb, metric: 'CLS' } as unknown as TimingResult,
      ],
      findings: [],
      notes: [],
      skipped: [],
      links: [],
      outcome: 'pass',
    } as unknown as ComparisonAnalysis;
    const { results } = attachCauses(analysis, {
      evidence: [
        {
          flow: 'list',
          base: [],
          pr: [],
          handlers: { base: [[home(9)], [home(9)]], pr: [[home(70)], [home(70)]] },
        },
      ],
      diff,
      appDir: 'app',
    });
    expect(results[0]).toMatchObject({
      handlers: [{ route: 'GET /', base: 9, pr: 70 }],
      cause: { file: 'app/tasks/views.py', line: 25, label: 'likely', how: 'handler' },
    });
    expect(results[1]).not.toHaveProperty('handlers');
  });

  it('names the handler with the most extra time, not the one nearest to a change', () => {
    const diff = parseDiff(`diff --git a/tasks/views.py b/tasks/views.py
--- a/tasks/views.py
+++ b/tasks/views.py
@@ -30,1 +30,2 @@ def project_list(request):
     rows = []
+    slow(rows)
@@ -80,1 +81,2 @@ def small(request):
     x = 1
+    y = 2
`);
    const small = (ms: number): HandlerTime => ({
      route: 'GET /small',
      count: 1,
      ms,
      source: { file: 'tasks/views.py', line: 81 },
    });
    const ttfb = { kind: 'timing', flow: 'list', metric: 'TTFB', verdict: 'regression', shift: 1 };
    const { results } = attachCauses(
      {
        results: [ttfb as unknown as TimingResult],
        findings: [],
        notes: [],
        skipped: [],
        links: [],
        outcome: 'regression',
      } as unknown as ComparisonAnalysis,
      {
        evidence: [
          {
            flow: 'list',
            base: [],
            pr: [],
            handlers: {
              base: [
                [home(9), small(5)],
                [home(9), small(5)],
              ],
              pr: [
                [home(90), small(15)],
                [home(90), small(15)],
              ],
            },
          },
        ],
        diff,
      },
    );
    expect(results[0]).toMatchObject({ cause: { line: 31, label: 'likely', how: 'handler' } });
  });
});
