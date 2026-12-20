/**
 * `pairrun mcp` (spec §13 J2): a Model Context Protocol server on stdin and
 * stdout, so an AI coding agent can run pairrun. JSON-RPC 2.0, one message per
 * line. Written by hand: the part of MCP a tools-only server needs is small,
 * and the npm package stays small.
 *
 * Each tool call runs pairrun's own command line in a child process, so
 * nothing a run prints can reach the protocol stream, and a stop is the usual
 * Ctrl-C with its cleanup. One run at a time: two comparisons would fight over
 * the machine and the ports.
 */

import type { ComparisonAnalysis } from '@pairrun/analysis';
import { problemId, problems } from '@pairrun/report';

import {
  ArgumentError,
  checkArguments,
  TOOLS,
  toolRun,
  type ToolName,
  type ToolRun,
} from './mcp-tools.js';

/** Newest first. The client's version is used when it's one of these, else the newest. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

/** JSON-RPC error codes. */
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** At most one progress message per this many milliseconds; the newest line wins. */
export const PROGRESS_EVERY_MS = 500;
/** Lines of a failed run's log returned with the error. */
const ERROR_LINES = 30;

const INSTRUCTIONS = `pairrun compares two versions of this repository's web app on this machine and says whether a change made it slower or broke something: page speed, requests, errors, database queries (N+1), memory. It names the changed line behind each problem.

Commit the change first: pairrun compares commits (pr defaults to HEAD, base is usually the main branch). Start with pairrun_quick (a few minutes, counts only); run pairrun_compare (10 to 30 minutes) for timing verdicts. Run pairrun_doctor when pairrun reports a setup problem. One run at a time.`;

/** A finished child: its exit code (130 when a signal stopped it). */
export interface ChildExit {
  readonly code: number;
}

export interface Child {
  readonly exit: Promise<ChildExit>;
  /** Stops the run the way Ctrl-C does: pairrun cleans up and exits with 130. */
  stop(): void;
}

export interface McpDeps {
  /** Starts `pairrun <args>`; each line it prints comes to `onLine`. */
  readonly spawn: (
    args: readonly string[],
    onLine: (stream: 'stdout' | 'stderr', line: string) => void,
  ) => Child;
  /** A file's text, or undefined when it can't be read. Paths are relative to the repository. */
  readonly readFile: (path: string) => string | undefined;
  /** The names in a folder; empty when it doesn't exist. Paths are relative to the repository. */
  readonly listDir: (path: string) => readonly string[];
  /** A new empty folder (doctor keeps its trial files there). */
  readonly tempDir: () => string;
  readonly version: string;
  /** The server's own lines (stderr). */
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

type Id = string | number;

interface Running {
  readonly id: Id;
  readonly tool: ToolName;
  readonly startedAt: number;
  readonly child: Child;
  cancelled: boolean;
}

interface ToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: boolean;
}

export class McpServer {
  private running: Running | undefined;
  private readonly finished: Promise<void>[] = [];
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(
    /** Writes one message as one line on stdout. */
    private readonly send: (message: object) => void,
    private readonly deps: McpDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimer ??
      ((timer) => {
        clearTimeout(timer as NodeJS.Timeout);
      });
  }

  /** One line from stdin. */
  handleLine(line: string): void {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.error(null, PARSE_ERROR, 'Parse error: not JSON');
      return;
    }
    if (Array.isArray(message)) {
      this.error(null, INVALID_REQUEST, 'Batches are not supported');
      return;
    }
    if (typeof message !== 'object' || message === null) {
      this.error(null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : undefined;
    if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      // A response to something we never asked, or a malformed message.
      if (id !== undefined && m.method === undefined) return;
      this.error(id ?? null, INVALID_REQUEST, 'Invalid request');
      return;
    }
    const params =
      typeof m.params === 'object' && m.params !== null
        ? (m.params as Record<string, unknown>)
        : {};
    if (id === undefined) {
      this.notification(m.method, params);
      return;
    }
    this.request(id, m.method, params);
  }

  /** stdin ended: stops a running tool and waits for it. */
  async close(): Promise<void> {
    if (this.running !== undefined) {
      this.running.cancelled = true;
      this.running.child.stop();
    }
    await Promise.all(this.finished);
  }

  private notification(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/cancelled') {
      const running = this.running;
      const requestId = params['requestId'];
      if (running !== undefined && running.id === requestId && !running.cancelled) {
        running.cancelled = true;
        this.deps.log(`pairrun mcp: stopping ${running.tool} (cancelled by the client)`);
        running.child.stop();
      }
    }
    // notifications/initialized and anything else: nothing to do.
  }

  private request(id: Id, method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'initialize': {
        const asked = params['protocolVersion'];
        const version = PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0];
        this.result(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'pairrun', title: 'pairrun', version: this.deps.version },
          instructions: INSTRUCTIONS,
        });
        return;
      }
      case 'ping':
        this.result(id, {});
        return;
      case 'tools/list':
        this.result(id, { tools: TOOLS });
        return;
      case 'tools/call':
        this.call(id, params);
        return;
      default:
        this.error(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private call(id: Id, params: Record<string, unknown>): void {
    const name = params['name'];
    const tool = TOOLS.find((t) => t.name === name);
    if (tool === undefined) {
      this.error(id, INVALID_PARAMS, `Unknown tool: ${String(name)}`);
      return;
    }
    const input = params['arguments'] ?? {};
    let run: ToolRun;
    try {
      checkArguments(tool.inputSchema, input);
      run = toolRun(tool.name, input as Record<string, unknown>, this.deps.tempDir);
    } catch (error) {
      if (!(error instanceof ArgumentError)) throw error;
      this.result(id, textResult(`pairrun: ${error.message}`, true));
      return;
    }
    if (run.kind === 'last-result') {
      this.result(id, this.lastResult(run.out));
      return;
    }
    if (this.running !== undefined) {
      const since = new Date(this.running.startedAt).toISOString().slice(11, 16);
      this.result(
        id,
        textResult(
          `pairrun is already running ${this.running.tool} (started ${since} UTC). One run at a time: wait for it, or cancel it.`,
          true,
        ),
      );
      return;
    }
    const meta = params['_meta'] as { progressToken?: unknown } | undefined;
    const token =
      typeof meta?.progressToken === 'string' || typeof meta?.progressToken === 'number'
        ? meta.progressToken
        : undefined;
    this.start(id, tool.name, run, token);
  }

  private start(
    id: Id,
    tool: ToolName,
    run: ToolRun & { args: readonly string[] },
    token?: Id,
  ): void {
    const stdout: string[] = [];
    const log: string[] = [];
    let lines = 0;
    let lastSent = -Infinity;
    let pending: string | undefined;
    let timer: unknown;
    const sendProgress = (): void => {
      timer = undefined;
      if (pending === undefined || token === undefined) return;
      lastSent = this.now();
      this.send({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: token, progress: lines, message: pending },
      });
      pending = undefined;
    };
    const onLine = (stream: 'stdout' | 'stderr', line: string): void => {
      if (stream === 'stdout') {
        stdout.push(line);
        return;
      }
      log.push(line);
      if (log.length > ERROR_LINES) log.shift();
      if (!line.startsWith('pairrun')) return;
      lines += 1;
      pending = line;
      if (token === undefined || timer !== undefined) return;
      const wait = lastSent + PROGRESS_EVERY_MS - this.now();
      if (wait <= 0) sendProgress();
      else timer = this.setTimer(sendProgress, wait);
    };
    this.deps.log(`pairrun mcp: ${tool}: pairrun ${run.args.join(' ')}`);
    // Each compare saves into a new compare-<time> folder: the one that wasn't there before is this run's.
    const before = new Set(run.kind === 'compare' ? this.deps.listDir(run.out) : []);
    let child: Child;
    try {
      child = this.deps.spawn(run.args, onLine);
    } catch (error) {
      this.result(id, textResult(`pairrun couldn't start: ${errorText(error)}`, true));
      return;
    }
    const running: Running = { id, tool, startedAt: this.now(), child, cancelled: false };
    this.running = running;
    const done = child.exit
      .catch((error: unknown) => {
        log.push(`pairrun couldn't run: ${errorText(error)}`);
        return { code: 3 };
      })
      .then(({ code }) => {
        if (timer !== undefined) this.clearTimer(timer);
        this.running = undefined;
        this.deps.log(`pairrun mcp: ${tool} ended with exit code ${String(code)}`);
        // MCP: a cancelled request gets no answer.
        if (running.cancelled) return;
        this.result(
          id,
          run.kind === 'compare'
            ? this.compareResult(
                newestRun(this.deps.listDir(run.out), before, run.out),
                code,
                stdout,
                log,
              )
            : this.doctorResult(run.out, code, stdout, log),
        );
      });
    this.finished.push(done);
  }

  private compareResult(
    dir: string | undefined,
    code: number,
    stdout: readonly string[],
    log: readonly string[],
  ): ToolResult {
    if (code !== 0 && code !== 1 && code !== 2) return failed(code, log);
    const comment =
      (dir === undefined ? undefined : this.deps.readFile(`${dir}/comment.md`)) ??
      stdout.join('\n');
    const saved =
      dir === undefined ? undefined : parseResult(this.deps.readFile(`${dir}/result.json`));
    const outcome = saved?.outcome ?? outcomeFor(code);
    return {
      content: [
        {
          type: 'text',
          text: `${comment.trimEnd()}\n\nOutcome: ${outcome} (exit code ${String(code)}).${dir === undefined ? '' : ` Raw results: ${dir}/result.json`}`,
        },
      ],
      structuredContent: {
        exitCode: code,
        outcome,
        problems: saved === undefined ? [] : problemList(saved),
        ...(dir === undefined ? {} : { resultFile: `${dir}/result.json` }),
      },
    };
  }

  private doctorResult(
    out: string | undefined,
    code: number,
    stdout: readonly string[],
    log: readonly string[],
  ): ToolResult {
    if (code !== 0 && code !== 4) return failed(code, log);
    const found = doctorProblems(stdout);
    const text = stdout.join('\n').trimEnd();
    return {
      content: [
        {
          type: 'text',
          text: `${text === '' ? log.join('\n') : text}${out === undefined ? '' : `\n\nFiles from the trial run (screenshots, log): ${out}`}`,
        },
      ],
      structuredContent: {
        exitCode: code,
        problems: found,
        ...(out === undefined ? {} : { files: out }),
      },
    };
  }

  private lastResult(out: string): ToolResult {
    const dir = newestRun(this.deps.listDir(out), new Set(), out);
    const comment = dir === undefined ? undefined : this.deps.readFile(`${dir}/comment.md`);
    if (dir === undefined || comment === undefined) {
      return textResult(
        `No saved result in ${out}: run pairrun_quick or pairrun_compare first.`,
        true,
      );
    }
    const saved = parseResult(this.deps.readFile(`${dir}/result.json`));
    return {
      content: [
        {
          type: 'text',
          text: `${comment.trimEnd()}\n\nOutcome: ${saved?.outcome ?? 'unknown'}. Raw results: ${dir}/result.json`,
        },
      ],
      structuredContent: {
        outcome: saved?.outcome ?? 'unknown',
        problems: saved === undefined ? [] : problemList(saved),
        resultFile: `${dir}/result.json`,
      },
    };
  }

  private result(id: Id, result: object): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  private error(id: Id | null, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }
}

/** The newest `compare-<time>-<id>` folder in `out` that isn't in `before`, as a path. */
export function newestRun(
  names: readonly string[],
  before: ReadonlySet<string>,
  out: string,
): string | undefined {
  const newest = names
    .filter((name) => name.startsWith('compare-') && !before.has(name))
    .sort()
    .at(-1);
  return newest === undefined ? undefined : `${out}/${newest}`;
}

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function failed(code: number, log: readonly string[]): ToolResult {
  const why =
    code === 4
      ? 'pairrun stopped on a setup or option problem (exit code 4)'
      : code === 130
        ? 'pairrun was stopped (exit code 130)'
        : `pairrun failed (exit code ${String(code)})`;
  return textResult(`${why}. The end of its log:\n\n${log.join('\n')}`, true);
}

function outcomeFor(code: number): string {
  return code === 0 ? 'pass' : code === 1 ? 'regression' : 'inconclusive';
}

interface SavedResult extends Pick<
  ComparisonAnalysis,
  'results' | 'findings' | 'flowIssues' | 'memory' | 'serverMemory' | 'appFailure'
> {
  readonly outcome: string;
}

/** result.json's analysis fields, when the file reads. */
function parseResult(text: string | undefined): SavedResult | undefined {
  if (text === undefined) return undefined;
  try {
    const json = JSON.parse(text) as Partial<SavedResult>;
    if (typeof json.outcome !== 'string') return undefined;
    return {
      outcome: json.outcome,
      results: Array.isArray(json.results) ? json.results : [],
      findings: Array.isArray(json.findings) ? json.findings : [],
      flowIssues: Array.isArray(json.flowIssues) ? json.flowIssues : [],
      ...(json.memory === undefined ? {} : { memory: json.memory }),
      ...(json.serverMemory === undefined ? {} : { serverMemory: json.serverMemory }),
      ...(json.appFailure === undefined ? {} : { appFailure: json.appFailure }),
    };
  } catch {
    return undefined;
  }
}

/** The problems as the comment lists them, with the ids `/pairrun dismiss` takes (G7a). */
function problemList(saved: SavedResult): Record<string, unknown>[] {
  try {
    return problems(saved as unknown as ComparisonAnalysis).map((p) => ({
      id: p.key === 'app' ? 'app' : problemId(p),
      kind: p.kind,
      verdict: p.verdict,
      text: p.text,
      ...(p.cause === undefined ? {} : { cause: `${p.cause.file}:${String(p.cause.line)}` }),
    }));
  } catch {
    return [];
  }
}

const MARKS = { '✗': 'error', '⚠': 'warning', ℹ: 'info' } as const;

/**
 * Doctor's problems as it printed them: "✗ PR016 <title>", then its detail indented (A6).
 * Both the quick checks and the trial run print this way.
 */
export function doctorProblems(lines: readonly string[]): Record<string, string>[] {
  const found: Record<string, string>[] = [];
  lines.forEach((line, i) => {
    const match = /^([✗⚠ℹ]) (PR\d{3}) (.+)$/u.exec(line);
    if (match === null) return;
    const [, mark, code, title] = match as unknown as [string, keyof typeof MARKS, string, string];
    const next = lines[i + 1] ?? '';
    found.push({
      code,
      severity: MARKS[mark],
      title,
      ...(next.startsWith('  ') && !next.startsWith('  Fix:') ? { detail: next.trim() } : {}),
    });
  });
  return found;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
