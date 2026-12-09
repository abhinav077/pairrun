import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CompareOptions, CompareRunResult } from '@pairrun/runner';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The comparison itself is faked: these tests are about what the CLI prints and saves.
const calls: CompareOptions[] = [];
let failWith: string | undefined;

vi.mock('@pairrun/runner', async (importOriginal) => {
  const real = await importOriginal<typeof import('@pairrun/runner')>();
  return {
    ...real,
    compareUrls: (options: CompareOptions): Promise<CompareRunResult> => {
      calls.push(options);
      if (failWith !== undefined) return Promise.reject(new Error(failWith));
      const message = `page.goto: net::ERR_CONNECTION_REFUSED at ${options.prUrl}cart`;
      return Promise.resolve({
        browser: 'chromium 1',
        pairs: options.pairs,
        startTime: 0,
        speedChecks: [],
        flows: [
          {
            name: 'cart',
            status: 'failed-in-pr',
            runs: { base: 0, pr: 0 },
            failures: { base: 0, pr: 0 },
            firstFailure: { pr: { message } },
            firstTimingFailure: {},
          },
        ],
        runs: [
          {
            flow: 'cart',
            side: 'pr',
            kind: 'warm-up',
            pair: -1,
            sequence: 0,
            steps: [],
            duration: 1,
            failure: { message },
            blockedHosts: [],
          },
        ],
      });
    },
  };
});

const { main } = await import('./main.js');
const { hideCredentials, resultDir } = await import('./compare-command.js');

const capture = (): { out: string[]; err: string[]; io: Parameters<typeof main>[1] } => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) } };
};

beforeEach(() => {
  calls.length = 0;
  failWith = undefined;
});

describe('hideCredentials', () => {
  it("hides a URL's user name and password, and leaves other text alone", () => {
    expect(hideCredentials('at https://ci:s3cret@staging.example.com/x and http://tok@h')).toBe(
      'at https://***@staging.example.com/x and http://***@h',
    );
    expect(hideCredentials('"https://ci:s3cret@a.example.com/"')).toBe(
      '"https://***@a.example.com/"',
    );
    const plain = 'mail me@example.com, see https://example.com/a@b and http://localhost:3000/';
    expect(hideCredentials(plain)).toBe(plain);
  });
});

describe('pairrun compare --base-url with a password in the URL (J4)', () => {
  const urls = [
    'compare',
    '--base-url',
    'https://ci:s3cret@base.example.com',
    '--pr-url',
    'https://ci:s3cret@pr.example.com',
    '--flow',
    'f.ts',
  ];

  it('gives the browser the password, but never prints or saves it', async () => {
    const out = mkdtempSync(join(tmpdir(), 'pairrun-cli-'));
    for (const json of [false, true]) {
      const c = capture();
      await main([...urls, '--out', out, ...(json ? ['--json'] : [])], c.io);
      expect(calls.at(-1)?.prUrl).toBe('https://ci:s3cret@pr.example.com/');
      const printed = c.out.join('') + c.err.join('');
      expect(printed).toContain('https://***@pr.example.com/');
      expect(printed).not.toContain('s3cret');
    }
    const saved = readdirSync(out).map((dir) =>
      readFileSync(join(out, dir, 'result.json'), 'utf8'),
    );
    expect(saved).toHaveLength(2);
    for (const text of saved) {
      expect(text).toContain('"prUrl": "https://***@pr.example.com/"');
      expect(text).toContain('ERR_CONNECTION_REFUSED at https://***@pr.example.com/cart');
      expect(text).not.toContain('s3cret');
    }
  });

  it('hides the password in an error, too', async () => {
    failWith = 'could not reach https://ci:s3cret@pr.example.com/';
    const c = capture();
    await main([...urls, '--out', mkdtempSync(join(tmpdir(), 'pairrun-cli-'))], c.io);
    expect(c.err.join('')).toContain('could not reach https://***@pr.example.com/');
    expect(c.err.join('')).not.toContain('s3cret');
  });

  it('passes the Ctrl-C signal on', async () => {
    const stop = new AbortController();
    await main(
      [...urls, '--out', mkdtempSync(join(tmpdir(), 'pairrun-cli-'))],
      capture().io,
      stop.signal,
    );
    expect(calls.at(-1)?.signal).toBe(stop.signal);
  });
});

describe('the result folder', () => {
  it('is not created when the comparison stops before saving anything', async () => {
    failWith = 'Flow file not found';
    const out = mkdtempSync(join(tmpdir(), 'pairrun-cli-'));
    const c = capture();
    await main(
      ['compare', '--base-url', 'http://a', '--pr-url', 'http://b', '--flow', 'f', '--out', out],
      c.io,
    );
    expect(readdirSync(out)).toEqual([]);
  });

  it('is a new name every time, even within the same millisecond', () => {
    const names = new Set(Array.from({ length: 50 }, () => resultDir('.pairrun')));
    expect(names.size).toBe(50);
    expect([...names][0]).toMatch(
      /^\.pairrun\/compare-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}-[0-9a-f]{8}$/,
    );
  });
});

describe('pairrun compare --github (G12)', () => {
  const urls = ['compare', '--base-url', 'http://a', '--pr-url', 'http://b', '--flow', 'f.ts'];
  const github = (): {
    env: NodeJS.ProcessEnv;
    summary: string;
    output: string;
    temp: string;
  } => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-gh-'));
    const summary = join(dir, 'summary.md');
    const output = join(dir, 'output');
    writeFileSync(summary, '');
    writeFileSync(output, '');
    const env = {
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_OUTPUT: output,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'octo/shop',
      GITHUB_RUN_ID: '42',
    };
    return { env, summary, output, temp: dir };
  };

  it('writes the comment to the summary page, saves comment.md and sets the outputs', async () => {
    const out = mkdtempSync(join(tmpdir(), 'pairrun-cli-'));
    const gh = github();
    const c = capture();
    const code = await main([...urls, '--out', out, '--github'], { ...c.io, env: gh.env });
    const summary = readFileSync(gh.summary, 'utf8');
    expect(summary).toContain('<!-- pairrun -->');
    expect(summary).toContain('https://github.com/octo/shop/actions/runs/42#artifacts');
    // The runner's own folder means nothing on the PR: the comment names the artifact.
    expect(summary).toContain('`result.json in the pairrun-results artifact`');
    const [dir] = readdirSync(out);
    expect(readFileSync(join(out, dir ?? '', 'comment.md'), 'utf8')).toBe(c.out[0]);
    const output = readFileSync(gh.output, 'utf8');
    expect(output).toMatch(/^exit-code<<(pairrun_[0-9a-f]+)\n2\n\1$/m);
    expect(output).toMatch(/^outcome<<(pairrun_[0-9a-f]+)\ninconclusive\n\1$/m);
    expect(output).toContain(join(out, dir ?? ''));
    expect(code).toBe(2);
    // report.json, for the report workflow (M11): the analysis and the comment's context.
    const reportFile = join(gh.temp, 'pairrun-report', 'report.json');
    expect(output).toContain(`report-file<<`);
    expect(output).toContain(reportFile);
    const report = JSON.parse(readFileSync(reportFile, 'utf8')) as Record<string, unknown>;
    expect(report).toMatchObject({
      schema: 1,
      kind: 'result',
      analysis: { outcome: 'inconclusive' },
      context: {
        compared: { kind: 'urls' },
        rawPath: 'result.json in the pairrun-results artifact',
      },
    });
    // No samples: those stay in result.json.
    expect(report).not.toHaveProperty('runs');
  });

  it('says pairrun failed on the summary page when there is no result', async () => {
    failWith = 'could not reach <b>|x|</b>';
    const gh = github();
    const c = capture();
    const out = mkdtempSync(join(tmpdir(), 'pairrun-cli-'));
    const code = await main([...urls, '--out', out, '--github'], { ...c.io, env: gh.env });
    expect(code).toBe(3);
    const summary = readFileSync(gh.summary, 'utf8');
    expect(summary).toContain('## pairrun · pairrun error');
    expect(summary).toContain('could not reach &lt;b&gt;\\|x\\|&lt;/b&gt;');
    expect(readFileSync(gh.output, 'utf8')).toMatch(/^exit-code<<(pairrun_[0-9a-f]+)\n3\n\1$/m);
    const report = JSON.parse(
      readFileSync(join(gh.temp, 'pairrun-report', 'report.json'), 'utf8'),
    ) as unknown;
    expect(report).toEqual({
      schema: 1,
      kind: 'error',
      message: 'could not reach <b>|x|</b>',
      exitCode: 3,
    });
  });

  it('without --github, touches neither file', async () => {
    const gh = github();
    const c = capture();
    await main([...urls, '--out', mkdtempSync(join(tmpdir(), 'pairrun-cli-'))], {
      ...c.io,
      env: gh.env,
    });
    expect(readFileSync(gh.summary, 'utf8')).toBe('');
    expect(readFileSync(gh.output, 'utf8')).toBe('');
  });
});
