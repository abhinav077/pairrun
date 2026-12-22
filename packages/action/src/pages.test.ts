import type { ComparisonAnalysis } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import { publishPages, type PagesSettings } from './pages.js';
import { REPORT_SCHEMA } from './report-file.js';
import type { ApiResponse, GithubApi, WorkflowRunEvent } from './report-workflow.js';
import { zip } from './zip.fixture.js';

const REPO = 'octo/shop';
const HEAD = 'a'.repeat(40);

const analysis: ComparisonAnalysis = {
  mode: 'quick',
  results: [],
  findings: [
    {
      type: 'duplicate-request',
      flow: '<script>x</script>',
      step: 'home',
      verdict: 'regression',
      subject: 'GET /api/cart',
      base: '1×',
      pr: '2×',
    },
  ],
  links: [],
  flowIssues: [],
  outcome: 'regression',
  skipped: [],
  notes: [],
};
const context = {
  pairs: 2,
  browser: 'Chromium 140',
  durationMs: 60_000,
  compared: {
    kind: 'commits',
    base: { ref: 'main', sha: 'b'.repeat(40) },
    pr: { ref: HEAD, sha: HEAD },
    startMode: 'commands',
    machine: { cpuModel: 'AMD EPYC 7763', vcpus: 4, runner: 'github-hosted' },
  },
};

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${String(status)}`);
  }
}

/** GitHub with a repository of commits that are just maps of paths to contents. */
class FakeGithub implements GithubApi {
  tip: string | undefined;
  trees = new Map<string, Record<string, string>>();
  parents = new Map<string, string[]>();
  writes: string[] = [];
  changed: string[] = [];
  /** Runs before a ref update, once each. */
  before: (() => void)[] = [];
  report: unknown = { schema: REPORT_SCHEMA, kind: 'result', analysis, context };
  prFiles = [{ filename: 'src/a.ts' }];
  /** Merged PRs, newest first; none has a pairrun comment. */
  merged: number[] = [];
  title = 'Two carts';
  pr = 7;
  private n = 0;

  get site(): Record<string, string> {
    return this.trees.get(this.tip ?? '') ?? {};
  }
  put(files: Record<string, string>): string {
    const id = `c${String(++this.n)}`;
    this.trees.set(id, files);
    return id;
  }

  request(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    const ok = (json: unknown): Promise<ApiResponse> => Promise.resolve({ status: 200, json });
    const route = (path.split('?')[0] ?? '').replace(`/repos/${REPO}`, '');
    if (method !== 'GET' && route !== '/graphql') this.writes.push(`${method} ${route}`);
    if (route === '/graphql') {
      const nodes = this.merged.map((number, i) => ({
        number,
        mergedAt: `2026-12-${String(28 - i)}`,
        comments: { nodes: [] },
      }));
      return ok({ data: { repository: { pullRequests: { nodes } } } });
    }
    if (route === '/issues') return ok([]);
    if (route === '/pulls') {
      expect(path).toContain('state=all');
      return ok([
        {
          number: this.pr,
          title: this.title,
          head: { sha: HEAD },
          base: { repo: { full_name: REPO } },
        },
      ]);
    }
    if (route === `/pulls/${String(this.pr)}/files`) return ok(this.prFiles);
    if (/^\/actions\/runs\/\d+\/artifacts$/.test(route)) {
      return ok({ artifacts: [{ id: 5, expired: false }] });
    }
    if (route === '/git/ref/heads/gh-pages') {
      return this.tip === undefined
        ? Promise.reject(new HttpError(404))
        : ok({ object: { sha: this.tip } });
    }
    if (route.startsWith('/git/commits/')) return ok({ tree: { sha: route.slice(13) } });
    if (route === '/git/trees') {
      const { base_tree: base, tree } = body as {
        base_tree?: string;
        tree: { path: string; content?: string; sha?: null }[];
      };
      const files = { ...this.trees.get(base ?? '') };
      for (const { path: file, content } of tree) {
        this.changed.push(file);
        if (content !== undefined) files[file] = content;
        else if (file in files) Reflect.deleteProperty(files, file);
        else return Promise.reject(new HttpError(422));
      }
      return ok({ sha: this.put(files) });
    }
    if (route === '/git/commits') {
      const { tree, parents } = body as { tree: string; parents: string[] };
      this.parents.set(tree, parents);
      return ok({ sha: tree });
    }
    if (route === '/git/refs' || route === '/git/refs/heads/gh-pages') {
      this.before.shift()?.();
      const { sha, force } = body as { sha: string; force?: boolean };
      expect(force).not.toBe(true);
      const parent = this.parents.get(sha)?.[0];
      if (parent !== this.tip) return Promise.reject(new HttpError(422));
      this.tip = sha;
      return ok({});
    }
    return Promise.reject(new Error(`unexpected ${method} ${path}`));
  }
  file(path: string, ref: string): Promise<string | undefined> {
    return Promise.resolve(this.trees.get(ref)?.[path]);
  }
  artifactZip(): Promise<Buffer> {
    return Promise.resolve(zip({ 'report.json': JSON.stringify(this.report) }));
  }
}

const event = (
  run = 900,
  more: Partial<WorkflowRunEvent['workflow_run']> = {},
): WorkflowRunEvent => ({
  workflow_run: {
    id: run,
    event: 'pull_request',
    conclusion: 'success',
    head_sha: HEAD,
    head_branch: 'carts',
    path: '.github/workflows/pairrun-measure.yml',
    head_repository: { owner: { login: 'octo' } },
    ...more,
  },
  repository: { full_name: REPO, default_branch: 'main', private: false },
});

const publish = (
  api: FakeGithub,
  more: Partial<PagesSettings> = {},
): ReturnType<typeof publishPages> =>
  publishPages(api, {
    event: event(),
    configPath: 'pairrun.yml',
    serverUrl: 'https://github.com',
    now: new Date('2026-12-22T04:00:00Z'),
    sleep: () => Promise.resolve(),
    ...more,
  });

describe('publishPages (§13 G10)', () => {
  it('makes the branch, then adds to it, and leaves other files alone', async () => {
    const api = new FakeGithub();
    expect((await publish(api)).kind).toBe('added');
    expect(Object.keys(api.site).sort()).toEqual([
      '.nojekyll',
      'pairrun/entries.json',
      'pairrun/index.html',
      'pairrun/runs/900/index.html',
      'pairrun/runs/900/report.json',
    ]);
    expect(api.site['pairrun/index.html']).toContain('Two carts');
    const run = api.site['pairrun/runs/900/index.html'] ?? '';
    expect(run).toContain('href="../../"');
    expect(run).toContain('https://github.com/octo/shop/actions/runs/900');
    expect(run).not.toContain('<script');

    api.tip = api.put({ ...api.site, 'index.html': 'mine', CNAME: 'shop.test' });
    api.changed = [];
    await publish(api, { event: event(901) });
    expect(api.changed.every((path) => path.startsWith('pairrun/'))).toBe(true);
    expect(api.site).toMatchObject({ 'index.html': 'mine', CNAME: 'shop.test' });
    const { entries } = JSON.parse(api.site['pairrun/entries.json'] ?? '') as {
      entries: { run: number }[];
    };
    expect(entries.map((e) => e.run).sort()).toEqual([900, 901]);
    // A re-run of the same run replaces its entry.
    await publish(api, { event: event(901) });
    expect(api.site['pairrun/entries.json']?.match(/"run"/g)).toHaveLength(2);
  });

  it('keeps the newest runs only', async () => {
    const api = new FakeGithub();
    for (const [i, run] of [1, 2, 3].entries()) {
      const now = new Date(Date.UTC(2026, 11, 20 + i));
      await publish(api, { event: event(run), keep: 2, now });
    }
    expect(
      Object.keys(api.site)
        .filter((p) => p.endsWith('report.json'))
        .sort(),
    ).toEqual(['pairrun/runs/2/report.json', 'pairrun/runs/3/report.json']);
  });

  it("adds up every merged PR's newest result, with a comment or not", async () => {
    const api = new FakeGithub();
    const measured = (shift: number): unknown => ({
      schema: REPORT_SCHEMA,
      kind: 'result',
      context,
      analysis: {
        ...analysis,
        mode: 'full',
        findings: [],
        outcome: 'pass',
        results: [
          {
            kind: 'timing',
            flow: 'browse',
            metric: 'LCP',
            scale: 'log',
            pairs: 40,
            unit: 'ms',
            blocking: true,
            base: 1000,
            pr: 1000,
            shift,
            interval: { low: shift - 0.01, high: shift + 0.01 },
            delta: 0.05,
            floor: 0.05,
            verdict: 'pass',
            pWorse: 0.5,
            pBetter: 0.5,
          },
        ],
      },
    });
    const runs = [
      [1, 0.3], // replaced by the PR's next run
      [1, 0.01],
      [2, 0.02],
      [3, 0.03],
      [4, 0.5], // not merged
    ] as const;
    for (const [i, [pr, shift]] of runs.entries()) {
      api.pr = pr;
      api.report = measured(shift);
      await publish(api, { event: event(i + 1), now: new Date(Date.UTC(2026, 11, 1 + i)) });
    }
    api.merged = [3, 2, 1];
    await publish(api, { event: { repository: event().repository } });
    const html = api.site['pairrun/index.html'] ?? '';
    expect(html).toContain('📈 <strong>browse · LCP</strong> +6.2% over 3 PRs');
    expect(api.site['pairrun/entries.json']?.match(/"timing"/g)).toHaveLength(4);
  });

  it("shortens a failed app's log and a long title, without cutting an emoji in half", async () => {
    const api = new FakeGithub();
    api.title = `${'a'.repeat(198)}😀😀😀`;
    api.report = {
      schema: REPORT_SCHEMA,
      kind: 'result',
      context,
      analysis: {
        ...analysis,
        findings: [{ ...analysis.findings[0], subject: `${'x'.repeat(900)}\nline two` }],
      },
    };
    await publish(api);
    const { entries } = JSON.parse(api.site['pairrun/entries.json'] ?? '') as {
      entries: { title: string; problems: string[] }[];
    };
    expect(entries[0]?.title).toBe(`${'a'.repeat(198)}😀…`);
    expect(entries[0]?.problems[0]?.length).toBeLessThanOrEqual(300);
    expect(entries[0]?.problems[0]).not.toContain('\n');
  });

  it('starts again when another run moved the branch, never forcing it', async () => {
    const api = new FakeGithub();
    await publish(api, { event: event(1) });
    api.before.push(() => {
      const entries = JSON.parse(api.site['pairrun/entries.json'] ?? '') as {
        entries: { run: number }[];
      };
      const [first] = entries.entries;
      api.tip = api.put({
        ...api.site,
        'pairrun/entries.json': JSON.stringify({ entries: [first, { ...first, run: 2 }] }),
      });
    });
    const outcome = await publish(api, { event: event(3) });
    expect(outcome.log.join('\n')).toContain('trying again');
    expect(api.site['pairrun/entries.json']?.match(/"run": \d/g)?.sort()).toEqual([
      '"run": 1',
      '"run": 2',
      '"run": 3',
    ]);
  });

  it('writes nothing for a private repository, an untrusted PR, an unreadable result or a non-PR', async () => {
    const quiet = async (
      more: Partial<PagesSettings>,
      set: (api: FakeGithub) => void = () => undefined,
    ): Promise<string> => {
      const api = new FakeGithub();
      set(api);
      const outcome = await publish(api, more);
      expect(outcome.kind).toBe('skipped');
      expect(api.writes).toEqual([]);
      return outcome.log.join('\n');
    };
    const secret = { ...event(), repository: { ...event().repository, private: true } };
    expect(await quiet({ event: secret })).toContain('private');
    expect(
      await quiet({}, (api) => {
        api.prFiles = [{ filename: '.github/workflows/pairrun-pages.yml' }];
      }),
    ).toContain('not trusted');
    expect(
      await quiet({}, (api) => {
        api.report = { schema: REPORT_SCHEMA, kind: 'result', analysis: 'x' };
      }),
    ).toContain('Not added');
    expect(await quiet({ event: event(1, { event: 'workflow_dispatch' }) })).toContain('not a PR');
    expect(await quiet({ event: event(1, { head_sha: 'f'.repeat(40) }) })).toContain(
      'a newer push',
    );
    const api = new FakeGithub();
    expect((await publish(api, { event: secret, allowPrivate: true })).kind).toBe('added');
  });

  it('rebuilds without a run, and refuses a folder outside its own or a broken list', async () => {
    const api = new FakeGithub();
    const { repository } = event();
    expect((await publish(api, { event: { repository } })).kind).toBe('rebuilt');
    expect(api.site['pairrun/index.html']).toContain('No results yet');
    for (const folder of ['..', 'a/../..', '/x', '.github', 'a//b', '']) {
      await expect(publish(api, { folder })).rejects.toThrow('folder must be');
    }
    await expect(publish(api, { keep: 0 })).rejects.toThrow('keep must be');
    api.tip = api.put({ 'pairrun/entries.json': '{"entries":[{"run":"1"}]}' });
    const before = api.tip;
    await expect(publish(api)).rejects.toThrow("isn't one pairrun wrote");
    expect(api.tip).toBe(before);
  });
});
