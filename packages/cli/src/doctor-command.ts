/**
 * `pairrun doctor` (spec A6): checks a pairrun setup and says how to fix each
 * problem, with a stable code (doctor/codes.ts). First the quick checks (the
 * config, the files it names, Docker, the dev-server trap), then a trial run:
 * the working tree as it is, compared with itself in quick mode, one run per
 * side. That builds, starts and seeds the app the way a real run does, runs
 * every flow once, and shows whether two copies of the same code agree.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { ConfigFileError, parseConfig, type PairrunConfig } from '@pairrun/config';
import {
  AppStageError,
  compareRefs,
  inspectFlowFile,
  shortWhere,
  type CompareRefsResult,
  type FlowFile,
  type Stage,
} from '@pairrun/runner';

import { analyzeRuns, ConfigError, EXIT, hideCredentials } from './compare-command.js';
import { codeUrl, CODES, type CodeName } from './doctor/codes.js';
import { composeServices, isDevServer } from './init/detect.js';
import { MEASURE_STUB_PATH, REPORT_STUB_PATH } from './init/templates.js';

export const DOCTOR_USAGE = `Usage: pairrun doctor [options]

Checks pairrun.yml and the files it names, then tries a run: the working tree
as it is (uncommitted changes included) against itself, one quick run per
side. That builds and starts your app twice, like a real run, and runs each
flow once. Each problem gets a code and a fix; guide/errors.md explains them.

Options:
  --config <file>   pairrun.yml's path (default: pairrun.yml)
  --no-run          only the quick checks: don't build or start anything
  --out <dir>       keep the trial run's files (screenshots, logs, results) in
                    <dir>, a new or empty folder. Without it, they're kept in a
                    temporary folder only when the trial run finds a problem
  -h, --help        show this help`;

export interface DoctorArgs {
  readonly configFile: string;
  readonly run: boolean;
  /** `--out`: where the trial run's files go, and stay (A6b). */
  readonly out?: string;
}

export function parseDoctorArgs(argv: readonly string[]): DoctorArgs | 'help' {
  const { values: v } = parseArgs({
    args: [...argv],
    options: {
      config: { type: 'string' },
      'no-run': { type: 'boolean' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
  });
  if (v.help === true) return 'help';
  return {
    configFile: v.config ?? 'pairrun.yml',
    run: v['no-run'] !== true,
    ...(v.out === undefined ? {} : { out: v.out }),
  };
}

export interface DoctorIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd?: string;
  /** Whether Docker answers. Default: runs `docker version`. */
  readonly dockerRunning?: () => boolean;
  /** Loads a flow file to check it (A6c). Default: the runner's own loader. */
  readonly inspectFlow?: (file: string) => Promise<FlowFile>;
}

export interface Problem {
  readonly code: CodeName;
  /** What exactly is wrong, in this repository. */
  readonly detail: string;
  /** What to do about it here, when that isn't the code's usual fix. */
  readonly fix?: string;
}

/** Runs the checks and prints them. Exit 0 when nothing is an error, 4 otherwise. */
export async function runDoctor(
  args: DoctorArgs,
  io: DoctorIo,
  signal?: AbortSignal,
): Promise<number> {
  const cwd = resolve(io.cwd ?? process.cwd());
  const out = args.out === undefined ? undefined : resolve(cwd, args.out);
  if (out !== undefined && existsSync(out) && readdirSync(out).length > 0) {
    throw new ConfigError(
      `--out ${args.out ?? out} isn't empty: give a new or empty folder, so doctor's files can't mix with others`,
    );
  }
  io.stdout('pairrun doctor\n\n');
  const problems = staticChecks(cwd, args.configFile, io);
  if (!problems.some((problem) => CODES[problem.code].severity === 'error')) {
    problems.push(...(await flowChecks(cwd, args.configFile, io)));
  }
  report(io, problems);
  const fatal = problems.some((problem) => CODES[problem.code].severity === 'error');
  if (fatal || !args.run) return finish(io, problems, args.run && fatal);

  io.stdout(
    '\nTrying a run: building and starting the app twice (the working tree against itself)\n' +
      'and running each flow once. This takes about as long as two builds.\n\n',
  );
  const live = await trialRun(cwd, args.configFile, io, signal, out);
  io.stdout('\n');
  report(io, live.problems);
  for (const line of live.passed) io.stdout(`✓ ${line}\n`);
  if (live.kept !== undefined) {
    io.stdout(`\nFiles from the trial run (screenshots, logs, results): ${live.kept}\n`);
  }
  return finish(io, [...problems, ...live.problems], false);
}

function finish(io: DoctorIo, problems: readonly Problem[], skippedRun: boolean): number {
  const errors = problems.filter((p) => CODES[p.code].severity === 'error').length;
  const warnings = problems.filter((p) => CODES[p.code].severity === 'warning').length;
  if (skippedRun) io.stdout('\nFix the errors above first; the trial run was skipped.\n');
  const count = (n: number, word: string): string => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
  io.stdout(
    errors + warnings === 0
      ? '\nAll good.\n'
      : `\n${count(errors, 'error')}, ${count(warnings, 'warning')}.\n`,
  );
  return errors > 0 ? EXIT.config : EXIT.pass;
}

function report(io: DoctorIo, problems: readonly Problem[]): void {
  const marks = { error: '✗', warning: '⚠', info: 'ℹ' } as const;
  for (const { code, detail, fix } of problems) {
    const info = CODES[code];
    io.stdout(
      `${marks[info.severity]} ${code} ${info.title}\n` +
        `  ${detail}\n` +
        `  Fix: ${fix ?? info.fix}\n` +
        `  ${codeUrl(code)}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// Quick checks: nothing is built or started
// ---------------------------------------------------------------------------

export function staticChecks(cwd: string, configFile: string, io: DoctorIo): Problem[] {
  const root = gitRoot(cwd);
  if (root === undefined) {
    return [{ code: 'PR002', detail: `${cwd} isn't inside a git repository.` }];
  }
  const configPath = resolve(cwd, configFile);
  let config: PairrunConfig;
  try {
    config = parseConfig(readFileSync(configPath, 'utf8'), configFile);
  } catch (error) {
    const detail =
      error instanceof ConfigFileError
        ? error.message.split('\n').join('\n  ')
        : `${configFile} doesn't exist here.`;
    return [{ code: 'PR001', detail }];
  }
  const problems: Problem[] = [];
  io.stdout(`✓ ${configFile} is valid\n`);
  const appDir = dirname(configPath);
  const app = config.app;

  if (app.mode === 'commands') {
    const command = expandScript(app.start, appDir);
    if (isDevServer(command)) {
      problems.push({
        code: 'PR010',
        detail: `app.start is "${app.start}"${command === app.start ? '' : ` (${command})`}.`,
      });
    }
  }
  for (const flow of config.flows) {
    if (flow.kind === 'file' && !existsSync(join(appDir, flow.file))) {
      problems.push({ code: 'PR011', detail: `flows lists ${flow.file}, which doesn't exist.` });
    }
  }
  if (config.auth !== undefined && !existsSync(join(appDir, config.auth.setup))) {
    problems.push({
      code: 'PR012',
      detail: `auth.setup is ${config.auth.setup}, which doesn't exist.`,
    });
  }
  problems.push(...composeChecks(config, appDir));

  const needsDocker = app.mode === 'compose' || app.services !== undefined;
  if (needsDocker && !(io.dockerRunning ?? dockerRunning)()) {
    problems.push({ code: 'PR020', detail: '`docker version` found no running Docker server.' });
  }
  const stubs = [MEASURE_STUB_PATH, REPORT_STUB_PATH].filter(
    (path) => !existsSync(join(root, path)),
  );
  if (stubs.length > 0) problems.push({ code: 'PR021', detail: `Missing: ${stubs.join(', ')}.` });
  return problems;
}

/**
 * Loads every flow file and auth.setup (A6c): each Playwright feature pairrun
 * refuses is PR042 with its line, each ignored part PR043, a file that won't
 * load PR044. Runs nothing in a browser.
 */
export async function flowChecks(
  cwd: string,
  configFile: string,
  io: DoctorIo,
): Promise<Problem[]> {
  const configPath = resolve(cwd, configFile);
  let config: PairrunConfig;
  try {
    config = parseConfig(readFileSync(configPath, 'utf8'), configFile);
  } catch {
    return []; // staticChecks has said so.
  }
  const appDir = dirname(configPath);
  const files = [
    ...config.flows.flatMap((flow) => (flow.kind === 'file' ? [flow.file] : [])),
    ...(config.auth === undefined ? [] : [config.auth.setup]),
  ];
  const inspect = io.inspectFlow ?? inspectFlowFile;
  const problems: Problem[] = [];
  for (const file of files) {
    const path = join(appDir, file);
    if (!existsSync(path)) continue; // PR011/PR012 already.
    const at = (where: string | undefined): string =>
      where === undefined ? `${file}: ` : `${shortWhere(where, cwd)}: `;
    try {
      const found = await inspect(path);
      for (const issue of found.problems) {
        problems.push({ code: 'PR042', detail: `${at(issue.where)}${issue.message}` });
      }
      for (const note of found.notes) {
        problems.push({ code: 'PR043', detail: `${at(note.where)}${note.message}` });
      }
    } catch (error) {
      problems.push({
        code: 'PR044',
        detail: `${file}: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`,
      });
    }
  }
  return problems;
}

/** The Compose files and services pairrun.yml names, and what they run. */
function composeChecks(config: PairrunConfig, appDir: string): Problem[] {
  const app = config.app;
  const file = app.mode === 'compose' ? app.compose : app.services;
  if (file === undefined) return [];
  const services = composeServices(join(appDir, file));
  if (services === undefined) {
    return [{ code: 'PR013', detail: `${file} doesn't exist or isn't a Compose file.` }];
  }
  const problems: Problem[] = [];
  const key = app.mode === 'compose' ? 'app.compose' : 'app.services';
  const named = [
    ...(app.mode === 'compose' ? [['app.service', app.service] as const] : []),
    ...(app.database === undefined
      ? []
      : [['app.database.service', app.database.service] as const]),
    ...Object.keys(app.reset ?? {}).map((name) => [`app.reset.${name}`, name] as const),
  ];
  for (const [setting, name] of named) {
    if (!services.has(name)) {
      problems.push({
        code: 'PR014',
        detail: `${setting} is ${name}, but ${file} (${key}) has ${[...services.keys()].join(', ') || 'no services'}.`,
      });
    }
  }
  const database = app.database === undefined ? undefined : services.get(app.database.service);
  const image = typeof database?.image === 'string' ? database.image : undefined;
  const major = Number(/postgres(?:ql)?:(\d+)/.exec(image ?? '')?.[1]);
  if (Number.isInteger(major) && major < 15) {
    problems.push({ code: 'PR015', detail: `The database service uses ${image ?? ''}.` });
  }
  for (const [name, service] of services) {
    // C5b: a service with a reset command is reset before every run.
    if (app.reset?.[name] !== undefined) continue;
    const text = typeof service.image === 'string' ? service.image : '';
    if (
      /\b(redis|valkey|memcached|rabbitmq|kafka|mongo|elasticsearch|opensearch|minio)\b/.test(text)
    ) {
      problems.push({ code: 'PR016', detail: `${file} runs ${name} (${text}).` });
    }
  }
  return problems;
}

/** `npm start` → the start script's text, so `next dev` behind it is seen. */
function expandScript(command: string, appDir: string): string {
  const script = /^(?:npm|yarn|pnpm|bun)(?:\s+run)?\s+([\w:.-]+)\s*$/.exec(
    command.replace(/^npx --yes \S+\s+/, 'pnpm '),
  )?.[1];
  if (script === undefined) return command;
  try {
    const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    return pkg.scripts?.[script] ?? command;
  } catch {
    return command;
  }
}

function dockerRunning(): boolean {
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'ignore',
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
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
// The trial run
// ---------------------------------------------------------------------------

const STAGE_CODES: Record<Stage, CodeName> = {
  build: 'PR030',
  start: 'PR031',
  seed: 'PR032',
  login: 'PR033',
  run: 'PR034',
};

/** The app's last log lines, so a start failure shows its own error (the PR side's are logged above already). */
function tailText(tail: readonly string[]): string {
  const lines = tail.slice(-15).map((line) => `  │ ${hideCredentials(line)}`);
  return lines.length === 0 ? '' : `\n  The app's last lines:\n${lines.join('\n')}`;
}

export interface TrialOutcome {
  readonly problems: Problem[];
  readonly passed: string[];
  /** The folder with the trial run's files, when it was kept (A6b). */
  readonly kept?: string;
}

/**
 * The trial run, in `out` (kept) or in a temporary folder, which is kept only when the run
 * found a problem: the screenshot a failing flow's message names must still be there (A6b).
 */
async function trialRun(
  cwd: string,
  configFile: string,
  io: DoctorIo,
  signal: AbortSignal | undefined,
  out: string | undefined,
): Promise<TrialOutcome> {
  if (out !== undefined) mkdirSync(out, { recursive: true });
  const outDir = out ?? mkdtempSync(join(tmpdir(), 'pairrun-doctor-'));
  const remove = (): void => {
    if (out === undefined) rmSync(outDir, { recursive: true, force: true });
  };
  const lines: string[] = [];
  // Stopped (Ctrl-C) or a config error: nothing worth keeping, unless asked for.
  const outcome = await trialRunIn(cwd, configFile, io, signal, outDir, lines).catch(
    (error: unknown) => {
      if (out !== undefined) writeTrialFiles(outDir, lines, undefined);
      remove();
      throw error;
    },
  );
  if (out === undefined && outcome.problems.length === 0) {
    remove();
    return outcome;
  }
  writeTrialFiles(outDir, lines, outcome);
  return { ...outcome, kept: outDir };
}

/** The kept folder's run log and result (A6b): what doctor printed while trying the run, and what it found. */
export const TRIAL_LOG = 'doctor-log.txt';
export const TRIAL_RESULT = 'doctor-result.json';

/**
 * Writes the trial run's log and result into its kept folder (A6b). `outcome` is missing when
 * the run stopped with an error; the result then says so. Log lines are already free of credentials.
 */
export function writeTrialFiles(
  dir: string,
  lines: readonly string[],
  outcome: Pick<TrialOutcome, 'problems' | 'passed'> | undefined,
): void {
  writeFileSync(join(dir, TRIAL_LOG), lines.map((line) => `${line}\n`).join(''));
  const result =
    outcome === undefined
      ? { finished: false, problems: [], passed: [] }
      : {
          finished: true,
          problems: outcome.problems.map((p) => ({
            code: p.code,
            severity: CODES[p.code].severity,
            detail: p.detail,
          })),
          passed: outcome.passed,
        };
  writeFileSync(join(dir, TRIAL_RESULT), `${JSON.stringify(result, null, 2)}\n`);
}

async function trialRunIn(
  cwd: string,
  configFile: string,
  io: DoctorIo,
  signal: AbortSignal | undefined,
  outDir: string,
  lines: string[],
): Promise<TrialOutcome> {
  const sha = snapshotCommit(cwd);
  let result: CompareRefsResult;
  try {
    result = await compareRefs({
      cwd,
      base: sha,
      pr: sha,
      configFile,
      mode: 'quick',
      pairs: 1,
      defaultPairs: 1,
      memory: false,
      // The trial run checks every flow.
      allFlows: true,
      outDir,
      log: (line) => {
        lines.push(line);
        io.stderr(`${line}\n`);
      },
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (signal?.aborted === true) throw error;
    if (error instanceof AppStageError) {
      const detail = error.message + tailText(error.tail);
      return { problems: [{ code: STAGE_CODES[error.stage], detail }], passed: [] };
    }
    if (
      error instanceof Error &&
      (error.name === 'UsageError' || error.name === 'ConfigFileError')
    ) {
      throw new ConfigError(error.message);
    }
    const message = hideCredentials(error instanceof Error ? error.message : String(error));
    return { problems: [{ code: 'PR034', detail: message }], passed: [] };
  }
  if (result.kind === 'pr-failed') {
    return { problems: [{ code: STAGE_CODES[result.stage], detail: result.message }], passed: [] };
  }
  if (result.kind !== 'compared') {
    // Can't happen: allFlows is on, both sides are one commit, and it's one machine.
    throw new Error('pairrun doctor: the trial run ran no flow');
  }

  const problems: Problem[] = [];
  const seeded = result.config.app.seed !== undefined;
  const passed = [seeded ? 'the app builds, starts and seeds' : 'the app builds and starts'];
  for (const flow of result.comparison.flows) {
    const failure = flow.firstFailure.base ?? flow.firstFailure.pr;
    if (flow.status === 'measured') {
      passed.push(`flow "${flow.name}" passes`);
    } else if (
      flow.status === 'flaky' ||
      flow.status === 'failed-in-pr' ||
      flow.status === 'new-ui'
    ) {
      problems.push({
        code: 'PR041',
        detail: `"${flow.name}" passed on one copy and failed on the other${failure === undefined ? '.' : `: ${failure.message}`}`,
      });
    } else {
      const shot = failure?.screenshot === undefined ? '' : ` (screenshot: ${failure.screenshot})`;
      problems.push({
        code: 'PR040',
        detail: `"${flow.name}" fails: ${failure?.message ?? 'no error message'}${shot}`,
      });
    }
  }
  const spans = spanProblem(result, resolve(cwd, dirname(configFile)));
  const queries = queryCount(result, spans === 'ok');
  if (typeof queries === 'string') passed.push(queries);
  else if (queries !== undefined) problems.push(queries);
  if (spans === 'ok') passed.push('server spans arrive (OpenTelemetry)');
  else if (spans !== undefined) problems.push({ code: 'PR054', detail: spans });
  if (result.config.app.mode === 'commands') {
    if (result.frontEndFiles?.length === 0) {
      problems.push({
        code: 'PR051',
        detail: 'The build left no source maps (.map files) pairrun could read.',
      });
    }
  }
  const { analysis } = analyzeRuns(result.comparison, `${sha} ${sha}`, 'quick');
  if (analysis.findings.length > 0) {
    const listed = analysis.findings
      .slice(0, 5)
      .map(
        (f) =>
          `${f.flow}${f.step === '' ? '' : ` › ${f.step}`}: ${f.type} ${f.subject} (${f.base} vs ${f.pr})`,
      );
    problems.push({ code: 'PR052', detail: listed.join('\n  ') });
  } else {
    passed.push('two copies of the same code gave the same counts');
  }
  const blocked = [...new Set(result.comparison.runs.flatMap((run) => run.blockedHosts))].sort();
  if (blocked.length > 0)
    problems.push({ code: 'PR053', detail: `Blocked: ${blocked.join(', ')}.` });
  return { problems, passed };
}

/**
 * PR050 (D3): whether the queries are counted, as a line for what passed or as a problem. With
 * `queries: false` the app's own spans count them (`init` writes that for apps with the guide's
 * tracing file), so it is only a problem when no span arrives.
 */
export function queryCount(
  result: Extract<CompareRefsResult, { kind: 'compared' }>,
  spansArrive: boolean,
): string | Problem | undefined {
  const probe = result.databaseProbe;
  if (probe === undefined) return undefined;
  if (probe.on) return 'database queries are counted';
  if (probe.spansOnly === true && !spansArrive) {
    return {
      code: 'PR050',
      detail: `${probe.reason ?? ''}, and none arrived while the flows ran.`,
      fix: "Add the tracing file from the guide for the app's framework. A Node app needs none: check that app.start keeps the NODE_OPTIONS pairrun sets.",
    };
  }
  if (probe.spansOnly !== true && result.config.app.database?.queries !== false) {
    return { code: 'PR050', detail: probe.reason ?? 'The query log could not be read.' };
  }
  if (!spansArrive) {
    return {
      code: 'PR050',
      detail:
        "app.database.queries is false, so only the app's own spans can count its queries, and none arrived while the flows ran.",
      fix: "Take queries: false out of pairrun.yml, and pairrun counts them in Postgres's log. To count them from spans, check that the app loads its OpenTelemetry setup (the guide's tracing file) when it starts with app.start.",
    };
  }
  return result.comparison.runs.some(
    (run) => Object.keys(run.metrics?.spans?.systems ?? {}).length > 0,
  )
    ? "database queries are counted, from the app's spans"
    : undefined;
}

/** Packages whose calls pairrun's Node preload turns into spans (D6c). */
const WRAPPED_DRIVERS = ['mysql2', 'mysql', 'better-sqlite3', 'sqlite3', 'pg'];

/**
 * PR054 (D6f): the receiver ran and the flows passed, but no span arrived from an app that
 * should send them: one that sets up OpenTelemetry itself, or uses a driver the preload wraps.
 * `ok` when spans arrived (a plain string, like the details); undefined when there's nothing to say.
 */
export function spanProblem(
  result: Extract<CompareRefsResult, { kind: 'compared' }>,
  appDir: string,
): string | undefined {
  const probe = result.otelProbe;
  if (probe === undefined) return undefined;
  if (!probe.on)
    return probe.reason === undefined ? undefined : `The receiver didn't start: ${probe.reason}.`;
  const runs = result.comparison.runs.filter(
    (run) => run.failure === undefined && run.metrics !== undefined,
  );
  if (runs.some((run) => (run.metrics?.spans?.count ?? 0) > 0)) return 'ok';
  if (runs.length === 0) return undefined;
  const tracing = tracingFile(appDir);
  if (tracing !== undefined) {
    return `The app has a tracing file (${tracing}), but no span reached pairrun's receiver while the flows ran. Is it loaded when the app starts? The guide for the app's framework says where.`;
  }
  let names: string[];
  try {
    const manifest = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    names = ['dependencies', 'devDependencies'].flatMap((key) => {
      const deps = manifest[key];
      return typeof deps === 'object' && deps !== null ? Object.keys(deps) : [];
    });
  } catch {
    return undefined;
  }
  const otel = names.filter((name) => name.startsWith('@opentelemetry/'));
  const drivers = names.filter((name) => WRAPPED_DRIVERS.includes(name));
  if (otel.length > 0) {
    return `The app depends on ${otel.slice(0, 3).join(', ')}, but no span reached pairrun's receiver while the flows ran.`;
  }
  if (drivers.length > 0) {
    return `The app uses ${drivers.join(', ')}, whose queries pairrun's preload turns into spans, but none arrived while the flows ran (is NODE_OPTIONS replaced by the start command?).`;
  }
  return undefined;
}

/** The guide's tracing file for Laravel, Rails, Django or Spring, wherever the app put it. */
function tracingFile(appDir: string): string | undefined {
  const { stdout } = spawnSync(
    'git',
    [
      ...['grep', '--untracked', '--files-with-matches', '--fixed-strings', 'code.stacktrace'],
      ...['--', '*.php', '*.rb', '*.py', '*.java', '*.kt'],
    ],
    { cwd: appDir, encoding: 'utf8' },
  );
  return stdout.split('\n').find((path) => path !== '');
}

/**
 * A commit of the working tree as it is, untracked files included (not ignored
 * ones), so doctor checks what's on disk, not what was last committed. It's
 * made with a throwaway index and points at no branch: the repository's index,
 * branches and files are left alone.
 */
export function snapshotCommit(cwd: string): string {
  const git = (args: string[], env?: NodeJS.ProcessEnv): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const dir = mkdtempSync(join(tmpdir(), 'pairrun-index-'));
  try {
    const index = { GIT_INDEX_FILE: join(dir, 'index') };
    const top = git(['rev-parse', '--show-toplevel']);
    git(['-C', top, 'add', '--all', '.'], index);
    const tree = git(['write-tree'], index);
    const head = gitOrUndefined(() => git(['rev-parse', '--verify', '--quiet', 'HEAD']));
    const identity = {
      GIT_AUTHOR_NAME: 'pairrun doctor',
      GIT_AUTHOR_EMAIL: 'doctor@pairrun.invalid',
      GIT_COMMITTER_NAME: 'pairrun doctor',
      GIT_COMMITTER_EMAIL: 'doctor@pairrun.invalid',
    };
    return git(
      [
        'commit-tree',
        tree,
        ...(head === undefined ? [] : ['-p', head]),
        '-m',
        'pairrun doctor: working tree',
      ],
      identity,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function gitOrUndefined(run: () => string): string | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}
