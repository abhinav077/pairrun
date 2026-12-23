import { request as httpRequest } from 'node:http';
import { connect } from 'node:http2';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { encodeTraceJson, SPAN_KIND, type Span } from '@pairrun/probes';

import { COVERAGE_PATH, grpcMessages, OtelReceiver, otelEnvironment } from './otel-receiver.js';

const receivers: OtelReceiver[] = [];
afterEach(async () => {
  await Promise.all(receivers.splice(0).map((r) => r.close()));
});

async function start(): Promise<OtelReceiver> {
  const receiver = await OtelReceiver.start({
    hosts: ['127.0.0.1'],
    run: { logOn: false, roots: [] },
  });
  receivers.push(receiver);
  return receiver;
}

function query(start: number, sql: string): Span {
  return {
    traceId: 'aa',
    spanId: `${String(start)}${sql.length.toString(16)}`,
    name: 'q',
    kind: SPAN_KIND.client,
    start,
    end: start + 1,
    attributes: { 'db.system.name': 'sqlite', 'db.query.text': sql },
    error: false,
    scope: 'app',
  };
}

/** The same request as protobuf, written by hand: one resource, one scope, the given spans. */
function protobuf(spans: readonly Span[]): Buffer {
  const varint = (n: number | bigint): number[] => {
    let v = BigInt(n);
    const out: number[] = [];
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v !== 0n) b |= 0x80;
      out.push(b);
    } while (v !== 0n);
    return out;
  };
  const field = (n: number, bytes: number[]): number[] => [
    ...varint((n << 3) | 2),
    ...varint(bytes.length),
    ...bytes,
  ];
  const str = (n: number, s: string): number[] => field(n, [...Buffer.from(s)]);
  const fixed = (n: number, ms: number): number[] => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(Math.round(ms * 1e6)));
    return [...varint((n << 3) | 1), ...b];
  };
  const kv = (k: string, v: string): number[] => field(9, [...str(1, k), ...field(2, str(1, v))]);
  const spanBytes = spans.map((s) =>
    field(2, [
      ...field(1, [...Buffer.from(s.traceId, 'hex')]),
      ...field(2, [...Buffer.from(s.spanId.padStart(2, '0'), 'hex')]),
      ...str(5, s.name),
      ...varint((6 << 3) | 0),
      ...varint(s.kind),
      ...fixed(7, s.start),
      ...fixed(8, s.end),
      ...Object.entries(s.attributes).flatMap(([k, v]) => kv(k, String(v))),
    ]),
  );
  return Buffer.from(field(1, field(2, [...field(1, str(1, 'proto-scope')), ...spanBytes.flat()])));
}

function post(
  port: number,
  path: string,
  body: Buffer | string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; type?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
          ...(res.headers['content-type'] === undefined
            ? {}
            : { type: res.headers['content-type'] }),
        });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function grpc(
  port: number,
  path: string,
  message: Buffer,
  compress = false,
): Promise<{ status: string | undefined; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = connect(`http://127.0.0.1:${String(port)}`);
    client.on('error', reject);
    const payload = compress ? gzipSync(message) : message;
    const frame = Buffer.alloc(5 + payload.length);
    frame[0] = compress ? 1 : 0;
    frame.writeUInt32BE(payload.length, 1);
    payload.copy(frame, 5);
    const stream = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/grpc',
      ...(compress ? { 'grpc-encoding': 'gzip' } : {}),
    });
    const chunks: Buffer[] = [];
    let status: string | undefined;
    stream.on('trailers', (trailers) => {
      status = String((trailers as Record<string, unknown>)['grpc-status']);
    });
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => {
      client.close();
      resolve({ status, data: Buffer.concat(chunks) });
    });
    stream.on('error', reject);
    stream.end(frame);
  });
}

describe('OtelReceiver', () => {
  it('keeps the spans of a recorded run, from JSON, protobuf, gzip and gRPC', async () => {
    const receiver = await start();
    const recorder = receiver.beginRun();
    recorder.mark('list');
    const now = Date.now();
    const json = await post(
      receiver.port,
      '/v1/traces',
      encodeTraceJson([query(now, 'select a from json_t')]),
      {
        'content-type': 'application/json',
      },
    );
    expect(json).toMatchObject({ status: 200, body: '{}', type: 'application/json' });
    const proto = await post(
      receiver.port,
      '/v1/traces',
      protobuf([query(now + 1, 'select a from proto_t')]),
      {
        'content-type': 'application/x-protobuf',
      },
    );
    expect(proto).toMatchObject({ status: 200, body: '', type: 'application/x-protobuf' });
    const zipped = await post(
      receiver.port,
      '/v1/traces',
      gzipSync(protobuf([query(now + 2, 'select a from gzip_t')])),
      { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' },
    );
    expect(zipped.status).toBe(200);
    const viaGrpc = await grpc(
      receiver.port,
      '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
      protobuf([query(now + 3, 'select a from grpc_t')]),
    );
    expect(viaGrpc.status).toBe('0');
    expect([...viaGrpc.data]).toEqual([0, 0, 0, 0, 0]);
    const compressed = await grpc(
      receiver.port,
      '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
      protobuf([query(now + 4, 'select a from grpc_gzip_t')]),
      true,
    );
    expect(compressed.status).toBe('0');
    expect(receiver.everReceived).toBe(true);
    const run = await recorder.finish([]);
    expect(run?.queries?.steps[0]?.queries.map((q) => q.sql)).toEqual([
      'select a from grpc_gzip_t',
      'select a from grpc_t',
      'select a from gzip_t',
      'select a from json_t',
      'select a from proto_t',
    ]);
    expect(run?.systems).toEqual({ sqlite: 'app' });
  });

  it('keeps the spans of a flow without steps, and of what comes before the first one', async () => {
    const receiver = await start();
    // The wait keeps the query and the mark after it out of the same millisecond.
    const send = async (sql: string): Promise<void> => {
      await post(receiver.port, '/v1/traces', encodeTraceJson([query(Date.now(), sql)]), {
        'content-type': 'application/json',
      });
      await new Promise((done) => setTimeout(done, 5));
    };
    const without = receiver.beginRun();
    await send('select a from no_step_t');
    const run = await without.finish([]);
    expect(run?.spans).toBe(1);
    expect(run?.queries?.steps.map((s) => [s.step, s.queries.map((q) => q.sql)])).toEqual([
      ['', ['select a from no_step_t']],
    ]);

    const recorder = receiver.beginRun();
    await send('select a from before_t');
    recorder.mark('list');
    await send('select a from list_t');
    const steps = (await recorder.finish([]))?.queries?.steps;
    expect(steps?.map((s) => [s.step, s.queries.map((q) => q.sql)])).toEqual([
      ['', ['select a from before_t']],
      ['list', ['select a from list_t']],
    ]);
  });

  it('drops spans outside a run, and metrics and logs', async () => {
    const receiver = await start();
    const outside = await post(
      receiver.port,
      '/v1/traces',
      encodeTraceJson([query(Date.now(), 'select 1 from t')]),
      {
        'content-type': 'application/json',
      },
    );
    expect(outside.status).toBe(200);
    expect(
      (await post(receiver.port, '/v1/metrics', '{}', { 'content-type': 'application/json' }))
        .status,
    ).toBe(200);
    const logs = await grpc(
      receiver.port,
      '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
      Buffer.alloc(0),
    );
    expect(logs.status).toBe('0');
    const recorder = receiver.beginRun();
    recorder.mark('x');
    const run = await recorder.finish([]);
    expect(run?.queries).toBeUndefined();
    expect(run?.spans).toBe(0);
  });

  it('refuses what it is not', async () => {
    const receiver = await start();
    expect((await post(receiver.port, '/elsewhere', '', {})).status).toBe(404);
    expect(
      (await post(receiver.port, '/v1/traces', 'not json', { 'content-type': 'application/json' }))
        .status,
    ).toBe(400);
    expect(
      (
        await post(receiver.port, '/v1/traces', Buffer.from([0x0a, 0x05]), {
          'content-type': 'application/x-protobuf',
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(receiver.port, '/v1/traces', 'x', { 'content-encoding': 'gzip' })).status,
    ).toBe(400);
    const tooLarge = await post(receiver.port, '/v1/traces', Buffer.alloc(16 * 1024 * 1024 + 1), {
      'content-type': 'application/x-protobuf',
    });
    expect(tooLarge.status).toBe(413);
    const badGrpc = await grpc(
      receiver.port,
      '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
      Buffer.from([0x0a, 0x09]),
    );
    expect(badGrpc.status).toBe('3');
  });

  it('waits for late spans after the run, but not without any', async () => {
    const receiver = await start();
    // Nothing ever arrived: no wait.
    const quick = receiver.beginRun();
    quick.mark('x');
    const before = Date.now();
    await quick.finish([]);
    expect(Date.now() - before).toBeLessThan(100);

    await post(receiver.port, '/v1/traces', encodeTraceJson([query(1, 'select 0 from t')]), {
      'content-type': 'application/json',
    });
    const recorder = receiver.beginRun();
    recorder.mark('x');
    const started = Date.now();
    // Sent after the flow's end, about the way a batching exporter does.
    const late = new Promise<void>((resolve) => {
      setTimeout(() => {
        void post(
          receiver.port,
          '/v1/traces',
          encodeTraceJson([query(started + 5, 'select late from t')]),
          {
            'content-type': 'application/json',
          },
        ).then(() => {
          resolve();
        });
      }, 120);
    });
    await new Promise((r) => setTimeout(r, 20));
    const run = await recorder.finish([]);
    await late;
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(run?.queries?.steps[0]?.queries[0]?.sql).toBe('select late from t');
  });

  it('sends coverage commands to waiting processes and collects what they send back', async () => {
    const receiver = await start();
    const poll = (): Promise<string> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: receiver.port,
            path: COVERAGE_PATH,
            headers: { 'x-pairrun-pid': '42' },
          },
          (res) => {
            let text = '';
            res.on('data', (c: Buffer) => (text += c.toString()));
            res.on('end', () => {
              resolve(text);
            });
          },
        );
        req.on('error', reject);
        req.end();
      });
    expect(await receiver.coverage('start')).toEqual([]);
    let command = poll();
    while (receiver.coverageClients === 0) await new Promise((r) => setTimeout(r, 5));
    const started = receiver.coverage('start', 300);
    expect(JSON.parse(await command)).toEqual({ command: 'start' });
    command = poll();
    await started;
    const taking = receiver.coverage('take');
    expect(JSON.parse(await command)).toEqual({ command: 'take' });
    const report = {
      pid: 42,
      scripts: [{ url: 'file:///app/a.js', ran: [[0, 10]] }],
      loaded: ['file:///app/b.js'],
    };
    await post(receiver.port, COVERAGE_PATH, JSON.stringify(report), {
      'content-type': 'application/json',
    });
    expect(await taking).toEqual([report]);
  });

  it('asks for a CPU profile with the coverage, and collects every answer to a question', async () => {
    const receiver = await start();
    const poll = (pid: number): Promise<string> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: receiver.port,
            path: COVERAGE_PATH,
            headers: { 'x-pairrun-pid': String(pid) },
          },
          (res) => {
            let text = '';
            res.on('data', (c: Buffer) => (text += c.toString()));
            res.on('end', () => {
              resolve(text);
            });
          },
        );
        req.on('error', reject);
        req.end();
      });
    const waitFor = async (n: number): Promise<void> => {
      while (receiver.coverageClients < n) await new Promise((r) => setTimeout(r, 5));
    };
    // Nobody listening: no answers, at once.
    expect(await receiver.ask('heap', 50)).toEqual([]);
    let first = poll(1);
    await waitFor(1);
    const started = receiver.coverage('start', 300, { profile: true });
    expect(JSON.parse(await first)).toEqual({ command: 'start', profile: true });
    await started;
    // Two processes: both are asked, and both answers come back; others are ignored.
    first = poll(1);
    const second = poll(2);
    await waitFor(2);
    const asking = receiver.ask('heap', 1000);
    expect(JSON.parse(await first)).toEqual({ command: 'heap' });
    expect(JSON.parse(await second)).toEqual({ command: 'heap' });
    const send = (answer: object): Promise<unknown> =>
      post(receiver.port, COVERAGE_PATH, JSON.stringify(answer), {
        'content-type': 'application/json',
      });
    await send({ pid: 1, reply: 'heap-sampling-take' });
    await send({ pid: 1, reply: 'heap', bytes: 1000 });
    await send({ pid: 2, reply: 'heap', bytes: 2000 });
    expect(await asking).toEqual([
      { pid: 1, reply: 'heap', bytes: 1000 },
      { pid: 2, reply: 'heap', bytes: 2000 },
    ]);
    // A process that doesn't answer is left out after the wait.
    void poll(3);
    await waitFor(1);
    expect(await receiver.ask('heap', 50)).toEqual([]);
  });
});

describe('grpcMessages', () => {
  it('splits frames and refuses a short one', () => {
    const one = Buffer.from([0, 0, 0, 0, 2, 7, 8, 0, 0, 0, 0, 0]);
    expect(grpcMessages(one, undefined).map((m) => [...m])).toEqual([[7, 8], []]);
    expect(() => grpcMessages(Buffer.from([0, 0, 0, 0, 9, 1]), undefined)).toThrow();
  });
});

describe('otelEnvironment', () => {
  it('points every exporter setting at the receiver', () => {
    const env = otelEnvironment('host.docker.internal', 4318);
    expect(env).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://host.docker.internal:4318',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://host.docker.internal:4318/v1/traces',
      OTEL_TRACES_SAMPLER: 'always_on',
      PAIRRUN_OTEL_URL: 'http://host.docker.internal:4318',
      PAIRRUN_CONTROL: '1',
    });
  });
});
