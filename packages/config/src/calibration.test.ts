import { describe, expect, it } from 'vitest';

import { ConfigFileError, parseConfig } from './config.js';
import { calibrationFingerprint, canonicalJson } from './fingerprint.js';
import { formatCalibrationKey, replaceCalibration } from './rewrite.js';

const BASE = `version: 1
app:
  start: npm start
  ready: /healthz
flows:
  - perf/browse.spec.ts
  - file: perf/checkout.spec.ts
auth:
  setup: perf/login.setup.ts
`;

const FILES: Record<string, string> = {
  'perf/browse.spec.ts': 'browse v1',
  'perf/checkout.spec.ts': 'checkout v1',
  'perf/login.setup.ts': 'login v1',
};

const read =
  (files: Record<string, string> = FILES) =>
  (path: string): string | undefined =>
    files[path];

const CALIBRATION = { date: '2026-12-15', comparisons: 20, fingerprint: '0123456789abcdef' };

describe('calibration: (E9)', () => {
  it('reads the date, the comparisons and the fingerprint', () => {
    const config = parseConfig(`${BASE}${formatCalibrationKey(CALIBRATION)}\n`);
    expect(config.calibration).toEqual(CALIBRATION);
    // An unquoted date is text in YAML 1.2, and is fine too.
    const plain = parseConfig(
      `${BASE}calibration:\n  date: 2026-12-15\n  comparisons: 20\n  fingerprint: "0123456789abcdef"\n`,
    );
    expect(plain.calibration?.date).toBe('2026-12-15');
  });

  it('is optional', () => {
    expect(parseConfig(BASE).calibration).toBeUndefined();
  });

  it('names each wrong or missing field', () => {
    const text = `${BASE}calibration:\n  date: "2026-02-30"\n  comparisons: 0\n  fingerprint: "XYZ"\n  extra: 1\n`;
    let problems: string[] = [];
    try {
      parseConfig(text);
    } catch (error) {
      problems = (error as ConfigFileError).problems.map((p) => `${p.path}: ${p.message}`);
    }
    expect(problems).toEqual([
      expect.stringMatching(/^calibration\.date: must be a date like "2026-12-15"/),
      expect.stringMatching(/^calibration\.comparisons: must be a whole number from 1/),
      expect.stringMatching(/^calibration\.fingerprint: must be 16 hex characters/),
      expect.stringMatching(/^calibration\.extra: is an unknown key/),
    ]);
    expect(() => parseConfig(`${BASE}calibration:\n  date: "2026-12-15"\n`)).toThrow(
      /calibration\.comparisons is required/,
    );
  });
});

describe('calibrationFingerprint (E9)', () => {
  const base = calibrationFingerprint(BASE, read());

  it('is 16 hex characters and the same every time', () => {
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(calibrationFingerprint(BASE, read())).toBe(base);
  });

  it('changes with the app, the flows, the login, the network and the test id attribute', () => {
    const changed = [
      BASE.replace('npm start', 'npm run start:prod'),
      BASE.replace('  - perf/browse.spec.ts\n', ''),
      BASE.replace('perf/login.setup.ts', 'perf/other.setup.ts'),
      `${BASE}network:\n  allow: [cdn.example.com]\n`,
      `${BASE}test_id_attribute: data-test\n`,
      `${BASE}run:\n  profile: mid-phone\n`,
    ];
    for (const text of changed) expect(calibrationFingerprint(text, read())).not.toBe(base);
  });

  it('changes when a flow file or the login file changes, or goes missing', () => {
    for (const path of Object.keys(FILES)) {
      expect(calibrationFingerprint(BASE, read({ ...FILES, [path]: 'edited' }))).not.toBe(base);
      const rest = Object.fromEntries(Object.entries(FILES).filter(([name]) => name !== path));
      expect(calibrationFingerprint(BASE, read(rest))).not.toBe(base);
    }
  });

  it("ignores what doesn't change what a run measures", () => {
    const same = [
      `# a comment\n${BASE}`,
      `${BASE}blocking: on\ncomment: always\nthresholds:\n  lcp: { floor: "8%" }\n`,
      `${BASE}noise:\n  browse:\n    lcp: "6%"\n${formatCalibrationKey(CALIBRATION)}\n`,
      `${BASE}run:\n  mode: quick\n  drafts: true\nignore: ["*.md"]\nartifacts:\n  retention_days: 3\n`,
      // Same settings, other order and style.
      BASE.replace(
        '  start: npm start\n  ready: /healthz',
        '  ready: "/healthz"\n  start: npm start',
      ),
    ];
    for (const text of same) expect(calibrationFingerprint(text, read())).toBe(base);
  });

  it('reads each file once by its normal path', () => {
    const seen: string[] = [];
    calibrationFingerprint(BASE.replace('perf/browse', './perf/browse'), (path) => {
      seen.push(path);
      return FILES[path];
    });
    expect(seen).toEqual(['perf/browse.spec.ts', 'perf/checkout.spec.ts', 'perf/login.setup.ts']);
  });

  it('sorts keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: [{ y: 1, x: 2 }], c: 0 } })).toBe(
      '{"a":{"c":0,"d":[{"x":2,"y":1}]},"b":1}',
    );
  });
});

describe('replaceCalibration (E9b)', () => {
  const block = (lcp: string): string =>
    [
      '# From pairrun calibrate-report on 2026-12-15: 20 A/A comparisons on GitHub, 4 CPUs.',
      `noise:\n  "browse":\n    lcp: "${lcp}"`,
      formatCalibrationKey(CALIBRATION),
    ].join('\n');

  it('appends to a file without one, after one blank line', () => {
    const { text, config } = replaceCalibration(`${BASE}\n\n`, block('6%'));
    expect(text).toBe(`${BASE}\n${block('6%')}\n`);
    expect(config.noise).toEqual({ browse: { lcp: 6 } });
    expect(config.calibration).toEqual(CALIBRATION);
  });

  it('replaces its own block in place and keeps every other line', () => {
    const before = `${BASE}\n${block('6%')}\n\n# Calibrated, so blocking is on.\nblocking: on\n`;
    const { text } = replaceCalibration(before, block('7.5%'));
    expect(text).toBe(before.replace('"6%"', '"7.5%"'));
    // Again: nothing piles up.
    expect(replaceCalibration(text, block('7.5%')).text).toBe(text);
  });

  it("replaces a hand-written noise: block, keeping comments that aren't its own", () => {
    const before = `${BASE}# My notes about noise.\nnoise:\n  browse:\n    lcp: 6\n\n  # still the block\n  checkout:\n    lcp: 9\nblocking: on\n`;
    const { text, config } = replaceCalibration(before, block('5%'));
    expect(text).toBe(`${BASE}# My notes about noise.\n${block('5%')}\nblocking: on\n`);
    expect(config.noise).toEqual({ browse: { lcp: 5 } });
  });

  it('removes the zoo-style header written by an older calibrate-report', () => {
    const before = `${BASE}\n# From pairrun calibrate-report on 2026-12-14: 20 A/A comparisons\n# (0 false regressions). How much one pair's difference\nnoise:\n  browse:\n    lcp: "14%"\n\nblocking: on\n`;
    const { text } = replaceCalibration(before, block('5%'));
    expect(text).toBe(`${BASE}\n${block('5%')}\n\nblocking: on\n`);
  });

  it('puts the block where noise: was when calibration: sat elsewhere', () => {
    const before = `${BASE}noise:\n  browse:\n    lcp: 6\nblocking: on\n\ncalibration:\n  date: "2026-01-01"\n  comparisons: 5\n  fingerprint: "ffffffffffffffff"\n`;
    const { text, config } = replaceCalibration(before, block('5%'));
    expect(text).toBe(`${BASE}${block('5%')}\nblocking: on\n`);
    expect(config.calibration?.date).toBe('2026-12-15');
  });

  it("refuses a result that doesn't parse, and a file that doesn't", () => {
    expect(() => replaceCalibration(BASE, 'noise:\n  browse:\n    lcp: "200%"')).toThrow(
      ConfigFileError,
    );
    expect(() => replaceCalibration('version: 2\n', block('5%'))).toThrow(ConfigFileError);
  });
});
