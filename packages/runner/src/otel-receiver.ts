/**
 * The OTLP receiver (spec §13 D6): one per side, in pairrun's process. One TCP
 * port speaks HTTP/1.1 and cleartext HTTP/2, so OTLP over HTTP (protobuf or
 * JSON) and over gRPC all reach it. Spans are only kept while a run is being
 * recorded, in memory, and thrown away once the run has been read.
 *
 * The same port carries the control channel of pairrun's preload for server
 * coverage (B6h): the preload keeps `GET /pairrun/v1/coverage` open, and is
 * answered when pairrun wants coverage started or taken.
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttp2Server,
  type Http2ServerRequest,
  type Http2ServerResponse,
} from 'node:http2';
import { createServer as createNetServer, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { gunzipSync } from 'node:zlib';

import {
  decodeTraceJson,
  decodeTraceProtobuf,
  type QueryMark,
  type RequestWindow,
  type Span,
  spansToRun,
  type SpanRun,
  type SpanRunOptions,
  type V8CpuProfile,
  type V8SamplingHeapProfile,
} from '@pairrun/probes';

/** Largest request body taken. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Most spans one run keeps (a runaway app can't fill pairrun's memory). */
const MAX_RUN_SPANS = 200_000;

const TRACE_PATHS = new Set([
  '/v1/traces',
  '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
]);
/** Accepted and dropped, so an exporter doesn't retry them. */
const DROPPED_PATHS = new Set([
  '/v1/metrics',
  '/v1/logs',
  '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
  '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
]);
export const COVERAGE_PATH = '/pairrun/v1/coverage';

/** The flush wait after a run (D6d). */
export const FLUSH = { quietMs: 150, minMs: 250, maxMs: 2000 } as const;

type AnyRequest = IncomingMessage | Http2ServerRequest;
/** What both HTTP/1 and HTTP/2 (compatibility API) responses offer. */
interface AnyResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(data?: string | Uint8Array): unknown;
  destroy(): unknown;
  addTrailers?(headers: Record<string, string>): unknown;
}

/** What the preload sent for one process after "take" (B6h). */
export interface RawServerCoverage {
  readonly pid: number;
  /** Per script URL, the [start, end) offsets of every function that ran at least once. */
  readonly scripts: readonly {
    readonly url: string;
    readonly ran: readonly (readonly [number, number])[];
  }[];
  /** App scripts that were loaded, whether or not anything in them ran. */
  readonly loaded: readonly string[];
  /**
   * The run's CPU profile (F3), when `start` asked for one: V8's nodes with their sample counts
   * (the samples list itself is dropped in the app's process).
   */
  readonly profile?: V8CpuProfile;
}

/** Commands of the control channel that every process answers (§13 D4.3, F4). */
export type ControlQuestion = 'heap' | 'heap-sampling-start' | 'heap-sampling-take';

/** What a process answered: its pid and the command's own fields. */
export interface ControlAnswer {
  readonly pid: number;
  readonly reply: ControlQuestion;
  /** `heap`: the used JS heap after garbage collection, bytes. */
  readonly bytes?: number;
  /** `heap-sampling-take`: the live samples' tree. */
  readonly profile?: V8SamplingHeapProfile;
  /** `heap-sampling-take`: the function ranges of the app's scripts, to place functions. */
  readonly scripts?: readonly {
    readonly url: string;
    readonly ranges: readonly (readonly [number, number])[];
  }[];
}

/** Records one run's spans. Made by OtelReceiver.beginRun(). */
export interface SpanRecorder {
  /** What happens from here on belongs to `step` (`''` outside steps). */
  mark(step: string): void;
  /** Ends the recording (after the flush wait) and resolves with the run's queries and calls. Never rejects. */
  finish(requests: readonly RequestWindow[]): Promise<SpanRun | undefined>;
}

interface Poller {
  readonly response: AnyResponse;
  readonly pid: number;
}

export interface OtelReceiverOptions {
  /** Addresses to listen on; the first decides the port, the others must take the same one. */
  readonly hosts: readonly string[];
  /** For spansToRun: everything but the marks and requests. */
  readonly run: Omit<SpanRunOptions, 'marks' | 'requests' | 'ownHosts'> & {
    readonly ownHosts?: readonly string[];
  };
  /** Clock, for tests. */
  readonly now?: () => number;
}

export class OtelReceiver {
  readonly port: number;
  /** The addresses it listens on (a host that couldn't be bound isn't here). */
  readonly hosts: readonly string[];
  readonly #servers: Server[];
  readonly #options: OtelReceiverOptions;
  readonly #now: () => number;
  /** Spans of the run being recorded; undefined between runs. */
  #recording: Span[] | undefined;
  #lastSpanAt = 0;
  #everReceived = false;
  /** The app's own address, once known (its calls to itself aren't outgoing calls). */
  #appHosts: string[] = [];
  readonly #pollers = new Set<Poller>();
  #coverageWaiters: ((coverage: RawServerCoverage) => void)[] = [];
  #answerWaiters: ((answer: ControlAnswer) => void)[] = [];
  /**
   * The processes the control channel knows: each one that started listening, until one fails
   * to answer. A question waits (a little) for all of them to be listening again.
   */
  readonly #known = new Set<number>();
  /** Open connections, closed by close(). */
  readonly #sockets: Set<Socket>;

  private constructor(
    port: number,
    hosts: string[],
    servers: Server[],
    options: OtelReceiverOptions,
    sockets: Set<Socket>,
  ) {
    this.#sockets = sockets;
    this.port = port;
    this.hosts = hosts;
    this.#servers = servers;
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Starts listening. Throws when the first host can't be bound; later hosts are skipped when they can't. */
  static async start(options: OtelReceiverOptions): Promise<OtelReceiver> {
    const [first, ...rest] = options.hosts;
    if (first === undefined)
      throw new Error('pairrun: the OpenTelemetry receiver needs an address');
    /** Set once listening: a request before that gets 503. */
    const ready: { receiver?: OtelReceiver } = {};
    const handle = (request: AnyRequest, reply: ServerResponse | Http2ServerResponse): void => {
      const response = reply as unknown as AnyResponse;
      const { receiver } = ready;
      if (receiver !== undefined) receiver.#handle(request, response);
      else respond(response, false, 503);
    };
    const http1 = createHttpServer({ maxHeaderSize: 64 * 1024 }, handle);
    const http2 = createHttp2Server({}, handle);
    const sockets = new Set<Socket>();
    const makeServer = (): Server =>
      createNetServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => undefined);
        socket.once('data', (chunk: Buffer) => {
          socket.pause();
          if (chunk.subarray(0, 4).toString('latin1') === 'PRI ') {
            // HTTP/2 reads a net socket's handle directly, past what was already read here,
            // so it gets a stream that replays the first bytes.
            http2.emit('connection', replaying(socket, chunk));
          } else {
            socket.unshift(chunk);
            http1.emit('connection', socket);
            socket.resume();
          }
        });
      });
    const listen = (server: Server, host: string, port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port, exclusive: true }, () => {
          server.off('error', reject);
          const address = server.address();
          resolve(typeof address === 'object' && address !== null ? address.port : port);
        });
      });
    const servers: Server[] = [];
    const firstServer = makeServer();
    const port = await listen(firstServer, first, 0);
    servers.push(firstServer);
    const hosts = [first];
    for (const host of rest) {
      const server = makeServer();
      try {
        await listen(server, host, port);
        servers.push(server);
        hosts.push(host);
      } catch {
        server.close();
      }
    }
    for (const server of servers) server.unref();
    const receiver = new OtelReceiver(port, hosts, servers, options, sockets);
    ready.receiver = receiver;
    return receiver;
  }

  /** Has any span arrived since the receiver started? */
  get everReceived(): boolean {
    return this.#everReceived;
  }

  /** How many preloaded processes are waiting for a coverage command. */
  get coverageClients(): number {
    return this.#pollers.size;
  }

  /** The app's own address (`127.0.0.1:3001`), once it has one. */
  setAppHosts(hosts: readonly string[]): void {
    this.#appHosts = [...hosts];
  }

  /** Starts recording one run. Only one run records at a time. */
  beginRun(overrides: { readonly logOn?: boolean } = {}): SpanRecorder {
    const spans: Span[] = [];
    this.#recording = spans;
    // The run's start: what comes before the first step, or in a flow with none, belongs to it.
    const marks: QueryMark[] = [{ index: 0, step: '', sentAt: this.#now() }];
    let finished = false;
    return {
      mark: (step) => {
        if (!finished) marks.push({ index: marks.length, step, sentAt: this.#now() });
      },
      finish: async (requests) => {
        if (finished) return undefined;
        finished = true;
        try {
          const closedAt = this.#now();
          marks.push({ index: marks.length, step: '', sentAt: closedAt });
          if (this.#everReceived) await this.#flushWait(closedAt);
          if (this.#recording === spans) this.#recording = undefined;
          const own = [
            ...this.hosts.map(
              (host) => `${host.includes(':') ? `[${host}]` : host}:${String(this.port)}`,
            ),
            `host.docker.internal:${String(this.port)}`,
            ...this.#appHosts,
            ...(this.#options.run.ownHosts ?? []),
          ];
          return spansToRun(spans, {
            ...this.#options.run,
            ...overrides,
            marks,
            requests,
            ownHosts: own,
          });
        } catch {
          return undefined;
        }
      },
    };
  }

  /**
   * Sends `command` to every preloaded process waiting on the control channel (B6h). For
   * `take`, resolves with what each sent back within `timeoutMs`; for `start`, once each has
   * been told.
   */
  async coverage(
    command: 'start' | 'take',
    timeoutMs = 2000,
    options: { readonly profile?: boolean } = {},
  ): Promise<RawServerCoverage[]> {
    const pollers = [...this.#pollers];
    this.#pollers.clear();
    if (pollers.length === 0) return [];
    const results: RawServerCoverage[] = [];
    const done = new Promise<void>((resolve) => {
      if (command !== 'take') {
        resolve();
        return;
      }
      let left = pollers.length;
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
      this.#coverageWaiters.push((coverage) => {
        results.push(coverage);
        if (--left === 0) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    for (const poller of pollers) {
      try {
        poller.response.writeHead(200, { 'content-type': 'application/json' });
        poller.response.end(
          JSON.stringify(options.profile === true ? { command, profile: true } : { command }),
        );
      } catch {
        // That process has gone.
      }
    }
    await done;
    if (command === 'start') {
      // Give them a moment to have started before the flow runs.
      await this.#waitForPollers(pollers.length, timeoutMs);
    }
    this.#coverageWaiters = [];
    return results;
  }

  /**
   * Asks every preloaded process on the control channel and resolves with each one's answer
   * within `timeoutMs` (§13 D4.3, F4). Waits up to a second first for as many processes as
   * answered last time to be listening again. Never rejects.
   */
  async ask(question: ControlQuestion, timeoutMs = 2000): Promise<ControlAnswer[]> {
    await this.#waitForPollers(this.#known.size, 1000);
    const pollers = [...this.#pollers];
    this.#pollers.clear();
    if (pollers.length === 0) {
      this.#known.clear();
      return [];
    }
    const answers: ControlAnswer[] = [];
    const done = new Promise<void>((resolve) => {
      let left = pollers.length;
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
      this.#answerWaiters.push((answer) => {
        if (answer.reply !== question) return;
        answers.push(answer);
        if (--left === 0) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    for (const poller of pollers) {
      try {
        poller.response.writeHead(200, { 'content-type': 'application/json' });
        poller.response.end(JSON.stringify({ command: question }));
      } catch {
        // That process has gone.
      }
    }
    await done;
    this.#answerWaiters = [];
    this.#known.clear();
    for (const answer of answers) this.#known.add(answer.pid);
    return answers;
  }

  async close(): Promise<void> {
    for (const poller of this.#pollers) poller.response.destroy();
    this.#pollers.clear();
    for (const socket of this.#sockets) socket.destroy();
    await Promise.all(
      this.#servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          }),
      ),
    );
  }

  async #waitForPollers(count: number, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.#pollers.size < count && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async #flushWait(closedAt: number): Promise<void> {
    for (;;) {
      const now = this.#now();
      const sinceClose = now - closedAt;
      if (sinceClose >= FLUSH.maxMs) return;
      if (sinceClose >= FLUSH.minMs && now - this.#lastSpanAt >= FLUSH.quietMs) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  #accept(spans: readonly Span[]): void {
    if (spans.length === 0) return;
    this.#everReceived = true;
    this.#lastSpanAt = this.#now();
    const recording = this.#recording;
    if (recording === undefined) return;
    for (const span of spans) {
      if (recording.length >= MAX_RUN_SPANS) return;
      recording.push(span);
    }
  }

  #handle(request: AnyRequest, response: AnyResponse): void {
    const path = (request.url ?? '').split('?')[0] ?? '';
    const grpc = (request.headers['content-type'] ?? '').startsWith('application/grpc');
    if (path === COVERAGE_PATH && request.method === 'GET') {
      const pid = Number(request.headers['x-pairrun-pid'] ?? 0);
      const poller: Poller = { response, pid };
      this.#pollers.add(poller);
      this.#known.add(pid);
      request.on('close', () => this.#pollers.delete(poller));
      return;
    }
    if (
      request.method !== 'POST' ||
      (!TRACE_PATHS.has(path) && !DROPPED_PATHS.has(path) && path !== COVERAGE_PATH)
    ) {
      respond(response, grpc, 404);
      return;
    }
    readBody(request)
      .then((raw) => {
        if (raw === 'too-large') {
          respond(response, grpc, 413);
          return;
        }
        let body: Buffer;
        try {
          body = unzip(raw, request.headers['content-encoding']);
        } catch {
          respond(response, grpc, 400);
          return;
        }
        if (path === COVERAGE_PATH) {
          try {
            const sent = JSON.parse(body.toString('utf8')) as unknown;
            if (typeof (sent as Partial<ControlAnswer>).reply === 'string') {
              for (const waiter of this.#answerWaiters) waiter(sent as ControlAnswer);
            } else {
              for (const waiter of this.#coverageWaiters) waiter(sent as RawServerCoverage);
            }
          } catch {
            // A broken report is no report.
          }
          respond(response, false, 200);
          return;
        }
        if (DROPPED_PATHS.has(path)) {
          respond(response, grpc, 200);
          return;
        }
        let spans: Span[];
        try {
          spans = grpc
            ? grpcMessages(body, request.headers['grpc-encoding']).flatMap((m) =>
                decodeTraceProtobuf(m),
              )
            : (request.headers['content-type'] ?? '').includes('json')
              ? decodeTraceJson(JSON.parse(body.toString('utf8')))
              : decodeTraceProtobuf(body);
        } catch {
          respond(response, grpc, 400);
          return;
        }
        this.#accept(spans);
        respond(response, grpc, 200, (request.headers['content-type'] ?? '').includes('json'));
      })
      .catch(() => {
        respond(response, grpc, 400);
      });
  }
}

function readBody(request: AnyRequest): Promise<Buffer | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    request.on('end', () => {
      resolve(tooLarge ? 'too-large' : Buffer.concat(chunks));
    });
    request.on('error', reject);
  });
}

function unzip(body: Buffer, encoding: string | string[] | undefined): Buffer {
  const value = Array.isArray(encoding) ? encoding[0] : encoding;
  return value === 'gzip' ? gunzipSync(body, { maxOutputLength: MAX_BODY_BYTES }) : body;
}

/** The messages of a gRPC request body: each is a flag byte, a 4-byte length and the message. */
export function grpcMessages(body: Buffer, encoding: string | string[] | undefined): Buffer[] {
  const messages: Buffer[] = [];
  let at = 0;
  while (at < body.length) {
    if (at + 5 > body.length) throw new Error('truncated gRPC frame');
    const compressed = body[at] === 1;
    const length = body.readUInt32BE(at + 1);
    const end = at + 5 + length;
    if (end > body.length) throw new Error('truncated gRPC frame');
    const message = body.subarray(at + 5, end);
    messages.push(compressed ? unzip(message, encoding ?? 'gzip') : message);
    at = end;
  }
  return messages;
}

/** gRPC status codes for the HTTP statuses used. */
const GRPC_STATUS: Readonly<Record<number, string>> = { 200: '0', 400: '3', 404: '12', 413: '8' };

function respond(response: AnyResponse, grpc: boolean, status: number, json = false): void {
  try {
    if (grpc) {
      response.writeHead(200, { 'content-type': 'application/grpc' });
      response.addTrailers?.({ 'grpc-status': GRPC_STATUS[status] ?? '13' });
      // An empty message: no flag, zero length.
      if (status === 200) response.end(Buffer.from([0, 0, 0, 0, 0]));
      else response.end();
      return;
    }
    if (status === 200) {
      response.writeHead(200, {
        'content-type': json ? 'application/json' : 'application/x-protobuf',
      });
      if (json) response.end('{}');
      else response.end();
      return;
    }
    response.writeHead(status);
    response.end();
  } catch {
    // The client has gone.
  }
}

/** A stream that gives `first`, then everything `socket` reads, and writes to `socket`. */
function replaying(socket: Socket, first: Buffer): Duplex {
  const stream = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      socket.write(chunk, callback);
    },
    final(callback) {
      socket.end(callback);
    },
    destroy(error, callback) {
      socket.destroy(error ?? undefined);
      callback(error);
    },
  });
  stream.push(first);
  socket.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) socket.pause();
  });
  socket.on('end', () => stream.push(null));
  socket.on('close', () => stream.destroy());
  return stream;
}

/** The variable pairrun's preload reads the receiver's address from (D6c). */
export const OTEL_URL_ENV = 'PAIRRUN_OTEL_URL';

/**
 * What the app gets so its OpenTelemetry exporter sends to the receiver (spec §13 D6b):
 * `host` is how the app reaches this machine (`127.0.0.1`, or `host.docker.internal`).
 */
export function otelEnvironment(host: string, port: number): Record<string, string> {
  const base = `http://${host}:${String(port)}`;
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: base,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${base}/v1/traces`,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_TRACES_SAMPLER: 'always_on',
    OTEL_BSP_SCHEDULE_DELAY: '100',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_LOGS_EXPORTER: 'none',
    OTEL_SDK_DISABLED: 'false',
    [OTEL_URL_ENV]: base,
    // The preload's control channel (B6h, D4.3, F3, F4): coverage, profiles, the heap.
    PAIRRUN_CONTROL: '1',
  };
}
