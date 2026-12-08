/**
 * The runner's half of the database probe (spec D3): switching Postgres's statement log on,
 * and reading that log while a flow runs.
 *
 * - withStatementLog() adds the logging flags to the database service's command in the Compose
 *   model, so every query the app sends is written to the container's log.
 * - QueryLog follows that log (`docker logs --follow`) for one side. During a run it only keeps
 *   the text; it also asks pairrun's own database connection to run tiny marker queries at the
 *   start and end of each step, which land in the same log. After the run, the text is parsed
 *   (the parser lives in @pairrun/probes) and the queries are filed under the steps whose
 *   markers surround them.
 *
 * Nothing here may fail a run or slow it down: a log that can't be read only means the run has
 * no query data.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

import {
  markerSql,
  parsePostgresLog,
  POSTGRES_LOG_FLAGS,
  runQueries,
  type QueryMark,
  type RequestWindow,
  type RunQueries,
} from '@pairrun/probes';

import type { ComposeModel } from './compose.js';

/** What withStatementLog() did: the model to use, and whether the statement log is on in it. */
export type StatementLogRewrite =
  | { readonly model: ComposeModel; readonly on: true }
  | { readonly model: ComposeModel; readonly on: false; readonly reason: string };

/**
 * Adds Postgres's logging flags (POSTGRES_LOG_FLAGS) to the command of the database `service`
 * (spec D3, "Which services are rewritten"). A pure function: the model passed in is never
 * changed, a new one comes back.
 *
 * In the resolved model a command is missing, null, or a list of words.
 * - No command: the image's default is `postgres`, so the command becomes `postgres` plus the flags.
 * - A command that starts with `postgres` or with a flag (`-c …`), which the official image and
 *   the images built on it take: the flags go after the service's own, so they win.
 * - Anything else (a script of the service's own), or a service with its own entrypoint, is
 *   left alone: pairrun can't know where flags would go. The probe is then off, with a reason
 *   that says which flags to add by hand.
 */
export function withStatementLog(model: ComposeModel, service: string): StatementLogRewrite {
  const current = model.services[service];
  if (current === undefined) {
    return {
      model,
      on: false,
      reason: `the Compose file has no "${service}" service, so the database probe is off for this comparison`,
    };
  }
  if (current['entrypoint'] !== undefined && current['entrypoint'] !== null) {
    return { model, on: false, reason: leftAlone(service, 'has its own entrypoint') };
  }
  const command: unknown = current['command'];
  let own: readonly string[];
  if (command === undefined || command === null) {
    own = ['postgres'];
  } else if (isWords(command)) {
    const [first] = command;
    if (first === undefined) own = ['postgres'];
    else if (first === 'postgres' || first.startsWith('-')) own = command;
    else return { model, on: false, reason: leftAlone(service, `runs its own command (${first})`) };
  } else {
    return { model, on: false, reason: leftAlone(service, 'runs its own command') };
  }
  return {
    model: {
      ...model,
      services: {
        ...model.services,
        [service]: { ...current, command: [...own, ...POSTGRES_LOG_FLAGS] },
      },
    },
    on: true,
  };
}

function isWords(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Why a service's command wasn't rewritten, and what to do about it. */
function leftAlone(service: string, why: string): string {
  return `the "${service}" service ${why}, so pairrun left it alone and the database probe is off for this comparison. To count queries, add these flags to the Postgres command it runs: ${flagsByHand()}`;
}

/** The flags as someone would type them in a shell: a flag with a space in it gets quotes. */
function flagsByHand(): string {
  return POSTGRES_LOG_FLAGS.map((flag) => (/\s/.test(flag) ? `"${flag}"` : flag)).join(' ');
}

/** Records one run's database queries. Made by QueryLog.beginRun(). */
export interface QueryRecorder {
  /**
   * Writes a marker into the database's log: what's logged from here on belongs to `step`
   * (`''` for outside any step). Returns at once; the marker query is sent but not waited for.
   */
  mark(step: string): void;
  /**
   * Ends the recording and resolves with the run's queries by step. `requests` are the run's
   * app requests, for tying queries to routes (spec F1). Resolves with undefined when the log
   * couldn't be read; never rejects.
   */
  finish(requests: readonly RequestWindow[]): Promise<RunQueries | undefined>;
}

/** One of a process's output streams, as text. Node's own streams fit; tests pass a fake. */
export interface TextStream {
  setEncoding(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
}

/** The parts of a child process QueryLog uses. Node's ChildProcess fits; tests pass a fake. */
export interface LogFollower {
  readonly stdout: TextStream | null;
  readonly stderr: TextStream | null;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(): unknown;
}

export interface QueryLogOptions {
  /** The database container's ID. */
  readonly container: string;
  /** The environment docker runs with. */
  readonly env: NodeJS.ProcessEnv;
  /**
   * Runs one marker query on pairrun's own database connection. QueryLog sends them one
   * at a time: the next one goes out when the one before has been answered.
   */
  readonly mark: (sql: string) => Promise<void>;
  /** Starts the process that follows the log. Default: `docker logs --follow --tail 0 <container>`. Tests pass a fake. */
  readonly spawn?: (container: string, env: NodeJS.ProcessEnv) => LogFollower;
  /** The clock, in ms since 1970. Default Date.now. Tests pass a fake. */
  readonly now?: () => number;
  /** How long finish() waits for the closing marker to show up in the log, in ms. Default 2 s. */
  readonly closingMarkerTimeoutMs?: number;
  /** The log reader from @pairrun/probes. Tests pass fakes. */
  readonly reader?: Partial<LogReader>;
}

/** The three functions of @pairrun/probes that know what Postgres's log looks like. */
export interface LogReader {
  readonly markerSql: typeof markerSql;
  readonly parsePostgresLog: typeof parsePostgresLog;
  readonly runQueries: typeof runQueries;
}

/** How long finish() waits for the closing marker to show up in the followed log. */
const CLOSING_MARKER_TIMEOUT_MS = 2_000;
/**
 * How long finish() waits for the database to answer the marker queries. They answer in well
 * under a millisecond; this only matters when pairrun's connection broke and is reconnecting.
 */
const ANSWER_TIMEOUT_MS = 5_000;

/** A QueryMark while its run is going: `answeredAt` is filled in when the answer comes. */
type OpenMark = { -readonly [Key in keyof QueryMark]: QueryMark[Key] };

/** The two output streams of the follower. Postgres logs to stderr; with `tty: true` Docker puts everything on stdout. */
type StreamName = 'stdout' | 'stderr';

/** Everything about the run being recorded. */
interface Recording {
  /** The run's token, in every marker of the run, so one run's markers are never taken for another's. */
  readonly run: string;
  readonly marks: OpenMark[];
  /** One per marker sent: whether the database answered it. They never reject. */
  readonly answers: Promise<boolean>[];
  /**
   * The answer to the marker sent last. The next marker waits for it: pairrun's connection
   * runs one query at a time, and node-postgres warns about a second one sent meanwhile.
   */
  last: Promise<boolean>;
  /** Markers sent or waiting to be sent that have no answer yet. */
  waiting: number;
  /**
   * The followed text since the run began, one string per stream. Two, so that a line from one
   * stream is never cut in half by a chunk from the other.
   */
  readonly text: Record<StreamName, string>;
  /** Set by finish(): later marks (from a flow that timed out but is still going) are ignored. */
  closed: boolean;
  /** Called on every new chunk, and when the follower ends, while finish() waits for the closing marker. */
  onChange: (() => void) | undefined;
}

/** A follower process and whether it has ended. */
interface Following {
  readonly child: LogFollower;
  ended: boolean;
}

/**
 * Follows one database container's log and turns each run's part of it into RunQueries.
 *
 * The follower starts with the QueryLog, well before the first run, and stays for the whole
 * comparison (`docker logs --follow` goes on through `docker pause`). If it has ended when a
 * run begins, it's started again.
 *
 * While a run is recording, the only work done is appending text: the run's timings are being
 * measured, and parsing would cost CPU time the app could miss. The text is parsed in
 * finish(), after the flow.
 */
export class QueryLog {
  readonly #options: QueryLogOptions;
  readonly #now: () => number;
  readonly #reader: LogReader;
  #following: Following | undefined;
  #recording: Recording | undefined;
  #stopped = false;

  constructor(options: QueryLogOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#reader = {
      markerSql: options.reader?.markerSql ?? markerSql,
      parsePostgresLog: options.reader?.parsePostgresLog ?? parsePostgresLog,
      runQueries: options.reader?.runQueries ?? runQueries,
    };
    this.#follow();
  }

  /**
   * Starts recording a run: from here until finish(), the log's text is kept. Sends the run's
   * first marker, which opens the stretch before the first step.
   */
  beginRun(): QueryRecorder {
    // A follower started here may miss the first marker (docker takes a moment to attach):
    // that run then has no query data, and the next one is read as usual.
    if (!this.#stopped && (this.#following === undefined || this.#following.ended)) this.#follow();
    const recording: Recording = {
      run: randomBytes(6).toString('hex'),
      marks: [],
      answers: [],
      last: Promise.resolve(true),
      waiting: 0,
      text: { stdout: '', stderr: '' },
      closed: false,
      onChange: undefined,
    };
    this.#recording = recording;
    this.#mark(recording, '');
    return {
      mark: (step) => {
        if (!recording.closed) this.#mark(recording, step);
      },
      finish: (requests) => this.#finish(recording, requests),
    };
  }

  /** Stops following the log. Safe to call twice. */
  stop(): void {
    this.#stopped = true;
    const following = this.#following;
    this.#following = undefined;
    this.#recording?.onChange?.();
    if (following === undefined || following.ended) return;
    following.ended = true;
    try {
      following.child.kill();
    } catch {
      // Already gone.
    }
  }

  /** Starts the follower and keeps what it prints while a run is recording. */
  #follow(): void {
    const { container, env } = this.#options;
    let child: LogFollower;
    try {
      child = (this.#options.spawn ?? followDockerLogs)(container, env);
    } catch {
      return; // No docker to run: runs get no query data.
    }
    const following: Following = { child, ended: false };
    this.#following = following;
    const ended = (): void => {
      following.ended = true;
      if (this.#following === following) this.#recording?.onChange?.();
    };
    // Without an 'error' listener, a docker that can't be started would crash pairrun.
    child.on('error', ended);
    child.on('close', ended);
    for (const name of ['stdout', 'stderr'] as const) {
      const stream = child[name];
      if (stream === null) continue;
      // As text: Node then keeps a character whose bytes are split over two chunks together.
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        const recording = this.#recording;
        // Nothing is kept between runs, or from a follower that has been replaced.
        if (recording === undefined || this.#following !== following) return;
        recording.text[name] += chunk;
        recording.onChange?.();
      });
    }
  }

  /**
   * Sends the next marker of a run, without making the caller wait for its answer. A marker that fails must
   * not fail the run, nor end up as an error nobody handled: its failure is only noted.
   */
  #mark(recording: Recording, step: string): void {
    const mark: OpenMark = { index: recording.marks.length, step, sentAt: this.#now() };
    recording.marks.push(mark);
    const sql = this.#reader.markerSql(recording.run, mark.index);
    const send = async (): Promise<boolean> => {
      try {
        mark.sentAt = this.#now();
        await this.#options.mark(sql);
        mark.answeredAt = this.#now();
        return true;
      } catch {
        return false;
      } finally {
        recording.waiting -= 1;
      }
    };
    // Sent at once when the connection is free, which it is at every step's start and end.
    // Otherwise after the marker before it has been answered (well under a millisecond), so
    // the markers reach the log in order and one at a time.
    recording.waiting += 1;
    const answer = recording.waiting === 1 ? send() : recording.last.then(send);
    recording.last = answer;
    recording.answers.push(answer);
  }

  async #finish(
    recording: Recording,
    requests: readonly RequestWindow[],
  ): Promise<RunQueries | undefined> {
    if (recording.closed) return undefined;
    try {
      // The last marker only closes: it opens no step.
      this.#mark(recording, '');
      recording.closed = true;
      const closingIndex = recording.marks.length - 1;
      const answered = await within(Promise.all(recording.answers), ANSWER_TIMEOUT_MS);
      // No answer to the closing marker: it isn't in the log, so there's nothing to wait for.
      if (answered?.at(-1) !== true) return undefined;
      const needle = this.#reader.markerSql(recording.run, closingIndex);
      const stream = await this.#untilLogged(recording, needle);
      this.#release(recording);
      if (stream === undefined) return undefined;
      const statements = this.#reader.parsePostgresLog(recording.text[stream]);
      return this.#reader.runQueries(statements, {
        run: recording.run,
        marks: recording.marks.map((mark) => ({ ...mark })),
        requests,
      });
    } catch {
      return undefined;
    } finally {
      recording.closed = true;
      this.#release(recording);
    }
  }

  /** Stops keeping text for a run, unless a newer run has begun meanwhile. */
  #release(recording: Recording): void {
    recording.onChange = undefined;
    if (this.#recording === recording) this.#recording = undefined;
  }

  /**
   * Waits until the whole line holding `needle` (the closing marker's SQL) has arrived on one
   * of the streams, and resolves with that stream's name. The answer to the marker query can
   * come back before docker has passed the log line on, and the line can arrive in pieces.
   * Resolves with undefined when it hasn't come after the timeout, or the follower has ended.
   */
  #untilLogged(recording: Recording, needle: string): Promise<StreamName | undefined> {
    const timeoutMs = this.#options.closingMarkerTimeoutMs ?? CLOSING_MARKER_TIMEOUT_MS;
    return new Promise((resolve) => {
      const done = (stream: StreamName | undefined): void => {
        clearTimeout(timer);
        recording.onChange = undefined;
        resolve(stream);
      };
      const timer = setTimeout(() => {
        done(undefined);
      }, timeoutMs);
      const check = (): void => {
        for (const name of ['stderr', 'stdout'] as const) {
          const text = recording.text[name];
          // From the end: the closing marker is among the last lines.
          const at = text.lastIndexOf(needle);
          if (at !== -1 && text.includes('\n', at + needle.length)) {
            done(name);
            return;
          }
        }
        if (this.#following === undefined || this.#following.ended) done(undefined);
      };
      recording.onChange = check;
      check();
    });
  }
}

/** `docker logs --follow --tail 0 <container>`: only what's logged from now on. */
function followDockerLogs(container: string, env: NodeJS.ProcessEnv): LogFollower {
  return spawn('docker', ['logs', '--follow', '--tail', '0', container], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Resolves with the promise's value, or with undefined if it takes longer than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, ms);
  });
  try {
    return await Promise.race([promise, timeUp]);
  } finally {
    clearTimeout(timer);
  }
}
