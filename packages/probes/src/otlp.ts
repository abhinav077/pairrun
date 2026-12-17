/**
 * OTLP trace decoding (spec §13 D6): the spans an app's OpenTelemetry exporter
 * sends, as protobuf (`application/x-protobuf`, and gRPC's messages) or as
 * JSON. Hand-written for the trace messages only, so pairrun needs no
 * protobuf library: unknown fields are skipped by their wire type.
 *
 * The messages (opentelemetry/proto/trace/v1/trace.proto):
 *   ExportTraceServiceRequest { repeated ResourceSpans resource_spans = 1; }
 *   ResourceSpans { Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
 *   Resource { repeated KeyValue attributes = 1; }
 *   ScopeSpans { InstrumentationScope scope = 1; repeated Span spans = 2; }
 *   InstrumentationScope { string name = 1; }
 *   Span { bytes trace_id = 1; bytes span_id = 2; bytes parent_span_id = 4; string name = 5;
 *          SpanKind kind = 6; fixed64 start_time_unix_nano = 7; fixed64 end_time_unix_nano = 8;
 *          repeated KeyValue attributes = 9; Status status = 15; }
 *   Status { int32 code = 3; }   (2 = error)
 *   KeyValue { string key = 1; AnyValue value = 2; }
 *   AnyValue { oneof: string 1, bool 2, int64 3, double 4, ArrayValue 5, KeyValueList 6, bytes 7 }
 *   ArrayValue { repeated AnyValue values = 1; }
 */

/** An attribute's value; arrays keep their items, a key-value list is left out. */
export type SpanValue = string | number | boolean | readonly (string | number | boolean)[];

/** OpenTelemetry's span kinds. */
export const SPAN_KIND = {
  unspecified: 0,
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
} as const;

/** One span, as pairrun uses it. Times are ms since 1970 (fractions kept). */
export interface Span {
  /** Hex. */
  readonly traceId: string;
  /** Hex. */
  readonly spanId: string;
  /** Hex; missing for a root span. */
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: number;
  readonly start: number;
  readonly end: number;
  readonly attributes: Readonly<Record<string, SpanValue>>;
  /** The status said error. */
  readonly error: boolean;
  /** The instrumentation scope's name (`pairrun` for pairrun's own preload). */
  readonly scope: string;
}

/** A body that isn't what it claims to be. */
export class OtlpDecodeError extends Error {}

// ---------------------------------------------------------------- protobuf

class Reader {
  #pos: number;
  readonly #end: number;
  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    end = bytes.length,
  ) {
    this.#pos = start;
    this.#end = end;
  }
  get done(): boolean {
    return this.#pos >= this.#end;
  }
  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.#pos >= this.#end) throw new OtlpDecodeError('truncated varint');
      const byte = this.bytes[this.#pos++] ?? 0;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new OtlpDecodeError('varint too long');
  }
  /** A varint that fits a JS number (lengths, tags, enums). */
  small(): number {
    const value = this.varint();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new OtlpDecodeError('number too large');
    return Number(value);
  }
  fixed64(): bigint {
    const view = this.#take(8);
    return new DataView(view.buffer, view.byteOffset, 8).getBigUint64(0, true);
  }
  double(): number {
    const view = this.#take(8);
    return new DataView(view.buffer, view.byteOffset, 8).getFloat64(0, true);
  }
  /** A length-delimited field: its bounds. */
  sub(): Reader {
    const length = this.small();
    const start = this.#pos;
    if (start + length > this.#end) throw new OtlpDecodeError('truncated field');
    this.#pos += length;
    return new Reader(this.bytes, start, start + length);
  }
  bytesField(): Uint8Array {
    const sub = this.sub();
    return sub.bytes.subarray(sub.#pos, sub.#end);
  }
  string(): string {
    return new TextDecoder().decode(this.bytesField());
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.#take(8);
    else if (wire === 2) this.sub();
    else if (wire === 5) this.#take(4);
    else throw new OtlpDecodeError(`unsupported wire type ${String(wire)}`);
  }
  /** The next field's number and wire type. */
  tag(): { field: number; wire: number } {
    const tag = this.small();
    return { field: tag >>> 3, wire: tag & 7 };
  }
  #take(n: number): Uint8Array {
    if (this.#pos + n > this.#end) throw new OtlpDecodeError('truncated field');
    const view = this.bytes.subarray(this.#pos, this.#pos + n);
    this.#pos += n;
    return view;
  }
}

/** Calls `each(field, wire)` for every field; `each` reads the field or returns false to skip it. */
function fields(reader: Reader, each: (field: number, wire: number) => boolean): void {
  while (!reader.done) {
    const { field, wire } = reader.tag();
    if (!each(field, wire)) reader.skip(wire);
  }
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

const NANOS_PER_MS = 1_000_000n;

function nanosToMs(nanos: bigint): number {
  const whole = nanos / NANOS_PER_MS;
  return Number(whole) + Number(nanos % NANOS_PER_MS) / 1e6;
}

function anyValue(reader: Reader): SpanValue | undefined {
  let value: SpanValue | undefined;
  fields(reader, (field, wire) => {
    if (field === 1 && wire === 2) value = reader.string();
    else if (field === 2 && wire === 0) value = reader.varint() !== 0n;
    else if (field === 3 && wire === 0) value = Number(BigInt.asIntN(64, reader.varint()));
    else if (field === 4 && wire === 1) value = reader.double();
    else if (field === 5 && wire === 2) {
      const items: (string | number | boolean)[] = [];
      const array = reader.sub();
      fields(array, (f, w) => {
        if (f !== 1 || w !== 2) return false;
        const item = anyValue(array.sub());
        if (item !== undefined && !Array.isArray(item))
          items.push(item as string | number | boolean);
        return true;
      });
      value = items;
    } else return false;
    return true;
  });
  return value;
}

function keyValues(reader: Reader, into: Record<string, SpanValue>): void {
  let key: string | undefined;
  let value: SpanValue | undefined;
  fields(reader, (field, wire) => {
    if (field === 1 && wire === 2) key = reader.string();
    else if (field === 2 && wire === 2) value = anyValue(reader.sub());
    else return false;
    return true;
  });
  if (key !== undefined && value !== undefined) into[key] = value;
}

function protoSpan(reader: Reader, scope: string): Span | undefined {
  let traceId = '';
  let spanId = '';
  let parentSpanId = '';
  let name = '';
  let kind = 0;
  let start = 0n;
  let end = 0n;
  let error = false;
  const attributes: Record<string, SpanValue> = {};
  fields(reader, (field, wire) => {
    if (field === 1 && wire === 2) traceId = hex(reader.bytesField());
    else if (field === 2 && wire === 2) spanId = hex(reader.bytesField());
    else if (field === 4 && wire === 2) parentSpanId = hex(reader.bytesField());
    else if (field === 5 && wire === 2) name = reader.string();
    else if (field === 6 && wire === 0) kind = reader.small();
    else if (field === 7 && wire === 1) start = reader.fixed64();
    else if (field === 8 && wire === 1) end = reader.fixed64();
    else if (field === 9 && wire === 2) keyValues(reader.sub(), attributes);
    else if (field === 15 && wire === 2) {
      const status = reader.sub();
      fields(status, (f, w) => {
        if (f !== 3 || w !== 0) return false;
        error = status.small() === 2;
        return true;
      });
    } else return false;
    return true;
  });
  if (spanId === '' || start === 0n) return undefined;
  return {
    traceId,
    spanId,
    ...(parentSpanId === '' ? {} : { parentSpanId }),
    name,
    kind,
    start: nanosToMs(start),
    end: nanosToMs(end < start ? start : end),
    attributes,
    error,
    scope,
  };
}

/** The spans of one protobuf `ExportTraceServiceRequest`. Throws OtlpDecodeError when it isn't one. */
export function decodeTraceProtobuf(bytes: Uint8Array): Span[] {
  const spans: Span[] = [];
  const top = new Reader(bytes);
  fields(top, (field, wire) => {
    if (field !== 1 || wire !== 2) return false;
    const resource = top.sub();
    fields(resource, (f, w) => {
      if (f !== 2 || w !== 2) return false;
      const scopeSpans = resource.sub();
      // The scope usually comes first, but nothing says it must: spans are read after.
      let scope = '';
      const pending: Reader[] = [];
      fields(scopeSpans, (sf, sw) => {
        if (sf === 1 && sw === 2) {
          const scopeReader = scopeSpans.sub();
          fields(scopeReader, (cf, cw) => {
            if (cf !== 1 || cw !== 2) return false;
            scope = scopeReader.string();
            return true;
          });
        } else if (sf === 2 && sw === 2) pending.push(scopeSpans.sub());
        else return false;
        return true;
      });
      for (const spanReader of pending) {
        const span = protoSpan(spanReader, scope);
        if (span !== undefined) spans.push(span);
      }
      return true;
    });
    return true;
  });
  return spans;
}

// ---------------------------------------------------------------- JSON

/**
 * OTLP/JSON (the protobuf JSON mapping, as OpenTelemetry's exporters write it):
 * ids are hex strings, 64-bit numbers may be strings, enums are numbers, field
 * names are lowerCamelCase (snake_case is accepted too).
 */
function jsonField(object: unknown, camel: string, snake?: string): unknown {
  if (typeof object !== 'object' || object === null) return undefined;
  const record = object as Record<string, unknown>;
  return record[camel] ?? (snake === undefined ? undefined : record[snake]);
}

function jsonList(object: unknown, camel: string, snake?: string): unknown[] {
  const value = jsonField(object, camel, snake);
  return Array.isArray(value) ? value : [];
}

function jsonNanos(value: unknown): bigint | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.round(value));
  }
  return undefined;
}

function jsonValue(value: unknown): SpanValue | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const text = v['stringValue'] ?? v['string_value'];
  if (typeof text === 'string') return text;
  const flag = v['boolValue'] ?? v['bool_value'];
  if (typeof flag === 'boolean') return flag;
  const int = v['intValue'] ?? v['int_value'];
  if (typeof int === 'number') return int;
  if (typeof int === 'string' && /^-?\d+$/.test(int)) return Number(int);
  const double = v['doubleValue'] ?? v['double_value'];
  if (typeof double === 'number') return double;
  const array = v['arrayValue'] ?? v['array_value'];
  if (array !== undefined) {
    return jsonList(array, 'values')
      .map(jsonValue)
      .filter(
        (item): item is string | number | boolean => item !== undefined && !Array.isArray(item),
      );
  }
  return undefined;
}

function jsonAttributes(list: unknown[]): Record<string, SpanValue> {
  const attributes: Record<string, SpanValue> = {};
  for (const item of list) {
    const key = jsonField(item, 'key');
    const value = jsonValue(jsonField(item, 'value'));
    if (typeof key === 'string' && value !== undefined) attributes[key] = value;
  }
  return attributes;
}

function jsonId(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-fA-F]*$/.test(value) ? value.toLowerCase() : '';
}

/** The spans of one OTLP/JSON request body (already parsed). Throws OtlpDecodeError when it isn't one. */
export function decodeTraceJson(body: unknown): Span[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new OtlpDecodeError('not an OTLP JSON object');
  }
  const spans: Span[] = [];
  for (const resource of jsonList(body, 'resourceSpans', 'resource_spans')) {
    for (const scopeSpans of jsonList(resource, 'scopeSpans', 'scope_spans')) {
      const scopeName = jsonField(jsonField(scopeSpans, 'scope'), 'name');
      const scope = typeof scopeName === 'string' ? scopeName : '';
      for (const item of jsonList(scopeSpans, 'spans')) {
        const spanId = jsonId(jsonField(item, 'spanId', 'span_id'));
        const start = jsonNanos(jsonField(item, 'startTimeUnixNano', 'start_time_unix_nano'));
        if (spanId === '' || start === undefined || start === 0n) continue;
        const end = jsonNanos(jsonField(item, 'endTimeUnixNano', 'end_time_unix_nano')) ?? start;
        const parent = jsonId(jsonField(item, 'parentSpanId', 'parent_span_id'));
        const name = jsonField(item, 'name');
        const kind = jsonField(item, 'kind');
        const code = jsonField(jsonField(item, 'status'), 'code');
        spans.push({
          traceId: jsonId(jsonField(item, 'traceId', 'trace_id')),
          spanId,
          ...(parent === '' ? {} : { parentSpanId: parent }),
          name: typeof name === 'string' ? name : '',
          kind: typeof kind === 'number' ? kind : 0,
          start: nanosToMs(start),
          end: nanosToMs(end < start ? start : end),
          attributes: jsonAttributes(jsonList(item, 'attributes')),
          error: code === 2 || code === 'STATUS_CODE_ERROR',
          scope,
        });
      }
    }
  }
  return spans;
}

// ---------------------------------------------------------------- encoding (tests, the preload)

/** Encodes spans as an OTLP/JSON body: what pairrun's preload sends, and what tests use. */
export function encodeTraceJson(spans: readonly Span[]): string {
  const byScope = new Map<string, Span[]>();
  for (const span of spans) {
    const list = byScope.get(span.scope);
    if (list === undefined) byScope.set(span.scope, [span]);
    else list.push(span);
  }
  const value = (v: SpanValue): unknown =>
    Array.isArray(v)
      ? {
          arrayValue: {
            values: (v as readonly (string | number | boolean)[]).map((item) => value(item)),
          },
        }
      : typeof v === 'string'
        ? { stringValue: v }
        : typeof v === 'boolean'
          ? { boolValue: v }
          : Number.isInteger(v)
            ? { intValue: String(v) }
            : { doubleValue: v };
  const nanos = (ms: number): string =>
    (BigInt(Math.floor(ms)) * NANOS_PER_MS + BigInt(Math.round((ms % 1) * 1e6))).toString();
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [] },
        scopeSpans: [...byScope.entries()].map(([scope, list]) => ({
          scope: { name: scope },
          spans: list.map((span) => ({
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
            name: span.name,
            kind: span.kind,
            startTimeUnixNano: nanos(span.start),
            endTimeUnixNano: nanos(span.end),
            attributes: Object.entries(span.attributes).map(([key, v]) => ({
              key,
              value: value(v),
            })),
            status: { code: span.error ? 2 : 0 },
          })),
        })),
      },
    ],
  });
}
