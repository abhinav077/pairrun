/**
 * Planner statistics and query plans in the app's own database (spec §13 D3.4, D3.4b).
 *
 * - analyzeDatabase(): `ANALYZE` after the seed, before the snapshot, so the template carries
 *   fresh statistics on both sides.
 * - explainShapes(): after the runs, `EXPLAIN (FORMAT JSON)` of the latest text the app sent
 *   for each shape that may have got slower, boiled down to a PlanSummary (no text, no values).
 *
 * Both connect to the app's database itself (DatabaseSnapshots uses the maintenance database,
 * since it drops the app's), as `pairrun` (application_name), so the statement log's parser
 * leaves these statements out. `EXPLAIN` never runs the statement: no `ANALYZE` option.
 */

import pg from 'pg';

import { explainStatement, planKey, planSummary, type PlanSummary } from '@pairrun/probes';

import type { PostgresAccess, SqlClient } from './database.js';

/** How long one ANALYZE or EXPLAIN may take before Postgres stops it. */
const STATEMENT_TIMEOUT = '5s';
/** ANALYZE reads up to 30,000 rows per table; a big seed takes longer. */
const ANALYZE_TIMEOUT = '120s';
/** server_version_num of Postgres 16.0, the first with EXPLAIN (GENERIC_PLAN). */
const GENERIC_PLAN_VERSION = 160_000;

type ClientFactory = (config: pg.ClientConfig) => SqlClient;

function appClient(access: PostgresAccess, createClient?: ClientFactory): SqlClient {
  const config: pg.ClientConfig = {
    host: access.host,
    port: access.port,
    user: access.user,
    password: access.password,
    database: access.database,
    application_name: 'pairrun',
    connectionTimeoutMillis: 10_000,
    ssl: false,
  };
  const client = createClient === undefined ? new pg.Client(config) : createClient(config);
  // A connection error after connect() must not become an uncaught 'error' event.
  client.on('error', () => undefined);
  return client;
}

async function withClient<T>(
  access: PostgresAccess,
  createClient: ClientFactory | undefined,
  use: (client: SqlClient) => Promise<T>,
): Promise<T> {
  const client = appClient(access, createClient);
  try {
    await client.connect();
    return await use(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `ANALYZE` in the app's database (D3.4b). Resolves with undefined when it worked, or the
 * reason it didn't, for a note: a failure doesn't stop the comparison.
 */
export async function analyzeDatabase(
  access: PostgresAccess,
  options: { readonly createClient?: ClientFactory } = {},
): Promise<string | undefined> {
  try {
    await withClient(access, options.createClient, async (client) => {
      await client.query(`SET statement_timeout = '${ANALYZE_TIMEOUT}'`);
      await client.query('ANALYZE');
    });
    return undefined;
  } catch (error) {
    return reasonOf(error);
  }
}

/** One side's plans (D3.4), keyed by planKey(), and what went wrong for the run log. */
export interface SidePlans {
  readonly plans: Readonly<Record<string, PlanSummary>>;
  readonly notes: readonly string[];
}

/**
 * Asks Postgres how it would run each shape, from the text `sample` gives for it. A shape
 * without a text, one that isn't a query, or one whose EXPLAIN fails gets no plan; the reasons
 * are counted in `notes` (never with the text). Never throws.
 */
export async function explainShapes(
  access: PostgresAccess,
  shapes: readonly string[],
  sample: (shape: string) => string | undefined,
  options: { readonly createClient?: ClientFactory } = {},
): Promise<SidePlans> {
  const plans: Record<string, PlanSummary> = {};
  const notes: string[] = [];
  if (shapes.length === 0) return { plans, notes };
  try {
    await withClient(access, options.createClient, async (client) => {
      const { rows } = await client.query('SHOW server_version_num');
      const version = Number(rows[0]?.['server_version_num']);
      const genericPlans = Number.isFinite(version) && version >= GENERIC_PLAN_VERSION;
      await client.query(`SET statement_timeout = '${STATEMENT_TIMEOUT}'`);
      let needs16 = 0;
      let failed = 0;
      for (const shape of shapes) {
        const text = sample(shape);
        if (text === undefined) continue;
        const statement = explainStatement(text, { genericPlans });
        if ('skip' in statement) {
          if (statement.skip === 'needs-postgres-16') needs16++;
          continue;
        }
        try {
          const result = await client.query(statement.sql);
          const summary = planSummary(result.rows[0]?.['QUERY PLAN']);
          if (summary === undefined) failed++;
          else plans[planKey(shape)] = summary;
        } catch {
          failed++;
        }
      }
      if (needs16 > 0) {
        notes.push(
          `${String(needs16)} query ${needs16 === 1 ? 'shape has' : 'shapes have'} parameters, and planning ${needs16 === 1 ? 'it' : 'them'} without values needs Postgres 16 or newer`,
        );
      }
      if (failed > 0) {
        notes.push(
          `Postgres couldn't explain ${String(failed)} query ${failed === 1 ? 'shape' : 'shapes'}`,
        );
      }
    });
  } catch (error) {
    notes.push(`couldn't connect to read query plans: ${reasonOf(error)}`);
  }
  return { plans, notes };
}
