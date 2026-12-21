import type { CpuFunction, CpuProfileSummary, LeakEvidence, RunEvidence } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import type { ComparisonAnalysis, TimingResult } from './analyze-comparison.js';
import { analyzeComparison } from './analyze-comparison.js';
import { attachCauses, type FlowEvidence } from './causes.js';
import { baseLineOf, parseDiff } from './diff.js';
import { analyzeMemory, type MemoryResult, type MemorySamples } from './memory.js';
import { compareCpu, compareLeaks, leakSuspected } from './profiles.js';

function fn(partial: Partial<CpuFunction> & { fn: string; selfMs: number }): CpuFunction {
  return { file: 'src/lib/catalog.ts', line: 10, totalMs: partial.selfMs, callers: [], ...partial };
}

function profile(...functions: CpuFunction[]): CpuProfileSummary {
  return { durationMs: 1000, samples: 4000, busyMs: 500, functions, packages: {} };
}

describe('compareCpu (F3)', () => {
  it('names a function whose every PR run is slower, by at least 5 ms and 20%', () => {
    const base = [profile(fn({ fn: 'sort', selfMs: 3 })), profile(fn({ fn: 'sort', selfMs: 4 }))];
    const pr = [
      profile(fn({ fn: 'sort', selfMs: 80, lines: [10, 30] })),
      profile(fn({ fn: 'sort', selfMs: 90 })),
    ];
    expect(compareCpu('browser', base, pr)).toEqual({
      where: 'browser',
      runs: { base: 2, pr: 2 },
      slower: [
        // The PR run where it took longest gives its place.
        { file: 'src/lib/catalog.ts', line: 10, fn: 'sort', callers: [], base: 3.5, pr: 85 },
      ],
    });
  });

  it('leaves out overlapping runs, small changes and small shares', () => {
    const base = [
      profile(
        fn({ fn: 'a', selfMs: 10 }),
        fn({ fn: 'b', selfMs: 100 }),
        fn({ fn: 'c', selfMs: 1 }),
      ),
      profile(
        fn({ fn: 'a', selfMs: 60 }),
        fn({ fn: 'b', selfMs: 100 }),
        fn({ fn: 'c', selfMs: 1 }),
      ),
    ];
    const pr = [
      // a: one PR run below a base run. b: +10 ms is under 20% of 100. c: +3 ms.
      profile(
        fn({ fn: 'a', selfMs: 50 }),
        fn({ fn: 'b', selfMs: 110 }),
        fn({ fn: 'c', selfMs: 4 }),
      ),
      profile(
        fn({ fn: 'a', selfMs: 70 }),
        fn({ fn: 'b', selfMs: 110 }),
        fn({ fn: 'c', selfMs: 4 }),
      ),
    ];
    expect(compareCpu('server', base, pr)?.slower).toEqual([]);
    expect(compareCpu('server', [], pr)).toBeUndefined();
  });

  it("matches an anonymous function at its base line, through the diff's hunks", () => {
    // 3 lines added at the top: the callback moved from line 20 to 23, and isn't new.
    const diff = parseDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,0 +1,3 @@',
        '+one',
        '+two',
        '+three',
      ].join('\n'),
    );
    const file = diff.files[0];
    expect(file === undefined ? 0 : baseLineOf(file, 23)).toBe(20);
    const base = [profile(fn({ file: 'src/a.ts', fn: '', line: 20, selfMs: 30 }))];
    const pr = [profile(fn({ file: 'src/a.ts', fn: '', line: 23, selfMs: 31 }))];
    const toBase = (f: string, line: number) => ({
      file: f,
      line: file === undefined ? line : baseLineOf(file, line),
    });
    expect(compareCpu('browser', base, pr, toBase)?.slower).toEqual([]);
    // Without the translation it would look new.
    expect(compareCpu('browser', base, pr)?.slower).toHaveLength(1);
  });
});

const KB = 1024;

function leak(partial: Partial<LeakEvidence>): LeakEvidence {
  return { notes: [], ...partial };
}

describe('compareLeaks (F4, D4.2)', () => {
  const site = (fnName: string, bytes: number) => ({
    file: 'src/components/Gallery.tsx',
    line: 14,
    fn: fnName,
    bytes,
    stack: [{ file: 'src/components/Gallery.tsx', line: 14, fn: fnName }],
  });
  const summary = (...sites: ReturnType<typeof site>[]) => ({
    bytes: sites.reduce((sum, s) => sum + s.bytes, 0),
    sites,
    packages: {},
    otherBytes: 0,
  });

  it('keeps sites with 256 KB more alive, and groups with 4 more objects and 64 KB more', () => {
    const base = leak({
      allocations: summary(site('buildTiles', 100 * KB), site('cache', 50 * KB)),
      kept: {
        count: 10,
        bytes: 10 * KB,
        groups: [{ name: 'Object', count: 10, bytes: 10 * KB }],
      },
    });
    const pr = leak({
      allocations: summary(site('buildTiles', 2400 * KB), site('cache', 200 * KB)),
      kept: {
        count: 4000,
        bytes: 900 * KB,
        groups: [
          {
            name: 'Object',
            count: 2400,
            bytes: 900 * KB,
            path: [{ name: 'Window', kind: 'native' }],
          },
          { name: 'string', count: 3, bytes: 500 * KB },
          { name: 'Array', count: 400, bytes: 60 * KB },
        ],
      },
    });
    const result = compareLeaks(base, pr);
    expect(result?.sites.map((s) => [s.fn, s.base, s.pr])).toEqual([
      ['buildTiles', 100 * KB, 2400 * KB],
    ]);
    expect(result?.kept).toEqual([
      {
        name: 'Object',
        base: { count: 10, bytes: 10 * KB },
        pr: { count: 2400, bytes: 900 * KB },
        path: [{ name: 'Window', kind: 'native' }],
      },
    ]);
  });

  it('says what is missing, and gives nothing without the PR run', () => {
    expect(compareLeaks(leak({}), undefined)).toBeUndefined();
    expect(compareLeaks(leak({ notes: ['a'] }), leak({ notes: ['a', 'b'] }))).toEqual({
      sites: [],
      kept: [],
      notes: ['a', 'b'],
    });
    expect(compareLeaks(undefined, leak({}))).toBeUndefined();
  });
});

function memoryRuns(
  base: number[],
  pr: number[],
  server?: { base: number[]; pr: number[] },
): MemorySamples {
  const readings = (slope: number) => [
    10,
    10 + slope,
    10 + 2 * slope,
    10 + 3 * slope,
    10 + 4 * slope,
    10 + 5 * slope,
  ];
  return {
    flow: 'browse',
    runs: base.flatMap((b, pair) => [
      {
        side: 'base' as const,
        pair,
        heapMb: readings(b),
        ...(server === undefined ? {} : { serverHeapMb: readings(server.base[pair] ?? 0) }),
      },
      {
        side: 'pr' as const,
        pair,
        heapMb: readings(pr[pair] ?? 0),
        ...(server === undefined ? {} : { serverHeapMb: readings(server.pr[pair] ?? 0) }),
      },
    ]),
  };
}

describe('server memory (D4.3) and the evidence trigger (F4)', () => {
  it('suspects growth where the PR grows at least 0.5 MB per loop more, per place', () => {
    const samples = memoryRuns([0, 0, 0, 0, 0], [1, 1.1, 0.9, 1, 1], {
      base: [0, 0, 0, 0, 0],
      pr: [0.1, 0, 0.2, 0, 0.1],
    });
    expect(leakSuspected(samples)).toEqual({ browser: true, server: false });
    expect(leakSuspected(memoryRuns([0, 0], [0.4, 0.4]))).toEqual({
      browser: false,
      server: false,
    });
  });

  it("compares the server's readings with the same rules as the page's", () => {
    const samples = memoryRuns([0, 0, 0, 0, 0], [0, 0, 0, 0, 0], {
      base: [0.01, 0.02, 0, 0.01, 0.02],
      pr: [1.5, 1.6, 1.4, 1.5, 1.6],
    });
    const server = analyzeMemory(samples, 'seed', 'server');
    expect(server.result).toMatchObject({ verdict: 'warning', pairs: 5 });
    expect(server.result?.pr).toBeCloseTo(1.5, 5);
    expect(analyzeMemory(samples, 'seed').result?.verdict).toBe('pass');
    // No server readings at all: no result, no note.
    expect(analyzeMemory(memoryRuns([0, 0], [0, 0]), 'seed', 'server')).toEqual({ notes: [] });
  });

  it('puts the evidence runs on the results, server beside browser', () => {
    const samples = memoryRuns([0, 0, 0, 0, 0], [1, 1, 1, 1, 1], {
      base: [0, 0, 0, 0, 0],
      pr: [2, 2, 2, 2, 2],
    });
    const allocations = (bytes: number) => ({
      bytes,
      sites: [{ file: 'server.js', line: 5, fn: 'remember', bytes, stack: [] }],
      packages: {},
      otherBytes: 0,
    });
    const evidence = (side: 'base' | 'pr', bytes: number) => ({
      side,
      pair: 5,
      heapMb: [],
      leak: { server: leak({ allocations: allocations(bytes) }) },
    });
    const analysis = analyzeComparison([], {
      seed: 'seed',
      memory: { ...samples, evidence: [evidence('base', 0), evidence('pr', 4096 * KB)] },
    });
    expect(analysis.serverMemory?.verdict).toBe('warning');
    expect(analysis.serverMemory?.leak?.sites.map((s) => s.fn)).toEqual(['remember']);
    expect(analysis.memory?.leak).toBeUndefined();
  });
});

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

const cpu: TimingResult = {
  kind: 'timing',
  flow: 'browse',
  metric: 'Main-thread CPU',
  unit: 'ms',
  scale: 'log',
  blocking: false,
  pairs: 20,
  base: 300,
  pr: 420,
  shift: 0.33,
  interval: { low: 0.2, high: 0.4 },
  delta: 0.1,
  verdict: 'warning',
  pWorse: 0.001,
  pBetter: 1,
};

/** A diff changing `lines` of one file (each a one-line change). */
function diffChanging(path: string, lines: number[]): ReturnType<typeof parseDiff> {
  return parseDiff(
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      ...lines.flatMap((line) => [`@@ -${String(line)},1 +${String(line)},1 @@`, '-old', '+new']),
    ].join('\n'),
  );
}

function evidenceRun(cpuProfile: CpuProfileSummary): RunEvidence {
  return { steps: [], loaded: [], cpu: cpuProfile };
}

describe('causes from profiles (F3, F4, F6)', () => {
  const slowBase = [
    profile(fn({ fn: 'sortProducts', selfMs: 3 })),
    profile(fn({ fn: 'sortProducts', selfMs: 3 })),
  ];
  const slowPr = (
    caller = { file: 'src/app/page.tsx', line: 5, fn: 'Page', lines: [5, 40] as [number, number] },
  ) => [
    profile(fn({ fn: 'sortProducts', selfMs: 90, lines: [10, 20], callers: [caller] })),
    profile(fn({ fn: 'sortProducts', selfMs: 95, lines: [10, 20], callers: [caller] })),
  ];
  const evidence = (pr: CpuProfileSummary[]): FlowEvidence[] => [
    { flow: 'browse', base: slowBase.map(evidenceRun), pr: pr.map(evidenceRun) },
  ];

  it('a slower function holding a changed line is in your diff', () => {
    const result = attachCauses(analysis({ results: [cpu] }), {
      diff: diffChanging('src/lib/catalog.ts', [15]),
      evidence: evidence(slowPr()),
    });
    const timing = result.results[0] as TimingResult;
    expect(timing.profile?.slower.map((s) => s.fn)).toEqual(['sortProducts']);
    expect(timing.cause).toEqual({
      file: 'src/lib/catalog.ts',
      line: 15,
      label: 'in-diff',
      how: 'profile',
      seen: { file: 'src/lib/catalog.ts', line: 10 },
    });
  });

  it('a changed caller is "called from your diff"; a changed line elsewhere in its file is likely', () => {
    const called = attachCauses(analysis({ results: [cpu] }), {
      diff: diffChanging('src/app/page.tsx', [30]),
      evidence: evidence(slowPr()),
    });
    expect((called.results[0] as TimingResult).cause).toMatchObject({
      file: 'src/app/page.tsx',
      line: 30,
      label: 'called-from-diff',
      how: 'profile',
    });
    const likely = attachCauses(analysis({ results: [cpu] }), {
      diff: diffChanging('src/lib/catalog.ts', [60]),
      evidence: evidence(slowPr()),
    });
    expect((likely.results[0] as TimingResult).cause).toMatchObject({
      line: 60,
      label: 'likely',
      how: 'profile',
    });
  });

  it("server CPU reads the server's profiles; without a diff the slower functions still show", () => {
    const server = { ...cpu, metric: 'Server CPU' } as TimingResult;
    const flows: FlowEvidence[] = [
      { flow: 'browse', base: [], pr: [], serverCpu: { base: slowBase, pr: slowPr() } },
    ];
    const result = attachCauses(analysis({ results: [server] }), { evidence: flows });
    const timing = result.results[0] as TimingResult;
    expect(timing.profile?.where).toBe('server');
    expect(timing.cause).toBeUndefined();
  });

  it('a memory warning: the allocating stack first, then the closure holding what stays', () => {
    const memory = {
      flow: 'browse',
      verdict: 'warning',
      leak: {
        sites: [
          {
            file: 'src/components/Gallery.tsx',
            line: 3,
            fn: 'buildTiles',
            lines: [3, 8],
            base: 0,
            pr: 2_000_000,
            stack: [
              { file: 'src/components/Gallery.tsx', line: 3, fn: 'buildTiles', lines: [3, 8] },
              { file: 'src/components/Gallery.tsx', line: 32, fn: '', lines: [32, 45] },
            ],
          },
        ],
        kept: [
          {
            name: 'Object',
            base: { count: 0, bytes: 0 },
            pr: { count: 2400, bytes: 900_000 },
            path: [
              { name: 'Window', kind: 'native' },
              {
                name: 'onResize',
                kind: 'closure',
                source: { file: 'src/components/Gallery.tsx', line: 36 },
              },
            ],
          },
        ],
        notes: [],
      },
    } as unknown as MemoryResult;
    const result = attachCauses(analysis({ memory }), {
      diff: diffChanging('src/components/Gallery.tsx', [43]),
      evidence: [],
    });
    expect(result.memory?.cause).toEqual({
      file: 'src/components/Gallery.tsx',
      line: 43,
      label: 'called-from-diff',
      how: 'allocation',
      seen: { file: 'src/components/Gallery.tsx', line: 32 },
    });
    // A change next to the closure holding what stays is in your diff, even though the
    // allocating stack only passes by it (called from your diff) — the innermost wins.
    const closure = attachCauses(analysis({ memory }), {
      diff: diffChanging('src/components/Gallery.tsx', [37]),
      evidence: [],
    });
    expect(closure.memory?.cause).toMatchObject({
      line: 37,
      label: 'in-diff',
      seen: { line: 36 },
    });
    const server = attachCauses(analysis({ serverMemory: { ...memory, flow: 'browse' } }), {
      diff: diffChanging('src/components/Gallery.tsx', [5]),
      evidence: [],
    });
    expect(server.serverMemory?.cause).toMatchObject({
      line: 5,
      label: 'in-diff',
      how: 'allocation',
    });
  });
});
