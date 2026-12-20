/**
 * `pairrun init` (spec A1): looks at the app, asks only what it can't work
 * out, and writes pairrun.yml, the two workflow stubs and a starter flow.
 * It never overwrites a file without asking.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { badgeJson } from './calibration-pr.js';
import { ConfigError, EXIT } from './compare-command.js';
import { detectProject, isDevServer, readLhci, type Detection } from './init/detect.js';
import {
  BADGE_PATH,
  CALIBRATE_STUB_PATH,
  calibrateStub,
  TREND_STUB_PATH,
  trendStub,
  WARM_STUB_PATH,
  warmStub,
  COMMAND_STUB_PATH,
  commandStub,
  DB_COMPOSE_PATH,
  databaseCompose,
  MEASURE_STUB_PATH,
  measureStub,
  renderConfig,
  REPORT_STUB_PATH,
  reportStub,
  STARTER_FLOW_PATH,
  starterFlow,
  type InitAnswers,
  type InitApp,
  type InitFlow,
  type Schedule,
} from './init/templates.js';

export const INIT_USAGE = `Usage: pairrun init [options]

Writes pairrun.yml (in this folder), the two workflow files that run pairrun
on pull requests, and a starter flow in perf/. It reads package.json, Compose
files, playwright.config.* and lighthouserc.* first, and asks only what it
can't work out. It never overwrites a file without asking.

Options:
  --from-lhci [file]  take the URLs and start command from a Lighthouse CI
                      config (default: the lighthouserc.* found here)
  --schedule <when>   every-push (a full run on each push), quick-then-full
                      (counts only on each push, a full run when a PR is
                      marked ready for review) or label (only PRs labelled
                      pairrun). Default: every-push on public repositories,
                      quick-then-full on private ones
  -y, --yes           don't ask: take what was detected and the defaults,
                      and leave existing files alone
  --force             overwrite existing files without asking
  -h, --help          show this help`;

const SCHEDULES: readonly Schedule[] = ['every-push', 'quick-then-full', 'label'];

export interface InitArgs {
  readonly yes: boolean;
  readonly force: boolean;
  /** `--from-lhci`: true for the file found here, or a path. */
  readonly fromLhci?: true | string;
  readonly schedule?: Schedule;
}

export function parseInitArgs(argv: readonly string[]): InitArgs | 'help' {
  const { values: v, positionals } = parseArgs({
    args: [...argv],
    options: {
      yes: { type: 'boolean', short: 'y' },
      force: { type: 'boolean' },
      'from-lhci': { type: 'boolean' },
      schedule: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (v.help === true) return 'help';
  if (positionals.length > 0 && v['from-lhci'] !== true) {
    throw new ConfigError(`Unexpected argument "${positionals[0] ?? ''}"`);
  }
  if (positionals.length > 1) throw new ConfigError('--from-lhci takes one file');
  const schedule = v.schedule;
  if (schedule !== undefined && !SCHEDULES.includes(schedule as Schedule)) {
    throw new ConfigError(`--schedule must be ${SCHEDULES.join(', ')}, not "${schedule}"`);
  }
  return {
    yes: v.yes === true,
    force: v.force === true,
    ...(v['from-lhci'] === true ? { fromLhci: positionals[0] ?? true } : {}),
    ...(schedule === undefined ? {} : { schedule: schedule as Schedule }),
  };
}

export interface InitIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The folder pairrun.yml goes in. Default: the current folder. */
  readonly cwd?: string;
  /**
   * Asks a question and returns the answer ('' for just Enter). Missing when
   * nobody can answer (not a terminal): every question then takes its default.
   */
  readonly ask?: (question: string) => Promise<string>;
  /** Whether the GitHub repository is private; undefined if unknown. Default: asks `gh`. */
  readonly isPrivateRepo?: () => boolean | undefined;
  /** Runs `pairrun doctor` when the user says yes at the end. */
  readonly runDoctor?: () => Promise<number>;
}

export async function runInit(args: InitArgs, io: InitIo): Promise<number> {
  const cwd = resolve(io.cwd ?? process.cwd());
  const root = gitRoot(cwd);
  if (root === undefined) {
    io.stderr(
      "pairrun: this folder isn't in a git repository. Run init inside the repository the workflows go in.\n",
    );
    return EXIT.config;
  }
  const interactive = io.ask !== undefined && !args.yes;
  const prompt = new Prompt(interactive ? io.ask : undefined);
  const detection = detectProject(cwd);
  const said: string[] = [];

  const lhci = await chooseLhci(args, cwd, detection, prompt, io);
  const app = await chooseApp(detection, lhci?.startServerCommand, prompt, said);
  const flows = await chooseFlows(detection, lhci?.paths ?? [], prompt);
  const schedule = args.schedule ?? (await chooseSchedule(io, prompt));
  const configPath = relative(root, join(cwd, 'pairrun.yml')).split('\\').join('/');

  const answers: InitAnswers = {
    app,
    ready: detection.health ?? '/',
    flows,
    schedule,
    configPath,
    comments: said.length > 0 ? ['', ...said.map((line) => `init: ${line}`), ''] : [],
    ...(detection.playwright?.testIdAttribute === undefined
      ? {}
      : { testIdAttribute: detection.playwright.testIdAttribute }),
  };

  const files: [string, string][] = [
    [join(cwd, 'pairrun.yml'), renderConfig(answers)],
    [join(root, MEASURE_STUB_PATH), measureStub(schedule, configPath)],
    [join(root, REPORT_STUB_PATH), reportStub()],
    [join(root, CALIBRATE_STUB_PATH), calibrateStub(configPath, flows)],
    [join(root, WARM_STUB_PATH), warmStub(configPath)],
    [join(root, COMMAND_STUB_PATH), commandStub(configPath)],
    [join(root, TREND_STUB_PATH), trendStub(configPath)],
    [join(root, BADGE_PATH), badgeJson({})],
  ];
  if (app.mode === 'commands' && app.services === DB_COMPOSE_PATH) {
    files.push([join(cwd, DB_COMPOSE_PATH), databaseCompose()]);
  }
  if (flows.some((flow) => 'file' in flow && flow.file === STARTER_FLOW_PATH)) {
    files.push([join(cwd, STARTER_FLOW_PATH), starterFlow()]);
  }

  io.stdout(`\n${describeDetection(detection, app)}\n`);
  const written: string[] = [];
  for (const [path, text] of files) {
    const shown = relative(cwd, path) || path;
    if (existsSync(path) && !args.force) {
      const overwrite = await prompt.yesNo(`${shown} already exists. Overwrite it?`, false);
      if (!overwrite) {
        io.stdout(`  kept     ${shown} (unchanged)\n`);
        continue;
      }
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    written.push(shown);
    io.stdout(`  wrote    ${shown}\n`);
  }
  for (const note of detection.notes) io.stdout(`\nNote: ${note}.\n`);
  if (lhci?.problem !== undefined) io.stdout(`\nNote: ${lhci.problem}.\n`);
  io.stdout(nextSteps(app, schedule, written.length > 0, detection.health, detection.envExample));
  if (written.some((path) => path.endsWith('pairrun-badge.json'))) {
    io.stdout(badgeLine(root));
  }

  if (interactive && io.runDoctor !== undefined) {
    const doctor = await prompt.yesNo(
      'Run pairrun doctor now? It builds and starts the app once and runs each flow once',
      true,
    );
    if (doctor) return io.runDoctor();
  }
  return EXIT.pass;
}

// ---------------------------------------------------------------------------
// The questions
// ---------------------------------------------------------------------------

class Prompt {
  constructor(readonly ask: ((question: string) => Promise<string>) | undefined) {}

  async text(question: string, fallback?: string): Promise<string | undefined> {
    if (this.ask === undefined) return fallback;
    const suffix = fallback === undefined ? '' : ` [${fallback}]`;
    const answer = (await this.ask(`${question}${suffix}: `)).trim();
    return answer === '' ? fallback : answer;
  }

  async yesNo(question: string, fallback: boolean): Promise<boolean> {
    if (this.ask === undefined) return fallback;
    const answer = (await this.ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `))
      .trim()
      .toLowerCase();
    if (answer === '') return fallback;
    return answer.startsWith('y');
  }

  async choice<T extends string>(question: string, options: readonly T[], fallback: T): Promise<T> {
    if (this.ask === undefined) return fallback;
    for (;;) {
      const answer = await this.text(question, fallback);
      const picked = options.find((option) => option === answer);
      if (picked !== undefined) return picked;
      const byNumber = options[Number(answer) - 1];
      if (byNumber !== undefined) return byNumber;
    }
  }
}

async function chooseLhci(
  args: InitArgs,
  cwd: string,
  detection: Detection,
  prompt: Prompt,
  io: InitIo,
): Promise<Detection['lhci']> {
  if (typeof args.fromLhci === 'string') {
    const path = resolve(cwd, args.fromLhci);
    if (!existsSync(path)) throw new ConfigError(`--from-lhci: ${args.fromLhci} doesn't exist`);
    return readLhci(path, args.fromLhci);
  }
  const found = detection.lhci;
  if (args.fromLhci === true) {
    if (found === undefined) throw new ConfigError('--from-lhci: no lighthouserc.* file here');
    return found;
  }
  if (found === undefined || found.paths.length === 0) return undefined;
  const use = await prompt.yesNo(
    `Found ${found.file} with ${String(found.paths.length)} URL(s). Use them as flows?`,
    true,
  );
  if (!use) io.stdout(`Leaving ${found.file} out.\n`);
  return use ? found : undefined;
}

async function chooseApp(
  detection: Detection,
  lhciStart: string | undefined,
  prompt: Prompt,
  said: string[],
): Promise<InitApp> {
  const dbOnly = detection.compose.find(
    (file) =>
      file.postgres.length > 0 && file.appServices.length === 0 && file.prebuilt.length === 0,
  );
  const whole = detection.compose.find(
    (file) => file.appServices.length > 0 && file.postgres.length > 0,
  );
  const composeApp = whole ?? detection.compose.find((file) => file.appServices.length > 0);
  let start = detection.start;
  if (start === undefined && lhciStart !== undefined) {
    start = lhciStart;
    said.push(`app.start from Lighthouse CI's startServerCommand`);
    if (isDevServer(start)) {
      said.push('that command looks like a dev server: change it to the production server');
    }
  }

  // The app and its database are both in one Compose file, with no
  // database-only file for plain commands: Compose runs everything.
  const preferCompose =
    composeApp !== undefined &&
    (start === undefined || (dbOnly === undefined && whole !== undefined));
  if (composeApp !== undefined && preferCompose) {
    const service = composeApp.appServices[0];
    const useCompose =
      start === undefined ||
      (await prompt.yesNo(
        `${composeApp.file} runs the app (service ${service?.name ?? ''}) and its database. Run it with Docker Compose?`,
        true,
      ));
    if (useCompose && service !== undefined) {
      const port =
        service.port ??
        Number(
          await prompt.text(
            `Which port does the ${service.name} service listen on inside its container?`,
            '3000',
          ),
        );
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new ConfigError(`The port must be a whole number from 1 to 65535`);
      }
      return {
        mode: 'compose',
        compose: composeApp.file,
        service: service.name,
        port,
        ...(composeApp.postgres[0] === undefined
          ? {}
          : { database: { service: composeApp.postgres[0], urlEnv: urlEnv(detection) } }),
        ...seedOf(detection),
      };
    }
  }

  start ??= await prompt.text(
    'How do you start the built app? The command must make it listen on the port in $PORT',
  );
  if (start === undefined || start === '') {
    throw new ConfigError(
      "pairrun couldn't work out how to start the app. Run init without --yes to answer, or write app.start in pairrun.yml",
    );
  }
  // The app uses Postgres but no Compose file runs one: init writes one (A1).
  const dbFile =
    dbOnly?.file ??
    (detection.postgres !== undefined && whole === undefined ? DB_COMPOSE_PATH : undefined);
  const dbService = dbOnly?.postgres[0] ?? (dbFile === DB_COMPOSE_PATH ? 'db' : undefined);
  if (dbFile === DB_COMPOSE_PATH) {
    said.push(
      `the app uses Postgres (${urlEnv(detection)}), so init wrote ${DB_COMPOSE_PATH} for it`,
    );
  }
  return {
    mode: 'commands',
    ...(detection.build === undefined ? {} : { build: detection.build }),
    start,
    ...(dbFile === undefined ? {} : { services: dbFile }),
    ...(dbService === undefined
      ? {}
      : { database: { service: dbService, urlEnv: urlEnv(detection) } }),
    ...seedOf(detection),
  };
}

function urlEnv(detection: Detection): string {
  return detection.postgres?.urlEnv ?? 'DATABASE_URL';
}

/** The seed, after the migrations that create the tables (unless the seed already migrates). */
function seedOf(detection: Detection): { seed?: string } {
  const { migrate, seed } = detection;
  if (migrate === undefined || seed?.includes('migrat') === true) {
    return seed === undefined ? {} : { seed };
  }
  return { seed: seed === undefined ? migrate : `${migrate} && ${seed}` };
}

async function chooseFlows(
  detection: Detection,
  lhciPaths: readonly string[],
  prompt: Prompt,
): Promise<InitFlow[]> {
  if (lhciPaths.length > 0) return lhciPaths.map((url) => ({ url }));
  const tests = detection.playwright?.tests ?? [];
  if (tests.length > 0) {
    const use = await prompt.yesNo(
      `Found ${String(tests.length)} Playwright test file(s) (${detection.playwright?.config ?? ''}). ` +
        'Use them as flows? Say no if they test features rather than walk through the app',
      false,
    );
    if (use) return tests.map((file) => ({ file }));
  }
  return [{ file: STARTER_FLOW_PATH }];
}

async function chooseSchedule(io: InitIo, prompt: Prompt): Promise<Schedule> {
  const isPrivate = (io.isPrivateRepo ?? privateRepoFromGh)();
  const fallback: Schedule = isPrivate === true ? 'quick-then-full' : 'every-push';
  return prompt.choice(
    'When should pairrun run?\n' +
      '  1. every-push       a full run on every push to a PR (about 10-15 minutes)\n' +
      '  2. quick-then-full  counts only on each push, a full run when a PR is marked ready for review\n' +
      '  3. label            only PRs with the label "pairrun"\n' +
      (isPrivate === true
        ? '(Private repositories pay for Actions minutes beyond the free ones.)\n'
        : '') +
      'Choose',
    SCHEDULES,
    fallback,
  );
}

function privateRepoFromGh(): boolean | undefined {
  try {
    const out = execFileSync('gh', ['repo', 'view', '--json', 'isPrivate', '--jq', '.isPrivate'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    });
    return out.trim() === 'true' ? true : out.trim() === 'false' ? false : undefined;
  } catch {
    return undefined;
  }
}

/** G17: the README line for the badge, with this repository's GitHub name when git knows it. */
export function badgeLine(root: string): string {
  const git = (...args: string[]): string | undefined => {
    try {
      return execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return undefined;
    }
  };
  const remote = git('config', '--get', 'remote.origin.url') ?? '';
  const name =
    /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remote)?.[1] ?? '<owner>/<repo>';
  const branch =
    git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')?.replace(/^origin\//, '') ?? 'main';
  const url = `https://raw.githubusercontent.com/${name}/${branch}/${BADGE_PATH}`;
  return [
    'The calibration workflow measures how noisy your app is (20 comparisons of the',
    'default branch with itself) and opens a PR that writes it into pairrun.yml; the',
    'PR says when blocking: on is safe. For a badge in your README (public repositories):',
    '',
    `  ![pairrun](https://img.shields.io/endpoint?url=${encodeURIComponent(url)})`,
    '',
  ].join('\n');
}

function gitRoot(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// What to print
// ---------------------------------------------------------------------------

function describeDetection(detection: Detection, app: InitApp): string {
  const lines = ['pairrun init'];
  if (detection.framework !== undefined) lines.push(`  app      ${detection.framework}`);
  if (app.mode === 'commands') {
    if (app.build !== undefined) lines.push(`  build    ${app.build}`);
    lines.push(
      `  start    ${app.start}${detection.startFrom === undefined ? '' : `  (from ${detection.startFrom})`}`,
    );
    if (app.services !== undefined) lines.push(`  services ${app.services}`);
  } else {
    lines.push(`  compose  ${app.compose}, service ${app.service}, port ${String(app.port)}`);
  }
  if (app.database !== undefined) {
    lines.push(`  database ${app.database.service} (Postgres), address in ${app.database.urlEnv}`);
  }
  if (app.seed !== undefined) lines.push(`  seed     ${app.seed}`);
  if (detection.health !== undefined) lines.push(`  ready    ${detection.health}`);
  return `${lines.join('\n')}\n`;
}

function nextSteps(
  app: InitApp,
  schedule: Schedule,
  wroteSomething: boolean,
  health: string | undefined,
  envExample: readonly string[],
): string {
  const lines = [''];
  const variables = envExample.filter((name) => !['PORT', 'NODE_ENV', 'HOST'].includes(name));
  if (variables.length > 0) {
    lines.push(
      `The app's example environment lists ${variables.join(', ')}. pairrun's copies of the app only get the variables you give them: add the ones it needs to build and start as Actions secrets (test values), list them under app.secrets in pairrun.yml, and export them before running doctor here.`,
      '',
    );
  }
  if (app.database !== undefined && health === undefined) {
    lines.push(
      "app.ready is /. pairrun seeds the database only after the app answers there, so if / reads the database it can't answer yet: add a health route that answers 200 without the database (like /healthz) and set app.ready to it.",
      '',
    );
  }
  if (app.database !== undefined && app.seed === undefined) {
    lines.push(
      'Your app has a database but no seed command was found: add app.seed to pairrun.yml so both sides start with the same data.',
      '',
    );
  }
  if (!wroteSomething) return `${lines.join('\n')}Nothing written.\n`;
  const timing =
    schedule === 'quick-then-full'
      ? 'Each push gets a quick run (counts only): about 3-5 minutes plus building your app twice.'
      : "A full run takes about 10-15 minutes plus building your app twice (base's build is cached after the first run).";
  lines.push(
    'Next:',
    '  1. Check pairrun.yml (your editor can autocomplete it), and run `npx pairrun doctor` to try it here.',
    '  2. Commit the new files and open a pull request.',
    '     That first PR runs in quick mode and comments on itself; later PRs get the full report.',
    '',
    timing,
    '',
  );
  return lines.join('\n');
}
