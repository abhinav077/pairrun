/**
 * Runs the app's own commands for one side of a comparison, in plain-commands
 * mode (spec A9):
 *
 * - `runCommand` runs a command such as `npm run build` or `npm run seed` to the end;
 * - `startProcess` starts the app's server and leaves it running;
 * - `waitForReady` polls the ready path every second for up to 120 s (A3);
 * - `pause` and `resume` freeze the idle side's server while the other side is
 *   measured, then unfreeze it (C10: SIGSTOP and SIGCONT).
 *
 * Each command runs in its own process group, so one signal reaches everything
 * it starts (npm → sh → next), not just the shell. Output is never printed: the
 * last 50 lines are kept, with secrets removed (`scrubLine`, I6), for error
 * messages in the run log.
 *
 * The processes are detached from pairrun: if pairrun itself dies, they keep
 * running (or stay frozen). The caller stops them when pairrun exits and on
 * Ctrl-C.
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

/** How many lines of output are kept for error messages (spec I6). */
export const LOG_TAIL_LINES = 50;

/** The ready check (spec A3): ask every second, give up after 120 s. */
const READY_TIMEOUT_MS = 120_000;
const READY_INTERVAL_MS = 1_000;
/** One ready check waits at most this long, so a server that hangs can't stall the loop. */
const READY_ATTEMPT_MS = 5_000;

/** How long stop() waits after SIGTERM before it uses SIGKILL. */
const STOP_GRACE_MS = 5_000;
/** How long stop() waits for the group to vanish after SIGKILL. */
const KILL_WAIT_MS = 2_000;
/** How often stop() checks whether the group has ended. */
const STOP_POLL_MS = 50;

/**
 * How long output is still read after the shell exits. A process it left running in
 * the background can keep the output open forever; after this, pairrun stops waiting.
 */
const OUTPUT_GRACE_MS = 1_000;

/** Longer lines keep only their start, so one huge line can't fill the memory. */
const MAX_LINE_LENGTH = 10_000;

/** A command that exited with an error, was killed, or ran past its time limit. */
export class CommandFailedError extends Error {
  constructor(
    /** The command as written in the config. The message shows it scrubbed. */
    readonly command: string,
    /** Its exit code, or null when a signal stopped it. */
    readonly exitCode: number | null,
    /** The signal that stopped it (such as SIGKILL), or null when it exited by itself. */
    readonly signal: string | null,
    /** True when pairrun stopped it for running past its time limit. */
    readonly timedOut: boolean,
    /** The last LOG_TAIL_LINES lines of output, scrubbed. */
    readonly tail: readonly string[],
    /** The time limit, so the message can say it. */
    timeoutMs?: number,
  ) {
    super(failureMessage(command, exitCode, signal, timedOut, timeoutMs));
    this.name = 'CommandFailedError';
  }
}

/** Where and how runCommand and startProcess run a command. */
export interface CommandOptions {
  /** The folder to run in, such as the side's git worktree. */
  readonly cwd: string;
  /** The complete environment for the command (callers pass process.env plus their additions). */
  readonly env: NodeJS.ProcessEnv;
  /** Stop the command and everything it started after this long. No limit when omitted. */
  readonly timeoutMs?: number;
  /** Called with each line of output (stdout and stderr), already scrubbed. */
  readonly onLine?: (line: string) => void;
  /**
   * Stops the command and everything it started when this is aborted, as on
   * Ctrl-C: otherwise a long build would keep running in its own process group.
   */
  readonly signal?: AbortSignal;
}

/**
 * Runs `sh -c <command>` to the end, such as the app's build or seed command.
 * Resolves with the last lines of output (scrubbed) and how long it took.
 * Rejects with CommandFailedError on a non-zero exit, a signal or the time limit;
 * at the time limit, the command and everything it started are killed.
 */
export async function runCommand(
  command: string,
  options: CommandOptions,
): Promise<{ readonly tail: readonly string[]; readonly durationMs: number }> {
  options.signal?.throwIfAborted();
  const started = performance.now();
  const shell = startShell(command, options);

  // Set by the timer below. An object property, because TypeScript would assume
  // a plain `let` stays false.
  const limit = { reached: false };
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          limit.reached = true;
          signalGroup(shell.pid, 'SIGKILL');
        }, options.timeoutMs);
  const stop = (): void => {
    signalGroup(shell.pid, 'SIGKILL');
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  // The limit is for the command itself, so it ends when the shell exits.
  shell.child.once('exit', () => {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
  });

  const { code, signal } = await shell.finished;
  const tail = shell.tail.lines();
  if (code === 0 && !limit.reached) {
    return { tail, durationMs: performance.now() - started };
  }
  throw new CommandFailedError(command, code, signal, limit.reached, tail, options.timeoutMs);
}

/** How a process ended: its exit code, or the signal that stopped it. */
interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** A server started with startProcess. */
export interface AppProcess {
  /** The shell's process ID, which is also the ID of its process group. */
  readonly pid: number;
  /** The last LOG_TAIL_LINES lines of output, scrubbed. */
  tail(): readonly string[];
  /** True until the process exits. */
  isRunning(): boolean;
  /** Freezes the whole process group (SIGSTOP). Calling it twice is fine. */
  pause(): void;
  /** Unfreezes it (SIGCONT). Calling it twice is fine. */
  resume(): void;
  /**
   * Stops the whole group: SIGCONT, SIGTERM, then SIGKILL after `graceMs` (default 5000)
   * if anything in the group is still running. Resolves once the main process has exited
   * and its last output has been read. Safe to call more than once, and after it died.
   */
  stop(graceMs?: number): Promise<void>;
  /** Settles when the process exits, with its exit code or signal. Never rejects. */
  readonly exited: Promise<ExitStatus>;
}

/**
 * Starts `sh -c <command>`, such as the app's server, in its own process group
 * (detached), so pause, resume and stop reach every process it starts
 * (npm → sh → next). Output goes to a ring buffer, never to the terminal.
 */
export function startProcess(
  command: string,
  options: Omit<CommandOptions, 'timeoutMs' | 'signal'>,
): AppProcess {
  return new RunningApp(startShell(command, options));
}

/** The app never became ready: it never answered, kept answering something other than 200, or exited. */
export class NotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotReadyError';
  }
}

/** How long waitForReady waits, how often it asks, and how it can tell the app died. */
export interface ReadyOptions {
  /** Give up after this long. Default 120 000 ms (spec A3). */
  readonly timeoutMs?: number;
  /** Wait this long between checks. Default 1 000 ms (spec A3). */
  readonly intervalMs?: number;
  /**
   * Give up early when this returns false (the app died). It may be async, such as a check
   * that the app's container still runs; one that throws counts as alive.
   */
  readonly isAlive?: () => boolean | Promise<boolean>;
  /** Stop waiting at once when this is aborted (Ctrl-C). */
  readonly signal?: AbortSignal;
}

/**
 * Polls `url` until it answers 200 (each attempt has its own 5 s limit, so a hung server
 * can't stall the loop). Throws NotReadyError whose message says what happened: the app
 * never answered, still answered 503 (say) at the end, exited before it was ready, or pairrun
 * was stopped (the signal was aborted).
 */
export async function waitForReady(url: string, options: ReadyOptions = {}): Promise<void> {
  if (!URL.canParse(url)) {
    throw new Error(
      `The ready URL ${url} isn't a valid URL. Check that the ready path starts with "/".`,
    );
  }
  const timeoutMs = options.timeoutMs ?? READY_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? READY_INTERVAL_MS;
  // One check never waits longer than the whole wait may take.
  const attemptMs = Math.min(READY_ATTEMPT_MS, timeoutMs);
  const started = performance.now();
  let lastStatus: number | undefined;

  const { isAlive, signal } = options;

  for (;;) {
    throwIfStopped(url, signal);
    await throwIfExited(url, isAlive);
    const status = await askOnce(url, attemptMs, signal);
    if (status === 200) return;
    if (status !== undefined) lastStatus = status;

    const remaining = timeoutMs - (performance.now() - started);
    if (remaining <= 0) {
      throwIfStopped(url, signal);
      await throwIfExited(url, isAlive);
      throw new NotReadyError(notReadyMessage(url, timeoutMs, lastStatus));
    }
    // An abort ends the wait early; the check at the top of the loop then says so.
    await delay(Math.min(intervalMs, remaining), undefined, { signal }).catch(() => undefined);
  }
}

/**
 * Removes secrets from one log line (spec I6):
 * - passwords in URLs: `postgres://shop:secret@db:5432/shop` → `postgres://shop:***@db:5432/shop`;
 * - values after keys containing token, key, secret, session, auth, password, passwd, pwd, cookie,
 *   credential (case-insensitive), in `key=value`, `key: value`, `"key": "value"` forms, also in
 *   escaped JSON (`\\"key\\": \\"value\\"`); a value runs to the next space (or `&`, `;`),
 *   its closing quote, or the bracket that matches its opening one;
 * - the values of `Authorization:` and `Cookie:` / `Set-Cookie:` headers;
 * - bearer tokens (`Bearer abc…`).
 * Everything else stays as it was.
 */
export function scrubLine(line: string): string {
  // Headers go first: their whole value is hidden, not just its first word.
  const scrubbed = line
    .replace(SECRET_HEADER, '$1$2***')
    .replace(BEARER_TOKEN, '$1***')
    .replace(URL_PASSWORD, '$1***@');
  return hideSecretPairs(scrubbed);
}

/**
 * A free TCP port on 127.0.0.1, chosen by the OS. Another program could take it
 * before the app starts listening, but that's rare.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    // Port 0 asks the OS for any free port.
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port);
        else reject(new Error("The OS didn't give pairrun a free port. Try again."));
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Starting a shell in its own process group

type ShellChild = ChildProcessByStdio<null, Readable, Readable>;

/** A shell started by startShell, leading its own process group. */
interface Shell {
  readonly child: ShellChild;
  readonly pid: number;
  /** The last lines of output, scrubbed. */
  readonly tail: LogTail;
  /** Settles once the shell has exited and its output has been read. */
  readonly finished: Promise<ExitStatus>;
}

/** Starts `sh -c <command>` as the leader of a new process group, reading its output line by line. */
function startShell(command: string, options: Omit<CommandOptions, 'timeoutMs'>): Shell {
  if (process.platform === 'win32') {
    throw new Error(
      'pairrun runs apps with plain commands on Linux and macOS only. On Windows, run pairrun inside WSL.',
    );
  }
  if (!isFolder(options.cwd)) {
    throw new Error(
      `Can't run \`${scrubLine(command)}\`: the folder ${options.cwd} doesn't exist.`,
    );
  }
  const child = spawn('/bin/sh', ['-c', command], {
    cwd: options.cwd,
    env: options.env,
    // The shell leads a new process group, so one signal to the group reaches everything it starts.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pid = child.pid;
  if (pid === undefined) {
    // Node also reports this in an 'error' event; the error thrown here says it instead.
    child.once('error', () => undefined);
    throw new Error(`pairrun couldn't start \`${scrubLine(command)}\` in ${options.cwd}.`);
  }

  const tail = new LogTail();
  const splitters = [child.stdout, child.stderr].map((stream) =>
    readLines(stream, (line) => {
      const clean = scrubLine(line);
      tail.add(clean);
      options.onLine?.(clean);
    }),
  );
  const finished = new Promise<ExitStatus>((resolve) => {
    child.once('close', (code, signal) => {
      // A last line without a newline ends only when the output does.
      for (const splitter of splitters) splitter.flush();
      resolve({ code, signal });
    });
  });
  stopReadingAfterExit(child);
  return { child, pid, tail, finished };
}

function isFolder(path: string): boolean {
  // undefined when nothing is there
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats?.isDirectory() ?? false;
}

/**
 * Once the shell exits, gives its output OUTPUT_GRACE_MS to close. A process left running in
 * the background can keep it open forever, so after that pairrun stops reading.
 */
function stopReadingAfterExit(child: ShellChild): void {
  child.once('exit', () => {
    const timer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, OUTPUT_GRACE_MS);
    child.once('close', () => {
      clearTimeout(timer);
    });
  });
}

/**
 * Sends `signal` to every process in the group led by `pid` (a negative PID means "the
 * whole group"). Returns false if the group is already gone.
 */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (hasErrorCode(error, 'ESRCH')) return false;
    throw error;
  }
}

/** True when `error` is a Node system error with this code, such as ESRCH ("no such process"). */
function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

// ---------------------------------------------------------------------------
// Output: lines and the last few of them

/** Reads `stream` as UTF-8 text and calls `onLine` with each line. */
function readLines(stream: Readable, onLine: (line: string) => void): LineSplitter {
  const splitter = new LineSplitter(onLine);
  // Decodes characters that are split across two chunks correctly.
  stream.setEncoding('utf8');
  stream.on('data', (text: string) => {
    splitter.push(text);
  });
  return splitter;
}

/**
 * Turns chunks of text into lines. Handles `\r\n`, a last line with no newline, and very
 * long lines (only their start is kept).
 */
class LineSplitter {
  readonly #onLine: (line: string) => void;
  /** The line being read, until its newline arrives. */
  #partial = '';
  /** True when the line being read was too long: the rest of it is dropped. */
  #cut = false;

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine;
  }

  push(text: string): void {
    const pieces = text.split('\n');
    // Every piece but the last ended with a newline.
    const last = pieces.pop() ?? '';
    for (const piece of pieces) {
      this.#append(piece);
      this.#endLine();
    }
    this.#append(last);
  }

  /** Ends the last line, if the text didn't end with a newline. */
  flush(): void {
    if (this.#partial !== '' || this.#cut) this.#endLine();
  }

  #append(piece: string): void {
    if (this.#cut) return;
    this.#partial += piece;
    if (this.#partial.length > MAX_LINE_LENGTH) {
      this.#partial = this.#partial.slice(0, MAX_LINE_LENGTH);
      this.#cut = true;
    }
  }

  #endLine(): void {
    let line = this.#partial.endsWith('\r') ? this.#partial.slice(0, -1) : this.#partial;
    if (this.#cut) line += ' [line cut short]';
    this.#partial = '';
    this.#cut = false;
    this.#onLine(line);
  }
}

/** Keeps the last LOG_TAIL_LINES lines. */
class LogTail {
  readonly #lines: string[] = [];

  add(line: string): void {
    this.#lines.push(line);
    if (this.#lines.length > LOG_TAIL_LINES) this.#lines.shift();
  }

  lines(): readonly string[] {
    return [...this.#lines];
  }
}

// ---------------------------------------------------------------------------
// A running app

/** The AppProcess that startProcess returns. */
class RunningApp implements AppProcess {
  readonly pid: number;
  readonly exited: Promise<ExitStatus>;
  readonly #tail: LogTail;
  #running = true;
  /**
   * Set once the group is known to be gone. The OS can then reuse its number for
   * another program, so pairrun must never signal it again.
   */
  #groupGone = false;
  #stopping: Promise<void> | undefined;

  constructor(shell: Shell) {
    this.pid = shell.pid;
    this.exited = shell.finished;
    this.#tail = shell.tail;
    shell.child.once('exit', () => {
      this.#running = false;
    });
    // Everything that held the output has ended by now: note whether the group is gone too.
    shell.child.once('close', () => {
      this.#groupExists();
    });
  }

  tail(): readonly string[] {
    return this.#tail.lines();
  }

  isRunning(): boolean {
    return this.#running;
  }

  pause(): void {
    this.#signal('SIGSTOP');
  }

  resume(): void {
    this.#signal('SIGCONT');
  }

  stop(graceMs = STOP_GRACE_MS): Promise<void> {
    // A second call gets the same promise as the first.
    this.#stopping ??= this.#stopGroup(graceMs);
    return this.#stopping;
  }

  async #stopGroup(graceMs: number): Promise<void> {
    // A frozen process can't act on SIGTERM, so unfreeze the group first.
    this.#signal('SIGCONT');
    this.#signal('SIGTERM');
    const ended = await this.#waitForGroupToEnd(graceMs);
    if (!ended) {
      this.#signal('SIGKILL');
      await this.#waitForGroupToEnd(KILL_WAIT_MS);
    }
    // Also wait until the last output has been read, so tail() is complete.
    await this.exited;
  }

  /** Waits up to `ms` for the shell and everything in its group to end. True if they did. */
  async #waitForGroupToEnd(ms: number): Promise<boolean> {
    const deadline = performance.now() + ms;
    while (this.#running || this.#groupExists()) {
      if (performance.now() >= deadline) return false;
      await delay(STOP_POLL_MS);
    }
    return true;
  }

  /** True while any process in the group is alive. Signal 0 only checks; it sends nothing. */
  #groupExists(): boolean {
    return this.#signal(0);
  }

  /** Sends `signal` to the whole group, unless it's known to be gone. Returns whether it still exists. */
  #signal(signal: NodeJS.Signals | 0): boolean {
    if (this.#groupGone) return false;
    const exists = signalGroup(this.pid, signal);
    if (!exists) this.#groupGone = true;
    return exists;
  }
}

// ---------------------------------------------------------------------------
// Ready checks

/** Asks `url` once. Returns the HTTP status, or undefined if nothing answered within `timeoutMs`. */
async function askOnce(
  url: string,
  timeoutMs: number,
  stop: AbortSignal | undefined,
): Promise<number | undefined> {
  const limit = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      // A redirect (to a login page, say) doesn't mean the app is ready.
      redirect: 'manual',
      cache: 'no-store',
      signal: stop === undefined ? limit : AbortSignal.any([limit, stop]),
    });
  } catch {
    return undefined;
  }
  // Read and throw away the body, so the connection is free for the next check.
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
}

/** Throws when pairrun was stopped (Ctrl-C) while it waited. */
function throwIfStopped(url: string, signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  throw new NotReadyError(`pairrun was stopped while it waited for ${url}.`);
}

/** Throws when the caller says the app has exited: there's no point waiting any longer. */
async function throwIfExited(url: string, isAlive: ReadyOptions['isAlive']): Promise<void> {
  if (isAlive === undefined) return;
  // A check that fails (Docker hiccuped, say) doesn't prove the app died: keep waiting.
  const alive = await Promise.resolve()
    .then(isAlive)
    .catch(() => true);
  if (alive) return;
  throw new NotReadyError(
    `The app exited before it was ready (pairrun was waiting for ${url}). Its last lines of output show why.`,
  );
}

/** Explains why waitForReady gave up: nothing answered, or the answer was never 200. */
function notReadyMessage(url: string, timeoutMs: number, lastStatus: number | undefined): string {
  const waited = formatSeconds(timeoutMs);
  if (lastStatus === undefined) {
    return `The app never answered at ${url} within ${waited}. Check that it starts and listens on the port pairrun gives it.`;
  }
  const isRedirect = lastStatus >= 300 && lastStatus < 400;
  const hint = isRedirect
    ? "A redirect doesn't count: use a ready path that answers 200 itself."
    : lastStatus >= 500
      ? "Check that the ready path is right, needs no login, and doesn't read the database: pairrun seeds the database only after the app is ready, so a page that needs data fails until then. A health route that answers 200 on its own is best."
      : 'Check that the ready path is right and needs no login.';
  return `The app at ${url} still answered ${String(lastStatus)} after ${waited}; pairrun waits for 200. ${hint}`;
}

// ---------------------------------------------------------------------------
// Messages

/** Explains how a command failed, in a sentence or two, with the command scrubbed. */
function failureMessage(
  command: string,
  exitCode: number | null,
  signal: string | null,
  timedOut: boolean,
  timeoutMs: number | undefined,
): string {
  const shown = `\`${scrubLine(command)}\``;
  if (timedOut) {
    const after = timeoutMs === undefined ? '' : ` after ${formatSeconds(timeoutMs)}`;
    return `${shown} was still running${after}, so pairrun stopped it and everything it started. Check that it ends by itself (a seed script, for example, must close its database connections).`;
  }
  if (signal === 'SIGKILL') {
    return `${shown} was killed (SIGKILL), which usually means the machine ran out of memory.`;
  }
  if (signal !== null) return `${shown} was stopped by ${signal}.`;
  return `${shown} failed with exit code ${String(exitCode)}. Its last lines of output show why.`;
}

function formatSeconds(ms: number): string {
  return `${String(ms / 1000)} s`;
}

// ---------------------------------------------------------------------------
// Scrubbing secrets from log lines (spec I6)

/**
 * `Authorization:`, `Proxy-Authorization:`, `Cookie:` and `Set-Cookie:` headers: everything
 * after the colon, because their values contain spaces (`Bearer abc`, `a=1; b=2`). A quoted
 * value is left to SECRET_PAIR, which keeps the quotes.
 */
const SECRET_HEADER = /\b((?:proxy-)?authorization|set-cookie|cookie)(\s*:\s*)[^\s"'].*/gi;

/** Bearer tokens anywhere in a line: `Bearer eyJhbGciOi…`. */
const BEARER_TOKEN = /\b(bearer\s+)[\w.~+/-]+=*/gi;

/**
 * Passwords in URLs: `postgres://shop:secret@db:5432/shop`. The password runs to the last
 * `@` before the path, so one with a raw `@` in it is still hidden.
 */
const URL_PASSWORD = /\b([a-z][a-z\d+.-]*:\/\/[^\s/?#@:]*:)[^\s/?#]+@/gi;

/**
 * A key whose value is secret: a word containing token, key, secret, session, auth,
 * password, passwd, pwd, cookie or credential, in any case (API_KEY, accessToken,
 * x-auth-token), with or without quotes. The quotes may be escaped (`\"key\"`), as in JSON
 * that was logged inside another JSON string.
 */
const SECRET_KEY = String.raw`\\?["']?[\w.-]*(?:token|key|secret|session|auth|password|passwd|pwd|cookie|credential)[\w.-]*\\?["']?`;

/**
 * `=`; `:` followed by a space, a quote, `[` or `{`; or any `:` after a quoted key (compact JSON
 * such as `"token":{…}` or `"apiKey":123`). So `auth-db:5432` isn't taken for a pair.
 */
const PAIR_SEPARATOR = String.raw`\s*=\s*|\s*:\s+|\s*:(?=\\?["'[{])|(?<=["'])\s*:`;

/** The start of a `key=value`, `key: value` or `"key": "value"` pair with a secret key. */
const SECRET_PAIR = new RegExp(String.raw`(?<![\w.-])(${SECRET_KEY})(${PAIR_SEPARATOR})`, 'gi');

/**
 * Hides the value of every secret pair in a line. Where a value ends is worked out by
 * secretValueEnd, so a value with commas, brackets or quotes in it is hidden whole.
 */
function hideSecretPairs(line: string): string {
  let result = '';
  let copiedUpTo = 0;
  SECRET_PAIR.lastIndex = 0;
  for (let match = SECRET_PAIR.exec(line); match !== null; match = SECRET_PAIR.exec(line)) {
    const valueStart = match.index + match[0].length;
    const valueEnd = secretValueEnd(line, valueStart);
    if (valueEnd === valueStart) continue; // `token=` with nothing after it
    result += line.slice(copiedUpTo, valueStart) + hideValue(line.slice(valueStart, valueEnd));
    copiedUpTo = valueEnd;
    SECRET_PAIR.lastIndex = valueEnd;
  }
  return result + line.slice(copiedUpTo);
}

/**
 * Where a secret value that starts at `start` ends (one past its last character):
 * - a quoted value (`"…"`, `'…'`, or `\"…\"` in escaped JSON) ends at its closing quote, or at
 *   the end of the line if it isn't closed;
 * - a value that starts with `[`, `{` or `(` ends at its matching closer, or at the end of the line;
 * - any other value runs to the next whitespace, ending early only at `&` (the next query
 *   parameter) and `;` (the next cookie), so `abc,def` and `a(b)c` are hidden whole.
 */
function secretValueEnd(line: string, start: number): number {
  const first = line.charAt(start);
  if (first === '"' || first === "'") return quotedEnd(line, start + 1, first, false);
  if (first === '\\' && (line.charAt(start + 1) === '"' || line.charAt(start + 1) === "'")) {
    return quotedEnd(line, start + 2, line.charAt(start + 1), true);
  }
  if (CLOSERS[first] !== undefined) return bracketEnd(line, start);
  let end = start;
  while (end < line.length && !/[\s&;]/.test(line.charAt(end))) end += 1;
  return end;
}

/** The closing bracket for each opening one. */
const CLOSERS: Readonly<Partial<Record<string, string>>> = { '[': ']', '{': '}', '(': ')' };

/**
 * One past the quote that closes a string whose text starts at `from`. A backslash escapes the
 * next character. When `escaped` is true the string is itself inside another string, so its
 * closing quote is written `\"`, and its own escapes are doubled (`\\\"`, `\\\\`).
 */
function quotedEnd(line: string, from: number, quote: string, escaped: boolean): number {
  const closer = escaped ? `\\${quote}` : quote;
  let index = from;
  while (index < line.length) {
    if (line.startsWith(closer, index)) return index + closer.length;
    if (escaped && line.startsWith('\\\\', index)) {
      // An escape inside the inner string: two backslashes, then the character it escapes,
      // which is itself written with a backslash when it's a quote or a backslash.
      index += 2;
      index += line.charAt(index) === '\\' ? 2 : 1;
    } else {
      index += line.charAt(index) === '\\' && !escaped ? 2 : 1;
    }
  }
  return line.length;
}

/**
 * One past the bracket that matches the one at `start`, skipping brackets inside quoted strings
 * (also `\"…\"` ones in escaped JSON);
 * the end of the line when it's never closed.
 */
function bracketEnd(line: string, start: number): number {
  const open: string[] = [];
  let index = start;
  while (index < line.length) {
    const char = line.charAt(index);
    if (char === '"' || char === "'") {
      index = quotedEnd(line, index + 1, char, false);
      continue;
    }
    const next = line.charAt(index + 1);
    if (char === '\\' && (next === '"' || next === "'")) {
      // A string in escaped JSON: `\"…\"`.
      index = quotedEnd(line, index + 2, next, true);
      continue;
    }
    const closer = CLOSERS[char];
    if (closer !== undefined) open.push(closer);
    else if (char === open.at(-1)) {
      open.pop();
      if (open.length === 0) return index + 1;
    }
    index += 1;
  }
  return line.length;
}

/**
 * `"abc"` → `"***"`, `'abc'` → `'***'`, `\"abc\"` → `\"***\"`, `[a, b]` → `[***]` (the
 * brackets stay, so scrubbing again changes nothing), anything else (`abc,def`) → `***`.
 */
function hideValue(value: string): string {
  const quote = /^\\?["']/.exec(value)?.[0];
  if (quote !== undefined) return `${quote}***${quote}`;
  const closer = CLOSERS[value.charAt(0)];
  if (closer === undefined) return '***';
  return `${value.charAt(0)}***${value.endsWith(closer) ? closer : ''}`;
}
