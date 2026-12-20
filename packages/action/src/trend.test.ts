import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import { COMMENT_MARKER, formatComment, type CommentContext } from '@pairrun/report';
import { describe, expect, it } from 'vitest';

import { mergedResults, readHistory, releaseCheck } from './history.js';
import { REPORT_SCHEMA } from './report-file.js';
import { ACTIONS_BOT, type ApiResponse, type GithubApi } from './report-workflow.js';
import { publishTrend, TREND_MARKER, TREND_TITLE, type TrendSettings } from './trend.js';

const REPO = 'octo/shop';

const lcp = (percent: number, verdict: TimingResult['verdict'] = 'inconclusive'): TimingResult => ({
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 1000,
  pr: 1000 * (1 + percent / 100),
  shift: Math.log(1 + percent / 100),
  interval: { low: Math.log(1 + (percent - 2) / 100), high: Math.log(1 + (percent + 2) / 100) },
  delta: Math.log(1.05),
  floor: Math.log(1.05),
  verdict,
  pWorse: 0.5,
  pBetter: 0.5,
});

const analysis = (parts: Partial<ComparisonAnalysis> = {}): ComparisonAnalysis => ({
  mode: 'full',
  results: [lcp(1)],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'inconclusive',
  skipped: [],
  notes: [],
  ...parts,
});

const context: CommentContext = {
  pairs: 20,
  browser: 'Chromium 140',
  durationMs: 600_000,
  compared: {
    kind: 'commits',
    base: { ref: 'v1.2.0', sha: 'b'.repeat(40) },
    pr: { ref: 'c'.repeat(40), sha: 'c'.repeat(40) },
    startMode: 'commands',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
  },
};

const report = (a: ComparisonAnalysis): Uint8Array =>
  Buffer.from(JSON.stringify({ schema: REPORT_SCHEMA, kind: 'result', analysis: a, context }));

interface Issue {
  number: number;
  body: string;
  user: { login: string };
  updated_at: string;
  html_url: string;
  pull_request?: object;
}

class FakeGithub implements GithubApi {
  calls: { method: string; path: string; body?: unknown }[] = [];
  issues: Issue[] = [];
  issueComments: { issue: number; body: string }[] = [];
  graphql: unknown = { data: { repository: { pullRequests: { nodes: [] } } } };

  request(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<ApiResponse> {
    this.calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    const ok = (json: unknown): Promise<ApiResponse> => Promise.resolve({ status: 200, json });
    const [route = '', query = ''] = path.split('?');
    if (method === 'POST' && route === '/graphql') return ok(this.graphql);
    if (method === 'GET' && route === `/repos/${REPO}/issues`) {
      const creator = new URLSearchParams(query).get('creator');
      return ok(this.issues.filter((i) => i.user.login === creator));
    }
    if (method === 'POST' && route === `/repos/${REPO}/issues`) {
      const number = 40 + this.issues.length;
      this.issues.push({
        number,
        body: (body as { body: string }).body,
        user: { login: ACTIONS_BOT },
        updated_at: '2026-12-21T04:40:00Z',
        html_url: `https://github.com/${REPO}/issues/${String(number)}`,
      });
      return ok({ number });
    }
    const one = new RegExp(`^/repos/${REPO}/issues/(\\d+)(/comments)?$`).exec(route);
    if (one !== null) {
      const issue = this.issues.find((i) => i.number === Number(one[1]));
      if (issue === undefined) return Promise.reject(new Error('HTTP 404'));
      if (method === 'PATCH' && one[2] === undefined) {
        issue.body = (body as { body: string }).body;
        return ok({});
      }
      if (method === 'POST' && one[2] === '/comments') {
        this.issueComments.push({ issue: issue.number, body: (body as { body: string }).body });
        return ok({});
      }
    }
    return Promise.reject(new Error(`unexpected ${method} ${path}`));
  }

  file(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  artifactZip(): Promise<Buffer> {
    return Promise.reject(new Error('no artifacts here'));
  }
}

const settings = (r: Uint8Array | undefined): TrendSettings => ({
  repo: REPO,
  report: r,
  base: { ref: 'v1.2.0', sha: 'b'.repeat(40) },
  head: { ref: 'main', sha: 'c'.repeat(40) },
  runUrl: `https://github.com/${REPO}/actions/runs/5`,
  now: new Date('2026-12-21T04:30:00Z'),
});

const regression = analysis({ outcome: 'regression', results: [lcp(30, 'regression')] });

describe('the release check issue (§13 J3c)', () => {
  it('creates the issue the first time, with what was compared and the result', async () => {
    const api = new FakeGithub();
    const outcome = await publishTrend(api, settings(report(regression)));
    expect(outcome).toMatchObject({ kind: 'created', issue: 40, notified: false });
    const issue = api.issues[0];
    expect(api.calls.find((c) => c.method === 'POST')?.body).toMatchObject({ title: TREND_TITLE });
    expect(issue?.body.startsWith(TREND_MARKER)).toBe(true);
    expect(issue?.body).toContain(
      '**`main` @ `ccccccc` vs `v1.2.0` @ `bbbbbbb`**, checked 21 Dec 2026 ([run](https://github.com/octo/shop/actions/runs/5)).',
    );
    expect(issue?.body).toContain('*Base* is `v1.2.0` and *PR* is `main`');
    expect(issue?.body).toContain('⛔');
    expect(issue?.body).toMatch(/`lcp-[0-9a-f]{6}`/);
    expect(issue?.body).not.toContain('/pairrun dismiss');
    expect(issue?.body).toContain('<!-- pairrun:data ');
  });

  it('replaces the body each week and comments only on a new ⛔', async () => {
    const api = new FakeGithub();
    await publishTrend(api, settings(report(analysis())));
    // A week later: a regression the last check didn't have.
    const second = await publishTrend(api, settings(report(regression)));
    expect(second).toMatchObject({ kind: 'updated', issue: 40, notified: true });
    expect(api.issues).toHaveLength(1);
    expect(api.issueComments).toHaveLength(1);
    expect(api.issueComments[0]?.body).toContain('New since the last check');
    expect(api.issueComments[0]?.body).toMatch(
      /- ⛔ LCP regression in "browse".*`lcp-[0-9a-f]{6}`/,
    );
    // The week after: the same regression again, so nobody is told twice.
    const third = await publishTrend(api, settings(report(regression)));
    expect(third.notified).toBe(false);
    expect(api.issueComments).toHaveLength(1);
  });

  it("ignores issues that aren't pairrun's, and says why when there's no result", async () => {
    const api = new FakeGithub();
    api.issues.push({
      number: 3,
      body: `${TREND_MARKER} copied by someone`,
      user: { login: 'mallory' },
      updated_at: '',
      html_url: '',
    });
    const outcome = await publishTrend(api, settings(undefined));
    expect(outcome.kind).toBe('created');
    expect(api.issues[1]?.body).toContain("didn't get a result: the measure job left no result");
    const refused = await publishTrend(api, settings(Buffer.from('{"schema": 99}')));
    expect(refused.kind).toBe('updated');
    expect(api.issues[1]?.body).not.toContain('<!-- pairrun:data ');
  });
});

/** A merged PR whose pairrun comment says browse LCP moved by `percent`. */
const mergedPr = (number: number, percent: number, login = 'github-actions') => ({
  number,
  mergedAt: `2026-12-${String(10 + number).padStart(2, '0')}T10:00:00Z`,
  comments: {
    nodes: [
      { author: { login: 'alice' }, body: 'looks good' },
      {
        author: { login },
        body: formatComment(analysis({ results: [lcp(percent)] }), {
          ...context,
          github: { blocking: false },
        }),
      },
    ],
  },
});

describe('reading the history (§13 H2)', () => {
  it("reads merged PRs' data lines from pairrun's bot only, in either login form", async () => {
    const api = new FakeGithub();
    api.graphql = {
      data: {
        repository: {
          pullRequests: {
            nodes: [
              mergedPr(1, 2),
              mergedPr(2, 3, 'github-actions[bot]'),
              mergedPr(3, 50, 'mallory'),
              { number: 4, mergedAt: '2026-12-20T10:00:00Z', comments: { nodes: [] } },
              null,
            ],
          },
        },
      },
    };
    const log: string[] = [];
    const { looked, merged } = await mergedResults(
      api,
      { repo: REPO, defaultBranch: 'main', prs: 20, bot: ACTIONS_BOT },
      log,
    );
    expect(looked).toBe(4);
    expect(merged.map((m) => m.pr)).toEqual([2, 1]);
    const query = api.calls[0]?.body as { variables: unknown };
    expect(query.variables).toEqual({ owner: 'octo', name: 'shop', base: 'main', n: 20 });
  });

  it('skips comments from before M23 (no timing) and says what GraphQL refused', async () => {
    const api = new FakeGithub();
    api.graphql = {
      errors: [{ message: 'Resource not accessible by integration' }],
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 1,
                mergedAt: '2026-12-01T00:00:00Z',
                comments: {
                  nodes: [
                    {
                      author: { login: 'github-actions' },
                      body: `${COMMENT_MARKER}\n<!-- pairrun:data {"v":1,"problems":[],"dismissed":[]} -->`,
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };
    const log: string[] = [];
    const { merged } = await mergedResults(
      api,
      { repo: REPO, defaultBranch: 'main', prs: 5, bot: ACTIONS_BOT },
      log,
    );
    expect(merged).toEqual([]);
    expect(log.join('\n')).toContain('Resource not accessible by integration');
  });

  it('reads the last release check from its issue', async () => {
    const api = new FakeGithub();
    await publishTrend(api, settings(report(regression)));
    expect(await releaseCheck(api, REPO, ACTIONS_BOT)).toEqual({
      date: '2026-12-21T04:40:00Z',
      head: 'main',
      base: 'v1.2.0',
      outcome: 'regression',
      regressions: 1,
      warnings: 0,
      url: 'https://github.com/octo/shop/issues/40',
    });
  });

  it('adds it all up for the comment, and never fails the report', async () => {
    const api = new FakeGithub();
    api.graphql = {
      data: {
        repository: {
          pullRequests: { nodes: [1, 2, 3, 4, 5, 6].map((n) => mergedPr(n, 2)) },
        },
      },
    };
    const log: string[] = [];
    const history = await readHistory(
      api,
      analysis(),
      { repo: REPO, defaultBranch: 'main', prs: 20, bot: ACTIONS_BOT },
      log,
    );
    expect(history).toMatchObject({ looked: 6, withData: 6, rows: [{ prs: 6, creep: true }] });
    expect(log.at(-1)).toContain('6 of 6 merged PRs had results');

    const broken: GithubApi = {
      request: () => Promise.reject(new Error('HTTP 502')),
      file: () => Promise.resolve(undefined),
      artifactZip: () => Promise.reject(new Error('no')),
    };
    const brokenLog: string[] = [];
    expect(
      await readHistory(
        broken,
        analysis(),
        { repo: REPO, defaultBranch: 'main', prs: 20, bot: ACTIONS_BOT },
        brokenLog,
      ),
    ).toBeUndefined();
    expect(brokenLog.join('\n')).toContain('HTTP 502');
    // Off, or nothing timed (quick mode): not even a call.
    const quiet = new FakeGithub();
    await readHistory(
      quiet,
      analysis(),
      { repo: REPO, defaultBranch: 'main', prs: 0, bot: ACTIONS_BOT },
      [],
    );
    await readHistory(
      quiet,
      analysis({ mode: 'quick', results: [] }),
      { repo: REPO, defaultBranch: 'main', prs: 20, bot: ACTIONS_BOT },
      [],
    );
    expect(quiet.calls).toEqual([]);
  });
});
