/**
 * The JSON Schema for editors (schema/pairrun.schema.json) must agree with the
 * config reader: the same keys, and the same answer on good and bad files.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { CONFIG_KEYS, parseConfig } from './config.js';

const ROOT = join(import.meta.dirname, '../../..');
interface SchemaNode {
  readonly properties?: Record<string, SchemaNode>;
  readonly items?: { readonly anyOf: readonly SchemaNode[] };
  readonly additionalProperties?: SchemaNode | boolean;
  readonly anyOf?: readonly SchemaNode[];
}
type Section =
  | 'app'
  | 'flows'
  | 'auth'
  | 'network'
  | 'thresholds'
  | 'noise'
  | 'calibration'
  | 'run'
  | 'artifacts'
  | 'load';
const schema = JSON.parse(readFileSync(join(ROOT, 'schema/pairrun.schema.json'), 'utf8')) as {
  readonly properties: Record<Section, SchemaNode>;
};
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);

function schemaAccepts(text: string): boolean {
  return validate(parse(text));
}

function readerAccepts(text: string): boolean {
  try {
    parseConfig(text);
    return true;
  } catch {
    return false;
  }
}

const keys = (object: SchemaNode | undefined): string[] =>
  Object.keys(object?.properties ?? {}).toSorted();

describe('pairrun.schema.json', () => {
  it('lists the same keys as the config reader', () => {
    const p = schema.properties;
    const app = p.app;
    const flowObjects = (p.flows.items?.anyOf ?? []).flatMap((item) =>
      Object.keys(item.properties ?? {}),
    );
    expect(keys(schema as SchemaNode)).toEqual(CONFIG_KEYS.top.toSorted());
    expect(keys(app)).toEqual(CONFIG_KEYS.app.toSorted());
    expect(keys(app.properties?.['database'])).toEqual(CONFIG_KEYS.database.toSorted());
    expect([...new Set(flowObjects)].toSorted()).toEqual(CONFIG_KEYS.flow.toSorted());
    expect(keys(p.auth)).toEqual(CONFIG_KEYS.auth.toSorted());
    expect(keys(p.network)).toEqual(CONFIG_KEYS.network.toSorted());
    expect(keys(p.thresholds)).toEqual(CONFIG_KEYS.thresholds.toSorted());
    const flowNoise = p.noise.additionalProperties;
    expect(
      Object.keys(typeof flowNoise === 'object' ? (flowNoise.properties ?? {}) : {}).toSorted(),
    ).toEqual(CONFIG_KEYS.noise.toSorted());
    expect(keys(p.calibration)).toEqual(CONFIG_KEYS.calibration.toSorted());
    expect(keys(p.run)).toEqual(CONFIG_KEYS.run.toSorted());
    expect(keys(p.artifacts)).toEqual(CONFIG_KEYS.artifacts.toSorted());
    const loadObject = (p.load.anyOf ?? []).find((item) => item.properties !== undefined);
    expect(keys(loadObject)).toEqual(CONFIG_KEYS.load.toSorted());
  });

  it.each(['examples/shop/pairrun.yml', 'examples/shop/pairrun.compose.yml'])(
    'accepts %s',
    (path) => {
      const text = readFileSync(join(ROOT, path), 'utf8');
      expect(readerAccepts(text)).toBe(true);
      expect(schemaAccepts(text)).toBe(true);
    },
  );

  const FULL = `version: 1
app:
  build: npm ci && npm run build
  start: npm start
  port: 3000
  ready: /healthz
  services: docker-compose.db.yml
  seed: npm run seed
  seed_scale: 50
  secrets: [STRIPE_TEST_KEY]
  unset: [SPRING*, JAVA_TOOL_OPTIONS]
  database: { service: db, url_env: DATABASE_URL, queries: true, explain: true }
  reset: { redis: redis-cli FLUSHALL }
  sqlite: [storage/app.sqlite3]
flows:
  - perf/checkout.spec.ts
  - url: /
  - file: perf/home.spec.ts
    memory: true
auth: { setup: perf/login.setup.ts }
network: { allow: [fonts.googleapis.com, "*.example.com"], third_party: replay }
load: { connections: 8, seconds: 5, pairs: 8, writes: false }
run: { mode: quick, drafts: false, profile: none }
thresholds:
  lcp: { floor: "5%" }
  inp: { floor: 7.5 }
  cls: { floor: 0.02 }
comment: changes
blocking: off
ignore: ["**/*.md", "docs/**"]
artifacts: { retention_days: 30 }
test_id_attribute: data-test
`;

  it("accepts every key in the spec's example", () => {
    expect(readerAccepts(FULL)).toBe(true);
    expect(schemaAccepts(FULL)).toBe(true);
  });

  const MINIMAL = 'version: 1\napp:\n  start: npm start\nflows:\n  - perf/home.spec.ts\n';
  const BAD: [string, string][] = [
    ['version 2', MINIMAL.replace('version: 1', 'version: 2')],
    ['no flows', 'version: 1\napp:\n  start: npm start\n'],
    ['a SQLite file that is a number', MINIMAL.replace('npm start', 'npm start\n  sqlite: 3')],
    ['an unknown key', `${MINIMAL}colour: blue\n`],
    ['start and compose', MINIMAL.replace('  start:', '  compose: c.yml\n  start:')],
    [
      'compose without a port',
      'version: 1\napp:\n  compose: c.yml\n  service: web\nflows: [a.ts]\n',
    ],
    ['an absolute flow path', MINIMAL.replace('perf/home', '/perf/home')],
    ['a full URL as a flow', `${MINIMAL}  - url: https://example.com/\n`],
    ['a url flow with memory', `${MINIMAL}  - { url: /, memory: true }\n`],
    ['a bad run mode', `${MINIMAL}run: { mode: fast }\n`],
    ['a floor of 0', `${MINIMAL}thresholds: { lcp: { floor: 0 } }\n`],
    ['a percent CLS floor', `${MINIMAL}thresholds: { cls: { floor: "2%" } }\n`],
    ['retention of 91 days', `${MINIMAL}artifacts: { retention_days: 91 }\n`],
    [
      'a database without services',
      MINIMAL.replace('npm start', 'npm start\n  database: { service: db }'),
    ],
    ['a host with https://', `${MINIMAL}network: { allow: ["https://a.com"] }\n`],
    ['a bad name to unset', MINIMAL.replace('npm start', 'npm start\n  unset: ["*KEY"]')],
    ['a bad secret name', MINIMAL.replace('npm start', 'npm start\n  secrets: [1KEY]')],
    [
      'a reset without services',
      MINIMAL.replace('npm start', 'npm start\n  reset: { redis: redis-cli FLUSHALL }'),
    ],
    ['load: lots', `${MINIMAL}load: lots\n`],
    ['load with 65 connections', `${MINIMAL}load: { connections: 65 }\n`],
    ['third_party: record', `${MINIMAL}network: { third_party: record }\n`],
    ['a test id attribute with a space', `${MINIMAL}test_id_attribute: "data test"\n`],
  ];

  it.each(BAD)('rejects %s, like the reader', (_name, text) => {
    expect(readerAccepts(text)).toBe(false);
    expect(schemaAccepts(text)).toBe(false);
  });
});
