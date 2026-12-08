/**
 * Tests for app-side.ts: how one side starts and is cleaned up, and which of its failures
 * count as the side's own (AppStageError) rather than pairrun's. Most use real Docker Compose
 * with the local alpine and node:24-alpine images, so nothing is downloaded; they're skipped
 * when Docker isn't there. Every project a test makes is taken down afterwards, even when it
 * fails.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { AppConfig } from '@pairrun/config';
import { afterAll, describe, expect, it } from 'vitest';

import { AppSide, AppStageError } from './app-side.js';
import { Cleanup } from './cleanup.js';
import { ComposeProject, composeVersion } from './compose.js';
import type { Side } from './run-loop.js';

const execFileAsync = promisify(execFile);

/** True when Docker Compose is installed and the Docker daemon answers. */
async function dockerReady(): Promise<boolean> {
  if ((await composeVersion()) === undefined) return false;
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

const composeInstalled = (await composeVersion()) !== undefined;
const dockerAvailable = composeInstalled && (await dockerReady());

const suffix = randomBytes(4).toString('hex');
let counter = 0;
const folders: string[] = [];
const projects: string[] = [];

/** One side in fresh folders: the app's folder holds `files`; returns the side and its log. */
function makeSide(
  app: AppConfig,
  files: Readonly<Record<string, string>>,
  options: { readonly side?: Side; readonly env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): { side: AppSide; cleanup: Cleanup; log: string[]; appDir: string; workDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'pairrun-app-side-'));
  folders.push(root);
  const appDir = join(root, 'app');
  const workDir = join(root, 'work');
  mkdirSync(appDir);
  mkdirSync(workDir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(appDir, name), content);
  const log: string[] = [];
  const cleanup = new Cleanup((line) => log.push(line));
  counter += 1;
  const project = `pairrun-test-${suffix}-${String(counter)}`;
  projects.push(project);
  const side = new AppSide({
    side: options.side ?? 'pr',
    app,
    appDir,
    project,
    workDir,
    env: options.env ?? process.env,
    cleanup,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { side, cleanup, log, appDir, workDir };
}

function composeApp(extra: Partial<Extract<AppConfig, { mode: 'compose' }>> = {}): AppConfig {
  return {
    mode: 'compose',
    compose: 'docker-compose.yml',
    service: 'web',
    port: 8080,
    ready: '/',
    secrets: [],
    ...extra,
  };
}

function commandsApp(extra: Partial<Extract<AppConfig, { mode: 'commands' }>> = {}): AppConfig {
  return { mode: 'commands', start: 'true', ready: '/', secrets: [], ...extra };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected it to fail');
    },
    (error: unknown) => error,
  );
}

async function imageExists(image: string): Promise<boolean> {
  try {
    await execFileAsync('docker', ['image', 'inspect', image]);
    return true;
  } catch {
    return false;
  }
}

/** A container that stops at once on SIGTERM (alpine's sleep as PID 1 would ignore it). */
const SLEEPER = `['sh', '-c', 'trap "exit 0" TERM; sleep 300 & wait']`;

// Each test runs its own cleanup; this only matters when one failed half-way.
afterAll(async () => {
  if (dockerAvailable) {
    for (const project of projects) {
      await new ComposeProject(project, join(tmpdir(), `${project}.json`), {
        cwd: tmpdir(),
        env: process.env,
      }).down();
    }
  }
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe('AppSide without Docker', () => {
  it("says plainly when base doesn't have the Compose file (the first PR adds it)", async () => {
    const { side } = makeSide(
      commandsApp({ services: 'docker-compose.db.yml' }),
      {},
      {
        side: 'base',
      },
    );
    const error = await rejection(side.prepare());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'base', stage: 'start' });
    expect(String(error)).toMatch(/docker-compose\.db\.yml isn't in the base commit/);
    expect(String(error)).toMatch(/merge docker-compose\.db\.yml first/);
  });

  it('stops waiting for the app at once on Ctrl-C (the signal)', async () => {
    const controller = new AbortController();
    const { side, cleanup } = makeSide(
      commandsApp({ start: 'sleep 30' }),
      {},
      {
        signal: controller.signal,
      },
    );
    await side.prepare();
    setTimeout(() => {
      controller.abort();
    }, 300);
    const started = performance.now();
    const error = await rejection(side.start());
    expect(String(error)).toMatch(/pairrun was stopped while it waited/);
    expect(performance.now() - started).toBeLessThan(3_000);
    await cleanup.runAll();
  });

  it.skipIf(!composeInstalled)(
    "warns when the containers can't be removed, and keeps the Compose file for the next run",
    { timeout: 60_000 },
    async () => {
      // Reading the Compose file needs no daemon; taking the project down does.
      const env = { ...process.env, DOCKER_HOST: 'unix:///nonexistent/docker.sock' };
      const { side, cleanup, log, workDir } = makeSide(
        composeApp(),
        { 'docker-compose.yml': `services:\n  web:\n    image: alpine\n` },
        { side: 'base', env },
      );
      await side.prepare();
      expect(existsSync(join(workDir, 'base.compose.json'))).toBe(true);
      await cleanup.runAll();
      expect(log.join('\n')).toMatch(
        /pairrun: couldn't remove the base containers: Docker Compose couldn't take down pairrun-test-/,
      );
      expect(existsSync(join(workDir, 'base.compose.json'))).toBe(true);
    },
  );
});

describe.skipIf(!dockerAvailable)('AppSide with Docker Compose', { timeout: 120_000 }, () => {
  it('removes the built images and the Compose file when the comparison ends before start()', async () => {
    const { side, cleanup, log, workDir } = makeSide(composeApp(), {
      'docker-compose.yml': `services:\n  web:\n    build: .\n    command: ${SLEEPER}\n`,
      Dockerfile: 'FROM node:24-alpine\nRUN echo built > /built.txt\n',
    });
    await side.prepare();
    await side.build();
    const image = `${projects.at(-1) ?? ''}-web`;
    expect(await imageExists(image)).toBe(true);
    // The other side's build failed, say: start() never runs.
    await cleanup.runAll();
    expect(log).toEqual([]);
    expect(await imageExists(image)).toBe(false);
    // The rewritten file holds the resolved environment (passwords): it mustn't stay.
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("makes a database pairrun can't use the side's failure, and still cleans up", async () => {
    const services = `services:
  db:
    image: alpine
    command: ${SLEEPER}
    environment:
      POSTGRES_PASSWORD_FILE: /etc/hostname
`;
    const { side, cleanup, log, workDir } = makeSide(
      commandsApp({
        services: 'docker-compose.db.yml',
        database: { service: 'db', urlEnv: 'DATABASE_URL' },
      }),
      { 'docker-compose.db.yml': services },
    );
    const error = await rejection(side.prepare());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'pr', stage: 'start' });
    expect(String(error)).toMatch(/couldn't use the "db" database: .*POSTGRES_PASSWORD_FILE/);
    await cleanup.runAll();
    expect(log).toEqual([]);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("stops waiting soon when the app's container stops, instead of after 120 s", async () => {
    const { side, cleanup, log } = makeSide(composeApp(), {
      'docker-compose.yml': `services:
  web:
    image: alpine
    command: ['sh', '-c', 'echo starting up; sleep 2; echo crashed; exit 1']
`,
    });
    await side.prepare();
    await side.build();
    const started = performance.now();
    const error = await rejection(side.start());
    expect(error).toBeInstanceOf(AppStageError);
    expect(error).toMatchObject({ side: 'pr', stage: 'start' });
    expect(String(error)).toMatch(/exited before it was ready/);
    expect((error as AppStageError).tail.join('\n')).toMatch(/crashed/);
    expect(performance.now() - started).toBeLessThan(30_000);
    await cleanup.runAll();
    expect(log).toEqual([]);
  });
});
