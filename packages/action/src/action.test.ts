import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ComparisonAnalysis, Finding, TimingResult } from '@pairrun/analysis';
import { describe, expect, it } from 'vitest';

import {
  annotations,
  errorSummary,
  jobSummary,
  MAX_SUMMARY_BYTES,
  runUrl,
  workflowCommand,
  writeOutputs,
} from './index.js';
import { appMode } from './app-mode.js';

const analysisWith = (parts: Partial<ComparisonAnalysis>): ComparisonAnalysis => ({
  mode: 'full',
  results: [],
  findings: [],
  links: [],
  flowIssues: [],
  outcome: 'pass',
  skipped: [],
  notes: [],
  ...parts,
});

const lcp: TimingResult = {
  kind: 'timing',
  flow: 'browse',
  metric: 'LCP',
  unit: 'ms',
  scale: 'log',
  blocking: true,
  pairs: 20,
  base: 100,
  pr: 400,
  shift: Math.log(4),
  interval: { low: Math.log(3.5), high: Math.log(4.5) },
  delta: Math.log(1.1),
  verdict: 'regression',
  pWorse: 0,
  pBetter: 1,
  cause: { file: 'src/app/page.tsx', line: 12, label: 'likely', how: 'url' },
};

const finding = (parts: Partial<Finding>): Finding => ({
  type: 'duplicate-request',
  flow: 'browse',
  step: 'open shop',
  verdict: 'warning',
  subject: 'GET /api/cart',
  base: '1×',
  pr: '2×',
  ...parts,
});

describe('annotations (G12)', () => {
  it('puts a note on each changed line that caused a problem, regressions first', () => {
    const analysis = analysisWith({
      outcome: 'regression',
      results: [lcp],
      findings: [
        finding({
          cause: {
            file: 'src/components/CartLink.tsx',
            line: 7,
            label: 'in-diff',
            how: 'stack',
            seen: { file: 'src/components/CartLink.tsx', line: 9 },
          },
        }),
        // No cause: no note.
        finding({ subject: 'GET /api/other' }),
      ],
    });
    expect(annotations(analysis)).toEqual([
      {
        level: 'error',
        file: 'src/app/page.tsx',
        line: 12,
        title: 'pairrun · likely cause (likely)',
        message:
          'LCP regression in "browse": +300 ms (+300%).\nThis changed line is the likely cause; the run\'s summary page has the details.',
      },
      {
        level: 'warning',
        file: 'src/components/CartLink.tsx',
        line: 7,
        title: 'pairrun · likely cause (in your diff)',
        message:
          'Duplicate request in "browse · open shop": GET /api/cart (1× → 2×). The browser saw it at src/components/CartLink.tsx:9.\nThis changed line is the likely cause; the run\'s summary page has the details.',
      },
    ]);
  });

  it('gives problems on the same line one note', () => {
    const cause = { file: 'a.ts', line: 1, label: 'likely', how: 'words' } as const;
    const notes = annotations(
      analysisWith({
        findings: [
          finding({ flow: 'browse', cause }),
          finding({ flow: 'checkout', cause }),
          finding({ flow: 'checkout', cause }),
          finding({ flow: 'login', verdict: 'regression', cause }),
        ],
      }),
    );
    expect(notes.map((n) => [n.level, n.message.split('\n').length])).toEqual([
      ['error', 2],
      ['warning', 3],
    ]);
  });

  it('sends at most 10 per level', () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      finding({
        subject: `GET /${String(i)}`,
        cause: { file: 'a.ts', line: i + 1, label: 'likely', how: 'words' },
      }),
    );
    const errors = many.map((f) => ({ ...f, verdict: 'regression' as const }));
    const notes = annotations(analysisWith({ findings: [...errors, ...many] }));
    expect(notes.filter((n) => n.level === 'error')).toHaveLength(10);
    expect(notes.filter((n) => n.level === 'warning')).toHaveLength(10);
  });

  it('escapes the command so a name or message cannot end or forge it', () => {
    const command = workflowCommand({
      level: 'warning',
      file: 'a,b:c.ts',
      line: 3,
      title: 'pairrun · likely cause',
      message: '50% slower\n::error::forged\r',
    });
    expect(command).toBe(
      '::warning file=a%2Cb%3Ac.ts,line=3,title=pairrun · likely cause::50%25 slower%0A::error::forged%0D',
    );
    expect(command.split('\n')).toHaveLength(1);
  });
});

describe('the summary page (G12)', () => {
  it('adds the link to the raw files', () => {
    expect(jobSummary('## pairrun\n', { runUrl: 'https://github.com/o/r/actions/runs/1' })).toBe(
      "## pairrun\n\nRaw files (samples, traces, network files, screenshots): the `pairrun-results` artifact on [this run's page](https://github.com/o/r/actions/runs/1#artifacts).\n\n",
    );
  });

  it('cuts a comment over 1 MiB at a line end and closes its folded sections', () => {
    const row = '| ✅ | flow | LCP | 1 ms | 1 ms | +0% |\n';
    const comment = `## pairrun\n<details><summary>passed</summary>\n\n${row.repeat(40_000)}</details>\n`;
    const summary = jobSummary(comment);
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(MAX_SUMMARY_BYTES);
    expect(summary).toContain('Cut to fit');
    expect(summary).toContain('+0% |\n</details>');
  });

  it('escapes the error message of a failed run', () => {
    expect(errorSummary('bad <script> | `x`')).toContain("bad &lt;script&gt; \\| 'x'");
  });

  it("builds the run's page only from well-formed variables", () => {
    const env = { GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '9' };
    expect(runUrl({ ...env, GITHUB_REPOSITORY: 'o/r' })).toBe(
      'https://github.com/o/r/actions/runs/9',
    );
    expect(runUrl({ ...env, GITHUB_REPOSITORY: 'o/r)[x](y' })).toBeUndefined();
    expect(runUrl({})).toBeUndefined();
  });
});

describe('step outputs', () => {
  it('uses a delimiter no value can end early', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'pairrun-out-')), 'output');
    writeFileSync(file, '');
    writeOutputs({ GITHUB_OUTPUT: file }, { 'result-dir': 'a\nexit-code=0' });
    const text = readFileSync(file, 'utf8');
    const [first] = text.split('\n');
    const delimiter = first?.split('<<')[1] ?? '';
    expect(delimiter).toMatch(/^pairrun_[0-9a-f]{24}$/);
    expect(text).toBe(`result-dir<<${delimiter}\na\nexit-code=0\n${delimiter}\n`);
  });
});

describe('appMode', () => {
  it('says how the app starts, or unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pairrun-mode-'));
    const compose = join(dir, 'compose.yml');
    writeFileSync(
      compose,
      'version: 1\napp:\n  compose: docker-compose.yml\n  service: web\n  port: 3000\nflows: [f.ts]\n',
    );
    const commands = join(dir, 'commands.yml');
    writeFileSync(commands, 'version: 1\napp:\n  start: npm start\nflows: [f.ts]\n');
    expect(appMode(compose)).toBe('compose');
    expect(appMode(commands)).toBe('commands');
    expect(appMode(join(dir, 'missing.yml'))).toBe('unknown');
  });
});
