/**
 * The runner's half of the database probe (spec D3): switching Postgres's statement log on,
 * and reading that log while a flow runs.
 *
 * - withStatementLog() adds the logging flags to the database service's command in the Compose
 *   model, so every query the app sends is written to the container's log. When the service
 *   has no command, statementLogFromImage() first finds out what its image runs.
 * - openQueryLog() checks, once the database is up, that the log is on and can be read.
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
 * - A command that starts with `postgres` or with a flag (`-c …`), which the official image and
 *   the images built on it take: the flags go after the service's own, so they win.
 * - No command: the container runs whatever its image says (the image's CMD). In Compose,
 *   setting `command` replaces that CMD entirely, so pairrun must not guess it: an image whose
 *   CMD is a start script, or `postgres` with flags of its own, would lose them and might not
 *   start at all. `imageCommand` is the image's real CMD (statementLogFromImage() below reads
 *   it). Only when it starts with `postgres` (or a flag) is the command set, to that CMD plus
 *   the flags. When it's something else, or isn't known, the service is left alone.
 * - Anything else (a script of the service's own), or a service with its own entrypoint, is
 *   left alone: pairrun can't know where flags would go.
 *
 * A service that's left alone means the probe is off, with a reason that says which flags to
 * add by hand.
 */
export function withStatementLog(
  model: ComposeModel,
  service: string,
  imageCommand?: readonly string[],
): StatementLogRewrite {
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
  if (hasNoCommand(command)) {
    if (imageCommand === undefined) {
      return {
        model,
        on: false,
        reason: leftAlone(
          service,
          "has no command, and pairrun doesn't know what its image runs when it starts",
        ),
      };
    }
    const [first] = imageCommand;
    if (first === undefined || !takesFlags(first)) {
      const what = first === undefined ? 'no start command pairrun can add to' : `"${first}"`;
      return {
        model,
        on: false,
        reason: leftAlone(service, `uses an image with its own start command (${what})`),
      };
    }
    own = imageCommand;
  } else if (isWords(command)) {
    const [first = ''] = command;
    if (takesFlags(first)) own = command;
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

/** A missing, null or empty command: the container runs its image's own (the image's CMD). */
function hasNoCommand(command: unknown): boolean {
  return (
    command === undefined || command === null || (Array.isArray(command) && command.length === 0)
  );
}

/**
 * Whether a command that starts with `first` is one pairrun can put flags after: `postgres`
 * itself, or a flag, which the official image's entrypoint puts `postgres` in front of.
 */
function takesFlags(first: string): boolean {
  return first === 'postgres' || first.startsWith('-');
}

/**
 * Whether withStatementLog() needs the image's CMD to decide about `service`: it does when
 * the service exists, has no entrypoint of its own and no command.
 */
export function needsImageCommand(model: ComposeModel, service: string): boolean {
  const current = model.services[service];
  if (current === undefined) return false;
  if (current['entrypoint'] !== undefined && current['entrypoint'] !== null) return false;
  return hasNoCommand(current['command']);
}

/** How statementLogFromImage() looks at images. AppSide passes docker; tests pass fakes. */
export interface ImageSource {
  /**
   * The start command (CMD) of an image that is on this machine: `[]` when the image has
   * none, undefined when the image isn't here or docker can't say.
   */
  readonly command: (image: string) => Promise<readonly string[] | undefined>;
  /** Downloads the service's image, as `docker compose up` would. Rejects when it can't. */
  readonly pull: (service: string) => Promise<void>;
}

/**
 * withStatementLog() for a database service without a command: finds out what the service's
 * image runs when it starts, and adds the flags only when that is Postgres.
 *
 * How the image's CMD is learned:
 * 1. `docker image inspect` reads it from the image on this machine. That takes a few
 *    milliseconds and changes nothing.
 * 2. If the image isn't on this machine yet (the usual case on a fresh CI machine), it's
 *    downloaded first with `docker compose pull <service>`. `docker compose up` would download
 *    it a moment later anyway, so this costs no extra time. Then step 1 again.
 *
 * So a service that uses the official `postgres` image, or an image built on it, gets the
 * statement log with no extra setup.
 *
 * When the CMD can't be learned, nothing is guessed: the service stays exactly as the Compose
 * file has it, and the probe is off with a reason. That happens when the image can't be
 * downloaded (`up` will then say why), when the service says `pull_policy: never`, or when the
 * service builds its image and the image hasn't been built. Never rejects.
 */
export async function statementLogFromImage(
  model: ComposeModel,
  service: string,
  images: ImageSource,
): Promise<StatementLogRewrite> {
  const current = model.services[service];
  const image = current?.image;
  if (current === undefined || image === undefined) return withStatementLog(model, service);
  try {
    let command = await images.command(image);
    if (command === undefined) {
      if (current.build !== undefined) {
        return { model, on: false, reason: unknownImage(service, "its image hasn't been built") };
      }
      const policy = current['pull_policy'];
      if (policy === 'never' || policy === 'build') {
        return {
          model,
          on: false,
          reason: unknownImage(
            service,
            `the image ${image} isn't on this machine and its pull_policy is "${policy}"`,
          ),
        };
      }
      await images.pull(service);
      command = await images.command(image);
    }
    if (command === undefined) {
      return { model, on: false, reason: unknownImage(service, `docker couldn't read ${image}`) };
    }
    return withStatementLog(model, service, command);
  } catch (error) {
    return { model, on: false, reason: unknownImage(service, describe(error)) };
  }
}

/** Why a command-less service was left alone: its image's CMD couldn't be learned. */
function unknownImage(service: string, why: string): string {
  return `pairrun couldn't find out what the "${service}" service's image runs when it starts (${why}), so it left the service alone and the database probe is off for this comparison. To count queries, give the service "command: postgres" in the Compose file (pairrun then adds its logging flags), or add these flags to the Postgres command it runs: ${flagsByHand()}`;
}

/**
 * The settings among POSTGRES_LOG_FLAGS that older Postgres doesn't have. Postgres refuses to
 * start with a setting it doesn't know: `compute_query_id` came with 14,
 * `log_parameter_max_length` with 13.
 */
const NEWER_SETTING =
  /unrecognized configuration parameter "(?:compute_query_id|log_parameter_max_length)"/;

/**
 * The message for a database that didn't start because it is too old for pairrun's logging
 * flags (Postgres 13 or older), or undefined when `tail` (the services' last log lines)
 * doesn't show that.
 *
 * Without this, the user would only see "docker compose up failed", with Postgres's FATAL
 * line somewhere in the log tail. pairrun needs Postgres 15 anyway (database.ts checks the
 * version, but only once it can connect, and this server never comes up).
 */
export function tooOldForStatementLog(
  service: string,
  tail: readonly string[],
): string | undefined {
  if (!tail.some((line) => NEWER_SETTING.test(line))) return undefined;
  return `pairrun needs Postgres 15 or newer; the "${service}" service runs an older one, which doesn't know the logging settings pairrun adds. Use a newer image for the database service, such as postgres:17.`;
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
  /** How long check() waits for each of its markers before it sends the next, in ms. Default 250. */
  readonly checkWaitMs?: number;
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

/**
 * check() sends a marker, waits this long for it to show up in the followed log, and sends
 * the next one if it didn't: `docker logs` takes a moment to attach, and what was logged
 * before that never arrives.
 */
const CHECK_WAIT_MS = 250;
/** How many markers check() sends before it gives up: 20 × 250 ms is 5 s. */
const CHECK_ATTEMPTS = 20;
/**
 * How many followers in a row may end without one marker having been read through them
 * before QueryLog stops starting new ones.
 */
const MAX_FAILED_FOLLOWERS = 2;
/** How much of a follower's first stderr output is kept, to find docker's own error in. */
const HEAD_LENGTH = 400;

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

/** A follower process and how it's doing. */
interface Following {
  readonly child: LogFollower;
  ended: boolean;
  /** Whether a marker has been read through this follower: proof that it delivers the log. */
  read: boolean;
  /**
   * The first few hundred characters it printed on stderr. When `docker logs` can't read a
   * log it says why there and ends, so its message is at the very start.
   */
  head: string;
}

/**
 * Follows one database container's log and turns each run's part of it into RunQueries.
 *
 * The follower starts with the QueryLog, well before the first run, and stays for the whole
 * comparison (`docker logs --follow` goes on through `docker pause`). check() proves once
 * that the log really arrives. If the follower has ended, ensureFollowing() starts it again:
 * that is called between runs, never inside one, because starting docker takes CPU time the
 * run being measured would be charged for. After two followers in a row that delivered
 * nothing, it gives up (`gaveUp` says why) and runs get no query data.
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
  /** Followers in a row that ended (or couldn't start) without a marker read through them. */
  #failedFollowers = 0;
  /** What docker said when a follower failed last, if it said anything. */
  #dockerSaid: string | undefined;
  #gaveUp: string | undefined;
  /**
   * The latest text the app sent for each shape (spec §13 D3.4), for EXPLAIN after the runs.
   * In memory only, never saved: a text can hold values.
   */
  readonly #samples = new Map<string, string>();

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

  /** The latest text the app sent for a shape, if the log has shown one (D3.4). */
  sample(shape: string): string | undefined {
    return this.#samples.get(shape);
  }

  /**
   * Why QueryLog stopped starting followers, once it has: plain words for the run log.
   * undefined while it's still reading, or still trying to.
   */
  get gaveUp(): string | undefined {
    return this.#gaveUp;
  }

  /**
   * What `docker logs` itself printed when a follower failed last, such as "Error response
   * from daemon: configured logging driver does not support reading". undefined when it
   * printed no error.
   */
  get dockerSaid(): string | undefined {
    return this.#dockerSaid;
  }

  /**
   * Proves that the database's log can be read: sends markers on pairrun's connection until
   * one shows up in the followed log. Resolves with true when one did; false when the
   * follower ended, a marker query failed, or nothing came for about 5 s. Never rejects.
   *
   * Called once, before any run. Without it, a log that can't be followed (the service's
   * logging driver is `none`, say) would only show as runs that have no query data, with no
   * reason given anywhere.
   */
  async check(): Promise<boolean> {
    if (this.#stopped || this.#recording !== undefined) return false;
    const recording = this.#newRecording();
    this.#recording = recording;
    const waitMs = this.#options.checkWaitMs ?? CHECK_WAIT_MS;
    const sent: string[] = [];
    try {
      for (let index = 0; index < CHECK_ATTEMPTS; index += 1) {
        if (this.#following === undefined || this.#following.ended) return false;
        const sql = this.#reader.markerSql(recording.run, index);
        await this.#options.mark(sql);
        sent.push(sql);
        // Any of the markers will do: an earlier one may only arrive now.
        if ((await this.#untilLogged(recording, sent, waitMs)) !== undefined) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      recording.closed = true;
      this.#release(recording);
    }
  }

  /**
   * Starts the follower again if it has ended, unless that has just failed twice in a row
   * (then `gaveUp` says why). Call it between runs, with some time to go before the next
   * one: docker takes a moment to attach, and its start-up must not land in a measured run.
   */
  ensureFollowing(): void {
    if (this.#stopped || this.#gaveUp !== undefined) return;
    if (this.#following !== undefined && !this.#following.ended) return;
    if (this.#failedFollowers >= MAX_FAILED_FOLLOWERS) {
      const said = this.#dockerSaid === undefined ? '' : ` (docker said: ${this.#dockerSaid})`;
      this.#gaveUp = `"docker logs" on the database's container ended ${String(this.#failedFollowers)} times in a row without delivering the log${said}`;
      return;
    }
    this.#follow();
  }

  /**
   * Starts recording a run: from here until finish(), the log's text is kept. Sends the run's
   * first marker, which opens the stretch before the first step.
   *
   * Never starts a process: this is called inside the measured part of a run. If the follower
   * has ended, the run simply has no query data, and ensureFollowing() deals with it before
   * the next run.
   */
  beginRun(): QueryRecorder {
    const recording = this.#newRecording();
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

  #newRecording(): Recording {
    return {
      run: randomBytes(6).toString('hex'),
      marks: [],
      answers: [],
      last: Promise.resolve(true),
      waiting: 0,
      text: { stdout: '', stderr: '' },
      closed: false,
      onChange: undefined,
    };
  }

  /** Starts the follower and keeps what it prints while a run is recording. */
  #follow(): void {
    const { container, env } = this.#options;
    let child: LogFollower;
    try {
      child = (this.#options.spawn ?? followDockerLogs)(container, env);
    } catch (error) {
      // No docker to run: runs get no query data.
      this.#failedFollowers += 1;
      this.#dockerSaid = describe(error);
      return;
    }
    const following: Following = { child, ended: false, read: false, head: '' };
    this.#following = following;
    const ended = (error?: Error): void => {
      // 'error' and 'close' can both come for one process, and stop() ends it first: once only.
      if (following.ended) return;
      following.ended = true;
      if (!following.read) {
        this.#failedFollowers += 1;
        // docker's own messages start with "Error" ("Error response from daemon: …"); a
        // Postgres log line never does, so no SQL text can end up in this.
        const said = /^Error\b[^\n]*/m.exec(following.head)?.[0];
        this.#dockerSaid = said ?? (error instanceof Error ? error.message : undefined);
      }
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
        if (name === 'stderr' && following.head.length < HEAD_LENGTH) {
          following.head += chunk.slice(0, HEAD_LENGTH - following.head.length);
        }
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
      const stream = await this.#untilLogged(recording, [needle]);
      this.#release(recording);
      if (stream === undefined) return undefined;
      const statements = this.#reader.parsePostgresLog(recording.text[stream]);
      return this.#reader.runQueries(statements, {
        run: recording.run,
        marks: recording.marks.map((mark) => ({ ...mark })),
        requests,
        samples: this.#samples,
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
   * Waits until the whole line holding one of the `needles` (a marker's SQL; finish() passes
   * the closing marker's) has arrived on one of the streams, and resolves with that stream's
   * name. The answer to the marker query can come back before docker has passed the log line
   * on, and the line can arrive in pieces. Resolves with undefined when none has come after
   * the timeout, or the follower has ended.
   */
  #untilLogged(
    recording: Recording,
    needles: readonly string[],
    timeoutMs = this.#options.closingMarkerTimeoutMs ?? CLOSING_MARKER_TIMEOUT_MS,
  ): Promise<StreamName | undefined> {
    return new Promise((resolve) => {
      const done = (stream: StreamName | undefined): void => {
        clearTimeout(timer);
        recording.onChange = undefined;
        if (stream !== undefined && this.#following !== undefined) {
          // A marker came through: this follower works, and earlier failures are forgotten.
          this.#following.read = true;
          this.#failedFollowers = 0;
        }
        resolve(stream);
      };
      const timer = setTimeout(() => {
        done(undefined);
      }, timeoutMs);
      const check = (): void => {
        for (const name of ['stderr', 'stdout'] as const) {
          const text = recording.text[name];
          for (const needle of needles) {
            // From the end: the closing marker is among the last lines.
            const at = text.lastIndexOf(needle);
            if (at !== -1 && text.includes('\n', at + needle.length)) {
              done(name);
              return;
            }
          }
        }
        if (this.#following === undefined || this.#following.ended) done(undefined);
      };
      recording.onChange = check;
      check();
    });
  }
}

/** What openQueryLog() needs to know about one side's database. */
export interface OpenQueryLogOptions {
  /** The database service's name, for the reasons. */
  readonly service: string;
  /** Reads one Postgres setting with SHOW (DatabaseSnapshots.show). */
  readonly show: (name: string) => Promise<string | undefined>;
  /** The IDs of the service's running containers. */
  readonly containers: () => Promise<readonly string[]>;
  /** Everything QueryLog needs except the container, which openQueryLog() looks up. */
  readonly queryLog: Omit<QueryLogOptions, 'container'>;
}

/** What openQueryLog() found: a QueryLog that is reading the log, or why there is none. */
export type OpenedQueryLog =
  | { readonly on: true; readonly queryLog: QueryLog }
  | { readonly on: false; readonly reason: string };

/**
 * Starts reading a database's log once pairrun is connected to it (spec D3), after checking
 * three things. Each one that fails means the probe is off, with a reason for the run log:
 *
 * 1. `SHOW log_min_duration_statement` answers `0`. The flags were added to the command, but
 *    an image may not pass them on to Postgres.
 * 2. The service has a running container to read the log from.
 * 3. A marker pairrun sends really shows up in what `docker logs` delivers (QueryLog.check).
 *    With the service's logging driver set to `none`, for one, it never would.
 *
 * All of this runs before the first run, so none of it is measured. Never rejects: the
 * database probe is an extra, and a comparison goes on without it.
 */
export async function openQueryLog(options: OpenQueryLogOptions): Promise<OpenedQueryLog> {
  const { service } = options;
  try {
    const logged = await options.show('log_min_duration_statement');
    if (logged !== '0') {
      return {
        on: false,
        reason: `the "${service}" database didn't start with its statement log on (log_min_duration_statement is ${logged ?? 'not set'}, not 0), so its image doesn't seem to pass the command's flags on to Postgres`,
      };
    }
    const [container] = await options.containers();
    if (container === undefined) {
      return {
        on: false,
        reason: `the "${service}" service has no running container to read the log from`,
      };
    }
    const queryLog = new QueryLog({ ...options.queryLog, container });
    if (await queryLog.check()) return { on: true, queryLog };
    queryLog.stop();
    const said = queryLog.dockerSaid === undefined ? '' : `: ${queryLog.dockerSaid}`;
    return {
      on: false,
      reason: `pairrun couldn't read the "${service}" database's log with "docker logs"${said} (is the service's logging driver "none", or another one docker can't read from?)`,
    };
  } catch (error) {
    return {
      on: false,
      reason: `pairrun couldn't read the "${service}" database's log: ${describe(error)}`,
    };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
