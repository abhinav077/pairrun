import type { RunEvidence, RunQueries, StepEvidence } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import type { ComparisonAnalysis, TimingResult } from './analyze-comparison.js';
import {
  attachCauses,
  changeNear,
  resolveFile,
  urlLiterals,
  words,
  type FlowEvidence,
} from './causes.js';
import type { Bump } from './bumps.js';
import { parseDiff, type PrDiff } from './diff.js';
import type { LoadResult } from './load.js';
import type { MemoryResult } from './memory.js';
import type { Finding } from './network-findings.js';

/** A diff of one file: `lines` maps the PR's line numbers to their (changed) text. */
function fileDiff(
  path: string,
  lines: Record<number, string>,
  context: Record<number, string> = {},
): string {
  const all = { ...context, ...lines };
  const numbers = Object.keys(all)
    .map(Number)
    .sort((a, b) => a - b);
  const first = numbers[0] ?? 1;
  const last = numbers.at(-1) ?? 1;
  const body: string[] = [];
  for (let n = first; n <= last; n++) {
    const changed = lines[n];
    if (changed !== undefined) body.push(`-old ${String(n)}`, `+${changed}`);
    else body.push(` ${context[n] ?? `same ${String(n)}`}`);
  }
  const count = last - first + 1;
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${String(first)},${String(count)} +${String(first)},${String(count)} @@`,
    ...body,
  ].join('\n');
}

function diffOf(...files: string[]): PrDiff {
  return parseDiff(files.join('\n'));
}

function step(partial: Partial<StepEvidence> & { step: string }): StepEvidence {
  return { requests: [], errors: [], ran: {}, ...partial };
}

function run(steps: StepEvidence[], extra: Partial<RunEvidence> = {}): RunEvidence {
  return { steps, loaded: [], ...extra };
}

function finding(partial: Partial<Finding>): Finding {
  return {
    type: 'duplicate-request',
    flow: 'browse',
    step: 'home',
    verdict: 'warning',
    subject: 'GET /api/cart',
    base: '1×',
    pr: '2×',
    ...partial,
  };
}

function analysis(partial: Partial<ComparisonAnalysis>): ComparisonAnalysis {
  return {
    mode: 'full',
    results: [],
    findings: [],
    links: [],
    flowIssues: [],
    outcome: 'pass',
    skipped: [],
    notes: [],
    ...partial,
  };
}

function causeOf(f: Finding, diff: PrDiff, steps: StepEvidence[], appDir = 'examples/shop') {
  const evidence: FlowEvidence[] = [{ flow: 'browse', base: [], pr: [run(steps)] }];
  return attachCauses(analysis({ findings: [f] }), { diff, appDir, evidence }).findings[0]?.cause;
}

const CART_LINK = 'examples/shop/src/components/CartLink.tsx';

describe('request findings', () => {
  it('in your diff: the line that sent the request was changed (within 3 lines)', () => {
    const diff = diffOf(fileDiff(CART_LINK, { 40: "fetch('/api/cart?again=1')" }));
    const steps = [
      step({
        step: 'home',
        requests: [
          {
            key: 'GET /api/cart',
            frames: [
              { file: 'src/components/CartLink.tsx', line: 41 },
              { file: 'src/components/Header.tsx', line: 9 },
            ],
          },
        ],
      }),
    ];
    expect(causeOf(finding({}), diff, steps)).toEqual({
      file: CART_LINK,
      line: 40,
      label: 'in-diff',
      how: 'stack',
      seen: { file: CART_LINK, line: 41 },
    });
  });

  it('called from your diff: a caller further down the stack was changed', () => {
    const header = 'examples/shop/src/components/Header.tsx';
    const diff = diffOf(fileDiff(header, { 9: '<CartLink again />' }));
    const steps = [
      step({
        step: 'home',
        requests: [
          {
            key: 'GET /api/cart',
            frames: [
              { file: 'src/lib/api.ts', line: 3 },
              { file: 'src/components/Header.tsx', line: 9 },
            ],
          },
        ],
      }),
    ];
    expect(causeOf(finding({}), diff, steps)).toMatchObject({
      file: header,
      line: 9,
      label: 'called-from-diff',
    });
  });

  it("likely: the stack's file was changed, far from the stack's line", () => {
    const diff = diffOf(fileDiff(CART_LINK, { 12: 'useOwnCartCount(true)' }));
    const steps = [
      step({
        step: 'home',
        requests: [
          { key: 'GET /api/cart', frames: [{ file: 'src/components/CartLink.tsx', line: 41 }] },
        ],
      }),
    ];
    expect(causeOf(finding({}), diff, steps)).toMatchObject({
      line: 12,
      label: 'likely',
      how: 'stack',
    });
  });

  it("in your diff: the request's address is written in a changed line", () => {
    const layout = 'examples/shop/src/app/layout.tsx';
    const diff = diffOf(fileDiff(layout, { 22: '<script src="https://cdn.chat.example/l.js" />' }));
    const f = finding({ type: 'new-domain', subject: 'cdn.chat.example' });
    // The HTML asked for it: no stack.
    const steps = [
      step({ step: 'home', requests: [{ key: 'GET x', host: 'cdn.chat.example', frames: [] }] }),
    ];
    expect(causeOf(f, diff, steps)).toEqual({
      file: layout,
      line: 22,
      label: 'in-diff',
      how: 'url',
    });
  });

  it('likely: a changed line that ran in the step, when nothing else says', () => {
    const diff = diffOf(fileDiff(CART_LINK, { 12: 'x', 30: 'y' }));
    const steps = [
      step({ step: 'home', ran: { 'src/components/CartLink.tsx': [[25, 35]] } }),
      step({ step: 'cart', ran: { 'src/components/CartLink.tsx': [[10, 14]] } }),
    ];
    expect(causeOf(finding({}), diff, steps)).toMatchObject({
      line: 30,
      label: 'likely',
      how: 'ran',
    });
  });

  it('nothing when the evidence never touches the diff', () => {
    const diff = diffOf(fileDiff('README.md', { 1: 'hello' }));
    const steps = [
      step({
        step: 'home',
        requests: [
          { key: 'GET /api/cart', frames: [{ file: 'src/components/CartLink.tsx', line: 41 }] },
        ],
        ran: { 'src/components/CartLink.tsx': [[1, 50]] },
      }),
    ];
    expect(causeOf(finding({}), diff, steps)).toBeUndefined();
  });

  it('removed requests (info) get no cause', () => {
    const diff = diffOf(fileDiff(CART_LINK, { 41: 'x' }));
    const steps = [step({ step: 'home', ran: { 'src/components/CartLink.tsx': [[1, 50]] } })];
    expect(
      causeOf(finding({ verdict: 'info', type: 'removed-request' }), diff, steps),
    ).toBeUndefined();
  });
});

describe('error findings', () => {
  const tracker = 'examples/shop/src/components/ViewTracker.tsx';

  it("uses the logged error's own stack before the console.error call's", () => {
    const diff = diffOf(fileDiff(tracker, { 51: ": (localStorage.getItem(KEY) ?? '');" }));
    const f = finding({
      type: 'new-error',
      errorKind: 'console',
      subject: 'Could not update: SyntaxError',
    });
    const steps = [
      step({
        step: 'home',
        errors: [
          {
            kind: 'console',
            message: 'Could not update: SyntaxError',
            stacks: [
              [{ file: 'src/components/ViewTracker.tsx', line: 52 }],
              [{ file: 'src/components/ViewTracker.tsx', line: 56 }],
            ],
          },
        ],
      }),
    ];
    expect(causeOf(f, diff, steps)).toMatchObject({ file: tracker, line: 51, label: 'in-diff' });
  });

  it('matches a message by its start, or the only error of its kind', () => {
    const diff = diffOf(fileDiff(tracker, { 34: 'window.analytics!.track()' }));
    const steps = [
      step({
        step: 'home',
        errors: [
          {
            kind: 'exception',
            message: "TypeError: Cannot read properties of undefined (reading 'track')",
            stacks: [[{ file: 'src/components/ViewTracker.tsx', line: 34 }]],
          },
        ],
      }),
    ];
    const f = finding({
      type: 'new-error',
      errorKind: 'exception',
      subject: 'Cannot read properties of undefined',
    });
    expect(causeOf(f, diff, steps)).toMatchObject({ line: 34, label: 'in-diff' });
  });

  it('a 500 response is traced like its request', () => {
    const diff = diffOf(fileDiff(CART_LINK, { 41: "fetch('/api/cartz')" }));
    const f = finding({ type: 'new-error', errorKind: 'http', subject: '404 GET /api/cartz' });
    const steps = [
      step({
        step: 'home',
        requests: [
          { key: 'GET /api/cartz', frames: [{ file: 'src/components/CartLink.tsx', line: 41 }] },
        ],
      }),
    ];
    expect(causeOf(f, diff, steps)).toMatchObject({ line: 41, label: 'in-diff', how: 'stack' });
  });
});

describe('database findings', () => {
  const catalog = 'examples/shop/src/lib/catalog.ts';

  it('likely: the changed hunk that shares the most words with the query', () => {
    const diff = diffOf(
      fileDiff(
        catalog,
        { 126: 'return ratingsOneByOne(productIds);' },
        {
          123: 'async function ratingsFor(productIds: number[]) {',
          127: 'const rows = await db',
          128: '.select({ average: avg(reviews.rating) })',
        },
      ),
      fileDiff('examples/shop/src/lib/money.ts', { 4: 'export const CURRENCY = "EUR";' }),
    );
    const f = finding({
      type: 'query-n-plus-one',
      verdict: 'regression',
      subject:
        'select avg("reviews"."rating"), count(*) from "reviews" where "reviews"."product_id" = ?',
    });
    expect(causeOf(f, diff, [])).toEqual({
      file: catalog,
      line: 126,
      label: 'likely',
      how: 'words',
    });
  });

  /** Runs whose step `home` ran `sql` `count` times, sent from `stack`. */
  function queryRuns(
    sql: string,
    count: number,
    stack?: { file: string; line: number }[],
  ): RunQueries[] {
    return [
      {
        steps: [
          {
            step: 'home',
            ms: 1,
            queries: [{ sql, count, ms: 1, ...(stack === undefined ? {} : { stack }) }],
          },
        ],
      },
    ];
  }

  function queryCause(f: Finding, diff: PrDiff, queries: FlowEvidence['queries']) {
    const evidence: FlowEvidence[] = [
      { flow: 'browse', base: [], pr: [], ...(queries === undefined ? {} : { queries }) },
    ];
    return attachCauses(analysis({ findings: [f] }), { diff, appDir: 'examples/shop', evidence })
      .findings[0]?.cause;
  }

  const shape = 'select avg("reviews"."rating") from "reviews" where "reviews"."product_id" = ?';
  // The preload's paths are from the checkout's top folder; the loop's line didn't change,
  // the line that calls it did.
  const stack = [
    { file: catalog, line: 140 },
    { file: catalog, line: 126 },
    { file: 'examples/shop/src/app/page.tsx', line: 12 },
  ];
  const loopDiff = diffOf(
    fileDiff(catalog, { 126: 'return ratingsOneByOne(productIds);' }, { 123: 'x', 129: 'y' }),
  );

  it('called from your diff: the stack the preload gave the queries (F1c)', () => {
    const f = finding({ type: 'query-n-plus-one', verdict: 'regression', subject: shape });
    expect(
      queryCause(f, loopDiff, { base: queryRuns(shape, 1), pr: queryRuns(shape, 24, stack) }),
    ).toEqual({ file: catalog, line: 126, label: 'called-from-diff', how: 'stack' });
    // In your diff when the query's own line changed; paths from the app's folder work too.
    const own = [{ file: 'src/lib/catalog.ts', line: 127 }];
    expect(
      queryCause(f, loopDiff, { base: queryRuns(shape, 1), pr: queryRuns(shape, 24, own) }),
    ).toEqual({
      file: catalog,
      line: 126,
      label: 'in-diff',
      how: 'stack',
      seen: { file: catalog, line: 127 },
    });
  });

  it('likely: the file of the handler that answered, for a query sent far from the change', () => {
    // Rails sends the query from the template: the changed controller isn't on its stack.
    const controller = 'app/controllers/hosts_controller.rb';
    const diff = diffOf(fileDiff(controller, { 52: '@hosts = search.includes(rest)' }));
    const sent = [
      { file: 'app/models/host_status/global.rb', line: 16 },
      { file: 'app/helpers/hosts_helper.rb', line: 111 },
    ];
    const f = finding({
      type: 'query-n-plus-one',
      verdict: 'regression',
      subject: 'select * from "host_status" where "host_id" = ?',
      route: 'GET /hosts?per_page',
    });
    const cause = (route: string, stack = sent, line = 43) => {
      const handler = { route, count: 1, ms: 300, source: { file: controller, line } };
      return attachCauses(analysis({ findings: [f] }), {
        diff,
        evidence: [
          {
            flow: 'browse',
            base: [],
            pr: [],
            queries: { base: [], pr: queryRuns(f.subject, 40, stack) },
            handlers: { base: [], pr: [[handler]] },
          },
        ],
      }).findings[0]?.cause;
    };
    const likely = { file: controller, line: 52, label: 'likely', how: 'handler' };
    expect(cause('GET /hosts')).toEqual({ ...likely, seen: { file: controller, line: 43 } });
    // Next to the change it is still only likely: the handler answered, it didn't send the query.
    expect(cause('GET /hosts', sent, 51)).toMatchObject(likely);
    // Another route's handler says nothing, and a line of the query's own stack comes first.
    expect(cause('GET /reports')).toBeUndefined();
    expect(cause('GET /hosts', [...sent, { file: controller, line: 52 }])).toEqual({
      file: controller,
      line: 52,
      label: 'called-from-diff',
      how: 'stack',
    });
  });

  it("called from your diff: a loop's first query, whose stack is longer than the rest", () => {
    const f = finding({ type: 'query-n-plus-one', verdict: 'regression', subject: shape });
    // Most queries of the loop show the loop and its caller's caller; only the first one
    // also shows the changed line that started the loop.
    const rest = [
      { file: catalog, line: 140 },
      { file: catalog, line: 118 },
    ];
    const pr: RunQueries[] = [
      {
        steps: [
          {
            step: 'home',
            ms: 1,
            queries: [{ sql: shape, count: 24, ms: 1, stack: rest, otherStacks: [stack] }],
          },
        ],
      },
    ];
    expect(queryCause(f, loopDiff, { base: queryRuns(shape, 1), pr })).toEqual({
      file: catalog,
      line: 126,
      label: 'called-from-diff',
      how: 'stack',
    });
  });

  it('more queries: the stacks of the shapes that grew', () => {
    const f = finding({ type: 'more-queries', verdict: 'warning', subject: 'Database queries' });
    const base: RunQueries[] = [
      { steps: [{ step: 'home', ms: 1, queries: [{ sql: 'select ?', count: 3, ms: 1 }] }] },
    ];
    const pr: RunQueries[] = [
      {
        steps: [
          {
            step: 'home',
            ms: 1,
            queries: [
              { sql: 'select ?', count: 3, ms: 1, stack: [{ file: 'src/lib/other.ts', line: 1 }] },
              { sql: shape, count: 4, ms: 1, stack },
            ],
          },
        ],
      },
    ];
    expect(queryCause(f, loopDiff, { base, pr })).toEqual({
      file: catalog,
      line: 126,
      label: 'called-from-diff',
      how: 'stack',
    });
    // Without stacks, still none.
    expect(queryCause(f, loopDiff, undefined)).toBeUndefined();
  });

  it('nothing when no hunk shares enough words', () => {
    const diff = diffOf(
      fileDiff('examples/shop/src/lib/money.ts', { 4: 'export const CURRENCY = "EUR";' }),
    );
    const f = finding({
      type: 'query-n-plus-one',
      subject: 'select * from "reviews" where "id" = ?',
    });
    expect(causeOf(f, diff, [])).toBeUndefined();
  });
});

describe('timing results, memory and the not-covered note', () => {
  const lcp: TimingResult = {
    kind: 'timing',
    flow: 'browse',
    metric: 'LCP',
    unit: 'ms',
    scale: 'log',
    blocking: true,
    pairs: 6,
    base: 80,
    pr: 300,
    shift: 1.3,
    interval: { low: 1.2, high: 1.4 },
    delta: 0.05,
    verdict: 'regression',
    pWorse: 0.01,
    pBetter: 1,
  };

  it("LCP: the changed line sharing words with the LCP picture's address", () => {
    const page = 'examples/shop/src/app/page.tsx';
    const diff = diffOf(
      fileDiff(page, { 11: 'const heroSrc = heroImageUrl({ original: true });' }),
      fileDiff('examples/shop/src/app/products/[slug]/page.tsx', {
        35: 'productImageUrl(slug, { original: true })',
      }),
    );
    const evidence: FlowEvidence[] = [
      {
        flow: 'browse',
        base: [],
        pr: [
          run([], {
            lcp: { selector: 'img', url: 'http://localhost:3001/images/hero-original.png' },
          }),
        ],
      },
    ];
    const result = attachCauses(analysis({ results: [lcp] }), {
      diff,
      appDir: 'examples/shop',
      evidence,
    });
    expect((result.results[0] as TimingResult).cause).toEqual({
      file: page,
      line: 11,
      label: 'likely',
      how: 'words',
    });
  });

  it('LCP: a tie between hunks goes to the one whose changed line shares the most words', () => {
    const home = 'examples/shop/src/app/page.tsx';
    const product = 'examples/shop/src/app/products/[slug]/page.tsx';
    const diff = diffOf(
      fileDiff(home, { 11: 'heroImageUrl({ original: true })' }, { 10: '// the product image' }),
      fileDiff(product, { 35: 'productImageUrl(slug, { original: true })' }, { 34: '// image' }),
    );
    const url = 'http://localhost:3001/images/products/coffee-pot-original.png';
    const evidence: FlowEvidence[] = [
      { flow: 'browse', base: [], pr: [run([], { lcp: { selector: 'img', url } })] },
    ];
    const result = attachCauses(analysis({ results: [lcp] }), {
      diff,
      appDir: 'examples/shop',
      evidence,
    });
    expect((result.results[0] as TimingResult).cause).toMatchObject({ file: product, line: 35 });
  });

  it('CLS and memory: a changed line that ran in the flow', () => {
    const banner = 'examples/shop/src/components/PromoBanner.tsx';
    const diff = diffOf(fileDiff(banner, { 36: 'if (promo === null) return null;' }));
    const evidence: FlowEvidence[] = [
      {
        flow: 'browse',
        base: [],
        pr: [
          run([
            step({
              step: 'home',
              ran: { 'examples/shop/src/components/PromoBanner.tsx': [[30, 40]] },
            }),
          ]),
        ],
      },
    ];
    const cls = { ...lcp, metric: 'CLS', unit: 'score', scale: 'diff' } as TimingResult;
    const memory = { flow: 'browse', verdict: 'warning' } as MemoryResult;
    const result = attachCauses(analysis({ results: [cls], memory }), {
      diff,
      appDir: 'examples/shop',
      evidence,
    });
    const expected = { file: banner, line: 36, label: 'likely', how: 'ran' };
    expect((result.results[0] as TimingResult).cause).toEqual(expected);
    expect(result.memory?.cause).toEqual(expected);
  });

  it('passes, and TTFB, get no cause', () => {
    const diff = diffOf(fileDiff('examples/shop/src/a.ts', { 1: 'x' }));
    const evidence: FlowEvidence[] = [
      {
        flow: 'browse',
        base: [],
        pr: [run([step({ step: 'home', ran: { 'src/a.ts': [[1, 1]] } })])],
      },
    ];
    const results = [
      { ...lcp, verdict: 'pass' },
      { ...lcp, metric: 'TTFB' },
    ] as TimingResult[];
    const out = attachCauses(analysis({ results }), { diff, appDir: 'examples/shop', evidence });
    expect(out.results.map((r) => (r as TimingResult).cause)).toEqual([undefined, undefined]);
  });

  it('lists changed front-end files that no flow loaded, and keeps the screenshots and LCP elements', () => {
    const diff = diffOf(
      fileDiff('examples/shop/src/components/A.tsx', { 1: 'x' }),
      fileDiff('examples/shop/src/components/B.tsx', { 1: 'x' }),
      fileDiff('examples/shop/src/lib/server.ts', { 1: 'x' }),
    );
    const evidence: FlowEvidence[] = [
      {
        flow: 'browse',
        base: [
          run([step({ step: 'home', screenshot: 'b.png' })], { lcp: { selector: 'img.hero' } }),
        ],
        pr: [
          run([step({ step: 'home', screenshot: 'p.png' })], { loaded: ['src/components/A.tsx'] }),
        ],
      },
    ];
    const out = attachCauses(analysis({}), {
      diff,
      appDir: 'examples/shop',
      evidence,
      frontEndFiles: ['src/components/A.tsx', 'src/components/B.tsx'],
    });
    expect(out.notCovered).toEqual(['examples/shop/src/components/B.tsx']);
    expect(out.diagnostics).toEqual([
      {
        flow: 'browse',
        lcp: { base: { selector: 'img.hero' } },
        screenshots: [{ step: 'home', base: 'b.png', pr: 'p.png' }],
      },
    ]);
  });

  it('without a diff, only the diagnostics are added', () => {
    const f = finding({});
    const out = attachCauses(analysis({ findings: [f] }), { evidence: [] });
    expect(out.findings[0]).toBe(f);
    expect(out.diagnostics).toEqual([]);
  });
});

describe('helpers', () => {
  it('resolveFile: exact path in the app folder first, then by ending', () => {
    const diff = diffOf(
      fileDiff('examples/shop/src/a.ts', { 1: 'x' }),
      fileDiff('other/src/a.ts', { 1: 'x' }),
      fileDiff('src/b.ts', { 1: 'x' }),
    );
    expect(resolveFile(diff, 'src/a.ts', 'examples/shop')?.path).toBe('examples/shop/src/a.ts');
    expect(resolveFile(diff, './src/b.ts', 'examples/shop')?.path).toBe('src/b.ts');
    expect(resolveFile(diff, 'examples/shop/src/a.ts', '')?.path).toBe('examples/shop/src/a.ts');
    expect(resolveFile(diff, 'src/c.ts', '')).toBeUndefined();
    expect(resolveFile(diff, '_next/src/b.ts', '')?.path).toBe('src/b.ts');
    // Two changed files end in src/a.ts: too unsure.
    expect(resolveFile(diff, '_next/src/a.ts', '')).toBeUndefined();
  });

  it('changeNear: the nearest changed line within the window; a deletion only if none', () => {
    const file = {
      path: 'x',
      status: 'modified',
      added: [
        { line: 10, text: '' },
        { line: 14, text: '' },
      ],
      deletedAt: [12],
      hunks: [],
    } as const;
    expect(changeNear(file, 13, 3)).toBe(14);
    expect(changeNear(file, 18, 3)).toBeUndefined();
    expect(changeNear({ ...file, added: [] }, 13, 3)).toBe(12);
  });

  it('urlLiterals: the pieces of the path between placeholders', () => {
    expect(urlLiterals('GET /api/orders/:id/items?page=2')).toEqual(['/api/orders', '/items']);
    expect(urlLiterals('GET /')).toEqual([]);
    expect(urlLiterals('GET https://cdn.example/lib/:hash.js')).toEqual(['/lib']);
  });

  it('words: splits identifiers, paths and SQL; drops short and common words', () => {
    expect([...words('heroImageUrl({ original: true })')]).toEqual([
      'hero',
      'image',
      'url',
      'original',
    ]);
    expect([...words('/images/hero-original.png')]).toEqual(['image', 'hero', 'original']);
    expect([...words('select "reviews"."product_id" from "reviews"')]).toEqual([
      'review',
      'product',
    ]);
  });
});

describe('dependency bumps (F10)', () => {
  const chart: Bump = {
    name: 'chart.js',
    from: ['4.4.1'],
    to: ['4.5.0'],
    direct: true,
    file: 'examples/shop/package.json',
    line: 14,
  };
  const helper: Bump = {
    name: 'tiny-helper',
    from: ['1.0.0'],
    to: ['1.1.0'],
    direct: false,
    file: 'examples/shop/pnpm-lock.yaml',
    line: 220,
  };
  const pkgDiff = [
    fileDiff('examples/shop/package.json', { 14: '"chart.js": "^4.5.0",' }),
    fileDiff('examples/shop/pnpm-lock.yaml', { 220: 'tiny-helper@1.1.0:' }),
  ];
  const ownFile = 'examples/shop/src/components/Chart.tsx';
  const withOwn = diffOf(...pkgDiff, fileDiff(ownFile, { 30: 'renderChart(data);' }));
  const onlyBumps = diffOf(...pkgDiff);
  const chartCause = (label: string, others?: number) => ({
    file: 'examples/shop/package.json',
    line: 14,
    label,
    how: 'package',
    package: { name: 'chart.js', from: ['4.4.1'], to: ['4.5.0'], ...(others ? { others } : {}) },
  });

  function bumpCause(
    f: Finding,
    diff: PrDiff,
    steps: StepEvidence[],
    extra: { queries?: FlowEvidence['queries']; ignored?: (path: string) => boolean } = {},
  ) {
    const evidence: FlowEvidence[] = [
      {
        flow: 'browse',
        base: [],
        pr: [run(steps)],
        ...(extra.queries === undefined ? {} : { queries: extra.queries }),
      },
    ];
    return attachCauses(analysis({ findings: [f] }), {
      diff,
      appDir: 'examples/shop',
      evidence,
      bumps: [chart, helper],
      ...(extra.ignored === undefined ? {} : { ignored: extra.ignored }),
    }).findings[0]?.cause;
  }

  it("in your diff: the request's innermost frame is the bumped package's code", () => {
    const f = finding({ subject: 'GET /api/data' });
    const sent = (first: boolean) => [
      step({
        step: 'home',
        requests: [
          {
            key: 'GET /api/data',
            frames: [{ file: 'src/components/Chart.tsx', line: 90 }],
            packages: ['chart.js'],
            ...(first ? { packageFirst: true as const } : {}),
          },
        ],
      }),
    ];
    expect(bumpCause(f, withOwn, sent(true))).toEqual(chartCause('in-diff'));
    // Further down the stack: called from your diff.
    expect(bumpCause(f, withOwn, sent(false))).toEqual(chartCause('called-from-diff'));
  });

  it('own code in or called from the diff comes first; a bump on the stack beats own "likely"', () => {
    const f = finding({ subject: 'GET /api/data' });
    const steps = (line: number) => [
      step({
        step: 'home',
        requests: [
          {
            key: 'GET /api/data',
            frames: [{ file: 'src/components/Chart.tsx', line }],
            packages: ['tiny-helper', 'chart.js'],
          },
        ],
        ran: { 'src/components/Chart.tsx': [[1, 100]] },
      }),
    ];
    // The frame is next to the changed line: own code, in your diff.
    expect(bumpCause(f, withOwn, steps(31))).toMatchObject({
      file: ownFile,
      label: 'in-diff',
      how: 'stack',
    });
    // Far from it, the own cause would be "likely": the first bumped package on the stack wins.
    expect(bumpCause(f, withOwn, steps(90))).toEqual({
      file: 'examples/shop/pnpm-lock.yaml',
      line: 220,
      label: 'called-from-diff',
      how: 'package',
      package: { name: 'tiny-helper', from: ['1.0.0'], to: ['1.1.0'] },
    });
  });

  it("errors and queries: the packages on the error's stack and the queries' tags", () => {
    const error = finding({
      type: 'new-error',
      verdict: 'regression',
      errorKind: 'console',
      subject: 'Chart failed',
    });
    const steps = [
      step({
        step: 'home',
        errors: [
          {
            kind: 'console',
            message: 'Chart failed',
            stacks: [],
            packages: ['chart.js'],
            packageFirst: true,
          },
        ],
      }),
    ];
    expect(bumpCause(error, withOwn, steps)).toEqual(chartCause('in-diff'));

    const sql = 'select * from "points" where "id" = ?';
    const query = finding({ type: 'query-n-plus-one', verdict: 'regression', subject: sql });
    const pr: RunQueries[] = [
      {
        steps: [
          { step: 'home', ms: 1, queries: [{ sql, count: 9, ms: 1, packages: ['chart.js'] }] },
        ],
      },
    ];
    expect(bumpCause(query, withOwn, [], { queries: { base: [], pr } })).toEqual(
      chartCause('in-diff'),
    );
  });

  it('likely: a bumped package whose code loaded in the step, after own code that ran', () => {
    const f = finding({ type: 'transfer-size', subject: 'JavaScript' });
    expect(bumpCause(f, withOwn, [step({ step: 'home', packages: ['chart.js'] })])).toEqual(
      chartCause('likely'),
    );
    // A render-blocking file is a request: where its address is written, then the same rule.
    const blocking = finding({ type: 'render-blocking', subject: 'GET /chart.css' });
    expect(bumpCause(blocking, withOwn, [step({ step: 'home', packages: ['chart.js'] })])).toEqual(
      chartCause('likely'),
    );
    const imported = diffOf(
      fileDiff('examples/shop/src/app/layout.tsx', { 10: "import './chart.css';" }),
    );
    expect(bumpCause(blocking, imported, [step({ step: 'home' })])).toEqual({
      file: 'examples/shop/src/app/layout.tsx',
      line: 10,
      label: 'in-diff',
      how: 'url',
    });
    // Loaded in another step: nothing.
    expect(bumpCause(f, withOwn, [step({ step: 'cart', packages: ['chart.js'] })])).toBe(undefined);
    // Own changed code that ran in the step comes first.
    expect(
      bumpCause(f, withOwn, [
        step({
          step: 'home',
          packages: ['chart.js'],
          ran: { 'src/components/Chart.tsx': [[1, 100]] },
        }),
      ]),
    ).toMatchObject({ file: ownFile, label: 'likely', how: 'ran' });
  });

  it('a PR of only bumps: anything still without a cause gets the bump list', () => {
    const f = finding({ type: 'transfer-size', subject: 'JavaScript' });
    // The first direct dependency, with how many others.
    expect(bumpCause(f, onlyBumps, [])).toEqual(chartCause('likely', 1));
    // An ignored file doesn't count; one that isn't stops it.
    const readme = diffOf(...pkgDiff, fileDiff('README.md', { 1: 'x' }));
    expect(bumpCause(f, readme, [], { ignored: (path) => path === 'README.md' })).toEqual(
      chartCause('likely', 1),
    );
    expect(bumpCause(f, readme, [])).toBeUndefined();
    expect(bumpCause(f, withOwn, [])).toBeUndefined();

    // TTFB and server CPU too, which never get an own-code cause.
    const ttfb = {
      kind: 'timing',
      flow: 'browse',
      metric: 'TTFB',
      unit: 'ms',
      scale: 'log',
      blocking: true,
      pairs: 6,
      base: 80,
      pr: 300,
      shift: 1.3,
      interval: { low: 1.2, high: 1.4 },
      delta: 0.05,
      verdict: 'regression',
      pWorse: 0.01,
      pBetter: 1,
    } as TimingResult;
    const out = attachCauses(analysis({ results: [ttfb] }), {
      diff: onlyBumps,
      appDir: 'examples/shop',
      evidence: [{ flow: 'browse', base: [], pr: [] }],
      bumps: [helper],
    });
    expect((out.results[0] as TimingResult).cause).toEqual({
      file: 'examples/shop/pnpm-lock.yaml',
      line: 220,
      label: 'likely',
      how: 'package',
      package: { name: 'tiny-helper', from: ['1.0.0'], to: ['1.1.0'] },
    });
  });
});

describe('the load run’s cause (§13 D5)', () => {
  const side = { p50: 5, p95: 20, rps: 300, requests: 9000, failed: 0, clientErrors: 0 };
  const load: LoadResult = {
    connections: 8,
    seconds: 5,
    endpoints: 2,
    flows: ['browse'],
    pairs: 8,
    base: side,
    pr: { ...side, p95: 60 },
    shift: Math.log(3),
    interval: { low: 1, high: 1.2 },
    delta: Math.log(1.3),
    pWorse: 0.004,
    verdict: 'warning',
    failures: 'pass',
    slower: [{ endpoint: 'GET /api/cart', base: 10, pr: 30 }],
  };
  const DB = 'examples/shop/src/db/index.ts';
  const ROUTE = 'examples/shop/src/app/api/cart/route.ts';
  const causeWith = (diff: PrDiff, evidence: Partial<FlowEvidence>, flows = ['browse']) =>
    attachCauses(analysis({ load: { ...load, flows } }), {
      diff,
      appDir: 'examples/shop',
      evidence: [{ flow: 'browse', base: [], pr: [], ...evidence }],
    }).load?.cause;

  it('names a changed line with a slower endpoint in it first', () => {
    const diff = diffOf(
      fileDiff(DB, { 23: '    max: 1,' }),
      fileDiff(ROUTE, { 4: "  const url = '/api/cart';" }),
    );
    expect(causeWith(diff, { serverLoaded: ['src/db/index.ts'] })).toEqual({
      file: ROUTE,
      line: 4,
      label: 'in-diff',
      how: 'url',
    });
  });

  it('then a changed server line that ran, then one in a server file that only loaded', () => {
    const diff = diffOf(fileDiff(DB, { 23: '    max: 1,' }), fileDiff(ROUTE, { 9: 'x()' }));
    expect(
      causeWith(diff, { serverRan: [{ 'src/app/api/cart/route.ts': [[1, 20]] }] }),
    ).toMatchObject({ file: ROUTE, line: 9, how: 'ran' });
    expect(causeWith(diff, { serverLoaded: ['src/db/index.ts'] })).toEqual({
      file: DB,
      line: 23,
      label: 'likely',
      how: 'ran',
    });
    // Only the flows whose calls were loaded count.
    expect(causeWith(diff, { serverLoaded: ['src/db/index.ts'] }, ['checkout'])).toBeUndefined();
  });

  it('gives none without a warning', () => {
    const diff = diffOf(fileDiff(DB, { 23: '    max: 1,' }));
    const passed = attachCauses(analysis({ load: { ...load, verdict: 'pass' } }), {
      diff,
      appDir: 'examples/shop',
      evidence: [{ flow: 'browse', base: [], pr: [], serverLoaded: ['src/db/index.ts'] }],
    });
    expect(passed.load?.cause).toBeUndefined();
  });
});
