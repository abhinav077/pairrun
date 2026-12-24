/**
 * The files `pairrun init` writes (spec A1): pairrun.yml, the six workflow
 * stubs (measure, report, command, calibrate, warm, trend), the badge file and a starter flow. The
 * default stubs are the ones the README shows, word for word (a test checks).
 */

import { posix } from 'node:path';

/** The ref the stubs call pairrun's reusable workflows at (I10). */
export const PAIRRUN_REF = 'v1';
export const SCHEMA_URL =
  'https://raw.githubusercontent.com/abhinav077/pairrun/main/schema/pairrun.schema.json';

export const MEASURE_STUB_PATH = '.github/workflows/pairrun-measure.yml';
export const REPORT_STUB_PATH = '.github/workflows/pairrun-report.yml';
export const CALIBRATE_STUB_PATH = '.github/workflows/pairrun-calibrate.yml';
export const WARM_STUB_PATH = '.github/workflows/pairrun-warm.yml';
/** §13 G8c: the stub that answers `/pairrun` commands in PR comments. */
export const COMMAND_STUB_PATH = '.github/workflows/pairrun-command.yml';
/** §13 J3b: the stub of the weekly last-release-vs-main check. */
export const TREND_STUB_PATH = '.github/workflows/pairrun-trend.yml';
/** Opt-in (§13 G10): the guide has the stub, init doesn't write it, uninstall removes it. */
export const PAGES_STUB_PATH = '.github/workflows/pairrun-pages.yml';
/** G17: the badge file the calibration PR updates. */
export const BADGE_PATH = '.github/pairrun-badge.json';

/**
 * When pairrun runs (spec A1, J6):
 * - `every-push`: a full run on every push to a PR (drafts skipped);
 * - `quick-then-full`: quick on every push, full when a PR is marked ready
 *   for review (the default on private repos, where minutes cost money);
 * - `label`: only PRs with the `pairrun` label.
 */
export type Schedule = 'every-push' | 'quick-then-full' | 'label';

export type InitApp =
  | {
      readonly mode: 'commands';
      readonly build?: string;
      readonly start: string;
      readonly services?: string;
      readonly database?: InitDatabase;
      readonly seed?: string;
      /** The app's SQLite files, saved after the seed. */
      readonly sqlite?: readonly string[];
      /** Variables of the shell the app must not get, like `SPRING*`. */
      readonly unset?: readonly string[];
    }
  | {
      readonly mode: 'compose';
      readonly compose: string;
      readonly service: string;
      readonly port: number;
      readonly database?: InitDatabase;
      readonly seed?: string;
      readonly unset?: readonly string[];
    };

export const DATABASE_NAMES = { postgres: 'Postgres', mysql: 'MySQL', mariadb: 'MariaDB' } as const;

export interface InitDatabase {
  readonly service: string;
  readonly kind: keyof typeof DATABASE_NAMES;
  readonly urlEnv: string;
  /** Count the queries from the app's own spans, not from Postgres's log. */
  readonly fromSpans?: boolean;
}

export type InitFlow = { readonly file: string } | { readonly url: string };

export interface InitAnswers {
  readonly app: InitApp;
  readonly ready: string;
  readonly flows: readonly InitFlow[];
  readonly schedule: Schedule;
  /** pairrun.yml's path from the repository's top folder. */
  readonly configPath: string;
  /** Lines to put at the top of pairrun.yml, like where the answers came from. */
  readonly comments: readonly string[];
  /** From playwright.config's `testIdAttribute` (B1b), when it isn't the default. */
  readonly testIdAttribute?: string;
}

export function renderConfig(answers: InitAnswers): string {
  const { app } = answers;
  const lines = [
    `# yaml-language-server: $schema=${SCHEMA_URL}`,
    '#',
    "# pairrun's settings: https://github.com/abhinav077/pairrun#readme",
    ...answers.comments.map((line) => `# ${line}`),
    'version: 1',
    '',
    'app:',
  ];
  if (app.mode === 'commands') {
    if (app.build !== undefined) lines.push(`  build: ${scalar(app.build)}`);
    lines.push(`  start: ${scalar(app.start)}  # must listen on $PORT`);
    if (app.services !== undefined) {
      lines.push(`  services: ${scalar(app.services)}  # backing services only (the database)`);
    }
  } else {
    lines.push(
      `  compose: ${scalar(app.compose)}`,
      `  service: ${scalar(app.service)}`,
      `  port: ${String(app.port)}  # inside the container`,
    );
  }
  lines.push(`  ready: ${scalar(answers.ready)}  # polled until it answers 200`);
  if (app.seed !== undefined) lines.push(`  seed: ${scalar(app.seed)}`);
  if (app.unset !== undefined) {
    lines.push(
      "  # What your own shell or workflow has of these, the app doesn't get: they win over its settings,",
      '  # and could lead it to another database.',
      `  unset: [${app.unset.join(', ')}]`,
    );
  }
  if (app.mode === 'commands' && app.sqlite !== undefined) {
    const [file = '', ...more] = app.sqlite;
    lines.push(
      `  sqlite: ${more.length === 0 ? scalar(file) : `[${app.sqlite.map(scalar).join(', ')}]`}  # saved after the seed, put back before every run`,
    );
  }
  if (app.database !== undefined) {
    const { kind, fromSpans } = app.database;
    const what =
      kind === 'postgres'
        ? `Postgres 15+: reset between runs${fromSpans === true ? '' : ', queries counted'}`
        : `${DATABASE_NAMES[kind]}: reset between runs`;
    lines.push(
      '  database:',
      `    service: ${scalar(app.database.service)}  # ${what}`,
      `    url_env: ${app.database.urlEnv}  # pairrun sets it to each side's database`,
    );
    if (fromSpans === true) {
      lines.push("    queries: false  # counted from the app's spans, which know each one's line");
    }
  }
  lines.push('', 'flows:');
  for (const flow of answers.flows) {
    lines.push('file' in flow ? `  - ${scalar(flow.file)}` : `  - url: ${scalar(flow.url)}`);
  }
  if (answers.testIdAttribute !== undefined) {
    lines.push(
      '',
      "# As in your Playwright config: the attribute flows' getByTestId matches.",
      `test_id_attribute: ${scalar(answers.testIdAttribute)}`,
    );
  }
  if (answers.schedule === 'quick-then-full') {
    lines.push(
      '',
      '# Counts only on each push; the stub asks for a full run when a PR is marked ready for review.',
      'run:',
      '  mode: quick',
    );
  }
  lines.push(
    '',
    '# Warn-only to start. Measure the noise first (README: "Warn-only, then blocking").',
    'blocking: off',
    '',
  );
  return lines.join('\n');
}

/** A YAML value, quoted only when it has to be. */
function scalar(value: string): string {
  return /^[\w./$@-][\w ./$@&|=:'"-]*$/.test(value) && !/: |\s#|:$/.test(value)
    ? value
    : JSON.stringify(value);
}

export function measureStub(schedule: Schedule = 'every-push', configPath = 'pairrun.yml'): string {
  const types =
    schedule === 'label'
      ? '[opened, synchronize, reopened, ready_for_review, labeled]'
      : '[opened, synchronize, reopened, ready_for_review]';
  // A label other than pairrun's must not cancel a running measure.
  const group =
    schedule === 'label'
      ? "pairrun-${{ github.event.pull_request.number || github.run_id }}${{ github.event.action == 'labeled' && github.event.label.name != 'pairrun' && '-other' || '' }}"
      : 'pairrun-${{ github.event.pull_request.number || github.run_id }}';
  const mode =
    schedule === 'quick-then-full'
      ? "${{ inputs.mode || (github.event.action == 'ready_for_review' && 'full' || '') }}"
      : '${{ inputs.mode }}';
  const condition =
    schedule === 'label'
      ? [
          '    # Only PRs with the pairrun label (and runs started by hand).',
          "    if: github.event_name == 'workflow_dispatch' || contains(github.event.pull_request.labels.*.name, 'pairrun')",
        ]
      : [];
  const config = configPath === 'pairrun.yml' ? [] : [`      config: ${configPath}`];
  return [
    '# .github/workflows/pairrun-measure.yml',
    'name: pairrun measure',
    'on:',
    '  pull_request:',
    `    types: ${types}`,
    '  workflow_dispatch:',
    '    inputs:',
    '      mode:',
    "        description: 'aa: compare this commit with itself, to measure noise'",
    '        type: choice',
    '        options: [aa]',
    'permissions:',
    '  contents: read',
    '  # Only used on the PR that adds pairrun, which posts its own comment.',
    '  pull-requests: write',
    '  statuses: write',
    'concurrency:',
    `  group: ${group}`,
    '  cancel-in-progress: true',
    'jobs:',
    '  measure:',
    ...condition,
    `    uses: abhinav077/pairrun/.github/workflows/measure.yml@${PAIRRUN_REF}`,
    '    with:',
    `      mode: ${mode}`,
    ...config,
    '    secrets: inherit',
    '',
  ].join('\n');
}

export function reportStub(): string {
  return [
    '# .github/workflows/pairrun-report.yml',
    'name: pairrun report',
    'on:',
    '  workflow_run:',
    '    workflows: [pairrun measure]',
    '    types: [completed]',
    'permissions:',
    '  pull-requests: write',
    '  statuses: write',
    '  actions: read',
    '  contents: read',
    "  # Reads the weekly release check's tracking issue for the comment (pairrun-trend.yml).",
    '  issues: read',
    'concurrency:',
    '  group: pairrun-report-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}',
    'jobs:',
    '  report:',
    `    uses: abhinav077/pairrun/.github/workflows/report.yml@${PAIRRUN_REF}`,
    '',
  ].join('\n');
}

/**
 * §13 G8c: the command workflow's stub. Runs on new PR comments that mention `/pairrun`,
 * from the default branch, and never runs the PR's code.
 */
export function commandStub(configPath = 'pairrun.yml'): string {
  const config = configPath === 'pairrun.yml' ? [] : ['    with:', `      config: ${configPath}`];
  return [
    '# .github/workflows/pairrun-command.yml',
    '# Answers /pairrun commands in PR comments (dismiss, run full, bisect, help), for',
    "# people with write access. Runs from your default branch and never runs the PR's code.",
    'name: pairrun command',
    'on:',
    '  issue_comment:',
    '    types: [created]',
    'permissions:',
    '  pull-requests: write',
    '  issues: write',
    '  statuses: write',
    '  actions: write',
    '  contents: read',
    'concurrency:',
    '  group: pairrun-command-${{ github.event.issue.number }}',
    'jobs:',
    '  command:',
    "    if: github.event.issue.pull_request && contains(github.event.comment.body, '/pairrun') && github.event.comment.user.type != 'Bot'",
    `    uses: abhinav077/pairrun/.github/workflows/command.yml@${PAIRRUN_REF}`,
    ...config,
    '',
  ].join('\n');
}

/**
 * G16: the calibration workflow's stub. Weekly it checks whether the calibration still fits;
 * a push to the default branch that changes pairrun.yml or a flow checks at once. The 20 A/A
 * comparisons only run when the check says so.
 */
export function calibrateStub(configPath = 'pairrun.yml', flows: readonly InitFlow[] = []): string {
  const folders = [
    ...new Set(
      flows.flatMap((flow) => {
        if (!('file' in flow)) return [];
        const dir = posix.dirname(posix.join(posix.dirname(configPath), flow.file));
        return [dir === '.' ? flow.file : `${dir}/**`];
      }),
    ),
  ];
  const paths = [configPath, ...folders].map((path) => `'${path}'`).join(', ');
  const config = configPath === 'pairrun.yml' ? [] : [`      config: ${configPath}`];
  return [
    '# .github/workflows/pairrun-calibrate.yml',
    "# Measures how much your app's numbers move when nothing changes, and opens a PR",
    '# that writes it into pairrun.yml. Runs the 20 comparisons only when needed.',
    'name: pairrun calibrate',
    'on:',
    '  schedule:',
    "    - cron: '17 3 * * 1' # Mondays: recalibrates only if the calibration is old",
    '  push:',
    `    paths: [${paths}]`,
    '  workflow_dispatch:',
    '    inputs:',
    '      force:',
    '        description: Calibrate even if the current calibration still fits',
    '        type: boolean',
    '        default: false',
    'permissions:',
    '  contents: write',
    '  pull-requests: write',
    '  statuses: write',
    'concurrency:',
    '  group: pairrun-calibrate',
    'jobs:',
    '  calibrate:',
    '    # Pushes count only on the default branch.',
    "    if: github.event_name != 'push' || github.ref_name == github.event.repository.default_branch",
    `    uses: abhinav077/pairrun/.github/workflows/calibrate.yml@${PAIRRUN_REF}`,
    '    with:',
    '      force: ${{ inputs.force || false }}',
    ...config,
    '    secrets: inherit',
    '',
  ].join('\n');
}

/**
 * C1b: the warm-up workflow's stub. Every push to the default branch builds that commit and
 * records which files each flow loads, into the caches every PR can read. A newer push waits
 * for the running warm-up (no cancel: a cancelled one saves nothing).
 */
export function warmStub(configPath = 'pairrun.yml'): string {
  const config = configPath === 'pairrun.yml' ? [] : ['    with:', `      config: ${configPath}`];
  return [
    '# .github/workflows/pairrun-warm.yml',
    '# Gets each new commit of your default branch ready for pairrun: builds it and',
    '# records which files each flow loads, so PRs build less and run fewer flows.',
    'name: pairrun warm',
    'on:',
    '  push:',
    '  workflow_dispatch:',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: pairrun-warm',
    'jobs:',
    '  warm:',
    '    # Only the default branch: its caches are the ones every PR can read.',
    '    if: github.ref_name == github.event.repository.default_branch',
    `    uses: abhinav077/pairrun/.github/workflows/warm.yml@${PAIRRUN_REF}`,
    ...config,
    '    secrets: inherit',
    '',
  ].join('\n');
}

/**
 * §13 J3b: every Monday, the last release against the default branch's tip, every flow, in
 * full; the result goes to one tracking issue. Free on public repositories; on private ones,
 * one run (about 15 to 30 minutes) a week from the free minutes.
 */
export function trendStub(configPath = 'pairrun.yml'): string {
  const config = configPath === 'pairrun.yml' ? [] : [`      config: ${configPath}`];
  return [
    '# .github/workflows/pairrun-trend.yml',
    '# Every Monday, compares your last release with the default branch, every flow,',
    '# to catch slow creep no single PR showed. The result goes to one tracking issue.',
    'name: pairrun trend',
    'on:',
    '  schedule:',
    "    - cron: '17 4 * * 1'",
    '  workflow_dispatch:',
    '    inputs:',
    '      base:',
    "        description: 'The release to compare with (a tag or commit). Default: the latest release.'",
    '        type: string',
    "        default: ''",
    'permissions:',
    '  contents: read',
    '  issues: write',
    'concurrency:',
    '  group: pairrun-trend',
    'jobs:',
    '  trend:',
    '    if: github.ref_name == github.event.repository.default_branch',
    `    uses: abhinav077/pairrun/.github/workflows/trend.yml@${PAIRRUN_REF}`,
    '    with:',
    '      base: ${{ inputs.base }}',
    ...config,
    '    secrets: inherit',
    '',
  ].join('\n');
}

export const DB_COMPOSE_PATH = 'docker-compose.pairrun-db.yml';

/** A database service for an app that has none in Compose: pairrun runs one copy per side. */
export function databaseCompose(kind: InitDatabase['kind']): string {
  return `# ${DATABASE_NAMES[kind]} for pairrun, written by \`pairrun init\`: pairrun starts one copy for
# each side, sets app.database.url_env to its address, and resets it between runs.
# Run it yourself with: docker compose -f ${DB_COMPOSE_PATH} up -d
services:
  db:
${DATABASE_SERVICES[kind]}`;
}

/**
 * MySQL's and MariaDB's: only root, so an app can make a second database (Rails does), and a check
 * over the network, since the first start answers on its socket while it isn't ready yet.
 */
const DATABASE_SERVICES: Readonly<Record<InitDatabase['kind'], string>> = {
  postgres: `    image: postgres:17-alpine
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: app
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U app -d app']
      interval: 2s
      timeout: 5s
      retries: 30
`,
  mysql: mysqlService('mysql:8.4', 'mysqladmin'),
  mariadb: mysqlService('mariadb:11.4', 'mariadb-admin'),
};

function mysqlService(image: string, admin: string): string {
  return `    image: ${image}
    environment:
      MYSQL_ROOT_PASSWORD: app
      MYSQL_DATABASE: app
    healthcheck:
      test: ['CMD', '${admin}', 'ping', '-h', '127.0.0.1', '-uroot', '-papp']
      interval: 2s
      timeout: 5s
      retries: 60
`;
}

export const STARTER_FLOW_PATH = 'perf/home.spec.ts';

/** One flow to start from: open the home page. A plain Playwright test (B1). */
export function starterFlow(): string {
  return `// A pairrun flow: a plain Playwright test. Each test.step is measured on its own.
// Record more steps with \`npx playwright codegen http://localhost:3000\` and paste them in.
// It also runs with \`npx playwright test\` if @playwright/test is installed.
import { expect, test } from '@playwright/test';

test('home', async ({ page }) => {
  await test.step('open home', async () => {
    await page.goto('/');
    // Wait for something the page shows once it's ready, like its main heading:
    // await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('body')).toBeVisible();
  });
});
`;
}
