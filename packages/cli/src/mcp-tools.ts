/**
 * The tools `pairrun mcp` offers (spec §13 J2b): their descriptions and input
 * schemas as MCP lists them, the checks on their arguments, and the command
 * line each call becomes. Every tool runs pairrun's own command line in a
 * child process; this file only decides which one.
 */

import { QUICK_RUNS } from '@pairrun/runner';

/** The folder compare saves its results in when the call names none: the CLI's default. */
export const DEFAULT_OUT = '.pairrun';

/** A JSON Schema, as far as the tools' inputs use it. */
export interface Schema {
  readonly type: 'object' | 'string' | 'integer' | 'boolean' | 'array';
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly items?: Schema;
  readonly maxItems?: number;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
}

export interface ToolDefinition {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Schema;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly openWorldHint: boolean;
  };
}

export type ToolName =
  'pairrun_compare' | 'pairrun_quick' | 'pairrun_doctor' | 'pairrun_last_result';

const ref = (description: string): Schema => ({ type: 'string', description });

const urlProperties: Record<string, Schema> = {
  base_url: {
    type: 'string',
    description:
      'Instead of base: the base version of an app that is already running (http or https). Needs pr_url and flow.',
  },
  pr_url: { type: 'string', description: 'The changed version of the running app.' },
  flow: {
    type: 'string',
    description: 'With base_url: a Playwright test file; each test(...) is one flow.',
  },
  allow: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 20,
    description:
      'With base_url: other sites the pages may reach, e.g. fonts.googleapis.com (every other site gets an empty answer).',
  },
};

const commitProperties: Record<string, Schema> = {
  base: ref(
    'The branch or commit to compare against, e.g. main. pairrun measures from where the change split off it (their merge base).',
  ),
  pr: ref(
    'The commit to check (default HEAD). pairrun compares commits: commit your changes first, uncommitted edits are not measured.',
  ),
  config: { type: 'string', description: "pairrun.yml's path (default pairrun.yml)." },
};

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'pairrun_quick',
    title: 'Quick check (counts only)',
    description:
      "Runs the app's user flows on both commits a few times and compares what can be counted: requests, errors, database queries (N+1), bytes, new third-party domains. No timing verdicts. Takes a few minutes. Returns pairrun's comment (markdown) and the problems found, each with an id.",
    inputSchema: {
      type: 'object',
      properties: {
        ...commitProperties,
        pairs: {
          type: 'integer',
          minimum: 1,
          maximum: QUICK_RUNS,
          description: `Runs per side (default ${String(QUICK_RUNS)}).`,
        },
        ...urlProperties,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'pairrun_compare',
    title: 'Compare two versions (full)',
    description:
      "Builds and starts both commits of this repository's app (as pairrun.yml says) and runs its user flows in alternating pairs on this machine, then decides with paired statistics: page speed (LCP, CLS, FCP, TTFB), CPU, requests, errors, database queries and memory. Names the changed line behind each problem. A full run takes 10 to 30 minutes; use pairrun_quick for a first look. Returns pairrun's comment (markdown), the outcome (pass, regression, inconclusive) and the problems, each with an id.",
    inputSchema: {
      type: 'object',
      properties: {
        ...commitProperties,
        mode: {
          type: 'string',
          enum: ['full', 'quick'],
          description: "full or quick (default: pairrun.yml's run.mode).",
        },
        pairs: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description:
            'A fixed number of base/PR pairs. Default: pairrun stops at 20, 30 or 40 pairs, as soon as every blocking metric is decided.',
        },
        all_flows: {
          type: 'boolean',
          description: "Run every flow, even those the change can't reach.",
        },
        memory: {
          type: 'boolean',
          description:
            'Run the memory check after a full run (default true; false saves a few minutes).',
        },
        time_budget_minutes: {
          type: 'integer',
          minimum: 5,
          maximum: 600,
          description:
            'Stop at the last checkpoint that keeps the whole run inside this many minutes.',
        },
        ...urlProperties,
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'pairrun_doctor',
    title: 'Check the setup',
    description:
      'Checks pairrun.yml and the files it names, then (unless run is false) tries a run: the working tree against itself, one quick run per side, building and starting the app twice. Each problem has a code (PR001…) and a fix. Takes a few minutes with the run, seconds without.',
    inputSchema: {
      type: 'object',
      properties: {
        config: { type: 'string', description: "pairrun.yml's path (default pairrun.yml)." },
        run: {
          type: 'boolean',
          description: 'Try a run of the app and every flow (default true).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'pairrun_last_result',
    title: 'Last result',
    description:
      'The comment and outcome of the last pairrun comparison saved in this repository, without running anything.',
    inputSchema: {
      type: 'object',
      properties: {
        out: {
          type: 'string',
          description: `The results folder (default ${DEFAULT_OUT}).`,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

export class ArgumentError extends Error {
  override name = 'ArgumentError';
}

/** Checks `value` against `schema`; throws ArgumentError naming the first problem. */
export function checkArguments(schema: Schema, value: unknown, path = 'arguments'): void {
  switch (schema.type) {
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new ArgumentError(`${path} must be an object`);
      }
      const record = value as Record<string, unknown>;
      const properties = schema.properties ?? {};
      for (const key of Object.keys(record)) {
        const property = properties[key];
        if (property === undefined) {
          const known = Object.keys(properties);
          throw new ArgumentError(
            `unknown argument "${key}"${known.length > 0 ? `; this tool takes ${known.join(', ')}` : ''}`,
          );
        }
        if (record[key] !== undefined) checkArguments(property, record[key], key);
      }
      for (const key of schema.required ?? []) {
        if (record[key] === undefined) throw new ArgumentError(`${key} is required`);
      }
      return;
    }
    case 'string':
      if (typeof value !== 'string') throw new ArgumentError(`${path} must be a string`);
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        throw new ArgumentError(`${path} must be one of ${schema.enum.join(', ')}`);
      }
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new ArgumentError(`${path} must be a whole number`);
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        throw new ArgumentError(`${path} must be at least ${String(schema.minimum)}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        throw new ArgumentError(`${path} must be at most ${String(schema.maximum)}`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw new ArgumentError(`${path} must be true or false`);
      return;
    case 'array':
      if (!Array.isArray(value)) throw new ArgumentError(`${path} must be a list`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        throw new ArgumentError(`${path} has more than ${String(schema.maxItems)} items`);
      }
      if (schema.items !== undefined) {
        for (const item of value) checkArguments(schema.items, item, `${path}[]`);
      }
      return;
  }
}

/** A word on pairrun's command line: never an option, no spaces or control characters. */
function word(value: string, name: string): string {
  if (value === '' || value.length > 300) throw new ArgumentError(`${name} is empty or too long`);
  if (value.startsWith('-')) throw new ArgumentError(`${name} must not start with "-"`);
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(value)) {
    throw new ArgumentError(`${name} must not contain spaces or control characters`);
  }
  return value;
}

function url(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ArgumentError(`${name} is not a URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ArgumentError(`${name} must be an http or https URL`);
  }
  return word(value, name);
}

/** What a tool call runs: pairrun's arguments, and where its results land. */
export type ToolRun =
  | { readonly kind: 'compare'; readonly args: readonly string[]; readonly out: string }
  | { readonly kind: 'doctor'; readonly args: readonly string[]; readonly out?: string }
  | { readonly kind: 'last-result'; readonly out: string };

/**
 * Turns a checked call into pairrun's command line. `tempDir` gives doctor a new folder for
 * its files. Throws ArgumentError for arguments that don't fit together.
 */
export function toolRun(
  name: ToolName,
  input: Record<string, unknown>,
  tempDir: () => string,
): ToolRun {
  const s = (key: string): string | undefined =>
    typeof input[key] === 'string' ? input[key] : undefined;
  const n = (key: string): number | undefined =>
    typeof input[key] === 'number' ? input[key] : undefined;
  const b = (key: string): boolean | undefined =>
    typeof input[key] === 'boolean' ? input[key] : undefined;

  if (name === 'pairrun_last_result')
    return { kind: 'last-result', out: word(s('out') ?? DEFAULT_OUT, 'out') };
  if (name === 'pairrun_doctor') {
    const args = ['doctor'];
    // Only a trial run leaves files: screenshots and its log (A6b).
    const out = b('run') === false ? undefined : tempDir();
    if (out !== undefined) args.push('--out', out);
    const config = s('config');
    if (config !== undefined) args.push('--config', word(config, 'config'));
    if (out === undefined) args.push('--no-run');
    return { kind: 'doctor', args, ...(out === undefined ? {} : { out }) };
  }

  const args = ['compare'];
  const baseUrl = s('base_url');
  const base = s('base');
  if (baseUrl !== undefined) {
    if (
      base !== undefined ||
      s('pr') !== undefined ||
      s('config') !== undefined ||
      b('all_flows') !== undefined
    ) {
      throw new ArgumentError(
        'give either base (two commits: base, pr, config, all_flows) or base_url, pr_url and flow (two running apps), not both',
      );
    }
    const prUrl = s('pr_url');
    const flow = s('flow');
    if (prUrl === undefined || flow === undefined) {
      throw new ArgumentError('base_url needs pr_url and flow too');
    }
    args.push('--base-url', url(baseUrl, 'base_url'), '--pr-url', url(prUrl, 'pr_url'));
    args.push('--flow', word(flow, 'flow'));
    const allow = Array.isArray(input['allow']) ? (input['allow'] as string[]) : [];
    for (const host of allow) args.push('--allow', word(host, 'allow'));
  } else {
    if (base === undefined)
      throw new ArgumentError('base is required (or base_url, pr_url and flow)');
    for (const key of ['pr_url', 'flow', 'allow']) {
      if (input[key] !== undefined) throw new ArgumentError(`${key} goes with base_url, not base`);
    }
    args.push('--base', word(base, 'base'));
    const pr = s('pr');
    if (pr !== undefined) args.push('--pr', word(pr, 'pr'));
    const config = s('config');
    if (config !== undefined) args.push('--config', word(config, 'config'));
    if (b('all_flows') === true) args.push('--all-flows');
  }
  const mode = name === 'pairrun_quick' ? 'quick' : s('mode');
  if (mode !== undefined) args.push(`--${mode}`);
  const pairs = n('pairs');
  if (pairs !== undefined) args.push('--pairs', String(pairs));
  const budget = n('time_budget_minutes');
  if (budget !== undefined) args.push('--time-budget', String(budget));
  if (b('memory') === false) args.push('--no-memory');
  args.push('--out', DEFAULT_OUT);
  return { kind: 'compare', args, out: DEFAULT_OUT };
}
