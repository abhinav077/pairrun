import { applyDismissals, formatComment, type CommentContext } from '@pairrun/report';
import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import { countDismissals, formatDismissalCount, parseCommentData } from './dismissal-count.js';
import { ACTIONS_BOT, type ApiResponse, type GithubApi } from './report-workflow.js';

const REPO = 'octo/shop';

const lcp = (flow: string): TimingResult => ({
  kind: 'timing',
  flow,
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 1000,
  pr: 1200,
  shift: Math.log(1.2),
  interval: { low: Math.log(1.1), high: Math.log(1.3) },
  delta: Math.log(1.05),
  verdict: 'regression',
  pWorse: 1e-6,
  pBetter: 1,
});

const context: CommentContext = {
  pairs: 20,
  browser: 'Chromium',
  durationMs: 60_000,
  compared: {
    kind: 'commits',
    base: { ref: 'main', sha: 'b'.repeat(40) },
    pr: { ref: 'x', sha: 'a'.repeat(40) },
    startMode: 'commands',
    machine: { cpuModel: 'x', vcpus: 4, runner: 'github-hosted' },
  },
  github: { blocking: false, commands: 'write' },
};

/** pairrun's comment for two LCP regressions, the first dismissed when `dismiss` is set. */
function pairrunComment(dismiss?: string): string {
  const analysis: ComparisonAnalysis = {
    mode: 'full',
    results: [lcp('home'), lcp('checkout')],
    findings: [],
    links: [],
    flowIssues: [],
    outcome: 'regression',
    skipped: [],
    notes: [],
  };
  const commands =
    dismiss === undefined ? [] : [{ action: 'dismiss' as const, target: dismiss, by: 'alice' }];
  const { analysis: after, dismissed } = applyDismissals(analysis, commands);
  return formatComment(after, { ...context, dismissed });
}

class Fake implements GithubApi {
  constructor(private readonly prs: Record<number, { body: string; login: string }[]>) {}
  request(_method: string, path: string): Promise<ApiResponse> {
    const ok = (json: unknown) => Promise.resolve({ status: 200, json });
    if (path.startsWith(`/repos/${REPO}/pulls?`)) {
      return ok(
        path.includes('page=1') ? Object.keys(this.prs).map((n) => ({ number: Number(n) })) : [],
      );
    }
    const m = /\/issues\/(\d+)\/comments/.exec(path);
    if (m !== null) {
      return ok(
        path.includes('page=1')
          ? (this.prs[Number(m[1])] ?? []).map((c, i) => ({
              id: i,
              body: c.body,
              user: { login: c.login },
            }))
          : [],
      );
    }
    return Promise.reject(new Error(`unexpected ${path}`));
  }
  file(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  artifactZip(): Promise<Buffer> {
    return Promise.reject(new Error('no'));
  }
}

describe('counting dismissals (§13 G7c)', () => {
  it("reads the data line of pairrun's own comment", () => {
    const data = parseCommentData(pairrunComment('lcp'));
    expect(data?.problems).toEqual([]);
    expect(data?.dismissed.map((d) => [d.kind, d.by])).toEqual([
      ['lcp', 'alice'],
      ['lcp', 'alice'],
    ]);
    expect(parseCommentData('<!-- pairrun -->\nno data')).toBeUndefined();
    expect(
      parseCommentData('<!-- pairrun:data {"v":2,"problems":[],"dismissed":[]} -->'),
    ).toBeUndefined();
    expect(parseCommentData('<!-- pairrun:data {nope -->')).toBeUndefined();
  });

  it('counts per kind and per person over the PRs, only from pairrun', async () => {
    const fake = new Fake({
      1: [{ body: pairrunComment('lcp'), login: ACTIONS_BOT }],
      2: [{ body: pairrunComment(), login: ACTIONS_BOT }],
      3: [{ body: pairrunComment('lcp'), login: 'mallory' }],
      4: [],
    });
    const count = await countDismissals(fake, { repo: REPO, prs: 100 });
    expect(count).toEqual({
      prs: 4,
      withData: 2,
      kinds: [{ kind: 'lcp', shown: 4, dismissed: 2 }],
      by: [{ login: 'alice', dismissed: 2 }],
    });
    const text = formatDismissalCount(count, REPO);
    expect(text).toContain('2 of the last 4 PRs');
    expect(text).toMatch(/lcp\s+4\s+2\s+50%/);
    expect(text).toContain('In all: 2 of 4 problems dismissed (50%).');
    expect(text).toContain('By: @alice 2.');
  });

  it('reads only as many PRs as asked', async () => {
    const fake = new Fake({ 1: [], 2: [], 3: [] });
    expect((await countDismissals(fake, { repo: REPO, prs: 2 })).prs).toBe(2);
  });
});
