import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseConfig } from '@pairrun/config';

import { ageInDays, calibrationDecision, parseCheckArgs } from './calibrate-check.js';
import {
  MIN_WRITE_COMPARISONS,
  parseCalibrateArgs,
  type CalibrateArgs,
} from './calibrate-command.js';
import { ConfigError } from './compare-command.js';
import { main } from './main.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pairrun-calibrate-write-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CONFIG = `# The shop's settings.
version: 1
app:
  start: npm start
flows:
  - perf/home.spec.ts
auth:
  setup: perf/login.setup.ts

# Warn-only for now.
blocking: off
`;

/** A deterministic pseudo-random number in [0, 1) from a seed. */
function noise(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43_758.5453;
  return x - Math.floor(x);
}

/** An A/A result.json with `pairs` pairs of one flow, LCP moving by about `spread` (0.05 = 5%). */
function result(index: number, pairs = 20, spread = 0.04): string {
  const runs = [];
  let sequence = 0;
  for (let pair = 0; pair < pairs; pair++) {
    for (const side of pair % 2 === 0 ? ['base', 'pr'] : ['pr', 'base']) {
      const wobble = 1 + spread * (noise(index * 1000 + sequence) - 0.5) * 3.4;
      runs.push({
        flow: 'home',
        side,
        kind: 'timing',
        pair,
        sequence: sequence++,
        metrics: { lcp: 800 * wobble, cls: 0, fcp: 500 * wobble, requests: 3 },
      });
    }
  }
  return JSON.stringify({
    base: { ref: 'main', sha: 'abc' },
    pr: { ref: 'main', sha: 'abc' },
    startMode: 'commands',
    machine: { runner: 'github-hosted', vcpus: 4 },
    flows: [
      {
        name: 'home',
        status: 'measured',
        runs: { base: pairs, pr: pairs },
        failures: { base: 0, pr: 0 },
        firstFailure: {},
        firstTimingFailure: {},
      },
    ],
    droppedPairs: [],
    runs,
  });
}

function save(path: string, text: string): string {
  const file = join(dir, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function setUp(comparisons: number, options: { pairs?: number; spread?: number } = {}): void {
  save('repo/pairrun.yml', CONFIG);
  save('repo/perf/home.spec.ts', 'test("home", async ({ page }) => page.goto("/"));');
  save('repo/perf/login.setup.ts', 'export default async () => {};');
  for (let i = 0; i < comparisons; i++) {
    save(
      `aa/pairrun-results-calibration-${String(i + 1)}/result.json`,
      result(i, options.pairs, options.spread),
    );
  }
}

async function run(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await main(args, {
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
    ask: () => Promise.resolve(''),
    cwd: dir,
  });
  return { code, out, err };
}

const NOW = new Date('2026-12-15T10:00:00Z');

describe('calibrate-report --write (E9b)', () => {
  it('reads the write options, and refuses them without --write', () => {
    expect(
      parseCalibrateArgs([
        'aa',
        '--write',
        '--config',
        'x.yml',
        '--badge',
        'b.json',
        '--pr',
        'p.json',
        '--private',
        '--commit',
        'abc',
        '--run-url',
        'u',
      ]),
    ).toEqual({
      paths: ['aa'],
      json: false,
      verdicts: true,
      write: {
        config: 'x.yml',
        badge: 'b.json',
        pr: 'p.json',
        private: true,
        commit: 'abc',
        runUrl: 'u',
      },
    });
    expect((parseCalibrateArgs(['aa', '--write']) as CalibrateArgs).write).toEqual({
      config: 'pairrun.yml',
      private: false,
    });
    expect(() => parseCalibrateArgs(['aa', '--badge', 'b.json'])).toThrow(
      /--badge only goes with --write/,
    );
    expect(() => parseCalibrateArgs(['aa', '--write', '--no-verdicts'])).toThrow(ConfigError);
  });

  it('writes noise: and calibration: in place, the badge and the PR, and says blocking is safe', async () => {
    setUp(20);
    const config = join(dir, 'repo/pairrun.yml');
    const { code, out } = await run([
      'calibrate-report',
      join(dir, 'aa'),
      '--write',
      '--config',
      config,
      '--badge',
      join(dir, 'repo/.github/pairrun-badge.json'),
      '--pr',
      join(dir, 'pr.json'),
      '--commit',
      'abcdef123',
    ]);
    expect(code).toBe(0);
    expect(out).toMatch(/^Wrote noise: \(1 flow\) and calibration: \(setup [0-9a-f]{16}\)/);
    expect(out).toContain('blocking: on is safe:');
    const text = readFileSync(config, 'utf8');
    // The user's lines stay where they were; the block goes at the end.
    expect(text.startsWith(CONFIG)).toBe(true);
    const parsed = parseConfig(text);
    expect(parsed.noise['home']?.lcp).toBeGreaterThan(0);
    expect(parsed.calibration).toMatchObject({ comparisons: 20 });
    expect(parsed.calibration?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const badge = JSON.parse(
      readFileSync(join(dir, 'repo/.github/pairrun-badge.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(badge).toMatchObject({ schemaVersion: 1, label: 'pairrun', color: 'brightgreen' });
    const pr = JSON.parse(readFileSync(join(dir, 'pr.json'), 'utf8')) as Record<string, unknown>;
    expect(pr).toMatchObject({
      safe: true,
      comparisons: 20,
      fingerprint: parsed.calibration?.fingerprint,
    });
    expect(pr['title']).toMatch(/^pairrun: calibration from 20 A\/A comparisons \(/);
    expect(pr['body']).toContain('`abcdef1` with itself 20 times');
    expect(pr['body']).toContain('### Is `blocking: on` safe? ✅ Yes');

    // The workflow's check now finds nothing to do.
    const check = await run(['calibrate-check', '--config', config]);
    expect(check.out).toMatch(/^No calibration needed: the calibration of .* still fits/);
  });

  it('says why blocking is not safe yet: too few comparisons, and on a private repo too noisy', async () => {
    setUp(12, { spread: 0.2 });
    const config = join(dir, 'repo/pairrun.yml');
    const { code, out } = await run([
      'calibrate-report',
      join(dir, 'aa'),
      '--write',
      '--config',
      config,
      '--private',
      '--badge',
      join(dir, 'badge.json'),
    ]);
    expect(code).toBe(0);
    expect(out).toContain('blocking: on is not safe yet:');
    expect(out).toContain('✗ Only 12 A/A comparisons finished');
    expect(out).toMatch(/✗ LCP moves more than 10% from run to run on home/);
    expect(readFileSync(join(dir, 'badge.json'), 'utf8')).toContain('"yellow"');
  });

  it(`writes nothing with fewer than ${String(MIN_WRITE_COMPARISONS)} comparisons`, async () => {
    setUp(MIN_WRITE_COMPARISONS - 1);
    const config = join(dir, 'repo/pairrun.yml');
    const { code, err } = await run([
      'calibrate-report',
      join(dir, 'aa'),
      '--write',
      '--config',
      config,
      '--badge',
      join(dir, 'b.json'),
    ]);
    expect(code).toBe(4);
    expect(err).toContain('Too few A/A comparisons finished to calibrate: 9 of the 10 needed');
    expect(readFileSync(config, 'utf8')).toBe(CONFIG);
    expect(existsSync(join(dir, 'b.json'))).toBe(false);
  });

  it('names a missing pairrun.yml', async () => {
    setUp(10);
    const { code, err } = await run([
      'calibrate-report',
      join(dir, 'aa'),
      '--write',
      '--config',
      join(dir, 'nope.yml'),
    ]);
    expect(code).toBe(4);
    expect(err).toContain("nope.yml doesn't exist");
  });
});

describe('calibrate-check (G16)', () => {
  const calibration = { date: '2026-12-01', comparisons: 20, fingerprint: '0123456789abcdef' };
  const decide = (over: Partial<Parameters<typeof calibrationDecision>[0]> = {}) =>
    calibrationDecision({
      calibration,
      hasNoise: true,
      fingerprint: '0123456789abcdef',
      now: NOW,
      maxAgeDays: 28,
      force: false,
      ...over,
    });

  it('counts whole days', () => {
    expect(ageInDays('2026-12-15', NOW)).toBe(0);
    expect(ageInDays('2026-12-01', NOW)).toBe(14);
    expect(ageInDays('2026-11-17', NOW)).toBe(28);
  });

  it('says no when the calibration fits and is young enough', () => {
    expect(decide()).toEqual({
      needed: false,
      reason: 'the calibration of 2026-12-01 still fits: same setup, 14 days old',
    });
  });

  it('says yes when forced, missing, from another setup, or old', () => {
    expect(decide({ force: true })).toEqual({
      needed: true,
      reason: 'a new calibration was asked for (force)',
    });
    expect(decide({ calibration: undefined, hasNoise: false })).toEqual({
      needed: true,
      reason: 'pairrun.yml has no calibration yet',
    });
    const byHand = decide({ calibration: undefined });
    expect(byHand.needed).toBe(true);
    expect(byHand.reason).toContain('calibrated by hand');
    expect(decide({ fingerprint: 'ffffffffffffffff' })).toEqual({
      needed: true,
      reason: 'the flows or the app setup changed after the calibration of 2026-12-01',
    });
    expect(decide({ calibration: { ...calibration, date: '2026-11-17' } })).toEqual({
      needed: true,
      reason: 'the calibration of 2026-11-17 is 28 days old (redone at 28)',
    });
  });

  it('reads its options', () => {
    expect(parseCheckArgs([])).toEqual({
      config: 'pairrun.yml',
      maxAgeDays: 28,
      force: false,
      github: false,
    });
    expect(
      parseCheckArgs([
        '--config',
        'a.yml',
        '--calibration-from',
        'b.yml',
        '--max-age-days',
        '7',
        '--force',
        '--github',
      ]),
    ).toEqual({
      config: 'a.yml',
      calibrationFrom: 'b.yml',
      maxAgeDays: 7,
      force: true,
      github: true,
    });
    expect(() => parseCheckArgs(['--max-age-days', '0'])).toThrow(ConfigError);
    expect(() => parseCheckArgs(['extra'])).toThrow(ConfigError);
  });

  it("notices a changed flow file, reads an open PR's calibration, and writes GitHub outputs", async () => {
    setUp(10);
    const config = join(dir, 'repo/pairrun.yml');
    await run(['calibrate-report', join(dir, 'aa'), '--write', '--config', config]);
    const written = readFileSync(config, 'utf8');
    // The PR branch keeps the new file; main still has none.
    save('pr/pairrun.yml', written);
    writeFileSync(config, CONFIG);
    const output = save('github-output', '');
    let out = '';
    const code = await main(
      [
        'calibrate-check',
        '--config',
        config,
        '--calibration-from',
        join(dir, 'pr/pairrun.yml'),
        '--github',
      ],
      {
        stdout: (t) => (out += t),
        stderr: () => undefined,
        ask: () => Promise.resolve(''),
        cwd: dir,
        env: { GITHUB_OUTPUT: output },
      },
    );
    expect(code).toBe(0);
    expect(out).toMatch(/^No calibration needed/);
    expect(readFileSync(output, 'utf8')).toMatch(
      /^needed=false\nreason=the calibration of .* still fits: same setup, 0 days old\nfingerprint=[0-9a-f]{16}\n$/,
    );

    save('repo/perf/home.spec.ts', 'test("home", async ({ page }) => page.goto("/?v=2"));');
    const changed = await run([
      'calibrate-check',
      '--config',
      config,
      '--calibration-from',
      join(dir, 'pr/pairrun.yml'),
    ]);
    expect(changed.out).toMatch(
      /^Calibrate: the flows or the app setup changed after the calibration of /,
    );
  });
});
