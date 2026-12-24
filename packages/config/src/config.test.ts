import { describe, expect, it } from 'vitest';

import { ConfigFileError, parseConfig, type PairrunConfig } from './config.js';

/** A file from its lines, so a test can count line numbers by eye. */
function file(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

/** The lines of the error that parsing `text` throws. */
function problems(text: string): string[] {
  try {
    parseConfig(text);
  } catch (error) {
    if (error instanceof ConfigFileError) return error.message.split('\n');
    throw error;
  }
  throw new Error('parseConfig accepted the file');
}

/** The smallest file pairrun accepts: lines 1 to 5. */
const MINIMAL = ['version: 1', 'app:', '  start: npm start', 'flows:', '  - perf/home.spec.ts'];

const DEFAULT_IGNORE = ['**/*.md', 'docs/**', '**/*.test.*'];

const SHOP_COMMANDS = `# commands mode
version: 1
app:
  build: npm ci && npm run build
  start: npm start
  ready: /healthz
  services: docker-compose.db.yml
  seed: npm run seed
  database:
    service: db
    url_env: DATABASE_URL
flows:
  - perf/browse.spec.ts
  - perf/checkout.spec.ts
  - perf/login.spec.ts
`;

const SHOP_COMPOSE = `# compose mode
version: 1
app:
  compose: docker-compose.yml
  service: web
  port: 3000
  ready: /healthz
  seed: npm run seed
  database:
    service: db
flows:
  - perf/browse.spec.ts
  - file: perf/account.spec.ts
    memory: true
  - url: /
auth:
  setup: perf/login.setup.ts
network:
  allow: [fonts.googleapis.com, '*.Example.com']
thresholds:
  lcp: { floor: "5%" }
  cls: { floor: 0.05 }
blocking: on
`;

/** The example file in spec A2, which uses every key. */
const SPEC_EXAMPLE = `version: 1

app:
  # Either plain commands (A9)...
  build: npm ci && npm run build
  start: npm start                   # must honour $PORT
  # ...or a Compose service:
  # compose: docker-compose.yml
  # service: web
  port: 3000
  ready: /healthz                    # polled until 200, 120 s timeout
  services: docker-compose.db.yml    # backing services only (database)
  seed: npm run seed
  secrets: [STRIPE_TEST_KEY]         # names of GitHub Actions secrets
  database:
    service: db                      # Postgres 15+
    url_env: DATABASE_URL

flows:
  - perf/checkout.spec.ts            # plain Playwright tests (B1)
  - url: /                           # single URL (B4)
  - file: perf/home.spec.ts          # a flow with options
    memory: true                     # D4.1

auth:
  setup: perf/login.setup.ts         # B3

network:
  allow: [fonts.googleapis.com]      # third parties NOT blocked (C12)

run:
  mode: full                         # full | quick (J6)
  drafts: false
  profile: none                      # none | mid-phone (D1.4)

thresholds:
  lcp: { floor: "5%" }

comment: changes                     # changes | always | never (G13)
blocking: off                        # G6
ignore: ["**/*.md", "docs/**", "**/*.test.*"]
artifacts: { retention_days: 30 }    # private repos default 7 (I4)
`;

describe('parseConfig: valid files', () => {
  it("reads the shop's plain-commands config", () => {
    expect(parseConfig(SHOP_COMMANDS)).toStrictEqual({
      version: 1,
      app: {
        mode: 'commands',
        build: 'npm ci && npm run build',
        start: 'npm start',
        ready: '/healthz',
        services: 'docker-compose.db.yml',
        seed: 'npm run seed',
        database: { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true },
        secrets: [],
      },
      flows: [
        { kind: 'file', file: 'perf/browse.spec.ts', memory: false },
        { kind: 'file', file: 'perf/checkout.spec.ts', memory: false },
        { kind: 'file', file: 'perf/login.spec.ts', memory: false },
      ],
      network: { allow: [], thirdParty: 'block' },
      thresholds: {},
      noise: {},
      run: { mode: 'full', drafts: false, profile: 'none', bisect: 'on-request' },
      comment: 'changes',
      blocking: false,
      commands: 'write',
      reviewComments: true,
      history: 20,
      ignore: DEFAULT_IGNORE,
      artifacts: {},
      notes: [],
    } satisfies PairrunConfig);
  });

  it('reads database.queries: false, which switches the query probe off (D3)', () => {
    const text = SHOP_COMMANDS.replace(
      '    service: db\n',
      '    service: db\n    queries: false\n',
    );
    expect(parseConfig(text).app.database).toStrictEqual({
      service: 'db',
      urlEnv: 'DATABASE_URL',
      queries: false,
      explain: true,
    });
  });

  it('reads seed_scale and database.explain (spec §13 A5, D3.4c)', () => {
    const text = SHOP_COMMANDS.replace(
      '    service: db\n',
      '    service: db\n    explain: false\n',
    ).replace('  seed: npm run seed\n', '  seed: npm run seed\n  seed_scale: 200\n');
    const { app, notes } = parseConfig(text);
    expect(app.seedScale).toBe(200);
    expect(app.database?.explain).toBe(false);
    expect(notes).toEqual([]);
    for (const bad of ['0', '10001', '2.5', 'many']) {
      expect(() =>
        parseConfig(
          SHOP_COMMANDS.replace(
            '  seed: npm run seed\n',
            `  seed: npm run seed\n  seed_scale: ${bad}\n`,
          ),
        ),
      ).toThrow(/seed_scale/);
    }
  });

  it('reads a Docker Compose config', () => {
    expect(parseConfig(SHOP_COMPOSE)).toStrictEqual({
      version: 1,
      app: {
        mode: 'compose',
        compose: 'docker-compose.yml',
        service: 'web',
        port: 3000,
        ready: '/healthz',
        seed: 'npm run seed',
        database: { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true },
        secrets: [],
      },
      flows: [
        { kind: 'file', file: 'perf/browse.spec.ts', memory: false },
        { kind: 'file', file: 'perf/account.spec.ts', memory: true },
        { kind: 'url', url: '/', memory: false },
      ],
      auth: { setup: 'perf/login.setup.ts' },
      network: { allow: ['fonts.googleapis.com', '*.example.com'], thirdParty: 'block' },
      thresholds: { lcp: 5, cls: 0.05 },
      noise: {},
      run: { mode: 'full', drafts: false, profile: 'none', bisect: 'on-request' },
      comment: 'changes',
      blocking: true,
      commands: 'write',
      reviewComments: true,
      history: 20,
      ignore: DEFAULT_IGNORE,
      artifacts: {},
      notes: [],
    } satisfies PairrunConfig);
  });

  it('reads the example in spec A2, which uses every key', () => {
    expect(parseConfig(SPEC_EXAMPLE)).toStrictEqual({
      version: 1,
      app: {
        mode: 'commands',
        build: 'npm ci && npm run build',
        start: 'npm start',
        port: 3000,
        ready: '/healthz',
        services: 'docker-compose.db.yml',
        seed: 'npm run seed',
        secrets: ['STRIPE_TEST_KEY'],
        database: { service: 'db', urlEnv: 'DATABASE_URL', queries: true, explain: true },
      },
      flows: [
        { kind: 'file', file: 'perf/checkout.spec.ts', memory: false },
        { kind: 'url', url: '/', memory: false },
        { kind: 'file', file: 'perf/home.spec.ts', memory: true },
      ],
      auth: { setup: 'perf/login.setup.ts' },
      network: { allow: ['fonts.googleapis.com'], thirdParty: 'block' },
      thresholds: { lcp: 5 },
      noise: {},
      run: { mode: 'full', drafts: false, profile: 'none', bisect: 'on-request' },
      comment: 'changes',
      blocking: false,
      commands: 'write',
      reviewComments: true,
      history: 20,
      ignore: DEFAULT_IGNORE,
      artifacts: { retentionDays: 30 },
      notes: [],
    } satisfies PairrunConfig);
  });

  it('fills in every default', () => {
    expect(parseConfig(file(...MINIMAL))).toStrictEqual({
      version: 1,
      app: { mode: 'commands', start: 'npm start', ready: '/', secrets: [] },
      flows: [{ kind: 'file', file: 'perf/home.spec.ts', memory: false }],
      network: { allow: [], thirdParty: 'block' },
      thresholds: {},
      noise: {},
      run: { mode: 'full', drafts: false, profile: 'none', bisect: 'on-request' },
      comment: 'changes',
      blocking: false,
      commands: 'write',
      reviewComments: true,
      history: 20,
      ignore: DEFAULT_IGNORE,
      artifacts: {},
      notes: [],
    } satisfies PairrunConfig);
  });

  it('accepts paths that go up a folder, and url flows with a query', () => {
    const config = parseConfig(
      file(
        'version: 1',
        'app:',
        '  start: npm start',
        'flows:',
        '  - ../shared/cart.spec.ts',
        '  - url: /cart?step=2',
      ),
    );
    expect(config.flows).toStrictEqual([
      { kind: 'file', file: '../shared/cart.spec.ts', memory: false },
      { kind: 'url', url: '/cart?step=2', memory: false },
    ]);
  });

  it('takes ignore, comment and retention days from the file', () => {
    const config = parseConfig(
      file(
        ...MINIMAL,
        'ignore: []',
        'comment: never',
        'artifacts:',
        '  retention_days: 7',
        'run: { drafts: true }',
      ),
    );
    expect(config.ignore).toStrictEqual([]);
    expect(config.comment).toBe('never');
    expect(config.artifacts).toStrictEqual({ retentionDays: 7 });
    expect(config.run).toStrictEqual({
      mode: 'full',
      drafts: true,
      profile: 'none',
      bisect: 'on-request',
    });
  });

  it('takes run.bisect, and refuses anything but on-request and auto', () => {
    expect(parseConfig(file(...MINIMAL, 'run: { bisect: auto }')).run.bisect).toBe('auto');
    expect(() => parseConfig(file(...MINIMAL, 'run: { bisect: always }'))).toThrow(
      /run\.bisect must be on-request or auto/,
    );
  });
});

describe('parseConfig: start modes', () => {
  it('needs app.start or app.compose, not both', () => {
    const both = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  compose: docker-compose.yml',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(both)).toEqual([
      'pairrun.yml:2:1: app needs either start (plain commands) or compose (Docker Compose), not both',
    ]);

    const neither = file('version: 1', 'app:', '  ready: /healthz', 'flows: [perf/home.spec.ts]');
    expect(problems(neither)).toEqual([
      'pairrun.yml:2:1: app needs either start (plain commands) or compose (Docker Compose)',
    ]);
  });

  it('rejects app.service with plain commands', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  service: web',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(text)).toEqual([
      "pairrun.yml:4:3: app.service names the app's service in app.compose; for plain commands, leave it out",
    ]);
  });

  it('rejects plain-command keys with app.compose, and needs its service and port', () => {
    const text = file(
      'version: 1',
      'app:',
      '  compose: docker-compose.yml',
      '  build: npm run build',
      '  services: docker-compose.db.yml',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(text)).toEqual([
      "pairrun.yml:2:1: app.service is required with app.compose: name the app's service in the Compose file, like service: web",
      'pairrun.yml:2:1: app.port is required with app.compose: give the port the app listens on inside its container, like port: 3000',
      'pairrun.yml:4:3: app.build is for plain commands; with app.compose, the Compose file builds the app',
      'pairrun.yml:5:3: app.services is for plain commands; with app.compose, put the backing services (like the database) in that Compose file',
    ]);
  });

  it("checks the Compose app's port", () => {
    const text = file(
      'version: 1',
      'app:',
      '  compose: docker-compose.yml',
      '  service: web',
      '  port: 70000',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:5:9: app.port must be a whole number from 1 to 65535, not 70000',
    ]);
  });
});

describe('parseConfig: wrong values', () => {
  // Each file has one mistake; the message names its line and column.
  const cases: [string, string[], string][] = [
    [
      'port that is not a number',
      ['version: 1', 'app:', '  start: npm start', '  port: 3000x', 'flows: [a.spec.ts]'],
      'pairrun.yml:4:9: app.port must be a whole number from 1 to 65535, not "3000x"',
    ],
    [
      'port in quotes',
      ['version: 1', 'app:', '  start: npm start', '  port: "3000"', 'flows: [a.spec.ts]'],
      'pairrun.yml:4:9: app.port must be a whole number from 1 to 65535, not "3000"',
    ],
    [
      'version other than 1',
      ['version: 2', 'app:', '  start: npm start', 'flows: [a.spec.ts]'],
      'pairrun.yml:1:10: version must be 1 (the only version so far), not 2',
    ],
    [
      'app that is not a mapping',
      ['version: 1', 'app: npm start', 'flows: [a.spec.ts]'],
      'pairrun.yml:2:6: app must be a mapping (key: value lines), not "npm start"',
    ],
    [
      'start command that is a list',
      ['version: 1', 'app:', '  start: [npm, start]', 'flows: [a.spec.ts]'],
      'pairrun.yml:3:10: app.start must be a shell command, like npm start, not a list',
    ],
    [
      'empty seed',
      ['version: 1', 'app:', '  start: npm start', '  seed:', 'flows: [a.spec.ts]'],
      "pairrun.yml:4:3: app.seed must be a shell command, like npm run seed, but it's empty",
    ],
    [
      'ready path without a slash',
      ['version: 1', 'app:', '  start: npm start', '  ready: healthz', 'flows: [a.spec.ts]'],
      'pairrun.yml:4:10: app.ready must be a path that starts with /, like /healthz, not "healthz"',
    ],
    [
      'secret that is not a variable name',
      [
        'version: 1',
        'app:',
        '  start: npm start',
        '  secrets: [STRIPE_KEY, 2FA_CODE]',
        'flows: [a.spec.ts]',
      ],
      'pairrun.yml:4:25: app.secrets[1] must be an environment variable name, like DATABASE_URL (letters, digits and _, not starting with a digit), not "2FA_CODE"',
    ],
    [
      'name to unset with a * in front',
      ['version: 1', 'app:', '  start: npm start', '  unset: ["*_URL"]', 'flows: [a.spec.ts]'],
      'pairrun.yml:4:11: app.unset[0] must be a list of variable names, or their beginnings with a *, like [SPRING*], not "*_URL"',
    ],
    [
      'database without a service',
      [
        'version: 1',
        'app:',
        '  start: npm start',
        '  services: docker-compose.db.yml',
        '  database:',
        '    url_env: DB_URL',
        'flows: [a]',
      ],
      'pairrun.yml:5:3: app.database.service is required: name the database service in the Compose file, like service: db',
    ],
    [
      'url_env that is not a variable name',
      [
        'version: 1',
        'app:',
        '  start: npm start',
        '  services: docker-compose.db.yml',
        '  database:',
        '    service: db',
        '    url_env: database-url',
        'flows: [a.spec.ts]',
      ],
      'pairrun.yml:7:14: app.database.url_env must be an environment variable name, like DATABASE_URL (letters, digits and _, not starting with a digit), not "database-url"',
    ],
    [
      'queries that is not true or false',
      [
        'version: 1',
        'app:',
        '  start: npm start',
        '  services: docker-compose.db.yml',
        '  database:',
        '    service: db',
        '    queries: off',
        'flows: [a.spec.ts]',
      ],
      'pairrun.yml:7:14: app.database.queries must be true or false, not "off"',
    ],
    [
      'flows that are not a list',
      ['version: 1', 'app:', '  start: npm start', 'flows: perf/home.spec.ts'],
      'pairrun.yml:4:8: flows must be a list of flows, like [perf/home.spec.ts], not "perf/home.spec.ts"',
    ],
    [
      'no flows',
      ['version: 1', 'app:', '  start: npm start', 'flows: []'],
      'pairrun.yml:4:8: flows must list at least one flow, like [perf/home.spec.ts]',
    ],
    [
      'flow that is a number',
      ['version: 1', 'app:', '  start: npm start', 'flows: [42]'],
      'pairrun.yml:4:9: flows[0] must be a flow file, or a mapping with file or url, not 42',
    ],
    [
      'memory that is not true or false',
      [...MINIMAL.slice(0, 4), '  - file: perf/home.spec.ts', '    memory: yes'],
      'pairrun.yml:6:13: flows[0].memory must be true or false, not "yes"',
    ],
    [
      'database without services in commands mode',
      [
        'version: 1',
        'app:',
        '  start: npm start',
        '  database: { service: db }',
        'flows: [a.spec.ts]',
      ],
      'pairrun.yml:4:3: app.database needs app.services: the Compose file that runs the database, like services: docker-compose.db.yml',
    ],
    [
      'flow file with a wildcard',
      ['version: 1', 'app:', '  start: npm start', 'flows: [perf/*.spec.ts]'],
      'pairrun.yml:4:9: flows[0] has a wildcard (*, ? or [) in "perf/*.spec.ts": list each flow file by name, like perf/home.spec.ts',
    ],
    [
      'flow file that is a URL',
      ['version: 1', 'app:', '  start: npm start', 'flows: [{ file: "https://shop.test/cart" }]'],
      'pairrun.yml:4:17: flows[0].file is a URL ("https://shop.test/cart"), not a file: for a page, use url: with its path, like - url: /products',
    ],
    [
      'auth without setup',
      [...MINIMAL, 'auth: {}'],
      'pairrun.yml:6:1: auth.setup is required: the file that logs in, like setup: perf/login.setup.ts',
    ],
    [
      'run.mode that is not a mode',
      [...MINIMAL, 'run:', '  mode: fast'],
      'pairrun.yml:7:9: run.mode must be full or quick, not "fast"',
    ],
    [
      'run.drafts that is a number',
      [...MINIMAL, 'run:', '  drafts: 1'],
      'pairrun.yml:7:11: run.drafts must be true or false, not 1',
    ],
    [
      'run.profile that is not a profile',
      [...MINIMAL, 'run:', '  profile: slow-phone'],
      'pairrun.yml:7:12: run.profile must be none or mid-phone, not "slow-phone"',
    ],
    [
      'run that is a list',
      [...MINIMAL, 'run: [full]'],
      'pairrun.yml:6:6: run must be a mapping (key: value lines), not a list',
    ],
    [
      'comment that is not a choice',
      [...MINIMAL, 'comment: sometimes'],
      'pairrun.yml:6:10: comment must be changes, always or never, not "sometimes"',
    ],
    [
      'ignore pattern that is a number',
      [...MINIMAL, 'ignore: [42]'],
      'pairrun.yml:6:10: ignore[0] must be a file pattern, like "docs/**", not 42',
    ],
    [
      'retention_days out of range',
      [...MINIMAL, 'artifacts:', '  retention_days: 365'],
      'pairrun.yml:7:19: artifacts.retention_days must be a whole number from 1 to 90, not 365',
    ],
    [
      'network.allow that is not a list',
      [...MINIMAL, 'network:', '  allow: fonts.googleapis.com'],
      'pairrun.yml:7:10: network.allow must be a list of host names, like [fonts.googleapis.com], not "fonts.googleapis.com"',
    ],
  ];

  it.each(cases)('%s', (_name, lines, expected) => {
    expect(problems(file(...lines))).toEqual([expected]);
  });

  it('keeps the parts of each problem in ConfigFileError.problems', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  port: 0',
      'flows: [a.spec.ts]',
    );
    expect(() => parseConfig(text)).toThrow(ConfigFileError);
    try {
      parseConfig(text);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({
        name: 'ConfigFileError',
        fileName: 'pairrun.yml',
        problems: [
          {
            path: 'app.port',
            line: 4,
            column: 9,
            message: 'must be a whole number from 1 to 65535, not 0',
          },
        ],
      });
    }
  });

  it('names the file it was given in messages', () => {
    expect(() => parseConfig('', 'examples/shop/pairrun.yml')).toThrow(
      'examples/shop/pairrun.yml: the file is empty: it needs at least version, app and flows',
    );
  });

  it('shortens long values in messages', () => {
    const long = 'x'.repeat(60);
    const [line] = problems(file(...MINIMAL, `comment: ${long}`));
    expect(line).toBe(
      `pairrun.yml:6:10: comment must be changes, always or never, not "${'x'.repeat(40)}…"`,
    );
  });
});

describe('parseConfig: unknown and missing keys', () => {
  it('suggests the nearest known key for a typo', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  buidl: npm run build',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:4:3: app.buidl is an unknown key (did you mean app.build?)',
    ]);
  });

  it('reads a noise block (G6), percentages for times and an absolute value for CLS', () => {
    const config = parseConfig(
      file(
        ...MINIMAL,
        'noise:',
        '  "check: out":',
        '    lcp: "6.1%"',
        '    server_cpu: 30',
        '    cls: 0.004',
      ),
    );
    expect(config.noise).toEqual({ 'check: out': { lcp: 6.1, server_cpu: 30, cls: 0.004 } });
    expect(parseConfig(file(...MINIMAL)).noise).toEqual({});
    expect(parseConfig(file(...MINIMAL, 'noise:')).noise).toEqual({});
  });

  it('reports wrong noise values and unknown metrics', () => {
    expect(
      problems(
        file(
          ...MINIMAL,
          'noise:',
          '  home:',
          '    lcp: fast',
          '    cls: "1%"',
          '    inp: "5%"',
          '  cart: 5',
        ),
      ),
    ).toEqual([
      'pairrun.yml:8:10: noise.home.lcp must be a percentage more than 0 and at most 100, like "5%", not "fast"',
      'pairrun.yml:9:10: noise.home.cls is an absolute score, like 0.02, not a percentage ("1%")',
      'pairrun.yml:10:5: noise.home.inp is an unknown key (did you mean noise.home.lcp?)',
      'pairrun.yml:11:9: noise.cart must be a mapping of metrics, like { lcp: "6%" }, not 5',
    ]);
  });

  it('reads history: merged PRs to add up, 0 to 50 (§13 H2)', () => {
    const read = (line?: string) =>
      parseConfig(file(...MINIMAL, ...(line === undefined ? [] : [line])), 'pairrun.yml').history;
    expect(read()).toBe(20);
    expect(read('history: 0')).toBe(0);
    expect(read('history: 50')).toBe(50);
    expect(problems(file(...MINIMAL, 'history: 51'))).toHaveLength(1);
    expect(problems(file(...MINIMAL, 'history: lots'))).toHaveLength(1);
  });

  it('reads load: off by default, on with defaults, or its settings (§13 D5)', () => {
    const read = (...lines: string[]) =>
      parseConfig(file(...MINIMAL, ...lines), 'pairrun.yml').load;
    expect(read()).toBeUndefined();
    expect(read('load: off')).toBeUndefined();
    expect(read('load: false')).toBeUndefined();
    const defaults = { connections: 8, seconds: 5, pairs: 8, writes: false };
    expect(read('load: on')).toEqual(defaults);
    expect(read('load: true')).toEqual(defaults);
    expect(read('load: { connections: 16, writes: true }')).toEqual({
      ...defaults,
      connections: 16,
      writes: true,
    });
    expect(read('load: { seconds: 2, pairs: 20 }')).toEqual({ ...defaults, seconds: 2, pairs: 20 });
    expect(problems(file(...MINIMAL, 'load: lots'))).toEqual([
      'pairrun.yml:6:7: load must be on, off, or settings like connections: 8, not "lots"',
    ]);
    expect(problems(file(...MINIMAL, 'load: { connections: 65 }'))).toHaveLength(1);
    expect(problems(file(...MINIMAL, 'load: { seconds: 1 }'))).toHaveLength(1);
    expect(problems(file(...MINIMAL, 'load: { pairs: 3 }'))).toHaveLength(1);
    expect(problems(file(...MINIMAL, 'load: { writes: on }'))).toHaveLength(1);
    expect(problems(file(...MINIMAL, 'load: { users: 8 }'))).toHaveLength(1);
  });

  it('reads network.third_party: block by default, or replay (§13 C7)', () => {
    const read = (...lines: string[]) =>
      parseConfig(file(...MINIMAL, ...lines), 'pairrun.yml').network;
    expect(read()).toEqual({ allow: [], thirdParty: 'block' });
    expect(read('network: { third_party: replay }')).toEqual({ allow: [], thirdParty: 'replay' });
    expect(read('network: { third_party: block, allow: [a.com] }')).toEqual({
      allow: ['a.com'],
      thirdParty: 'block',
    });
    expect(problems(file(...MINIMAL, 'network: { third_party: record }'))).toHaveLength(1);
  });

  it('lists the known keys when nothing is close', () => {
    expect(problems(file(...MINIMAL, 'colour: blue'))).toEqual([
      'pairrun.yml:6:1: colour is an unknown key (known keys: version, app, flows, auth, network, thresholds, noise, calibration, run, comment, blocking, ignore, artifacts, test_id_attribute, commands, review_comments, history, load)',
    ]);
  });

  it('reports missing top-level keys without a line', () => {
    expect(problems(file('app:', '  start: npm start'))).toEqual([
      'pairrun.yml: version is required: add version: 1',
      'pairrun.yml: flows is required: list the flows to run, like [perf/home.spec.ts]',
    ]);
    expect(problems(file('version: 1', 'flows: [a.spec.ts]'))).toEqual([
      'pairrun.yml: app is required: it says how to start the app, with start (plain commands) or compose (Docker Compose)',
    ]);
  });

  it('reports several problems together, in line order', () => {
    const text = file(
      'comment: sometimes',
      'version: 1',
      'app:',
      '  start: npm start',
      '  port: 0',
      'flows:',
      '  - /abs/flow.spec.ts',
      'ignor: x',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:1:10: comment must be changes, always or never, not "sometimes"',
      'pairrun.yml:5:9: app.port must be a whole number from 1 to 65535, not 0',
      'pairrun.yml:7:5: flows[0] is an absolute path ("/abs/flow.spec.ts"): use a path relative to pairrun.yml',
      'pairrun.yml:8:1: ignor is an unknown key (did you mean ignore?)',
    ]);
  });
});

describe('parseConfig: the file as a whole', () => {
  it('reports an empty file, or one with only comments', () => {
    const empty = ['pairrun.yml: the file is empty: it needs at least version, app and flows'];
    expect(problems('')).toEqual(empty);
    expect(problems('# pairrun settings\n\n# nothing yet\n')).toEqual(empty);
    expect(problems('---\n')).toEqual(empty);
  });

  it('needs key: value lines at the top', () => {
    expect(problems(file('- version: 1'))).toEqual([
      'pairrun.yml:1:1: the file must hold settings as key: value lines, not a list',
    ]);
  });

  it('reports YAML syntax errors with plain words', () => {
    expect(problems(file('version: 1', 'app:', '\tstart: npm start'))).toEqual([
      "pairrun.yml:3:1: YAML syntax error: Tabs can't be used to indent; use spaces",
    ]);
    // The classic slip: an unquoted ": " inside a value.
    const colon = file('version: 1', 'app:', '  start: echo ready: yes', 'flows: [a.spec.ts]');
    expect(problems(colon)).toEqual([
      'pairrun.yml:3:10: YAML syntax error: A value that contains ": " must be in quotes',
    ]);
    // Other errors keep the yaml library's wording, with its line and column.
    const quote = file('version: 1', 'app:', '  start: "npm start', 'flows: [a.spec.ts]');
    expect(problems(quote)).toEqual(['pairrun.yml:5:1: YAML syntax error: Missing closing "quote']);
  });

  it('reports a key set twice', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  start: npm run start',
      'flows: [perf/home.spec.ts]',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:4:3: YAML syntax error: The key "start" appears twice in the same mapping; keep one',
    ]);
  });

  it('explains values that YAML reads as aliases because they start with *', () => {
    const text = file(...MINIMAL, 'network:', '  allow: [*.example.com]', 'ignore:', '  - **/*.md');
    expect(problems(text)).toEqual([
      'pairrun.yml:7:11: network.allow[0] starts with *, so YAML reads it as an alias: put it in quotes, like "*.example.com"',
      'pairrun.yml:9:5: ignore[0] starts with *, so YAML reads it as an alias: put it in quotes, like "**/*.md"',
    ]);
  });

  it('says aliases to an anchor are not supported', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      'flows:',
      '  - &home { file: perf/home.spec.ts }',
      '  - *home',
    );
    expect(problems(text)).toEqual([
      "pairrun.yml:6:5: flows[1] is a YAML alias (*home); aliases aren't supported in pairrun.yml: write the value out",
    ]);
  });

  it('reports a flow listed twice at its second entry', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      'flows:',
      '  - perf/home.spec.ts',
      '  - url: /cart',
      '  - file: ./perf/home.spec.ts',
      '    memory: true',
      '  - url: /cart',
      '  - url: /cart?step=2',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:7:5: flows[2] repeats flows[0]: list each flow once',
      'pairrun.yml:9:5: flows[3] repeats flows[1]: list each flow once',
    ]);
  });

  it('throws only ConfigFileError, whatever the text', () => {
    const odd = [
      ':',
      '[',
      '{',
      '"',
      '- - -',
      '? ? ?',
      'a: *b',
      '&a [*a]',
      'null',
      '42',
      'true',
      '!!binary aGk=',
      '%YAML 1.2\n---\nversion: 1',
      'version: 1\n---\nversion: 1',
      '[x]: 1',
      'version: 1\napp: {start: npm start}\nflows: [{}]',
      'version: 1\napp:\n  start: npm start\n  database: ~\nflows: [~]',
    ];
    for (const text of odd) expect(() => parseConfig(text), text).toThrow(ConfigFileError);
  });
});

describe('parseConfig: paths and urls', () => {
  it('rejects absolute paths', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      '  services: /srv/db.yml',
      'flows:',
      '  - /home/me/flow.spec.ts',
      '  - ~/flows/cart.spec.ts',
      'auth:',
      '  setup: /home/me/login.setup.ts',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:4:13: app.services is an absolute path ("/srv/db.yml"): use a path relative to pairrun.yml',
      'pairrun.yml:6:5: flows[0] is an absolute path ("/home/me/flow.spec.ts"): use a path relative to pairrun.yml',
      'pairrun.yml:7:5: flows[1] is an absolute path ("~/flows/cart.spec.ts"): use a path relative to pairrun.yml',
      'pairrun.yml:9:10: auth.setup is an absolute path ("/home/me/login.setup.ts"): use a path relative to pairrun.yml',
    ]);
  });

  it('rejects absolute paths in compose mode and Windows paths', () => {
    const compose = file(
      'version: 1',
      'app:',
      '  compose: /srv/docker-compose.yml',
      '  service: web',
      '  port: 3000',
      "flows: ['C:\\perf\\home.spec.ts', { file: '\\\\server\\perf\\cart.spec.ts' }]",
    );
    const lines = problems(compose);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      'pairrun.yml:3:12: app.compose is an absolute path ("/srv/docker-compose.yml"): use a path relative to pairrun.yml',
    );
    expect(lines[1]).toMatch(/^pairrun\.yml:6:9: flows\[0\] is an absolute path/);
    expect(lines[2]).toMatch(/^pairrun\.yml:6:\d+: flows\[1\]\.file is an absolute path/);
  });

  it('needs url flows to be a path on the app, not a full URL', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      'flows:',
      '  - url: http://localhost:3000/cart',
      '  - url: cart',
      '  - url: //cdn.example.com/cart',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:5:10: flows[0].url must be a path that starts with /, like /products, not a full URL: pairrun adds the address of the app it starts',
      'pairrun.yml:6:10: flows[1].url must be a path that starts with /, like /products, not "cart"',
      'pairrun.yml:7:10: flows[2].url must be a path that starts with /, like /products, not a full URL: pairrun adds the address of the app it starts',
    ]);
  });

  it('needs each flow to have a file or a url, not both', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      'flows:',
      '  - file: perf/home.spec.ts',
      '    url: /',
      '  - memory: true',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:5:5: flows[0] has both file and url: give one per flow',
      'pairrun.yml:7:5: flows[1] needs a file (a Playwright test file) or a url (a page path, like /products)',
    ]);
  });

  it('lowercases allowed hosts and rejects schemes, ports and paths', () => {
    const config = parseConfig(
      file(...MINIMAL, 'network:', "  allow: [CDN.Example.com, '*.Shop.TEST']"),
    );
    expect(config.network.allow).toStrictEqual(['cdn.example.com', '*.shop.test']);

    const text = file(
      ...MINIMAL,
      'network:',
      '  allow: [https://fonts.googleapis.com, example.com:8080, a.com/x, "*"]',
    );
    const expected =
      'must be a host name like example.com or *.example.com (no https://, port or path)';
    expect(problems(text)).toEqual([
      `pairrun.yml:7:11: network.allow[0] ${expected}, not "https://fonts.googleapis.com"`,
      `pairrun.yml:7:41: network.allow[1] ${expected}, not "example.com:8080"`,
      `pairrun.yml:7:59: network.allow[2] ${expected}, not "a.com/x"`,
      `pairrun.yml:7:68: network.allow[3] ${expected}, not "*"`,
    ]);
  });
});

describe('parseConfig: thresholds', () => {
  it('reads percentages as numbers, and cls as an absolute score', () => {
    const config = parseConfig(
      file(
        ...MINIMAL,
        'thresholds:',
        '  lcp: { floor: "5%" }',
        '  fcp: { floor: 5 }',
        '  ttfb: { floor: "7.5%" }',
        '  inp: { floor: 100 }',
        '  cls: { floor: 0 }',
      ),
    );
    expect(config.thresholds).toStrictEqual({ lcp: 5, fcp: 5, ttfb: 7.5, inp: 100, cls: 0 });
  });

  it('rejects floors out of range, and a percentage for cls', () => {
    const text = file(
      ...MINIMAL,
      'thresholds:',
      '  lcp: { floor: "0%" }',
      '  fcp: { floor: 0 }',
      '  ttfb: { floor: "150%" }',
      '  inp: { floor: "5" }',
      '  cls: { floor: "2%" }',
    );
    const percent = 'must be a percentage more than 0 and at most 100, like "5%"';
    expect(problems(text)).toEqual([
      `pairrun.yml:7:17: thresholds.lcp.floor ${percent}, not "0%"`,
      `pairrun.yml:8:17: thresholds.fcp.floor ${percent}, not 0`,
      `pairrun.yml:9:18: thresholds.ttfb.floor ${percent}, not "150%"`,
      `pairrun.yml:10:17: thresholds.inp.floor ${percent}, not "5"`,
      'pairrun.yml:11:17: thresholds.cls.floor is an absolute score, like 0.02, not a percentage ("2%")',
    ]);
    expect(problems(file(...MINIMAL, 'thresholds:', '  cls: { floor: 2 }'))).toEqual([
      'pairrun.yml:7:17: thresholds.cls.floor must be a number from 0 to 1, like 0.02, not 2',
    ]);
  });

  it('lists the known metrics for an unknown one', () => {
    expect(problems(file(...MINIMAL, 'thresholds:', '  tbt: { floor: "10%" }'))).toEqual([
      'pairrun.yml:7:3: thresholds.tbt is an unknown key (known keys: lcp, cls, fcp, ttfb, inp)',
    ]);
  });

  it('needs a floor in a mapping', () => {
    const text = file(...MINIMAL, 'thresholds:', '  lcp: "5%"', '  cls: {}');
    expect(problems(text)).toEqual([
      'pairrun.yml:7:8: thresholds.lcp must be a mapping like { floor: "5%" }, not "5%"',
      'pairrun.yml:8:3: thresholds.cls.floor is required, like cls: { floor: 0.02 }',
    ]);
  });
});

describe('parseConfig: blocking and notes', () => {
  it.each([
    ['on', true],
    ['off', false],
    ['true', true],
    ['false', false],
    ['True', true],
    ['"off"', false],
  ])('reads blocking: %s', (value, expected) => {
    expect(parseConfig(file(...MINIMAL, `blocking: ${value}`)).blocking).toBe(expected);
  });

  it('rejects other blocking values', () => {
    expect(problems(file(...MINIMAL, 'blocking: maybe'))).toEqual([
      'pairrun.yml:6:11: blocking must be on or off, not "maybe"',
    ]);
  });

  it('adds a note for each setting that is read but not built yet', () => {
    const text = file(...MINIMAL, 'run:', '  mode: quick', '  profile: mid-phone');
    expect(parseConfig(text).notes).toStrictEqual([
      "run.profile is mid-phone, but that profile isn't built yet: pairrun runs without a slowdown",
    ]);
  });

  it('accepts one memory flow, and only a flow file (D4.1)', () => {
    const text = file(
      'version: 1',
      'app:',
      '  start: npm start',
      'flows:',
      '  - file: perf/home.spec.ts',
      '    memory: true',
      '  - file: perf/cart.spec.ts',
      '    memory: true',
      '  - url: /',
      '    memory: true',
      '  - url: /cart',
      '    memory: false',
    );
    expect(problems(text)).toEqual([
      'pairrun.yml:7:5: flows[1] has memory: true, like flows[0]: mark one flow only',
      "pairrun.yml:10:13: flows[2].memory can't be true on a url flow: the memory check loops a flow through the app's own links, so mark a flow file",
    ]);
  });
});

describe('parseConfig: app.reset (C5b) and test_id_attribute (B1b)', () => {
  const COMMANDS_WITH_SERVICES = [
    'version: 1',
    'app:',
    '  start: npm start',
    '  services: docker-compose.services.yml',
  ];

  it('reads a reset command per service', () => {
    const config = parseConfig(
      file(
        ...COMMANDS_WITH_SERVICES,
        '  reset:',
        '    redis: redis-cli FLUSHALL',
        '    "search index": curl -X DELETE localhost:9200/_all',
        'flows: [a.spec.ts]',
      ),
    );
    expect(config.app.reset).toStrictEqual({
      redis: 'redis-cli FLUSHALL',
      'search index': 'curl -X DELETE localhost:9200/_all',
    });
  });

  it('leaves reset out when the file has none, or an empty one', () => {
    expect(parseConfig(file(...MINIMAL)).app.reset).toBeUndefined();
    const empty = parseConfig(file(...COMMANDS_WITH_SERVICES, '  reset:', 'flows: [a.spec.ts]'));
    expect(empty.app.reset).toBeUndefined();
  });

  it('reads query_source: on by default, off only when the file says so (F1b)', () => {
    const on = parseConfig(file('version: 1', 'app:', '  start: npm start', 'flows: [a.spec.ts]'));
    expect(on.app.querySource).toBeUndefined();
    const off = parseConfig(
      file('version: 1', 'app:', '  start: npm start', '  query_source: off', 'flows: [a.spec.ts]'),
    );
    expect(off.app.querySource).toBe(false);
    expect(
      problems(
        file('version: 1', 'app:', '  start: npm start', '  query_source: maybe', 'flows: [a]'),
      ),
    ).toHaveLength(1);
  });

  it('reads otel: on by default, off only when the file says so (D6f)', () => {
    const on = parseConfig(file('version: 1', 'app:', '  start: npm start', 'flows: [a.spec.ts]'));
    expect(on.app.otel).toBeUndefined();
    const off = parseConfig(
      file('version: 1', 'app:', '  start: npm start', '  otel: false', 'flows: [a.spec.ts]'),
    );
    expect(off.app.otel).toBe(false);
    expect(
      problems(file('version: 1', 'app:', '  start: npm start', '  otel: sometimes', 'flows: [a]')),
    ).toHaveLength(1);
  });

  it('reads the SQLite files of app.sqlite, one path or a list (§13 M39)', () => {
    const read = (value: string): unknown =>
      parseConfig(
        file(
          'version: 1',
          'app:',
          '  start: npm start',
          `  sqlite: ${value}`,
          'flows: [a.spec.ts]',
        ),
      ).app;
    expect(read('db/app.sqlite3')).toMatchObject({ sqlite: ['db/app.sqlite3'] });
    expect(read('[storage/a.sqlite3, storage/b.sqlite3]')).toMatchObject({
      sqlite: ['storage/a.sqlite3', 'storage/b.sqlite3'],
    });
    for (const bad of ['/var/data/live.sqlite3', '[a.db, 3]', 'true']) {
      expect(() => read(bad)).toThrow(/sqlite/);
    }
    const compose = ['version: 1', 'app:', '  compose: c.yml', '  service: web', '  port: 80'];
    expect(() => parseConfig(file(...compose, '  sqlite: a.db', 'flows: [a.spec.ts]'))).toThrow(
      /sqlite.*plain commands/s,
    );
  });

  it('reads reset in Compose mode too', () => {
    const config = parseConfig(
      file(
        'version: 1',
        'app:',
        '  compose: docker-compose.yml',
        '  service: web',
        '  port: 3000',
        '  reset: { redis: redis-cli FLUSHALL }',
        'flows: [a.spec.ts]',
      ),
    );
    expect(config.app.reset).toStrictEqual({ redis: 'redis-cli FLUSHALL' });
  });

  it('needs app.services with plain commands', () => {
    expect(
      problems(
        file('version: 1', 'app:', '  start: npm start', '  reset: { redis: x }', 'flows: [a]'),
      ),
    ).toEqual([
      'pairrun.yml:4:3: app.reset needs app.services: the Compose file that runs the services to reset, like services: docker-compose.services.yml',
    ]);
  });

  it("refuses the database's service, the app's own service and commands that aren't text", () => {
    expect(
      problems(
        file(
          ...COMMANDS_WITH_SERVICES,
          '  database: { service: db }',
          '  reset:',
          '    db: psql -c "truncate x"',
          '    redis: [redis-cli, FLUSHALL]',
          'flows: [a.spec.ts]',
        ),
      ),
    ).toEqual([
      'pairrun.yml:7:5: app.reset.db names the database service, which pairrun already resets before every run: leave it out',
      'pairrun.yml:8:12: app.reset.redis must be a shell command, like redis-cli FLUSHALL, not a list',
    ]);
    expect(
      problems(
        file(
          'version: 1',
          'app:',
          '  compose: docker-compose.yml',
          '  service: web',
          '  port: 3000',
          '  reset: { web: rm -rf /tmp/cache }',
          'flows: [a.spec.ts]',
        ),
      ),
    ).toEqual([
      "pairrun.yml:6:3: app.reset.web names the app's own service: pairrun keeps the app running between runs, so reset its backing services instead",
    ]);
    expect(problems(file(...COMMANDS_WITH_SERVICES, '  reset: FLUSHALL', 'flows: [a]'))).toEqual([
      'pairrun.yml:5:10: app.reset must be a mapping of Compose service names to commands, like redis: redis-cli FLUSHALL, not "FLUSHALL"',
    ]);
  });

  it('reads test_id_attribute, and refuses what is not an attribute name', () => {
    expect(parseConfig(file(...MINIMAL)).testIdAttribute).toBeUndefined();
    expect(parseConfig(file(...MINIMAL, 'test_id_attribute: data-test')).testIdAttribute).toBe(
      'data-test',
    );
    expect(problems(file(...MINIMAL, 'test_id_attribute: "data test"'))).toEqual([
      'pairrun.yml:6:20: test_id_attribute must be an HTML attribute name, like data-test (letters, digits, -, _, : and .), not "data test"',
    ]);
  });
});

describe('commands and review_comments (spec §13 G8b, G9)', () => {
  it('default to write access and review comments on', () => {
    const config = parseConfig(file(...MINIMAL));
    expect(config.commands).toBe('write');
    expect(config.reviewComments).toBe(true);
  });

  it('read each allowed value', () => {
    for (const [value, want] of [
      ['maintain', 'maintain'],
      ['admin', 'admin'],
      ['off', 'off'],
      ['false', 'off'],
      ['write', 'write'],
    ] as const) {
      expect(parseConfig(file(...MINIMAL, `commands: ${value}`)).commands).toBe(want);
    }
    expect(parseConfig(file(...MINIMAL, 'review_comments: off')).reviewComments).toBe(false);
  });

  it('name a wrong value', () => {
    expect(problems(file(...MINIMAL, 'commands: triage')).join('\n')).toMatch(
      /write, maintain, admin or off/,
    );
    expect(problems(file(...MINIMAL, 'review_comments: sometimes')).join('\n')).toMatch(
      /on or off/,
    );
  });
});
