/**
 * Tests for processes.ts. The "app" is a tiny Node server written to a temporary
 * folder (no Next.js). Every process and server a test starts is stopped
 * afterwards, even when the test fails.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  CommandFailedError,
  freePort,
  LOG_TAIL_LINES,
  NotReadyError,
  runCommand,
  scrubLine,
  startProcess,
  waitForReady,
  type AppProcess,
  type CommandOptions,
} from './processes.js';

/** The tests that start processes read /proc, so they run on Linux only. */
const onLinux = process.platform === 'linux';

/**
 * The "app": prints its PID and a secret, then listens on $PORT after 300 ms.
 * Like a real server (Next.js, say), it shuts down cleanly on SIGTERM.
 */
const SERVER_SCRIPT = `
import { createServer } from 'node:http';

console.log('server pid ' + process.pid);
console.log('DATABASE_URL=postgres://shop:secret@db:5432/shop');
process.on('SIGTERM', () => {
  console.log('server got SIGTERM');
  process.exit(0);
});
setTimeout(() => {
  createServer((request, response) => response.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
}, 300);
`;

let folder: string;
const apps: AppProcess[] = [];
const servers: Server[] = [];

beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), 'pairrun-processes-'));
  writeFileSync(join(folder, 'server.mjs'), SERVER_SCRIPT);
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.stop(500)));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe('scrubLine', () => {
  const scrubbed: [string, string][] = [
    // Passwords in URLs
    ['postgres://shop:secret@db:5432/shop', 'postgres://shop:***@db:5432/shop'],
    ['DATABASE_URL=redis://:hunter2@cache:6379/0', 'DATABASE_URL=redis://:***@cache:6379/0'],
    [
      'git clone https://bot:p@ss@github.com/o/r.git',
      'git clone https://bot:***@github.com/o/r.git',
    ],
    // key=value, key: value and "key": "value"
    ['API_KEY=abc123 PORT=3000', 'API_KEY=*** PORT=3000'],
    ['session_secret: hunter2', 'session_secret: ***'],
    [
      '{"accessToken": "eyJhbGciOiJIUzI1NiJ9.e30.sig", "user": "bob"}',
      '{"accessToken": "***", "user": "bob"}',
    ],
    ['{"password":"p\\"w","user":"bob"}', '{"password":"***","user":"bob"}'],
    ["{ password: 'hunter2', user: 'bob' }", "{ password: '***', user: 'bob' }"],
    ['GET /callback?token=abc&page=2', 'GET /callback?token=***&page=2'],
    [
      'DB_PASSWD=a PWD=/srv Credentials=c x-auth-token=d my_cookie=e',
      'DB_PASSWD=*** PWD=*** Credentials=*** x-auth-token=*** my_cookie=***',
    ],
    // Values with commas, brackets, quotes or semicolons in them are hidden whole
    ['password=abc,def PORT=3000', 'password=*** PORT=3000'],
    ['token=,leading-comma next', 'token=*** next'],
    ['secret=a(b)c;x=1', 'secret=***;x=1'],
    ['session=abc;path=/', 'session=***;path=/'],
    ['?a=1&api_key=x,y&b=2', '?a=1&api_key=***&b=2'],
    ['api_key=[abc, def] next', 'api_key=[***] next'],
    ['auth={"user": {"pw": "x y"}} rest', 'auth={***} rest'],
    ['token=(never closed and more', 'token=(***'],
    ['credentials: {"a": "}"}, "user": "bob"', 'credentials: {***}, "user": "bob"'],
    // Escaped JSON (JSON logged inside a JSON string)
    [
      String.raw`{"msg":"{\"password\":\"hunter2\",\"user\":\"bob\"}"}`,
      String.raw`{"msg":"{\"password\":\"***\",\"user\":\"bob\"}"}`,
    ],
    [
      String.raw`{\"token\": \"p\\\"w\\\\\", \"user\": \"bob\"}`,
      String.raw`{\"token\": \"***\", \"user\": \"bob\"}`,
    ],
    [String.raw`{\"apiKey\":\"never closed`, String.raw`{\"apiKey\":\"***\"`],
    // Compact JSON: an object, array or number right after the colon
    ['{"token":{"a":"b"},"user":"bob"}', '{"token":{***},"user":"bob"}'],
    ['{"apiKeys":["a","b"],"user":"bob"}', '{"apiKeys":[***],"user":"bob"}'],
    [
      String.raw`{"msg":"{\"token\":{\"a\":\"b\"},\"user\":\"bob\"}"}`,
      String.raw`{"msg":"{\"token\":{***},\"user\":\"bob\"}"}`,
    ],
    ['{"apiKey":123} done', '{"apiKey":*** done'],
    // Headers and bearer tokens
    ['Authorization: Bearer abc.def', 'Authorization: ***'],
    ['"authorization": "Bearer abc.def"', '"authorization": "***"'],
    ['Cookie: a=1; session=xyz', 'Cookie: ***'],
    ['Set-Cookie: sid=abc; Path=/; HttpOnly', 'Set-Cookie: ***'],
    ['calling the API with Bearer abc.def-ghi_jkl=', 'calling the API with Bearer ***'],
  ];

  const unchanged = [
    'GET /products/42 200 in 12ms',
    '✓ Ready in 1203ms',
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    'connecting to auth-db:5432',
    'password authentication failed for user "shop"',
    'GET http://localhost:3000/@vite/client 200',
    'reset_token=',
  ];

  it.each(scrubbed)('scrubs %s', (line, expected) => {
    expect(scrubLine(line)).toBe(expected);
  });

  it.each(unchanged)('leaves %s as it was', (line) => {
    expect(scrubLine(line)).toBe(line);
  });

  it('gives the same result when run twice', () => {
    for (const [, once] of scrubbed) expect(scrubLine(once)).toBe(once);
  });
});

describe('freePort', () => {
  it('returns a port from 1024 to 65535 that can be listened on', async () => {
    const port = await freePort();
    expect(port).toBeGreaterThanOrEqual(1024);
    expect(port).toBeLessThanOrEqual(65_535);
    const server = createTcpServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
});

describe.runIf(onLinux)('runCommand', { timeout: 20_000 }, () => {
  it('resolves with the last lines of output and how long it took', async () => {
    const result = await runCommand('echo one; echo two', options());
    expect(result.tail).toEqual(['one', 'two']);
    expect(result.durationMs).toBeGreaterThan(0);
  });

  it(`keeps only the last ${String(LOG_TAIL_LINES)} lines`, async () => {
    const { tail } = await runCommand('for i in $(seq 1 60); do echo "line $i"; done', options());
    expect(tail).toHaveLength(LOG_TAIL_LINES);
    expect(tail[0]).toBe('line 11');
    expect(tail.at(-1)).toBe('line 60');
  });

  it('passes each line to onLine in order, scrubbed', async () => {
    const lines: string[] = [];
    await runCommand(
      String.raw`printf 'first\r\nsecond\npassword=hunter2\nno newline at the end'`,
      {
        ...options(),
        onLine: (line) => lines.push(line),
      },
    );
    expect(lines).toEqual(['first', 'second', 'password=***', 'no newline at the end']);
  });

  it('rejects with CommandFailedError on a non-zero exit, with the scrubbed tail', async () => {
    const failure = await failureOf(
      runCommand('echo before; echo "api_key=abc123" >&2; exit 3', options()),
    );
    expect(failure.exitCode).toBe(3);
    expect(failure.signal).toBeNull();
    expect(failure.timedOut).toBe(false);
    // stdout and stderr are read separately, so their lines can come in either order.
    expect(failure.tail.toSorted()).toEqual(['api_key=***', 'before']);
    expect(failure.message).toContain('exit code 3');
  });

  it('shows the command scrubbed in its error message', async () => {
    const failure = await failureOf(runCommand('API_TOKEN=hunter2 sh -c "exit 2"', options()));
    expect(failure.message).toContain('`API_TOKEN=*** sh -c "exit 2"` failed with exit code 2');
    expect(failure.message).not.toContain('hunter2');
  });

  it('keeps only the start of a very long line', async () => {
    const { tail } = await runCommand(`printf '%20000s\\nnext\\n' '' | tr ' ' a`, options());
    expect(tail).toEqual([`${'a'.repeat(10_000)} [line cut short]`, 'next']);
  });

  it("doesn't hang when the command leaves a process running that holds its output", async () => {
    const started = performance.now();
    const { tail } = await runCommand('sleep 30 & echo "sleep pid $!"', options());
    const sleepPid = pidIn(tail, 'sleep pid');
    try {
      // The shell exits at once; pairrun stops reading a second later.
      expect(performance.now() - started).toBeLessThan(3_000);
    } finally {
      process.kill(sleepPid, 'SIGKILL');
    }
  });

  it('kills the command and everything it started at the time limit', async () => {
    const started = performance.now();
    const failure = await failureOf(
      runCommand('sleep 30 & echo "sleep pid $!"; wait', { ...options(), timeoutMs: 300 }),
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failure.timedOut).toBe(true);
    expect(failure.signal).toBe('SIGKILL');
    expect(failure.message).toContain('still running after 0.3 s');
    const sleepPid = pidIn(failure.tail, 'sleep pid');
    await until(() => !exists(sleepPid));
  });

  it('stops the command and what it started when its signal is aborted (Ctrl-C)', async () => {
    const stop = new AbortController();
    const started = performance.now();
    const running = failureOf(
      runCommand('sleep 30 & echo "sleep pid $!"; wait', { ...options(), signal: stop.signal }),
    );
    await delay(300);
    stop.abort();
    const failure = await running;
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failure.timedOut).toBe(false);
    expect(failure.signal).toBe('SIGKILL');
    await until(() => !exists(pidIn(failure.tail, 'sleep pid')));
    await expect(runCommand('echo hi', { ...options(), signal: stop.signal })).rejects.toThrow(
      /aborted/,
    );
  });

  it('explains a folder that does not exist', async () => {
    const missing = { ...options(), cwd: join(folder, 'missing') };
    await expect(runCommand('echo hi', missing)).rejects.toThrow(/doesn't exist/);
  });
});

describe('on Windows', () => {
  it('refuses to run commands, because Windows has no process groups', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(runCommand('echo hi', options())).rejects.toThrow(/Linux and macOS only/);
      expect(() => startProcess('echo hi', options())).toThrow(/Linux and macOS only/);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe.runIf(onLinux)('startProcess', { timeout: 20_000 }, () => {
  it('starts the app, which waitForReady sees once it listens; output is kept, scrubbed', async () => {
    const { app } = await startServer();
    expect(app.isRunning()).toBe(true);
    await until(() => app.tail().some((line) => line.startsWith('DATABASE_URL=')));
    expect(app.tail()).toContain('DATABASE_URL=postgres://shop:***@db:5432/shop');
  });

  it('pause freezes the whole group and resume unfreezes it', async () => {
    const { app, url } = await startServer();
    const serverPid = await pidFromOutput(app, 'server pid');
    app.pause();
    app.pause();
    await until(() => processState(app.pid) === 'T' && processState(serverPid) === 'T');
    await expect(statusOf(url, 300)).rejects.toThrow();

    app.resume();
    app.resume();
    await until(() => processState(serverPid) !== 'T');
    expect(await statusOf(url, 5_000)).toBe(200);
  });

  it('stop ends the shell, the server and a grandchild', async () => {
    const { app } = await startServer(
      '"$NODE" server.mjs & sleep 1000 & echo "sleep pid $!"; wait',
    );
    const pids = [
      app.pid,
      await pidFromOutput(app, 'server pid'),
      await pidFromOutput(app, 'sleep pid'),
    ];
    await app.stop();
    expect(app.isRunning()).toBe(false);
    for (const pid of pids) await until(() => !exists(pid));
    expect(await app.exited).toEqual({ code: null, signal: 'SIGTERM' });
    await app.stop();
  });

  it('stop uses SIGKILL when the app ignores SIGTERM', async () => {
    const app = start(`trap '' TERM; sleep 1000 & echo "sleep pid $!"; wait`);
    const sleepPid = await pidFromOutput(app, 'sleep pid');
    const started = performance.now();
    await app.stop(200);
    expect(performance.now() - started).toBeLessThan(3_000);
    for (const pid of [app.pid, sleepPid]) await until(() => !exists(pid));
    expect((await app.exited).signal).toBe('SIGKILL');
  });

  it('stop unfreezes a paused app first, so it can shut down cleanly', async () => {
    const { app } = await startServer();
    app.pause();
    await until(() => processState(app.pid) === 'T');
    const started = performance.now();
    await app.stop();
    // Well under the 5 s before SIGKILL: the server got to run its SIGTERM handler.
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(app.tail()).toContain('server got SIGTERM');
  });

  it('stop still ends what the shell left running after it exited', async () => {
    const app = start('sleep 30 & echo "sleep pid $!"');
    const sleepPid = await pidFromOutput(app, 'sleep pid');
    // The shell exits at once, while sleep keeps its output open: exited still settles.
    expect(await app.exited).toEqual({ code: 0, signal: null });
    expect(exists(sleepPid)).toBe(true);
    await app.stop();
    await until(() => !exists(sleepPid));
  });

  it('reports how the app exited; stop, pause and resume are safe after that', async () => {
    const app = start('exit 7');
    expect(await app.exited).toEqual({ code: 7, signal: null });
    expect(app.isRunning()).toBe(false);
    app.pause();
    app.resume();
    await app.stop();
  });

  it('waitForReady gives up early when the app exits before it is ready', async () => {
    const port = await freePort();
    const app = start('echo "boom" >&2; exit 1');
    const ready = waitForReady(`http://127.0.0.1:${String(port)}/`, {
      intervalMs: 50,
      isAlive: () => app.isRunning(),
    });
    await expect(ready).rejects.toThrow(/exited before it was ready/);
    await app.exited;
    expect(app.tail()).toEqual(['boom']);
  });
});

describe('waitForReady', () => {
  it('resolves once the URL answers 200', async () => {
    let calls = 0;
    const url = await serve((_request, response) => {
      calls += 1;
      response.statusCode = calls < 3 ? 503 : 200;
      response.end();
    });
    await waitForReady(url, { intervalMs: 20, timeoutMs: 5_000 });
    expect(calls).toBe(3);
  });

  it('gives up with a NotReadyError naming the status when the app keeps answering 503', async () => {
    const url = await serve((_request, response) => {
      response.statusCode = 503;
      response.end();
    });
    const error: unknown = await waitForReady(url, { timeoutMs: 300, intervalMs: 50 }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(NotReadyError);
    expect(String(error)).toMatch(/still answered 503 after 0.3 s/);
  });

  it('does not count a redirect as ready', async () => {
    const url = await serve((_request, response) => {
      response.writeHead(302, { location: '/login' });
      response.end();
    });
    await expect(waitForReady(url, { timeoutMs: 300, intervalMs: 50 })).rejects.toThrow(
      /302.*redirect/,
    );
  });

  it('stops early, saying the app exited, when isAlive returns false', async () => {
    const started = performance.now();
    const url = `http://127.0.0.1:${String(await freePort())}/`;
    await expect(waitForReady(url, { isAlive: () => false })).rejects.toThrow(
      /exited before it was ready/,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('waits for an async isAlive, and stops once it resolves false', async () => {
    let checks = 0;
    const url = `http://127.0.0.1:${String(await freePort())}/`;
    const isAlive = async (): Promise<boolean> => {
      await delay(5);
      checks += 1;
      return checks < 3;
    };
    await expect(waitForReady(url, { isAlive, intervalMs: 20 })).rejects.toThrow(
      /exited before it was ready/,
    );
    expect(checks).toBe(3);
  });

  it('keeps waiting when isAlive itself fails: that proves nothing', async () => {
    const url = await serve((_request, response) => {
      response.end();
    });
    const isAlive = (): Promise<boolean> => Promise.reject(new Error('docker hiccuped'));
    await waitForReady(url, { isAlive, intervalMs: 20, timeoutMs: 5_000 });
  });

  it('stops at once when its signal is aborted, also in the middle of an attempt', async () => {
    const url = await serve(() => {
      // Never respond, so the abort lands while an attempt is waiting.
    });
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 100);
    const started = performance.now();
    const error: unknown = await waitForReady(url, { signal: controller.signal }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(NotReadyError);
    expect(String(error)).toMatch(/pairrun was stopped while it waited/);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('says the app never answered when nothing listens', async () => {
    const url = `http://127.0.0.1:${String(await freePort())}/`;
    await expect(waitForReady(url, { timeoutMs: 300, intervalMs: 50 })).rejects.toThrow(
      /never answered/,
    );
  });

  it('limits each attempt, so a server that never responds cannot stall it', async () => {
    const url = await serve(() => {
      // Never respond.
    });
    const started = performance.now();
    await expect(waitForReady(url, { timeoutMs: 300, intervalMs: 50 })).rejects.toThrow(
      /never answered/,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('rejects an invalid URL at once', async () => {
    await expect(waitForReady('http://127.0.0.1:3001health')).rejects.toThrow(/isn't a valid URL/);
  });
});

// ---------------------------------------------------------------------------
// Helpers

/** Runs commands in the test folder, with `$NODE` pointing at this Node. */
function options(env: Record<string, string> = {}): CommandOptions {
  return { cwd: folder, env: { ...process.env, NODE: process.execPath, ...env } };
}

/** Starts `command` and remembers it, so afterEach stops it. */
function start(command: string, env: Record<string, string> = {}): AppProcess {
  const app = startProcess(command, options(env));
  apps.push(app);
  return app;
}

/** Starts the test server on a free port and waits until it's ready. */
async function startServer(
  command = '"$NODE" server.mjs',
): Promise<{ app: AppProcess; url: string }> {
  const port = await freePort();
  const app = start(command, { PORT: String(port) });
  const url = `http://127.0.0.1:${String(port)}/`;
  await waitForReady(url, { timeoutMs: 10_000, intervalMs: 50, isAlive: () => app.isRunning() });
  return { app, url };
}

/** Starts an HTTP server in this process and returns its URL. afterEach closes it. */
async function serve(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}/`;
}

/** One GET with its own time limit. Resolves with the status. */
async function statusOf(url: string, timeoutMs: number): Promise<number> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  await response.arrayBuffer();
  return response.status;
}

/** Waits for a promise that should reject with CommandFailedError, and returns the error. */
async function failureOf(promise: Promise<unknown>): Promise<CommandFailedError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (error instanceof CommandFailedError) return error;
  throw new Error(`Expected a CommandFailedError, got: ${String(error)}`);
}

/** True while a process with this PID exists. Signal 0 only checks; it sends nothing. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Checks every 20 ms until `check` is true; fails the test after `ms`. */
async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Still waiting after ${String(ms)} ms`);
    await delay(20);
  }
}

/** The state letter in /proc/<pid>/stat: R running, S sleeping, T stopped… */
function processState(pid: number): string {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  // The program name comes first, in parentheses, and can contain spaces.
  return stat.slice(stat.lastIndexOf(')') + 2).charAt(0);
}

/** The PID in the line "<label> <pid>". */
function pidIn(lines: readonly string[], label: string): number {
  const line = lines.find((candidate) => candidate.startsWith(`${label} `));
  const pid = Number(line?.slice(label.length + 1));
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`No "${label}" line in the output: ${lines.join(' | ')}`);
  }
  return pid;
}

/** Waits for the line "<label> <pid>" in the app's output, and returns the PID. */
async function pidFromOutput(app: AppProcess, label: string): Promise<number> {
  await until(() => app.tail().some((line) => line.startsWith(`${label} `)));
  return pidIn(app.tail(), label);
}
