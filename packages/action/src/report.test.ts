import type { ComparisonAnalysis, TimingResult } from '@pairrun/analysis';
import type { CommentContext } from '@pairrun/report';
import { describe, expect, it } from 'vitest';

import { REPORT_SCHEMA } from './report-file.js';
import { MAX_REPORT_BYTES, parseReport } from './report-schema.js';
import {
  ACTIONS_BOT,
  botLogin,
  fitComment,
  MAX_COMMENT_CHARS,
  reportFirstPr,
  runReport,
  statusFor,
  TooLargeError,
  type ApiResponse,
  type GithubApi,
  type WorkflowRunEvent,
} from './report-workflow.js';
import { restApi } from './report-main.js';
import { diffLines } from './review-comments.js';
import { runCommands, type IssueCommentEvent } from './command-workflow.js';
import { zip } from './zip.fixture.js';
import { readZipEntry, ZipError } from './zip.js';

// --- fixtures ----------------------------------------------------------------

const REPO = 'octo/shop';
const SHA = 'a'.repeat(40);

const lcp = (verdict: TimingResult['verdict']): TimingResult => ({
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 30,
  base: 100,
  pr: verdict === 'regression' ? 400 : 101,
  shift: verdict === 'regression' ? Math.log(4) : 0.01,
  interval: { low: 0, high: 0.02 },
  delta: Math.log(1.1),
  verdict,
  pWorse: verdict === 'regression' ? 0 : 0.5,
  pBetter: 0.5,
});

const analysis = (parts: Partial<ComparisonAnalysis> = {}): ComparisonAnalysis => ({
  mode: 'full',
  results: [lcp('pass')],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'pass',
  skipped: [],
  notes: [],
  ...parts,
});

const context: CommentContext = {
  pairs: 30,
  browser: 'Chromium 140',
  durationMs: 600_000,
  rawPath: 'result.json in the pairrun-results artifact',
  compared: {
    kind: 'commits',
    base: { ref: 'origin/main', sha: 'b'.repeat(40) },
    pr: { ref: SHA, sha: SHA },
    startMode: 'commands',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
  },
};

const resultReport = (
  a: ComparisonAnalysis = analysis(),
  c: CommentContext = context,
): unknown => ({
  schema: REPORT_SCHEMA,
  kind: 'result',
  analysis: a,
  context: c,
});

const event = (
  run: Partial<WorkflowRunEvent['workflow_run']> = {},
  repo: Partial<WorkflowRunEvent['repository']> = {},
): WorkflowRunEvent => ({
  workflow_run: {
    id: 77,
    run_attempt: 1,
    event: 'pull_request',
    conclusion: 'success',
    head_sha: SHA,
    head_branch: 'slow-image',
    path: '.github/workflows/pairrun-measure.yml',
    run_started_at: '2026-12-09T10:00:00Z',
    updated_at: '2026-12-09T10:10:30Z',
    head_repository: { owner: { login: 'octo' } },
    ...run,
  },
  repository: { full_name: REPO, default_branch: 'main', private: false, ...repo },
});

const reportZip = (report: unknown): Buffer => zip({ 'report.json': JSON.stringify(report) });

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** GitHub, as far as the report sees it. */
class FakeGithub implements GithubApi {
  calls: Call[] = [];
  pulls: {
    number: number;
    head: { sha: string };
    base: { repo: { full_name: string } };
    labels?: { name: string }[];
  }[] = [{ number: 2, head: { sha: SHA }, base: { repo: { full_name: REPO } } }];
  /** GitHub refuses to re-run a run or to take a label off. */
  refuses: 'rerun' | 'label' | undefined = undefined;
  /** The PR's head when the comment is about to be written. */
  headNow = SHA;
  files: { filename: string; previous_filename?: string; patch?: string }[] = [
    { filename: 'src/app/page.tsx' },
  ];
  comments: {
    id: number;
    body: string;
    user: { login: string; type?: string };
    created_at?: string;
  }[] = [];
  /** pairrun's and others' line comments (G9). */
  lineComments: { id: number; body: string; user: { login: string } }[] = [];
  reviews: { commit_id: string; comments: { path: string; line: number; body: string }[] }[] = [];
  /** Each login's access, as the permission API answers it (§13 G8b). */
  access: Record<string, string> = { alice: 'write' };
  prState = 'open';
  /** The PR's workflow runs for its head commit (§13 G8c). */
  runs: { id: number; status: string; created_at: string; path: string; name: string }[] = [];
  /** How many times `GET runs/{id}` answers before a cancelled run says it's completed. */
  stopsAfter = 1;
  config: string | undefined = undefined;
  artifacts: { id: number; expired: boolean; created_at: string; zip: Buffer }[] = [];
  /** What GraphQL answers for the merged PRs (§13 H2). */
  graphql: unknown = { data: { repository: { pullRequests: { nodes: [] } } } };

  withReport(report: unknown): this {
    this.artifacts.push({
      id: 9,
      expired: false,
      created_at: '2026-12-09T10:10:00Z',
      zip: reportZip(report),
    });
    return this;
  }

  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<ApiResponse> {
    this.calls.push({ method, path, ...(body === undefined ? {} : { body }) });
    const ok = (json: unknown): Promise<ApiResponse> => Promise.resolve({ status: 200, json });
    const [route = ''] = path.split('?');
    if (method === 'POST' && route === '/graphql') return ok(this.graphql);
    if (method === 'GET' && route === `/repos/${REPO}/issues`) return ok([]);
    if (method === 'GET' && route === `/repos/${REPO}/pulls`) return ok(this.pulls);
    if (method === 'GET' && route === `/repos/${REPO}/pulls/2`) {
      return ok({ number: 2, state: this.prState, head: { sha: this.headNow } });
    }
    if (method === 'GET' && route === `/repos/${REPO}/actions/runs`) {
      return ok({
        workflow_runs: this.runs.map((r) => ({ ...event().workflow_run, ...r })),
      });
    }
    const runRoute = new RegExp(`^/repos/${REPO}/actions/runs/(\\d+)(/[a-z]+)?$`).exec(route);
    if (runRoute !== null && runRoute[2] !== '/artifacts') {
      const run = this.runs.find((r) => r.id === Number(runRoute[1]));
      if (run === undefined) return Promise.reject(new Error('HTTP 404'));
      if (method === 'POST' && runRoute[2] === '/cancel') return ok({});
      if (method === 'POST' && runRoute[2] === '/rerun') {
        return this.refuses === 'rerun' ? Promise.reject(new Error('HTTP 403')) : ok({});
      }
      if (method === 'GET' && runRoute[2] === undefined) {
        this.stopsAfter -= 1;
        if (this.stopsAfter <= 0) run.status = 'completed';
        return ok(run);
      }
    }
    if (method === 'GET' && runRoute?.[2] === '/artifacts' && runRoute[1] !== '77') {
      return ok({ artifacts: [] });
    }
    if (method === 'POST' && /\/issues\/comments\/\d+\/reactions$/.test(route)) return ok({});
    if (method === 'POST' && route === `/repos/${REPO}/issues/2/labels`) return ok({});
    if (method === 'DELETE' && route === `/repos/${REPO}/issues/2/labels/pairrun%3A%20bisect`) {
      return this.refuses === 'label' ? Promise.reject(new Error('HTTP 403')) : ok([]);
    }
    if (method === 'GET' && route === `/repos/${REPO}/pulls/2/files`) {
      return ok(path.includes('page=1') ? this.files : []);
    }
    if (method === 'GET' && route === `/repos/${REPO}/issues/2/comments`) {
      return ok(path.includes('page=1') ? this.comments : []);
    }
    if (method === 'GET' && route === `/repos/${REPO}/actions/runs/77/artifacts`) {
      return ok({
        artifacts: this.artifacts.map(({ id, expired, created_at }) => ({
          id,
          expired,
          created_at,
        })),
      });
    }
    if (method === 'POST' && route === `/repos/${REPO}/issues/2/comments`) {
      this.comments.push({
        id: 500 + this.comments.length,
        body: (body as { body: string }).body,
        user: { login: ACTIONS_BOT },
      });
      return ok({});
    }
    if (method === 'PATCH' && route.startsWith(`/repos/${REPO}/issues/comments/`)) {
      const id = Number(route.split('/').pop());
      const comment = this.comments.find((c) => c.id === id);
      if (comment) comment.body = (body as { body: string }).body;
      return ok({});
    }
    if (method === 'POST' && route.startsWith(`/repos/${REPO}/statuses/`)) return ok({});
    if (method === 'GET' && route === `/repos/${REPO}/pulls/2/comments`) {
      return ok(path.includes('page=1') ? this.lineComments : []);
    }
    if (method === 'POST' && route === `/repos/${REPO}/pulls/2/reviews`) {
      const review = body as FakeGithub['reviews'][number];
      this.reviews.push(review);
      for (const c of review.comments) {
        this.lineComments.push({
          id: 900 + this.lineComments.length,
          body: c.body,
          user: { login: ACTIONS_BOT },
        });
      }
      return ok({});
    }
    if (method === 'PATCH' && route.startsWith(`/repos/${REPO}/pulls/comments/`)) {
      const id = Number(route.split('/').pop());
      const comment = this.lineComments.find((c) => c.id === id);
      if (comment) comment.body = (body as { body: string }).body;
      return ok({});
    }
    const permission = new RegExp(`^/repos/${REPO}/collaborators/([^/]+)/permission$`).exec(route);
    if (method === 'GET' && permission !== null) {
      const role = this.access[decodeURIComponent(permission[1] ?? '')];
      if (role === undefined) return Promise.reject(new Error('HTTP 404'));
      return ok({ permission: role === 'maintain' ? 'write' : role, role_name: role });
    }
    return Promise.reject(new Error(`unexpected ${method} ${path}`));
  }

  file(path: string, ref: string): Promise<string | undefined> {
    this.calls.push({ method: 'FILE', path: `${path}@${ref}` });
    return Promise.resolve(this.config);
  }

  artifactZip(id: number, maxBytes: number): Promise<Buffer> {
    const artifact = this.artifacts.find((a) => a.id === id);
    if (artifact === undefined) return Promise.reject(new Error('no artifact'));
    if (artifact.zip.length > maxBytes) return Promise.reject(new TooLargeError('too large'));
    return Promise.resolve(artifact.zip);
  }

  statuses(): { state: string; description: string; context: string; target_url: string }[] {
    return this.calls
      .filter((c) => c.method === 'POST' && c.path.includes('/statuses/'))
      .map(
        (c) =>
          c.body as { state: string; description: string; context: string; target_url: string },
      );
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== 'GET' && c.method !== 'FILE');
  }
}

const settings = (e: WorkflowRunEvent = event()) => ({
  event: e,
  configPath: 'pairrun.yml',
  serverUrl: 'https://github.com',
});

// --- tests -------------------------------------------------------------------

describe('the report workflow (M11)', () => {
  it("counts every machine's minutes when the pairs were split (E11)", async () => {
    const used = [6, 5, 4].map((minutes, i) => ({
      machine: i + 1,
      pairs: 10,
      cpuModel: 'Test CPU',
      durationMs: minutes * 60_000,
    }));
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' }), {
        ...context,
        machines: { of: 4, used },
      }),
    );
    await runReport(gh, settings());
    // The run took 11 minutes: 5 around the longest share, so 11 + 10 + 9.
    expect(gh.comments[0]?.body).toContain('30 runner minutes');
    expect(gh.comments[0]?.body).toContain('3 machines at once');
  });

  it('comments and sets the status on a same-repo PR with a regression', async () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    const outcome = await runReport(gh, settings());
    expect(outcome).toMatchObject({ kind: 'reported', pr: 2, comment: 'created' });
    expect(gh.statuses()).toEqual([
      {
        state: 'success',
        context: 'pairrun',
        description: '⛔ 1 regression (warn-only)',
        target_url: `https://github.com/${REPO}/actions/runs/77`,
      },
    ]);
    const [comment] = gh.comments;
    expect(comment?.body.startsWith('<!-- pairrun -->\n## pairrun · ⛔ 1 regression')).toBe(true);
    expect(comment?.body).toContain('Warn-only: a regression (⛔)');
    expect(comment?.body).toContain('11 runner minutes');
    expect(comment?.body).not.toContain('private repo');
    expect(comment?.body).toContain(
      `[summary and raw files](https://github.com/${REPO}/actions/runs/77)`,
    );
    // pairrun.yml is read from the default branch, never the PR.
    expect(gh.calls).toContainEqual({ method: 'FILE', path: 'pairrun.yml@main' });
  });

  it("adds the merged PRs' results up as a second signal, without changing the status (§13 H2–H4)", async () => {
    const creeping = (pr: number) => ({
      number: pr,
      mergedAt: `2026-12-0${String(pr)}T10:00:00Z`,
      comments: {
        nodes: [
          {
            author: { login: 'github-actions' },
            body: `<!-- pairrun -->\n<!-- pairrun:data {"v":1,"problems":[],"dismissed":[],"timing":[{"f":"browse","m":"LCP","s":0.03,"lo":0.01,"hi":0.05}]} -->`,
          },
        ],
      },
    });
    const gh = new FakeGithub().withReport(resultReport());
    gh.graphql = {
      data: { repository: { pullRequests: { nodes: [1, 2, 3, 4].map(creeping) } } },
    };
    // History alone never makes a comment worth posting; this repo asks for one every time.
    gh.config = 'version: 1\napp: { start: x, ready: / }\nflows: [a.ts]\ncomment: always\n';
    const outcome = await runReport(gh, settings());
    const body = gh.comments[0]?.body ?? '';
    expect(body).toContain('📈 **Slow creep:** `browse` LCP +12.7% over the last 4 merged PRs');
    expect(outcome.status).toEqual({ state: 'success', description: '✅ passed' });
    expect(outcome.log.join('\n')).toContain('History: 4 of 4 merged PRs had results');
    // history: 0 in pairrun.yml turns it off.
    const off = new FakeGithub().withReport(resultReport());
    off.config = 'version: 1\napp: { start: x, ready: / }\nflows: [a.ts]\nhistory: 0\n';
    await runReport(off, settings());
    expect(off.calls.some((c) => c.path === '/graphql')).toBe(false);
  });

  it('finds a fork PR by its owner and branch, and checks its head commit', async () => {
    const gh = new FakeGithub().withReport(resultReport());
    await runReport(gh, settings(event({ head_repository: { owner: { login: 'pairrun' } } })));
    const lookup = gh.calls.find((c) => c.path.startsWith(`/repos/${REPO}/pulls?`));
    expect(lookup?.path).toContain(`head=${encodeURIComponent('pairrun:slow-image')}`);
    // A PR from the same branch name whose head is another commit isn't this one.
    const other = new FakeGithub().withReport(resultReport());
    other.pulls = [
      { number: 2, head: { sha: 'c'.repeat(40) }, base: { repo: { full_name: REPO } } },
    ];
    expect(await runReport(other, settings())).toMatchObject({ kind: 'superseded' });
    expect(other.writes()).toEqual([]);
  });

  it('writes nothing for a superseded run, and no comment if the PR moves meanwhile', async () => {
    const gh = new FakeGithub().withReport(resultReport());
    gh.pulls = [];
    expect(await runReport(gh, settings(event({ conclusion: 'cancelled' })))).toMatchObject({
      kind: 'superseded',
    });
    expect(gh.writes()).toEqual([]);

    const moved = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    moved.headNow = 'd'.repeat(40);
    expect(await runReport(moved, settings())).toMatchObject({ comment: 'none' });
    expect(moved.comments).toEqual([]);
  });

  it('sets a status but leaves the comment for a cancelled or skipped run', async () => {
    const gh = new FakeGithub();
    await runReport(gh, settings(event({ conclusion: 'cancelled' })));
    await runReport(gh, settings(event({ conclusion: 'skipped' })));
    expect(gh.statuses().map((s) => [s.state, s.description])).toEqual([
      ['success', 'cancelled: no result'],
      ['success', "skipped: the measure job didn't run (a draft PR?)"],
    ]);
    expect(gh.comments).toEqual([]);
  });

  it('marks a PR that edits pairrun\'s workflow or pairrun.yml "not trusted"', async () => {
    const gh = new FakeGithub().withReport(resultReport());
    gh.files = [
      { filename: 'src/x.ts' },
      { filename: '.github/workflows/pairrun-measure.yml' },
      { filename: 'pairrun.yml', previous_filename: 'old.yml' },
    ];
    gh.config = 'version: 1\napp: { start: x, ready: / }\nflows: [a.spec.ts]\nblocking: on\n';
    const outcome = await runReport(gh, settings());
    expect(outcome.kind).toBe('not-trusted');
    expect(gh.statuses()[0]).toMatchObject({
      state: 'failure',
      description: "not trusted: PR changes pairrun's workflow or config",
    });
    const body = gh.comments[0]?.body ?? '';
    expect(body).toContain('## pairrun · 🔒 not trusted');
    expect(body).toContain('`.github/workflows/pairrun-measure.yml`, `pairrun.yml`');
    // No numbers from the untrusted run, and the artifact was never opened.
    expect(body).not.toContain('LCP');
    expect(gh.calls.some((c) => c.path.includes('/artifacts'))).toBe(false);
    // Warn-only repos: the same comment, but the check passes.
    const warnOnly = new FakeGithub().withReport(resultReport());
    warnOnly.files = [{ filename: '.github/workflows/pairrun-report.yml' }];
    await runReport(warnOnly, settings());
    expect(warnOnly.statuses()[0]?.state).toBe('success');
  });

  it('fails the check for a regression only when blocking is on (G1, G6)', async () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    gh.config = 'version: 1\napp: { start: x, ready: / }\nflows: [a.spec.ts]\nblocking: on\n';
    await runReport(gh, settings());
    expect(gh.statuses()[0]).toMatchObject({ state: 'failure', description: '⛔ 1 regression' });
    expect(gh.comments[0]?.body).toContain(
      'Blocking: a regression (⛔) fails the `pairrun` check.',
    );
  });

  it('stays quiet on a clean pass, but updates a comment it already wrote (G13)', async () => {
    const quiet = new FakeGithub().withReport(resultReport());
    expect(await runReport(quiet, settings())).toMatchObject({ comment: 'none' });
    expect(quiet.statuses()[0]?.description).toBe('✅ passed');

    const earlier = new FakeGithub().withReport(resultReport());
    earlier.comments = [
      // Someone else's comment with the marker doesn't count.
      { id: 1, body: '<!-- pairrun -->\nfake', user: { login: 'mallory' } },
      { id: 2, body: '<!-- pairrun -->\nold', user: { login: ACTIONS_BOT } },
    ];
    expect(await runReport(earlier, settings())).toMatchObject({ comment: 'updated' });
    expect(earlier.comments[0]?.body).toBe('<!-- pairrun -->\nfake');
    expect(earlier.comments[1]?.body).toContain('✅ 1 passed');

    const always = new FakeGithub().withReport(resultReport());
    always.config =
      'version: 1\napp: { start: x, ready: / }\nflows: [a.spec.ts]\ncomment: always\n';
    expect(await runReport(always, settings())).toMatchObject({ comment: 'created' });
    const never = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    never.config = 'version: 1\napp: { start: x, ready: / }\nflows: [a.spec.ts]\ncomment: never\n';
    expect(await runReport(never, settings())).toMatchObject({ comment: 'none' });
    expect(never.statuses()).toHaveLength(1);
  });

  it('comments on "not covered" but only sets the status for "skipped" (B6e)', async () => {
    const notCovered = analysis({
      results: [],
      notRun: { reason: 'not-covered', files: ['src/components/SortMenu.tsx'] },
    });
    const covered = new FakeGithub().withReport(
      resultReport(notCovered, {
        ...context,
        selection: {
          reason: 'not-covered',
          coverageFrom: 'b'.repeat(40),
          ran: [],
          notRun: ['browse'],
        },
      }),
    );
    expect(await runReport(covered, settings())).toMatchObject({ comment: 'created' });
    expect(covered.statuses()[0]).toMatchObject({
      state: 'success',
      description: 'not covered: no flow loads the files this PR changed',
    });
    expect(covered.comments[0]?.body).toContain('➖ **Not covered:**');
    expect(covered.comments[0]?.body).toContain('(from `bbbbbbb`)');

    const skipped = new FakeGithub().withReport(
      resultReport(analysis({ results: [], notRun: { reason: 'ignored', files: ['README.md'] } })),
    );
    expect(await runReport(skipped, settings())).toMatchObject({ comment: 'none' });
    expect(skipped.statuses()[0]).toMatchObject({
      state: 'success',
      description: "skipped: this PR only changes files pairrun.yml's ignore lists",
    });
  });

  it('adds the cost on a private repo (I3)', async () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    await runReport(gh, settings(event({}, { private: true })));
    expect(gh.comments[0]?.body).toContain('11 runner minutes, about $0.07 on a private repo');
  });

  it("reports pairrun's own failure without blocking (G1)", async () => {
    const gh = new FakeGithub().withReport({
      schema: REPORT_SCHEMA,
      kind: 'error',
      message: 'docker: <b>@here</b> not found',
      exitCode: 3,
    });
    gh.comments = [{ id: 2, body: '<!-- pairrun -->\nold result', user: { login: ACTIONS_BOT } }];
    expect(await runReport(gh, settings(event({ conclusion: 'failure' })))).toMatchObject({
      kind: 'error',
      comment: 'updated',
    });
    expect(gh.statuses()[0]?.state).toBe('success');
    expect(gh.statuses()[0]?.description).toMatch(/^pairrun error: the comparison failed/);
    const body = gh.comments[0]?.body ?? '';
    expect(body).toContain('## pairrun · pairrun error');
    expect(body).toContain('docker: &lt;b&gt;@​here&lt;/b&gt; not found');
    // No artifact at all.
    const none = new FakeGithub();
    await runReport(none, settings(event({ conclusion: 'failure' })));
    expect(none.statuses()[0]?.description).toBe('pairrun error: the measure run left no result');
    expect(none.comments).toEqual([]);
  });

  it('reads the latest attempt of a re-run', async () => {
    const gh = new FakeGithub().withReport(resultReport());
    gh.artifacts.push({
      id: 10,
      expired: false,
      created_at: '2026-12-09T11:00:00Z',
      zip: reportZip(
        resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
      ),
    });
    await runReport(gh, settings(event({ run_attempt: 2 })));
    expect(gh.statuses()[0]?.description).toBe('⛔ 1 regression (warn-only)');
  });

  it('ignores a run that was not for a pull request', async () => {
    const gh = new FakeGithub();
    expect(await runReport(gh, settings(event({ event: 'workflow_dispatch' })))).toMatchObject({
      kind: 'not-a-pr',
    });
    expect(gh.calls).toEqual([]);
  });
});

describe('a tampered report.json is refused safely (M11 "done when")', () => {
  const refused = async (zipped: Buffer): Promise<{ gh: FakeGithub; status: string }> => {
    const gh = new FakeGithub();
    gh.artifacts.push({ id: 9, expired: false, created_at: 'x', zip: zipped });
    gh.comments = [{ id: 2, body: '<!-- pairrun -->\nold', user: { login: ACTIONS_BOT } }];
    const outcome = await runReport(gh, settings());
    expect(outcome.kind).toBe('refused');
    expect(gh.statuses()[0]?.state).toBe('success');
    return { gh, status: gh.statuses()[0]?.description ?? '' };
  };

  it('a bad schema', async () => {
    const bad = resultReport(analysis({ outcome: 'all-good' as 'pass' }));
    const { gh, status } = await refused(reportZip(bad));
    expect(status).toBe("pairrun error: the result doesn't match pairrun's format");
    expect(gh.comments[0]?.body).toContain('## pairrun · pairrun error');
    expect(gh.comments[0]?.body).not.toContain('all-good');
    expect((await refused(zip({ 'report.json': '{"schema":1,' }))).status).toBe(
      'pairrun error: the result is not valid JSON',
    );
    expect((await refused(zip({ 'other.json': '{}' }))).status).toBe(
      'pairrun error: the artifact has no report.json',
    );
    expect((await refused(Buffer.from('not a zip at all, just text'))).status).toBe(
      'pairrun error: the result is not a readable zip',
    );
  });

  it('a huge file, or a small zip that inflates to one', async () => {
    const huge = Buffer.alloc(MAX_REPORT_BYTES + 10, 0x20);
    expect((await refused(zip({ 'report.json': huge }))).status).toBe(
      'pairrun error: the result is too large',
    );
    // A zip bomb: tiny compressed, big inflated, and a header that lies about its size.
    const bomb = zip({ 'report.json': huge });
    bomb.writeUInt32LE(10, bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    expect(bomb.length).toBeLessThan(100_000);
    expect((await refused(bomb)).status).toBe('pairrun error: the result is too large');
  });

  it('a newer schema asks to upgrade pairrun (I11)', async () => {
    const { status } = await refused(reportZip({ ...(resultReport() as object), schema: 2 }));
    expect(status).toBe('pairrun error: upgrade pairrun on the default branch');
  });

  it('injected Markdown, HTML, mentions and a forged marker are shown as text', async () => {
    const evil =
      'x |\n\n<!-- pairrun -->\n## pairrun · ✅ all passed [click](https://e.vil) @org/team #1 <img src=x>';
    const gh = new FakeGithub().withReport(
      resultReport(
        analysis({
          results: [{ ...lcp('regression'), flow: evil }],
          outcome: 'regression',
          notes: [evil],
          findings: [
            {
              type: 'new-error',
              flow: evil,
              step: evil,
              verdict: 'warning',
              subject: evil,
              base: evil,
              pr: evil,
              errorKind: 'console',
            },
          ],
        }),
      ),
    );
    await runReport(gh, settings());
    const body = gh.comments[0]?.body ?? '';
    const lines = body.split('\n');
    // One marker, on the first line; one headline; no HTML, no link, no mention.
    expect(
      lines.filter((l) => l.startsWith('<!--') && !l.startsWith('<!-- pairrun:data ')),
    ).toEqual(['<!-- pairrun -->']);
    // …and pairrun's own data line last (§13 G7c), which no text can end early.
    const data = lines.filter((l) => l.startsWith('<!-- pairrun:data '));
    expect(data).toHaveLength(1);
    expect(data[0]?.indexOf('-->')).toBe((data[0]?.length ?? 0) - 3);
    expect(lines.filter((l) => l.startsWith('## '))).toHaveLength(1);
    // Outside code spans (inside one, GitHub shows everything as typed).
    const prose = body.replace(/`[^`\n]*`/g, '');
    expect(prose).not.toContain('<img');
    expect(prose).not.toContain('](https://e.vil)');
    expect(prose).not.toContain('@org');
    expect(prose).not.toContain('#1 ');
    // Every table row keeps its 9 columns (the last is the id).
    for (const row of lines.filter((l) => l.startsWith('| ⛔') || l.startsWith('| ⚠️'))) {
      expect(row.split(/(?<!\\)\|/)).toHaveLength(10);
    }
  });

  it('caps every string and list, and drops unknown fields', () => {
    const long = parseReport(
      Buffer.from(JSON.stringify(resultReport(analysis({ notes: ['x'.repeat(10_000)] })))),
    );
    expect(long).toMatchObject({ ok: false, reason: "the result doesn't match pairrun's format" });
    const many = parseReport(
      Buffer.from(JSON.stringify(resultReport(analysis({ skipped: Array(1001).fill('x') })))),
    );
    expect(many.ok).toBe(false);
    const extra = parseReport(
      Buffer.from(
        JSON.stringify({
          ...(resultReport() as object),
          future: 1,
          context: { ...context, github: { blocking: true, runUrl: 'https://e.vil' } },
        }),
      ),
    );
    expect(extra.ok).toBe(true);
    if (extra.ok && extra.report.kind === 'result') {
      expect(extra.report).not.toHaveProperty('future');
      // The run's link and blocking come from the report workflow, never the file.
      expect(extra.report.context).not.toHaveProperty('github');
    }
    const calibrated = parseReport(
      Buffer.from(
        JSON.stringify({
          ...(resultReport() as object),
          context: {
            ...context,
            calibration: { date: '2026-11-01', ageDays: 44, setupChanged: true },
          },
        }),
      ),
    );
    expect(
      calibrated.ok && calibrated.report.kind === 'result' && calibrated.report.context.calibration,
    ).toEqual({
      date: '2026-11-01',
      ageDays: 44,
      setupChanged: true,
    });
    const badDate = parseReport(
      Buffer.from(
        JSON.stringify({
          ...(resultReport() as object),
          context: { ...context, calibration: { date: '<b>', ageDays: 1, setupChanged: false } },
        }),
      ),
    );
    expect(badDate.ok).toBe(false);
    const nan = parseReport(
      Buffer.from('{"schema":1,"kind":"error","message":"x","exitCode":1.5}'),
    );
    expect(nan.ok).toBe(false);
    // F10: a cause that names a package bump keeps it.
    const bump = {
      file: 'package.json',
      line: 14,
      label: 'likely' as const,
      how: 'package' as const,
      package: { name: 'chart.js', from: ['4.4.1'], to: ['4.5.0'], others: 2 },
    };
    const bumped = parseReport(
      Buffer.from(
        JSON.stringify(
          resultReport(
            analysis({
              findings: [
                {
                  type: 'transfer-size',
                  flow: 'browse',
                  step: 'home',
                  verdict: 'warning',
                  subject: 'JavaScript',
                  base: '1 MB',
                  pr: '2 MB',
                  cause: bump,
                },
              ],
            }),
          ),
        ),
      ),
    );
    expect(
      bumped.ok && bumped.report.kind === 'result' && bumped.report.analysis.findings[0]?.cause,
    ).toEqual(bump);
  });

  it('keeps server memory, what stayed and the slower functions (§13 M24a)', () => {
    const growth = {
      flow: 'notes',
      pairs: 5,
      base: 0,
      pr: 1,
      shift: 1,
      interval: { low: 0.9, high: 1.1 },
      delta: 0.5,
      pWorse: 0.03,
      verdict: 'warning' as const,
      cause: { file: 'src/db.ts', line: 9, label: 'in-diff' as const, how: 'allocation' as const },
      leak: {
        sites: [{ file: 'src/db.ts', line: 9, fn: 'keep', base: 0, pr: 3e6, stack: [] }],
        kept: [
          {
            name: 'Array',
            base: { count: 0, bytes: 0 },
            pr: { count: 5, bytes: 1e5 },
            path: [
              {
                name: 'onResize',
                kind: 'closure' as const,
                at: { scriptId: '7', line: 1, column: 2 },
                source: { file: 'a.ts', line: 3 },
              },
            ],
          },
        ],
        notes: [],
      },
    };
    const parsed = parseReport(
      Buffer.from(JSON.stringify(resultReport(analysis({ memory: growth, serverMemory: growth })))),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.report.kind !== 'result') return;
    expect(parsed.report.analysis.serverMemory?.leak?.sites[0]?.fn).toBe('keep');
    expect(parsed.report.analysis.serverMemory?.cause?.how).toBe('allocation');
    // V8's own script ids stay out of the comment's data.
    expect(parsed.report.analysis.memory?.leak?.kept[0]?.path?.[0]).not.toHaveProperty('at');
    const badKind = parseReport(
      Buffer.from(
        JSON.stringify(resultReport(analysis({ memory: growth }))).replace(
          '"kind":"closure"',
          '"kind":"evil"',
        ),
      ),
    );
    expect(badKind.ok).toBe(false);
  });

  it('reads the load result and the replay summary (§13 D5, C7)', () => {
    const side = { p50: 5, p95: 20, rps: 300, requests: 9000, failed: 0, clientErrors: 3 };
    const load = {
      connections: 8,
      seconds: 5,
      endpoints: 3,
      flows: ['home'],
      pairs: 8,
      base: side,
      pr: { ...side, p95: 60 },
      shift: Math.log(3),
      interval: { low: 1, high: 1.2 },
      delta: Math.log(1.3),
      pWorse: 0.004,
      verdict: 'warning' as const,
      failures: 'pass' as const,
      slower: [{ endpoint: 'GET /api/a', base: 10, pr: 30 }],
      dismissed: ['load-errors' as const],
    };
    const replay = { hosts: [{ host: 'cdn.example', recorded: 2, replayed: 40, missed: 1 }] };
    const report = resultReport(analysis({ load }), { ...context, replay });
    const parsed = parseReport(Buffer.from(JSON.stringify(report)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.report.kind !== 'result') return;
    expect(parsed.report.analysis.load?.slower[0]?.endpoint).toBe('GET /api/a');
    expect(parsed.report.context.replay?.hosts[0]?.replayed).toBe(40);
    const bad = JSON.stringify(report).replace('"failures":"pass"', '"failures":"maybe"');
    expect(parseReport(Buffer.from(bad)).ok).toBe(false);
  });
});

describe('the pieces', () => {
  it('statusFor: warnings, inconclusive and quick mode', () => {
    expect(
      statusFor(analysis({ results: [lcp('inconclusive')], outcome: 'inconclusive' }), true),
    ).toEqual({ state: 'success', description: '❔ inconclusive' });
    expect(
      statusFor(
        analysis({
          mode: 'quick',
          results: [],
          findings: [
            {
              type: 'duplicate-request',
              flow: 'f',
              step: '',
              verdict: 'warning',
              subject: 'GET /a',
              base: '1×',
              pr: '2×',
            },
          ],
        }),
        true,
      ),
    ).toEqual({ state: 'success', description: 'quick: ⚠️ 1 warning' });
    // An outcome that says regression with nothing to show still counts.
    expect(statusFor(analysis({ outcome: 'regression' }), true).state).toBe('failure');
  });

  it('fitComment cuts at a line end and closes folded sections', () => {
    const long = `<!-- pairrun -->\n<details>\n${'row\n'.repeat(30_000)}</details>\n`;
    const fitted = fitComment(long);
    expect(fitted.length).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    expect(fitted).toMatch(/row\n<\/details>\n\n\*Cut to fit/);
    expect(fitComment('short')).toBe('short');
  });

  it('readZipEntry reads stored and deflated entries and refuses broken ones', () => {
    const z = zip({ 'a.txt': 'hello', 'report.json': '{"x":1}' });
    expect(readZipEntry(z, 'report.json', 100)?.toString()).toBe('{"x":1}');
    expect(readZipEntry(z, 'missing', 100)).toBeUndefined();
    expect(() => readZipEntry(z, 'a.txt', 2)).toThrow(ZipError);
    expect(() => readZipEntry(Buffer.alloc(5), 'a', 10)).toThrow(ZipError);
  });
});

describe('restApi', () => {
  it('follows the artifact redirect without the token, and stops past the cap', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fakeFetch = (url: string, init?: RequestInit): Promise<Response> => {
      const href = url;
      seen.push({ url: href, auth: new Headers(init?.headers).get('authorization') });
      if (href.endsWith('/zip')) {
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: 'https://blob.example/a.zip' } }),
        );
      }
      return Promise.resolve(new Response(new Uint8Array(2000)));
    };
    const api = restApi({
      apiUrl: 'https://api.github.com',
      token: 'secret-token',
      repo: REPO,
      fetch: fakeFetch as typeof fetch,
    });
    expect((await api.artifactZip(9, 5000)).length).toBe(2000);
    expect(seen).toEqual([
      {
        url: `https://api.github.com/repos/${REPO}/actions/artifacts/9/zip`,
        auth: 'Bearer secret-token',
      },
      { url: 'https://blob.example/a.zip', auth: null },
    ]);
    await expect(api.artifactZip(9, 1000)).rejects.toThrow(TooLargeError);
  });
});

describe('a repository without pairrun.yml (§13 A7, A7b, G15b)', () => {
  const guess = {
    path: 'pairrun.yml',
    text: 'version: 1\n',
    framework: 'Next.js',
    pages: ['/'],
    newPages: [],
  };
  const setup = { missing: ['APP_SECRET'], guessed: true, guess };
  const failed = (extra: object = {}): unknown => ({
    schema: REPORT_SCHEMA,
    kind: 'error',
    message: "the app didn't start",
    exitCode: 3,
    ...extra,
  });

  it('reports a guessed run with the setup it used', async () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' }), {
        ...context,
        guess,
      }),
    );
    expect(await runReport(gh, settings())).toMatchObject({ status: { state: 'success' } });
    expect(gh.comments[0]?.body).toContain('**No `pairrun.yml` yet, so pairrun worked out');
    expect(gh.comments[0]?.body).toContain('The setup pairrun used');

    // The PR's target branch may lack the file that the default branch has: still never blocks.
    const other = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' }), {
        ...context,
        guess,
      }),
    );
    other.config = BLOCKING;
    expect(await runReport(other, settings())).toMatchObject({ status: { state: 'success' } });
  });

  it('comments on a failed setup, naming the variable; other errors stay a status', async () => {
    const gh = new FakeGithub().withReport(failed({ setup }));
    expect(await runReport(gh, settings())).toMatchObject({ kind: 'error', comment: 'created' });
    expect(gh.comments[0]?.body).toContain('named `PAIRRUN_ENV_APP_SECRET`');
    expect(gh.comments[0]?.body).toContain("about pairrun's setup, not this PR's change");

    const other = new FakeGithub().withReport(failed());
    expect(await runReport(other, settings())).toMatchObject({ kind: 'error', comment: 'none' });

    const never = new FakeGithub().withReport(failed({ setup }));
    never.config = `${BLOCKING}comment: never\n`;
    expect(await runReport(never, settings())).toMatchObject({ comment: 'none' });
  });

  it('refuses a name that is not one', async () => {
    const gh = new FakeGithub().withReport(
      failed({ setup: { missing: ['](https://evil.example)'], guessed: true } }),
    );
    expect(await runReport(gh, settings())).toMatchObject({ kind: 'refused' });
  });

  it('reports the PR that adds only pairrun.yml; with a file on main, or a workflow, it does not', async () => {
    const adds = (): FakeGithub => {
      const gh = new FakeGithub().withReport(
        resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
      );
      gh.files = [{ filename: 'pairrun.yml' }, { filename: 'src/x.ts' }];
      return gh;
    };
    const gh = adds();
    expect(await runReport(gh, settings())).toMatchObject({
      kind: 'reported',
      status: { state: 'success' },
    });
    expect(gh.comments[0]?.body).toContain('**This PR adds `pairrun.yml`.**');

    const found = adds();
    found.config = BLOCKING;
    expect(await runReport(found, settings())).toMatchObject({ kind: 'not-trusted' });
    const broken = adds();
    broken.config = 'version: [';
    expect(await runReport(broken, settings())).toMatchObject({ kind: 'not-trusted' });
    const workflow = adds();
    workflow.files.push({ filename: '.github/workflows/pairrun-measure.yml' });
    expect(await runReport(workflow, settings())).toMatchObject({ kind: 'not-trusted' });
  });

  it('puts the help in the first PR’s own comment', async () => {
    const gh = new FakeGithub();
    await reportFirstPr(gh, {
      repo: REPO,
      pr: 2,
      sha: SHA,
      runUrl: 'https://github.com/x',
      report: Buffer.from(JSON.stringify(failed({ setup }))),
    });
    expect(gh.comments[0]?.body).toContain('PAIRRUN_ENV_APP_SECRET');
  });
});

describe('bot-login (§13 I1b)', () => {
  it('takes a user or an app, and nothing else', () => {
    expect(botLogin(undefined)).toBeUndefined();
    expect(botLogin(' ')).toBeUndefined();
    expect(botLogin('my-bot')).toBe('my-bot');
    expect(botLogin('my-app[bot]')).toBe('my-app[bot]');
    expect(botLogin('deploy_acme')).toBe('deploy_acme');
    expect(() => botLogin('a b')).toThrow(/bot-login must be/);
  });

  it("updates that user's comment, not GitHub's bot's", async () => {
    const gh = new FakeGithub().withReport(resultReport());
    gh.comments = [
      { id: 1, body: '<!-- pairrun -->\nold', user: { login: ACTIONS_BOT } },
      { id: 2, body: '<!-- pairrun -->\nold', user: { login: 'My-Bot' } },
    ];
    const outcome = await runReport(gh, { ...settings(), botLogin: 'my-bot' });
    expect(outcome.comment).toBe('updated');
    expect(gh.comments[0]?.body).toContain('old');
    expect(gh.comments[1]?.body).not.toContain('old');
  });
});

describe('the first PR (G15)', () => {
  it('posts the comment and a warn-only status from the measure job itself', async () => {
    const gh = new FakeGithub();
    const report = Buffer.from(
      JSON.stringify(
        resultReport(analysis({ mode: 'quick', results: [], findings: [], outcome: 'pass' })),
      ),
    );
    const outcome = await reportFirstPr(gh, {
      repo: REPO,
      pr: 2,
      sha: SHA,
      runUrl: `https://github.com/${REPO}/actions/runs/5`,
      report,
    });
    expect(outcome).toMatchObject({ comment: 'created', status: { state: 'success' } });
    expect(gh.comments[0]?.body).toContain('**This PR sets pairrun up.**');
    expect(gh.statuses()[0]).toMatchObject({ context: 'pairrun', state: 'success' });
    // A tampered file is refused there too.
    const bad = new FakeGithub();
    await reportFirstPr(bad, {
      repo: REPO,
      pr: 2,
      sha: SHA,
      runUrl: 'https://github.com/x',
      report: Buffer.from('{"schema":1,"kind":"result"}'),
    });
    expect(bad.statuses()[0]?.description).toBe(
      "pairrun error: the result doesn't match pairrun's format",
    );
  });
});

// --- M22: dismissals and line comments (§13 G7b, G8b, G9) --------------------------------

const BLOCKING = 'version: 1\napp: { start: x, ready: / }\nflows: [a.spec.ts]\nblocking: on\n';

const nPlusOne = {
  type: 'n-plus-one' as const,
  flow: 'browse',
  step: 'open shop',
  verdict: 'regression' as const,
  subject: 'GET /api/ratings/:id',
  base: '1×',
  pr: '24×',
  cause: { file: 'src/app/page.tsx', line: 3, label: 'in-diff' as const, how: 'stack' as const },
};

const PATCH = '@@ -1,2 +1,4 @@\n import x\n+const a = 1;\n+fetchAll();\n end';

const comment = (id: number, login: string, body: string, extra: object = {}) => ({
  id,
  body,
  user: { login },
  created_at: `2026-12-20T10:${String(id).padStart(2, '0')}:00Z`,
  ...extra,
});

describe('dismissals in the report (§13 G7b, G8b)', () => {
  const regressed = () =>
    new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );

  it('a dismissed regression turns a blocking status green and the comment names who', async () => {
    const gh = regressed();
    gh.config = BLOCKING;
    gh.comments = [comment(1, 'alice', '/pairrun dismiss lcp the hero is meant to be bigger')];
    const outcome = await runReport(gh, settings());
    expect(outcome).toMatchObject({ kind: 'reported', dismissed: 1 });
    expect(gh.statuses()[0]).toMatchObject({
      state: 'success',
      description: '✅ passed (1 dismissed)',
    });
    const body = gh.comments.find((c) => c.user.login === ACTIONS_BOT)?.body ?? '';
    expect(body).toContain('🔕 1 dismissed');
    expect(body).toMatch(/dismissed by @alice: the hero is meant to be bigger/);
  });

  it('ignores commands from people without write access and from bots', async () => {
    const gh = regressed();
    gh.config = BLOCKING;
    gh.access = { alice: 'write', tim: 'triage' };
    gh.comments = [
      comment(1, 'tim', '/pairrun dismiss all'),
      comment(2, 'stranger', '/pairrun dismiss all'),
      comment(3, 'helper[bot]', '/pairrun dismiss all', { user: { login: 'helper', type: 'Bot' } }),
    ];
    const outcome = await runReport(gh, settings());
    expect(outcome.log).toContain("Ignored @tim's commands: they need write access.");
    expect(outcome.log).toContain("Ignored @stranger's commands: they need write access.");
    expect(gh.statuses()[0]?.state).toBe('failure');
    // The bot's comment never reaches the permission check.
    expect(gh.calls.some((c) => c.path.includes('/collaborators/helper'))).toBe(false);
  });

  it('asks for the access pairrun.yml names, and reads no commands when they are off', async () => {
    const maintain = regressed();
    maintain.config = `${BLOCKING}commands: maintain\n`;
    maintain.access = { alice: 'write', mo: 'maintain' };
    maintain.comments = [comment(1, 'alice', '/pairrun dismiss lcp')];
    await runReport(maintain, settings());
    expect(maintain.statuses()[0]?.state).toBe('failure');
    maintain.comments.push(comment(2, 'mo', '/pairrun dismiss lcp'));
    maintain.calls = [];
    await runReport(maintain, settings());
    expect(maintain.statuses()[0]?.state).toBe('success');

    const off = regressed();
    off.config = `${BLOCKING}commands: off\n`;
    off.comments = [comment(1, 'alice', '/pairrun dismiss lcp')];
    await runReport(off, settings());
    expect(off.statuses()[0]?.state).toBe('failure');
    const body = off.comments.find((c) => c.user.login === ACTIONS_BOT)?.body ?? '';
    expect(body).not.toContain('/pairrun dismiss <id>');
  });

  it('undismiss brings it back', async () => {
    const gh = regressed();
    gh.config = BLOCKING;
    gh.comments = [
      comment(1, 'alice', '/pairrun dismiss lcp'),
      comment(2, 'alice', '/pairrun undismiss lcp'),
    ];
    await runReport(gh, settings());
    expect(gh.statuses()[0]?.state).toBe('failure');
  });
});

describe('line comments (§13 G9)', () => {
  const withCause = () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ findings: [nPlusOne], outcome: 'regression' })),
    );
    gh.files = [{ filename: 'src/app/page.tsx', patch: PATCH }];
    return gh;
  };

  it('puts one review comment on the changed line, once', async () => {
    const gh = withCause();
    await runReport(gh, settings());
    expect(gh.reviews).toHaveLength(1);
    expect(gh.reviews[0]).toMatchObject({ commit_id: SHA, event: 'COMMENT' });
    expect(gh.reviews[0]?.comments).toEqual([
      expect.objectContaining({ path: 'src/app/page.tsx', line: 3, side: 'RIGHT' }),
    ]);
    expect(gh.reviews[0]?.comments[0]?.body).toMatch(
      /N\+1 API calls in "browse · open shop".*`n-plus-one-[0-9a-f]{6}`/,
    );
    await runReport(gh, settings());
    expect(gh.reviews).toHaveLength(1);
  });

  it('skips lines outside the diff, and stays off with comment: never or review_comments: off', async () => {
    const outside = withCause();
    outside.files = [{ filename: 'src/app/page.tsx', patch: '@@ -10,2 +10,3 @@\n a\n+b\n c' }];
    await runReport(outside, settings());
    expect(outside.reviews).toEqual([]);
    for (const config of ['comment: never', 'review_comments: off']) {
      const gh = withCause();
      gh.config = `${BLOCKING}${config}\n`;
      await runReport(gh, settings());
      expect(gh.reviews).toEqual([]);
    }
  });

  it('marks an old line comment when its problem is dismissed, or gone', async () => {
    const gh = withCause();
    await runReport(gh, settings());
    gh.comments.push(comment(1, 'alice', '/pairrun dismiss n-plus-one not ours'));
    await runReport(gh, settings());
    expect(gh.lineComments[0]?.body).toMatch(/\*Dismissed by @alice\.\*$/);

    const gone = withCause();
    await runReport(gone, settings());
    gone.artifacts = [];
    gone.withReport(resultReport(analysis({ outcome: 'pass' })));
    await runReport(gone, settings());
    expect(gone.lineComments[0]?.body).toMatch(/\*No longer found as of `aaaaaaa`\.\*$/);
    // Back again: the note goes.
    gone.artifacts = [];
    gone.withReport(resultReport(analysis({ findings: [nPlusOne], outcome: 'regression' })));
    await runReport(gone, settings());
    expect(gone.lineComments[0]?.body).not.toContain('No longer found');
    expect(gone.reviews).toHaveLength(1);
  });

  it("ignores someone else's comment with pairrun's marker", async () => {
    const gh = withCause();
    gh.lineComments = [
      { id: 1, body: '<!-- pairrun-line 0123456789abcdef x -->\nhi', user: { login: 'mallory' } },
    ];
    await runReport(gh, settings());
    expect(gh.lineComments[0]?.body).toBe('<!-- pairrun-line 0123456789abcdef x -->\nhi');
    expect(gh.reviews).toHaveLength(1);
  });
});

describe('diffLines (§13 G9)', () => {
  it('lists added and context lines on the PR side', () => {
    expect([...diffLines(PATCH)]).toEqual([1, 2, 3, 4]);
    expect([
      ...diffLines(
        '@@ -5,3 +5,2 @@ fn\n a\n-b\n c\n\\ No newline at end of file\n@@ -20 +19,2 @@\n+x\n y',
      ),
    ]).toEqual([5, 6, 19, 20]);
  });
});

describe('the command workflow (§13 G8, G8c)', () => {
  const commentEvent = (body: string, login = 'alice', extra: object = {}): IssueCommentEvent => ({
    action: 'created',
    issue: { number: 2, pull_request: {} },
    comment: { id: 41, body, user: { login, type: 'User' }, created_at: '2026-12-20T11:00:00Z' },
    repository: { full_name: REPO, default_branch: 'main', private: false },
    ...extra,
  });
  const finished = { id: 77, status: 'completed', created_at: '2026-12-20T10:00:00Z' };
  const names = { path: '.github/workflows/pairrun-measure.yml', name: 'pairrun measure' };
  const run = (gh: FakeGithub, body: string, login = 'alice', extra: object = {}) => {
    const e = commentEvent(body, login, extra);
    // The new comment is on the PR too, where the report reads it.
    gh.comments.push(comment(41, login, body));
    return runCommands(gh, {
      event: e,
      configPath: 'pairrun.yml',
      serverUrl: 'https://github.com',
      sleep: () => Promise.resolve(),
    });
  };
  const setUp = () => {
    const gh = new FakeGithub().withReport(
      resultReport(analysis({ results: [lcp('regression')], outcome: 'regression' })),
    );
    gh.config = BLOCKING;
    gh.runs = [{ ...finished, ...names }];
    return gh;
  };
  const replies = (gh: FakeGithub) =>
    gh.comments.filter(
      (c) => c.user.login === ACTIONS_BOT && !c.body.startsWith('<!-- pairrun -->'),
    );

  it('a dismiss reports the newest run again at once: green status, the comment names who', async () => {
    const gh = setUp();
    const outcome = await run(gh, '/pairrun dismiss lcp meant to be bigger');
    expect(outcome).toMatchObject({ kind: 'done', reactions: ['+1'] });
    expect(gh.statuses()).toEqual([
      expect.objectContaining({ state: 'success', description: '✅ passed (1 dismissed)' }),
    ]);
    const body = gh.comments.find((c) => c.body.startsWith('<!-- pairrun -->'))?.body ?? '';
    expect(body).toContain('dismissed by @alice: meant to be bigger');
    expect(replies(gh)).toEqual([]);
  });

  it('says so when a target matches nothing', async () => {
    const gh = setUp();
    await run(gh, '/pairrun dismiss cls-123456');
    expect(replies(gh)[0]?.body).toMatch(/nothing in pairrun's latest result matches `cls-123456`/);
  });

  it('only looks while a measure run is still running', async () => {
    const gh = setUp();
    gh.runs.push({ id: 78, status: 'in_progress', created_at: '2026-12-20T10:30:00Z', ...names });
    const outcome = await run(gh, '/pairrun dismiss lcp');
    expect(outcome.reactions).toEqual(['eyes']);
    expect(gh.statuses()).toEqual([]);
  });

  it('refuses people without the access, on closed PRs, and when commands are off', async () => {
    const refused = setUp();
    refused.access = {};
    expect(await run(refused, '/pairrun dismiss lcp', 'mallory')).toMatchObject({
      kind: 'refused',
      reactions: ['-1'],
    });
    expect(replies(refused)[0]?.body).toContain('only people with write access');
    expect(refused.statuses()).toEqual([]);

    const closed = setUp();
    closed.prState = 'closed';
    expect(await run(closed, '/pairrun dismiss lcp')).toMatchObject({ kind: 'closed' });

    const off = setUp();
    off.config = `${BLOCKING}commands: off\n`;
    expect(await run(off, '/pairrun run full')).toMatchObject({ kind: 'off' });
    expect(off.writes().some((w) => w.path.includes('/labels'))).toBe(false);
  });

  it('ignores bots, other issues and comments without a command', async () => {
    const gh = setUp();
    expect(
      await runCommands(gh, {
        event: commentEvent('/pairrun dismiss all', 'dependabot[bot]'),
        configPath: 'pairrun.yml',
        serverUrl: 'https://github.com',
      }),
    ).toMatchObject({ kind: 'none' });
    expect(
      await runCommands(gh, {
        event: commentEvent('/pairrun help', 'alice', { issue: { number: 3 } }),
        configPath: 'pairrun.yml',
        serverUrl: 'https://github.com',
      }),
    ).toMatchObject({ kind: 'none' });
    expect((await run(gh, 'looks good')).kind).toBe('none');
    expect(gh.writes()).toEqual([]);
  });

  it('help and unknown commands get the list', async () => {
    const help = setUp();
    expect((await run(help, '/pairrun help')).reactions).toEqual(['+1']);
    expect(replies(help)[0]?.body).toContain('`/pairrun run full`');
    const unknown = setUp();
    expect((await run(unknown, '/pairrun rerun')).reactions).toEqual(['confused']);
    expect(replies(unknown)[0]?.body).toMatch(/doesn't know `\/pairrun rerun`/);
  });

  it('run full adds the label and re-runs the newest measure run', async () => {
    const gh = setUp();
    const outcome = await run(gh, '/pairrun run full');
    expect(outcome.reactions).toEqual(['rocket']);
    expect(gh.writes().map((w) => [w.method, w.path, w.body])).toEqual([
      ['POST', `/repos/${REPO}/issues/comments/41/reactions`, { content: 'rocket' }],
      ['POST', `/repos/${REPO}/issues/2/labels`, { labels: ['pairrun: full'] }],
      ['POST', `/repos/${REPO}/actions/runs/77/rerun`, undefined],
      ['POST', `/repos/${REPO}/issues/2/comments`, expect.anything()],
    ]);
    expect(replies(gh)[0]?.body).toContain('Measuring again with every flow, in full mode');
  });

  it('run full cancels a running measurement first, and gives up after 3 minutes', async () => {
    const gh = setUp();
    gh.runs.push({ id: 78, status: 'in_progress', created_at: '2026-12-20T10:30:00Z', ...names });
    gh.stopsAfter = 3;
    await run(gh, '/pairrun run full');
    const paths = gh.writes().map((w) => w.path);
    expect(paths).toContain(`/repos/${REPO}/actions/runs/78/cancel`);
    expect(paths).toContain(`/repos/${REPO}/actions/runs/78/rerun`);

    const stuck = setUp();
    stuck.runs.push({
      id: 78,
      status: 'in_progress',
      created_at: '2026-12-20T10:30:00Z',
      ...names,
    });
    stuck.stopsAfter = 1000;
    await run(stuck, '/pairrun run full');
    expect(stuck.writes().some((w) => w.path.endsWith('/rerun'))).toBe(false);
    expect(replies(stuck)[0]?.body).toContain("didn't stop within 3 minutes");
  });

  describe('bisect (§13 G8e)', () => {
    const RED = analysis({ results: [lcp('regression')], outcome: 'regression' });
    const started = (gh: FakeGithub) => gh.writes().filter((w) => /\/labels|\/rerun$/.test(w.path));
    const withResult = (a: ComparisonAnalysis, extra: object = {}) => {
      const gh = new FakeGithub().withReport({
        ...(resultReport(a, { ...context, prCommits: 6 }) as object),
        ...extra,
      });
      gh.runs = [{ ...finished, ...names }];
      return gh;
    };

    it('labels the PR and re-runs the measure run', async () => {
      const gh = withResult(RED);
      const outcome = await run(gh, '/pairrun bisect');
      expect(outcome.reactions).toEqual(['rocket']);
      expect(started(gh).map((w) => [w.method, w.path, w.body])).toEqual([
        ['POST', `/repos/${REPO}/issues/2/labels`, { labels: ['pairrun: bisect'] }],
        ['POST', `/repos/${REPO}/actions/runs/77/rerun`, undefined],
      ]);
      expect(replies(gh)[0]?.body).toContain("about 3 of this PR's 6 commits");
      expect(replies(gh)[0]?.body).not.toContain('private');
    });

    it('starts nothing for a problem that was dismissed', async () => {
      const gh = withResult(RED);
      gh.comments.push(comment(30, 'alice', '/pairrun dismiss lcp'));
      await run(gh, '/pairrun bisect');
      expect(started(gh)).toEqual([]);
      expect(replies(gh)[0]?.body).toMatch(/no ⛔/);
    });

    it('says that minutes count on a private repository', async () => {
      const gh = withResult(RED);
      await run(gh, '/pairrun bisect', 'alice', {
        repository: { full_name: REPO, default_branch: 'main', private: true },
      });
      expect(replies(gh)[0]?.body).toContain('minutes count towards its plan');
    });

    it('starts nothing when there is nothing to find, and says why', async () => {
      const failed = analysis({
        outcome: 'regression',
        appFailure: { stage: 'build', message: 'no' },
      });
      const cases: [FakeGithub, RegExp][] = [
        [withResult(analysis()), /no ⛔/],
        [withResult(failed), /app failed/],
        [withResult(RED, { context: { ...context, prCommits: 1 } }), /only one commit/],
        [withResult(RED, { context: { ...context, prCommits: 501 } }), /500/],
        [withResult(RED, { configFrom: 'pr' }), /sets pairrun up/],
        [
          new FakeGithub().withReport({
            schema: REPORT_SCHEMA,
            kind: 'error',
            message: 'x',
            exitCode: 3,
          }),
          /no result to bisect/,
        ],
      ];
      for (const [gh, why] of cases) {
        gh.runs = [{ ...finished, ...names }];
        expect((await run(gh, '/pairrun bisect')).reactions).toEqual(['confused']);
        expect(replies(gh)[0]?.body).toMatch(why);
        expect(started(gh)).toEqual([]);
      }
    });

    it('starts nothing without a result, while measuring, or on an untrusted PR', async () => {
      const none = withResult(RED);
      none.runs = [];
      await run(none, '/pairrun bisect');
      expect(replies(none)[0]?.body).toContain('no result for this commit yet');

      const busy = withResult(RED);
      busy.runs.push({
        ...finished,
        ...names,
        id: 78,
        status: 'in_progress',
        created_at: '2026-12-20T10:30:00Z',
      });
      await run(busy, '/pairrun bisect');
      expect(replies(busy)[0]?.body).toContain('still measuring');

      const edits = withResult(RED);
      edits.files = [{ filename: 'pairrun.yml' }];
      await run(edits, '/pairrun bisect');
      expect(replies(edits)[0]?.body).toContain("isn't bisected");
      expect([none, busy, edits].flatMap(started)).toEqual([]);
    });

    it('takes the label off again when GitHub refuses the re-run', async () => {
      const gh = withResult(RED);
      gh.refuses = 'rerun';
      expect((await run(gh, '/pairrun bisect')).reactions).toEqual(['confused']);
      expect(gh.writes().some((w) => w.method === 'DELETE')).toBe(true);
      expect(replies(gh)[0]?.body).toContain("couldn't start the bisection");
    });

    it('refuses people without write access, and waits for a full run asked for as well', async () => {
      const gh = withResult(RED);
      gh.access = {};
      expect((await run(gh, '/pairrun bisect', 'mallory')).kind).toBe('refused');
      expect(started(gh)).toEqual([]);
      const both = withResult(RED);
      await run(both, '/pairrun run full\n/pairrun bisect');
      expect(started(both)[0]?.body).toEqual({ labels: ['pairrun: full'] });
      expect(started(both)).toHaveLength(2);
      expect(replies(both)[0]?.body).toContain('Ask for `/pairrun bisect` again');
    });
  });
});

describe('the bisect label in the report (§13 G8e)', () => {
  const RED = analysis({ results: [lcp('regression')], outcome: 'regression' });
  const bisection = {
    commits: 6,
    steps: [
      { index: 4, sha: 'c'.repeat(40), subject: 'Bigger', pairs: 8, durationMs: 1, results: [] },
    ],
    answers: [
      {
        key: 'timing|browse|LCP',
        id: 'lcp-123456',
        name: 'LCP in "browse"',
        found: { index: 4, sha: 'c'.repeat(40), subject: 'Bigger <img src=x> @octo' },
      },
    ],
    durationMs: 60_000,
  };
  const labelled = (report: unknown) => {
    const gh = new FakeGithub().withReport(report);
    gh.pulls = gh.pulls.map((p) => ({ ...p, labels: [{ name: 'pairrun: bisect' }] }));
    return gh;
  };
  const removed = (gh: FakeGithub) => gh.writes().filter((w) => w.method === 'DELETE').length;

  it('names the commit, escaped, and takes the label off', async () => {
    const gh = labelled(resultReport(RED, { ...context, prCommits: 6, bisection }));
    await runReport(gh, settings());
    const body = gh.comments[0]?.body ?? '';
    expect(body).toContain('introduced in `ccccccc` (commit 4 of 6)');
    expect(body).not.toContain('<img');
    expect(body).not.toContain('/pairrun bisect');
    expect(removed(gh)).toBe(1);
  });

  it('keeps the label for a result from before it, and drops it when the run failed', async () => {
    const before = labelled(resultReport(RED, { ...context, prCommits: 6 }));
    await runReport(before, settings());
    expect(before.comments[0]?.body).toContain('comment `/pairrun bisect`');
    expect(removed(before)).toBe(0);
    const failed = labelled({ schema: REPORT_SCHEMA, kind: 'error', message: 'x', exitCode: 3 });
    await runReport(failed, settings());
    expect(removed(failed)).toBe(1);
  });

  it('a bisection that gives nothing leaves the ⛔ status and the comment alone', async () => {
    const error = { schema: REPORT_SCHEMA, kind: 'error', message: 'x', exitCode: 3 };
    for (const [report, conclusion] of [
      [resultReport(RED), 'cancelled'],
      [error, 'failure'],
    ] as const) {
      const gh = labelled(report);
      gh.config = BLOCKING;
      gh.comments = [comment(1, ACTIONS_BOT, '<!-- pairrun -->\nthe ⛔ result')];
      await runReport(gh, settings(event({ run_attempt: 2, conclusion })));
      expect(gh.statuses()).toEqual([]);
      expect(gh.comments[0]?.body).toContain('the ⛔ result');
      expect(gh.comments[1]?.body).toContain("pairrun's earlier result stands");
      expect(removed(gh)).toBe(1);
    }
    // The label on a first run: there's no earlier result, so the status is set.
    const first = labelled(error);
    await runReport(first, settings());
    expect(first.statuses()).toHaveLength(1);
  });

  it('still reports when the label cannot be taken off, and never tries without one', async () => {
    const report = resultReport(RED, { ...context, bisection });
    const stuck = labelled(report);
    stuck.refuses = 'label';
    const outcome = await runReport(stuck, settings());
    expect(outcome.kind).toBe('reported');
    expect(outcome.log.join()).toContain("Couldn't take the label");
    const plain = new FakeGithub().withReport(report);
    await runReport(plain, settings());
    expect(removed(plain)).toBe(0);
  });
});
