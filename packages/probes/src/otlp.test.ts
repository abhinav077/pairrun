import { describe, expect, it } from 'vitest';

import {
  decodeTraceJson,
  decodeTraceProtobuf,
  encodeTraceJson,
  OtlpDecodeError,
  SPAN_KIND,
  type Span,
} from './otlp.js';

/** A tiny protobuf writer, enough to build OTLP messages the way exporters do. */
class Writer {
  readonly parts: number[] = [];
  varint(value: bigint | number): this {
    let v = BigInt.asUintN(64, BigInt(value));
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v !== 0n) byte |= 0x80;
      this.parts.push(byte);
    } while (v !== 0n);
    return this;
  }
  tag(field: number, wire: number): this {
    return this.varint((field << 3) | wire);
  }
  bytes(field: number, data: Uint8Array | number[]): this {
    this.tag(field, 2).varint(data.length);
    this.parts.push(...data);
    return this;
  }
  string(field: number, value: string): this {
    return this.bytes(field, [...new TextEncoder().encode(value)]);
  }
  message(field: number, inner: Writer): this {
    return this.bytes(field, inner.parts);
  }
  fixed64(field: number, value: bigint): this {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, value, true);
    this.parts.push(...new Uint8Array(view.buffer));
    return this;
  }
  double(field: number, value: number): this {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    this.parts.push(...new Uint8Array(view.buffer));
    return this;
  }
  int(field: number, value: number | bigint): this {
    return this.tag(field, 0).varint(value);
  }
  done(): Uint8Array {
    return new Uint8Array(this.parts);
  }
}

const hexBytes = (hex: string): number[] => [...Buffer.from(hex, 'hex')];

function keyValue(key: string, value: Writer): Writer {
  return new Writer().string(1, key).message(2, value);
}

function protoRequest(): Uint8Array {
  const span = new Writer()
    .bytes(1, hexBytes('0af7651916cd43dd8448eb211c80319c'))
    .bytes(2, hexBytes('b7ad6b7169203331'))
    .string(3, 'trace-state-is-skipped')
    .bytes(4, hexBytes('00f067aa0ba902b7'))
    .string(5, 'SELECT shop.users')
    .int(6, SPAN_KIND.client)
    .fixed64(7, 1_700_000_000_123_456_789n)
    .fixed64(8, 1_700_000_000_125_456_789n)
    .message(9, keyValue('db.system.name', new Writer().string(1, 'mysql')))
    .message(
      9,
      keyValue('db.query.text', new Writer().string(1, 'select * from users where id = 7')),
    )
    .message(9, keyValue('code.line.number', new Writer().int(3, 42)))
    .message(9, keyValue('negative', new Writer().int(3, -5n)))
    .message(9, keyValue('ratio', new Writer().double(4, 0.25)))
    .message(9, keyValue('flag', new Writer().int(2, 1)))
    .message(
      9,
      keyValue(
        'list',
        new Writer().message(
          5,
          new Writer().message(1, new Writer().string(1, 'a')).message(1, new Writer().int(3, 2)),
        ),
      ),
    )
    .int(10, 3) // dropped_attributes_count: skipped
    .tag(16, 5); // flags (fixed32): skipped
  span.parts.push(1, 0, 0, 0);
  span
    .bytes(99, [1, 2, 3]) // an unknown field
    .message(15, new Writer().string(2, 'boom').int(3, 2));
  const scopeSpans = new Writer()
    .message(1, new Writer().string(1, 'my-otelsql').string(2, '1.0'))
    .message(2, span);
  const resourceSpans = new Writer()
    .message(1, new Writer().message(1, keyValue('service.name', new Writer().string(1, 'memos'))))
    .message(2, scopeSpans)
    .string(3, 'https://opentelemetry.io/schemas/1.26.0');
  return new Writer().message(1, resourceSpans).done();
}

describe('decodeTraceProtobuf', () => {
  it('reads every field pairrun uses and skips the rest', () => {
    const [span, ...rest] = decodeTraceProtobuf(protoRequest());
    expect(rest).toEqual([]);
    expect(span).toEqual({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      parentSpanId: '00f067aa0ba902b7',
      name: 'SELECT shop.users',
      kind: SPAN_KIND.client,
      start: 1_700_000_000_123.4568,
      end: 1_700_000_000_125.4568,
      attributes: {
        'db.system.name': 'mysql',
        'db.query.text': 'select * from users where id = 7',
        'code.line.number': 42,
        negative: -5,
        ratio: 0.25,
        flag: true,
        list: ['a', 2],
      },
      error: true,
      scope: 'my-otelsql',
    });
  });

  it('reads spans that come before their scope', () => {
    const span = new Writer()
      .bytes(2, hexBytes('01'))
      .fixed64(7, 2_000_000n)
      .fixed64(8, 1_000_000n);
    const scopeSpans = new Writer()
      .message(2, span)
      .message(1, new Writer().string(1, 'late-scope'));
    const body = new Writer().message(1, new Writer().message(2, scopeSpans)).done();
    const [only] = decodeTraceProtobuf(body);
    expect(only?.scope).toBe('late-scope');
    // An end before the start is taken as the start.
    expect(only?.end).toBe(only?.start);
  });

  it('is empty for an empty request, and refuses a broken one', () => {
    expect(decodeTraceProtobuf(new Uint8Array())).toEqual([]);
    expect(() => decodeTraceProtobuf(new Uint8Array([0x0a, 0x05, 0x01]))).toThrow(OtlpDecodeError);
    expect(() => decodeTraceProtobuf(new Uint8Array([0x0b]))).toThrow(OtlpDecodeError);
  });

  it('leaves out a span without an id or a start time', () => {
    const noStart = new Writer().bytes(2, hexBytes('02'));
    const body = new Writer()
      .message(1, new Writer().message(2, new Writer().message(2, noStart)))
      .done();
    expect(decodeTraceProtobuf(body)).toEqual([]);
  });
});

describe('decodeTraceJson', () => {
  it('reads what OpenTelemetry JS writes', () => {
    const body = {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] },
          scopeSpans: [
            {
              scope: { name: '@opentelemetry/instrumentation-mysql2', version: '0.4' },
              spans: [
                {
                  traceId: '0AF7651916CD43DD8448EB211C80319C',
                  spanId: 'b7ad6b7169203331',
                  parentSpanId: '',
                  name: 'SELECT',
                  kind: 3,
                  startTimeUnixNano: '1700000000123456789',
                  endTimeUnixNano: 1700000000124000000,
                  attributes: [
                    { key: 'db.system', value: { stringValue: 'mysql' } },
                    { key: 'db.statement', value: { stringValue: 'select 1' } },
                    { key: 'net.peer.port', value: { intValue: '3306' } },
                    { key: 'nested', value: { kvlistValue: { values: [] } } },
                    { key: 'items', value: { arrayValue: { values: [{ boolValue: false }] } } },
                  ],
                  status: { code: 'STATUS_CODE_ERROR' },
                },
                { spanId: 'aa' }, // no start: left out
              ],
            },
          ],
        },
      ],
    };
    const spans = decodeTraceJson(body);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      kind: 3,
      start: 1_700_000_000_123.4568,
      attributes: { 'db.system': 'mysql', 'net.peer.port': 3306, items: [false] },
      error: true,
      scope: '@opentelemetry/instrumentation-mysql2',
    });
    expect(spans[0]).not.toHaveProperty('parentSpanId');
    expect(spans[0]?.attributes).not.toHaveProperty('nested');
  });

  it('accepts snake_case names', () => {
    const spans = decodeTraceJson({
      resource_spans: [
        {
          scope_spans: [{ spans: [{ span_id: '01', start_time_unix_nano: '5000000', name: 'x' }] }],
        },
      ],
    });
    expect(spans).toMatchObject([{ spanId: '01', start: 5, end: 5, scope: '' }]);
  });

  it('refuses what is not an object', () => {
    expect(() => decodeTraceJson([])).toThrow(OtlpDecodeError);
    expect(() => decodeTraceJson('x')).toThrow(OtlpDecodeError);
    expect(decodeTraceJson({})).toEqual([]);
  });

  it('reads back what encodeTraceJson writes', () => {
    const span: Span = {
      traceId: 'ab',
      spanId: 'cd',
      parentSpanId: 'ef',
      name: 'GET',
      kind: SPAN_KIND.client,
      start: 1_700_000_000_000.25,
      end: 1_700_000_000_010.5,
      attributes: {
        'url.full': 'https://api.test/x',
        'http.response.status_code': 200,
        r: 0.5,
        b: true,
        l: ['a'],
      },
      error: false,
      scope: 'pairrun',
    };
    expect(decodeTraceJson(JSON.parse(encodeTraceJson([span])))).toEqual([span]);
  });
});
