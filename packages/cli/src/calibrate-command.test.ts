import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseCalibrateArgs, readInput, resultFiles } from './calibrate-command.js';
import { parseConfig } from '@pairrun/config';

import { ConfigError, noiseFrom } from './compare-command.js';
import { main } from './main.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pairrun-calibrate-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A small A/A result.json, as `pairrun compare --json` writes it. */
function result(overrides: Record<string, unknown> = {}): string {
  const runs = [];
  let sequence = 0;
  for (let pair = 0; pair < 6; pair++) {
    for (const side of pair % 2 === 0 ? ['base', 'pr'] : ['pr', 'base']) {
      runs.push({
        flow: 'home',
        side,
        kind: 'timing',
        pair,
        sequence: sequence++,
        metrics: {
          lcp: 400 + ((pair * 7 + sequence * 3) % 11),
          cls: 0,
          requests: 1,
        },
      });
    }
  }
  return JSON.stringify({
    base: { ref: 'HEAD', sha: 'abc' },
    pr: { ref: 'HEAD', sha: 'abc' },
    startMode: 'commands',
    machine: { runner: 'github-hosted', vcpus: 4, cpuModel: 'AMD EPYC' },
    study: { label: 'pause=off' },
    flows: [
      {
        name: 'home',
        status: 'measured',
        runs: { base: 6, pr: 6 },
        failures: { base: 0, pr: 0 },
        firstFailure: {},
        firstTimingFailure: {},
      },
    ],
    droppedPairs: [],
    runs,
    ...overrides,
  });
}

function save(path: string, text: string): string {
  const file = join(dir, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
  return file;
}

describe('parseCalibrateArgs', () => {
  it('needs at least one path, and reads the options', () => {
    expect(() => parseCalibrateArgs([])).toThrow(ConfigError);
    expect(parseCalibrateArgs(['a', 'b', '--json', '--no-verdicts'])).toEqual({
      paths: ['a', 'b'],
      json: true,
      verdicts: false,
    });
    expect(parseCalibrateArgs(['--help'])).toBe('help');
    expect(() => parseCalibrateArgs(['a', '--pairs', '3'])).toThrow(ConfigError);
  });
});

describe('reading result.json files', () => {
  it('finds them in folders at any depth, in a stable order', () => {
    const b = save('noise-public-machine-2/plain-default/compare-2/result.json', result());
    const a = save('noise-public-machine-1/plain-default/compare-1/result.json', result());
    save('noise-public-machine-1/plain-default/compare-1/last.log', 'x');
    expect(resultFiles(dir)).toEqual([a, b]);
    expect(resultFiles(a)).toEqual([a]);
    expect(() => resultFiles(join(dir, 'missing'))).toThrow(/doesn't exist/);
  });

  it('names the machine after its folder, and the class after the runner and CPUs', () => {
    const file = save('noise-public-machine-3/x/result.json', result());
    expect(readInput(file)).toMatchObject({
      machine: 'noise-public-machine-3',
      machineClass: 'GitHub, 4 CPUs',
      startMode: 'commands',
      study: 'pause=off',
    });
  });

  it('skips comparisons of two different commits, ones with no runs, and broken files', () => {
    expect(readInput(save('a/result.json', result({ pr: { sha: 'def' } })))).toBeUndefined();
    expect(readInput(save('b/result.json', result({ runs: undefined })))).toBeUndefined();
    expect(readInput(save('c/result.json', '{ not json'))).toBeUndefined();
    // Two addresses: pairrun can't know they run the same code, so only the same one twice counts.
    const urls = { base: undefined, pr: undefined, mode: 'urls' };
    expect(
      readInput(save('d/result.json', result({ ...urls, baseUrl: 'http://a', prUrl: 'http://b' }))),
    ).toBeUndefined();
    expect(
      readInput(save('e/result.json', result({ ...urls, baseUrl: 'http://a', prUrl: 'http://a' }))),
    ).toBeDefined();
  });
});

describe('pairrun calibrate-report', () => {
  it('prints the report, and says how many comparisons it read', async () => {
    save('noise-public-machine-1/one/result.json', result());
    save('noise-public-machine-1/two/result.json', result({ pr: { sha: 'def' } }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['calibrate-report', dir, '--no-verdicts'], {
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t),
    });
    expect(code).toBe(0);
    expect(err.join('')).toContain('1 comparisons, 1 skipped');
    expect(out.join('')).toContain('## GitHub, 4 CPUs · plain commands · pause=off');
  });

  it('ends with a noise block that pairrun.yml reads back, never smaller than measured', async () => {
    for (let i = 0; i < 6; i++) save(`m/${String(i)}/result.json`, result());
    const out: string[] = [];
    await main(['calibrate-report', dir, '--no-verdicts'], {
      stdout: (t) => out.push(t),
      stderr: () => undefined,
    });
    const text = out.join('');
    expect(text).toContain('## For pairrun.yml');
    const block = /```yaml\n([\s\S]*?)```/.exec(text)?.[1] ?? '';
    expect(block).toContain('# Only 6 comparisons: 20 give a steadier calibration.');
    const config = parseConfig(
      ['version: 1', 'app:', '  start: npm start', 'flows: [perf/home.spec.ts]', block].join('\n'),
    );
    const lcp = noiseFrom(config.noise)?.['home']?.LCP ?? 0;
    const json: string[] = [];
    await main(['calibrate-report', dir, '--no-verdicts', '--json'], {
      stdout: (t) => json.push(t),
      stderr: () => undefined,
    });
    const measured = (
      JSON.parse(json.join('')) as {
        calibration: { flows: { metrics: { metric: string; sdDiff: number }[] }[] };
      }
    ).calibration.flows[0]?.metrics.find((m) => m.metric === 'LCP')?.sdDiff;
    expect(measured).toBeGreaterThan(0);
    expect(lcp).toBeGreaterThanOrEqual(measured ?? Infinity);
    expect(lcp).toBeLessThan((measured ?? 0) * 1.1);
    expect(config.noise['home']?.cls).toBe(0);
  });

  it('is a config error (exit 4) when nothing can be read', async () => {
    const err: string[] = [];
    const code = await main(['calibrate-report', dir], {
      stdout: () => undefined,
      stderr: (t) => err.push(t),
    });
    expect(code).toBe(4);
    expect(err.join('')).toContain('No A/A comparisons found');
    expect(err.join('')).toContain('Usage: pairrun calibrate-report');
  });
});
