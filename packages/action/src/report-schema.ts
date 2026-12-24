/**
 * Checking report.json before the report workflow uses it (spec I6, I11).
 *
 * The measure job ran the PR's code, so report.json may be anything. Before a
 * byte of it reaches a comment, it must:
 * - be at most 5 MB;
 * - carry a schema version this report can read: the current one or the one
 *   before (I11); a newer one asks to upgrade pairrun on the default branch;
 * - match the shape below: every enum one of its values, every number finite,
 *   every string and list no longer than its cap. Unknown fields are dropped.
 *
 * The comment is then built from the checked data by `formatComment`, which
 * escapes every string it shows. The compile-time checks at the bottom make
 * sure this shape stays in step with the analysis's own types.
 */

import type { ComparisonAnalysis } from '@pairrun/analysis';
import type { CommentContext } from '@pairrun/report';
import { z } from 'zod';

import { REPORT_SCHEMA, type ReportFile } from './report-file.js';

/** report.json is refused above this size (I6). */
export const MAX_REPORT_BYTES = 5 * 1024 * 1024;

/** Caps: long enough for any real result, short enough that nothing floods a comment. */
const TEXT = 2000;
const LONG_TEXT = 8000;
const LIST = 1000;

const text = (max = TEXT) => z.string().max(max);
const list = <T extends z.ZodType>(item: T, max = LIST) => z.array(item).max(max);
const count = () => z.number().int().nonnegative();
const optional = <T extends z.ZodType>(schema: T) => schema.exactOptional();

const interval = z.object({ low: z.number(), high: z.number() });
const timingMetric = z.enum(['LCP', 'CLS', 'FCP', 'TTFB', 'Main-thread CPU', 'Server CPU']);

const cause = z.object({
  file: text(),
  line: z.number().int().positive(),
  label: z.enum(['in-diff', 'called-from-diff', 'likely']),
  how: z.enum([
    'stack',
    'url',
    'ran',
    'words',
    'package',
    'index',
    'allocation',
    'profile',
    'handler',
  ]),
  seen: optional(z.object({ file: text(), line: z.number().int().positive() })),
  package: optional(
    z.object({
      name: text(300),
      from: list(text(200), 50),
      to: list(text(200), 50),
      others: optional(count()),
    }),
  ),
});

/** A function of the app (§13 F3, F4): where it starts, and the lines it holds when known. */
const functionRef = {
  file: text(),
  line: z.number().int().positive(),
  fn: text(500),
  lines: optional(z.tuple([z.number().int().positive(), z.number().int().positive()])),
};

const cpuProfile = z.object({
  where: z.enum(['browser', 'server']),
  runs: z.object({ base: count(), pr: count() }),
  slower: list(
    z.object({
      ...functionRef,
      base: z.number().nonnegative(),
      pr: z.number().nonnegative(),
      callers: list(z.object(functionRef), 10),
    }),
    10,
  ),
});

const retainerStep = z.object({
  via: optional(text(500)),
  name: text(500),
  kind: z.enum(['object', 'closure', 'native', 'string', 'internal', 'gap']),
  // `at` (V8's script id and position) is the runner's own; only `source` is shown.
  source: optional(z.object({ file: text(), line: z.number().int().positive() })),
});

const leak = z.object({
  sites: list(
    z.object({
      ...functionRef,
      base: z.number().nonnegative(),
      pr: z.number().nonnegative(),
      stack: list(z.object(functionRef), 10),
    }),
    10,
  ),
  kept: list(
    z.object({
      name: text(500),
      base: z.object({ count: count(), bytes: z.number().nonnegative() }),
      pr: z.object({ count: count(), bytes: z.number().nonnegative() }),
      path: optional(list(retainerStep, 20)),
    }),
    10,
  ),
  notes: list(text(), 20),
});

const timingResult = z.object({
  kind: z.literal('timing'),
  flow: text(),
  metric: timingMetric,
  unit: z.enum(['ms', 'score']),
  scale: z.enum(['log', 'diff']),
  blocking: z.boolean(),
  pairs: count(),
  base: z.number(),
  pr: z.number(),
  shift: z.number(),
  interval,
  delta: z.number(),
  passDelta: optional(z.number()),
  smallDelta: optional(z.number()),
  smallUsed: optional(z.literal(true)),
  floor: optional(z.number()),
  deltaFrom: optional(z.literal('calibration')),
  verdict: z.enum(['regression', 'warning', 'improvement', 'pass', 'inconclusive']),
  pWorse: z.number(),
  pBetter: z.number(),
  cause: optional(cause),
  profile: optional(cpuProfile),
  handlers: optional(
    list(
      z.object({
        route: text(300),
        fn: optional(text(300)),
        file: optional(text()),
        line: optional(z.number().int().positive()),
        base: z.number(),
        pr: z.number(),
      }),
      10,
    ),
  ),
});

const range = z.tuple([z.number(), z.number()]);
const countResult = z.object({
  kind: z.literal('count'),
  flow: text(),
  metric: z.enum(['Requests', 'Queries', 'Server calls']),
  runs: count(),
  base: optional(z.number()),
  pr: optional(z.number()),
  baseRange: range,
  prRange: range,
  verdict: z.enum(['warning', 'pass']),
});

const finding = z.object({
  type: z.enum([
    'n-plus-one',
    'duplicate-request',
    'new-request',
    'more-requests',
    'removed-request',
    'fewer-requests',
    'transfer-size',
    'uncompressed',
    'lost-caching',
    'new-domain',
    'render-blocking',
    'new-error',
    'query-n-plus-one',
    'more-queries',
    'server-n-plus-one',
    'more-server-calls',
    'slow-query',
  ]),
  flow: text(),
  step: text(),
  verdict: z.enum(['regression', 'warning', 'info']),
  subject: text(LONG_TEXT),
  base: text(),
  pr: text(),
  errorKind: optional(z.enum(['exception', 'rejection', 'console', 'http', 'failed-request'])),
  header: optional(z.enum(['Cache-Control', 'ETag'])),
  route: optional(text()),
  system: optional(text()),
  extraQueries: optional(z.number()),
  extraMs: optional(z.number()),
  slower: optional(z.number().nonnegative()),
  plan: optional(
    z.object({
      newFullScans: list(z.object({ relation: text(), was: text() }), 50),
      text: text(LONG_TEXT),
    }),
  ),
  cause: optional(cause),
});

const link = z.object({
  flow: text(),
  step: text(),
  metric: timingMetric,
  shiftMs: z.number(),
  extraQueries: z.number(),
  extraMs: z.number(),
});

const perSide = z.object({ base: count(), pr: count() });
const flowIssue = z.object({
  kind: z.enum(['failed-in-pr', 'new-ui', 'broken', 'flaky']),
  flow: text(),
  verdict: z.enum(['warning', 'inconclusive', 'skipped']),
  runs: perSide,
  failures: perSide,
  failure: optional(z.object({ message: text(LONG_TEXT), screenshot: optional(text()) })),
});

const memory = z.object({
  flow: text(),
  pairs: count(),
  base: z.number(),
  pr: z.number(),
  shift: z.number(),
  interval,
  delta: z.number(),
  pWorse: z.number(),
  verdict: z.enum(['warning', 'pass', 'inconclusive']),
  cause: optional(cause),
  leak: optional(leak),
});

/** §13 D5: one side's numbers over its bursts. */
const loadSide = z.object({
  p50: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  rps: z.number().nonnegative(),
  requests: count(),
  failed: count(),
  clientErrors: count(),
});

const load = z.object({
  connections: count(),
  seconds: z.number().positive(),
  endpoints: count(),
  flows: optional(list(text(), 200)),
  pairs: count(),
  base: loadSide,
  pr: loadSide,
  shift: z.number(),
  interval,
  delta: z.number(),
  pWorse: z.number(),
  verdict: z.enum(['warning', 'pass', 'inconclusive']),
  failures: z.enum(['warning', 'pass']),
  slower: list(
    z.object({
      endpoint: text(),
      base: z.number().nonnegative(),
      pr: z.number().nonnegative(),
    }),
    10,
  ),
  cause: optional(cause),
  dismissed: optional(list(z.enum(['load-latency', 'load-errors']), 2)),
});

/** An environment variable's name (§13 A7b). */
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/);

const guess = z.object({
  path: text(),
  text: text(LONG_TEXT),
  framework: optional(text(100)),
  pages: list(text(), 20),
  newPages: list(text(), 20),
  file: optional(text()),
});

const setupHelp = z.object({
  missing: list(variable, 20),
  guessed: z.boolean(),
  example: optional(list(variable, 200)),
  guess: optional(guess),
});

const lcpElement = z.object({ selector: text(), url: optional(text()) });
const diagnostics = z.object({
  flow: text(),
  lcp: z.object({ base: optional(lcpElement), pr: optional(lcpElement) }),
  screenshots: list(z.object({ step: text(), base: optional(text()), pr: optional(text()) }), 100),
});

export const analysisSchema = z.object({
  mode: z.enum(['full', 'quick']),
  results: list(z.discriminatedUnion('kind', [timingResult, countResult])),
  findings: list(finding),
  links: list(link),
  flowIssues: list(flowIssue),
  memory: optional(memory),
  serverMemory: optional(memory),
  load: optional(load),
  outcome: z.enum(['regression', 'inconclusive', 'pass']),
  skipped: list(text()),
  notes: list(text(LONG_TEXT)),
  appFailure: optional(
    z.object({
      stage: z.enum(['build', 'start', 'seed', 'login', 'run']),
      message: text(LONG_TEXT),
      missing: optional(list(variable, 20)),
    }),
  ),
  diagnostics: optional(list(diagnostics)),
  notCovered: optional(list(text())),
  notRun: optional(z.object({ reason: z.enum(['not-covered', 'ignored']), files: list(text()) })),
});

const commit = z.object({ ref: text(), sha: text(64) });
export const sideOtel = z.object({
  spans: count(),
  systems: list(text(64)),
  calls: z.boolean(),
  from: optional(z.enum(['app', 'pairrun', 'both'])),
});

/** §13 F7: which commit introduced each regression. */
const commitNumber = z.number().int().positive().max(100_000);
const bisectSkip = z.enum(['build', 'start', 'seed', 'login', 'run']);
const bisectTiming = z.object({
  metric: text(100),
  scale: z.enum(['log', 'diff']),
  base: z.number(),
  shift: z.number(),
});
const bisection = z.object({
  commits: count(),
  nothing: optional(
    z.enum(['no-regression', 'app-failed', 'one-commit', 'setup', 'too-many-commits']),
  ),
  steps: list(
    z.object({
      index: commitNumber,
      sha: text(64),
      subject: text(),
      skipped: optional(bisectSkip),
      pairs: optional(count()),
      durationMs: z.number().nonnegative(),
      results: list(
        z.object({
          key: text(LONG_TEXT + TEXT),
          verdict: z.enum(['good', 'bad', 'partial', 'unclear', 'skipped']),
          shift: optional(z.number()),
        }),
        200,
      ),
    }),
    50,
  ),
  answers: list(
    z.object({
      key: text(LONG_TEXT + TEXT),
      id: text(100),
      name: text(LONG_TEXT),
      timing: optional(bisectTiming),
      found: optional(
        z.object({
          index: commitNumber,
          sha: text(64),
          subject: text(),
          merge: optional(z.literal(true)),
        }),
      ),
      others: optional(
        list(
          z.object({
            index: commitNumber,
            sha: text(64),
            why: z.enum(['merge', 'build', 'start', 'seed', 'login', 'run', 'unclear']),
          }),
        ),
      ),
      before: optional(z.number()),
      after: optional(z.number()),
      parts: optional(z.object({ index: commitNumber, sha: text(64), shift: z.number() })),
      range: optional(
        z.object({ from: count(), to: commitNumber, why: z.enum(['noise', 'stopped']) }),
      ),
    }),
    200,
  ),
  stopped: optional(z.enum(['time', 'steps', 'error'])),
  durationMs: z.number().nonnegative(),
});

const contextSchema = z.object({
  pairs: count(),
  stop: optional(
    z.object({
      reason: z.enum([
        'all-decided',
        'regression-found',
        'noise-too-high',
        'last-checkpoint',
        'time-cap',
        'nothing-to-decide',
      ]),
      checkedAt: list(count(), 10),
      checkpoints: list(count(), 10),
      undecided: list(text(), 200),
    }),
  ),
  browser: text(),
  durationMs: z.number().nonnegative(),
  rawPath: optional(text()),
  compared: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('urls'), baseUrl: text(), prUrl: text() }),
    z.object({
      kind: z.literal('commits'),
      base: commit,
      pr: commit,
      startMode: z.enum(['commands', 'compose']),
      machine: z.object({
        cpuModel: text(),
        vcpus: count(),
        runner: z.enum(['local', 'github-hosted', 'self-hosted', 'ci']),
      }),
      medianResetMs: optional(z.number()),
    }),
  ]),
  blockedHosts: optional(list(text())),
  replay: optional(
    z.object({
      hosts: list(
        z.object({
          host: text(),
          recorded: count(),
          replayed: count(),
          missed: count(),
        }),
        500,
      ),
    }),
  ),
  machines: optional(
    z.object({
      of: count(),
      used: list(
        z.object({
          machine: count(),
          pairs: count(),
          cpuModel: text(),
          durationMs: optional(z.number().nonnegative()),
        }),
        10,
      ),
    }),
  ),
  calibration: optional(
    z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      ageDays: z.number().int().nonnegative(),
      setupChanged: z.boolean(),
    }),
  ),
  otel: optional(
    z.object({
      base: sideOtel,
      pr: sideOtel,
    }),
  ),
  queryPlans: optional(z.object({ shapes: count() })),
  guess: optional(guess),
  prCommits: optional(count()),
  bisection: optional(bisection),
  selection: optional(
    z.object({
      reason: z.enum(['off', 'no-coverage', 'all-unknown', 'selected', 'not-covered', 'ignored']),
      coverageFrom: optional(text(64)),
      ran: list(text()),
      notRun: list(text()),
      server: optional(z.literal(true)),
      unknown: optional(
        z.object({
          path: text(),
          why: z.enum([
            'not-in-coverage',
            'server-importer',
            'too-many-importers',
            'server-module-level',
            'server-build',
          ]),
          via: optional(text()),
          line: optional(count()),
          count: count(),
        }),
      ),
    }),
  ),
});

const reportSchema = z.discriminatedUnion('kind', [
  z.object({
    schema: z.number(),
    kind: z.literal('result'),
    configFrom: optional(z.enum(['base', 'pr'])),
    analysis: analysisSchema,
    context: contextSchema,
  }),
  z.object({
    schema: z.number(),
    kind: z.literal('error'),
    message: text(LONG_TEXT),
    exitCode: z.number().int(),
    setup: optional(setupHelp),
  }),
]);

export type ParsedReport = { readonly ok: true; readonly report: ReportFile } | RefusedReport;

export interface RefusedReport {
  readonly ok: false;
  /** Why, in a few safe words (no text from the file): for the status and the comment. */
  readonly reason: string;
  /** More detail for the report's own log. */
  readonly detail: string;
  /** The file is from a newer pairrun than this report workflow (I11). */
  readonly upgrade?: true;
}

/** Checks report.json's bytes (I6, I11). */
export function parseReport(bytes: Uint8Array): ParsedReport {
  if (bytes.byteLength > MAX_REPORT_BYTES) {
    return refuse('the result is too large', `${String(bytes.byteLength)} bytes, limit 5 MB`);
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    return refuse('the result is not valid JSON', String(error));
  }
  const version =
    typeof json === 'object' && json !== null && 'schema' in json ? json.schema : undefined;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return refuse('the result has no schema version', 'no integer "schema" field');
  }
  if (version > REPORT_SCHEMA) {
    return {
      ...refuse(
        'upgrade pairrun on the default branch',
        `report.json has schema ${String(version)}; this report reads ${String(REPORT_SCHEMA - 1)}–${String(REPORT_SCHEMA)}`,
      ),
      upgrade: true,
    };
  }
  if (version < Math.max(1, REPORT_SCHEMA - 1)) {
    return refuse(
      'the result is from a pairrun too old to read',
      `report.json has schema ${String(version)}`,
    );
  }
  const parsed = reportSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(top)'}: ${issue.message}`);
    return refuse("the result doesn't match pairrun's format", issues.join('; '));
  }
  return { ok: true, report: parsed.data };
}

function refuse(reason: string, detail: string): RefusedReport {
  return { ok: false, reason, detail };
}

// Compile-time checks: what the schema lets through is a real analysis and context.
// If a type in @pairrun/analysis or @pairrun/report changes, these fail to build.
type Assignable<T, U extends T> = U;
export type AnalysisCheck = Assignable<ComparisonAnalysis, z.infer<typeof analysisSchema>>;
export type ContextCheck = Assignable<CommentContext, z.infer<typeof contextSchema>>;
