import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { calibrateMain } from './calibrate-main.js';
import { openCalibrationPr, type CalibrationPrOptions } from './calibrate-workflow.js';
import type { ApiResponse, GithubApi } from './report-workflow.js';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A fake GitHub: records every call; `files` is what each path holds on the measured commit. */
function fakeGithub(options: {
  files?: Record<string, string>;
  branchExists?: boolean;
  openPr?: { number: number; html_url: string };
  prsAllowed?: boolean;
}) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const api: GithubApi = {
    request(method, path, body): Promise<ApiResponse> {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      const ok = (json: unknown) => Promise.resolve({ status: 200, json });
      if (method === 'GET' && path.includes('/git/commits/')) return ok({ tree: { sha: 'tree0' } });
      if (method === 'POST' && path.endsWith('/git/trees')) return ok({ sha: 'tree1' });
      if (method === 'POST' && path.endsWith('/git/commits')) return ok({ sha: 'c0ffee1234567' });
      if (method === 'GET' && path.includes('/git/ref/')) {
        return options.branchExists === true
          ? ok({ object: { sha: 'old' } })
          : Promise.reject(new HttpError(404, 'Not Found'));
      }
      if (method === 'GET' && path.includes('/pulls?')) {
        return ok(options.openPr === undefined ? [] : [options.openPr]);
      }
      if (method === 'POST' && path.endsWith('/pulls')) {
        return options.prsAllowed === false
          ? Promise.reject(
              new HttpError(
                403,
                'POST /repos/o/r/pulls: HTTP 403 {"message":"GitHub Actions is not permitted to create or approve pull requests."}',
              ),
            )
          : ok({ number: 7, html_url: 'https://github.com/o/r/pull/7' });
      }
      return ok({});
    },
    file(path) {
      return Promise.resolve(options.files?.[path]);
    },
    artifactZip() {
      return Promise.reject(new Error('not used'));
    },
  };
  return { api, calls };
}

const OPTIONS: CalibrationPrOptions = {
  repo: 'o/r',
  sha: 'abc1234def',
  baseBranch: 'main',
  files: [
    { path: 'pairrun.yml', content: 'new config' },
    { path: '.github/pairrun-badge.json', content: '{}' },
  ],
  title: 'pairrun: calibration from 20 A/A comparisons (2026-12-15)',
  body: 'the body',
  serverUrl: 'https://github.com',
  runUrl: 'https://github.com/o/r/actions/runs/9',
};

describe('openCalibrationPr (G16)', () => {
  it('commits the changed files on the measured commit, makes the branch, sets the status and opens the PR', async () => {
    const { api, calls } = fakeGithub({
      files: { 'pairrun.yml': 'old config', '.github/pairrun-badge.json': '{}' },
    });
    const outcome = await openCalibrationPr(api, OPTIONS);
    expect(outcome).toMatchObject({
      kind: 'opened',
      pr: 7,
      url: 'https://github.com/o/r/pull/7',
      commit: 'c0ffee1234567',
    });
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /repos/o/r/git/trees',
      'POST /repos/o/r/git/commits',
      'POST /repos/o/r/git/refs',
      'POST /repos/o/r/statuses/c0ffee1234567',
      'POST /repos/o/r/pulls',
    ]);
    // Only the file that changed, on top of the measured commit's tree.
    expect(writes[0]?.body).toEqual({
      base_tree: 'tree0',
      tree: [{ path: 'pairrun.yml', mode: '100644', type: 'blob', content: 'new config' }],
    });
    expect(writes[1]?.body).toMatchObject({ tree: 'tree1', parents: ['abc1234def'] });
    expect(writes[2]?.body).toEqual({
      ref: 'refs/heads/pairrun/calibration',
      sha: 'c0ffee1234567',
    });
    expect(writes[3]?.body).toMatchObject({
      state: 'success',
      context: 'pairrun',
      target_url: OPTIONS.runUrl,
    });
    expect(writes[4]?.body).toEqual({
      title: OPTIONS.title,
      head: 'pairrun/calibration',
      base: 'main',
      body: 'the body',
    });
  });

  it('moves the branch and updates the open PR', async () => {
    const { api, calls } = fakeGithub({
      branchExists: true,
      openPr: { number: 3, html_url: 'https://github.com/o/r/pull/3' },
    });
    const outcome = await openCalibrationPr(api, OPTIONS);
    expect(outcome).toMatchObject({ kind: 'updated', pr: 3 });
    expect(calls).toContainEqual({
      method: 'PATCH',
      path: '/repos/o/r/git/refs/heads/pairrun/calibration',
      body: { sha: 'c0ffee1234567', force: true },
    });
    expect(calls).toContainEqual({
      method: 'PATCH',
      path: '/repos/o/r/pulls/3',
      body: { title: OPTIONS.title, body: 'the body' },
    });
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/pulls'))).toBe(false);
    expect(calls.find((c) => c.path.includes('/pulls?'))?.path).toBe(
      '/repos/o/r/pulls?state=open&head=o%3Apairrun%2Fcalibration&per_page=1',
    );
  });

  it('pushes the branch and gives the link when Actions may not open PRs', async () => {
    const { api } = fakeGithub({ prsAllowed: false });
    const outcome = await openCalibrationPr(api, OPTIONS);
    expect(outcome.kind).toBe('branch-only');
    expect(outcome.url).toBe(
      'https://github.com/o/r/compare/main...pairrun%2Fcalibration?expand=1',
    );
    expect(outcome.log.at(-1)).toContain(
      'Allow GitHub Actions to create and approve pull requests',
    );
  });

  it('does nothing when the files already hold it', async () => {
    const { api, calls } = fakeGithub({
      files: { 'pairrun.yml': 'new config', '.github/pairrun-badge.json': '{}' },
    });
    expect((await openCalibrationPr(api, OPTIONS)).kind).toBe('unchanged');
    expect(calls).toEqual([]);
  });
});

describe('calibrateMain', () => {
  let dir: string;
  let cwd: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pairrun-calibrate-main-'));
    cwd = process.cwd();
    process.chdir(dir);
  });
  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the files and PR text, opens the PR and writes the summary page', async () => {
    writeFileSync('pairrun.yml', 'new config');
    writeFileSync('pr.json', JSON.stringify({ title: 'T', body: 'B' }));
    writeFileSync('event.json', JSON.stringify({ repository: { default_branch: 'trunk' } }));
    writeFileSync('summary.md', '');
    const { api, calls } = fakeGithub({});
    const lines: string[] = [];
    const code = await calibrateMain(
      {
        GITHUB_TOKEN: 't',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: 'abc',
        GITHUB_RUN_ID: '9',
        GITHUB_EVENT_PATH: 'event.json',
        GITHUB_STEP_SUMMARY: 'summary.md',
        PAIRRUN_PR_FILE: 'pr.json',
        PAIRRUN_CONFIG: './pairrun.yml',
        PAIRRUN_BADGE: '',
      },
      (line) => lines.push(line),
      api,
    );
    expect(code).toBe(0);
    expect(calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'))?.body).toMatchObject(
      { base: 'trunk', title: 'T' },
    );
    expect(lines).toContain('Opened PR #7.');
    expect(readFileSync('summary.md', 'utf8')).toBe(
      '**Calibration PR:** https://github.com/o/r/pull/7 (opened)\n\nB\n',
    );
  });

  it('refuses a path outside the repository and a missing variable', async () => {
    writeFileSync('pr.json', JSON.stringify({ title: 'T', body: 'B' }));
    const lines: string[] = [];
    const env = {
      GITHUB_TOKEN: 't',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_SHA: 'abc',
      PAIRRUN_PR_FILE: 'pr.json',
    };
    expect(
      await calibrateMain(
        { ...env, PAIRRUN_CONFIG: '../x.yml' },
        (l) => lines.push(l),
        fakeGithub({}).api,
      ),
    ).toBe(1);
    expect(lines.at(-1)).toContain("../x.yml isn't a file in this repository");
    expect(await calibrateMain({ ...env, GITHUB_TOKEN: '' }, (l) => lines.push(l))).toBe(1);
  });
});
