/** `pairrun mcp`: starts the MCP server (spec §13 J2) on this process's stdin and stdout. */

import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { EXIT } from './compare-command.js';
import { McpServer, type Child, type McpDeps } from './mcp-server.js';
import { pairrunVersion } from './version.js';

export const MCP_USAGE = `Usage: pairrun mcp

Starts pairrun's MCP server on stdin and stdout, for AI coding agents. The
agent's client starts it in your repository, for example:

  claude mcp add pairrun -- npx -y pairrun mcp

Tools: pairrun_quick, pairrun_compare, pairrun_doctor, pairrun_last_result.
Each runs pairrun's own command line here, one at a time; results go to
.pairrun, as with pairrun compare.

Options:
  -h, --help   show this help`;

export function parseMcpArgs(argv: readonly string[]): 'help' | 'run' {
  const { values } = parseArgs({
    args: [...argv],
    options: { help: { type: 'boolean', short: 'h' } },
    allowPositionals: false,
    strict: true,
  });
  return values.help === true ? 'help' : 'run';
}

export interface McpIo {
  readonly stderr: (text: string) => void;
}

/**
 * Serves until stdin ends or `signal` aborts, then stops a running tool and waits for its
 * cleanup. `bin` is pairrun's own script, which each tool call runs with this Node.
 */
export async function runMcp(
  io: McpIo,
  signal?: AbortSignal,
  options: {
    readonly input?: NodeJS.ReadableStream;
    readonly output?: (line: string) => void;
    readonly bin?: string;
    readonly cwd?: string;
  } = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const bin = options.bin ?? process.argv[1];
  if (bin === undefined) throw new Error("can't find pairrun's own script to run");
  const write = options.output ?? ((line: string) => process.stdout.write(line));
  const deps: McpDeps = {
    spawn: (args, onLine) => spawnPairrun(bin, args, cwd, onLine),
    readFile: (path) => {
      try {
        return readFileSync(isAbsolute(path) ? path : resolve(cwd, path), 'utf8');
      } catch {
        return undefined;
      }
    },
    listDir: (path) => {
      try {
        return readdirSync(isAbsolute(path) ? path : resolve(cwd, path));
      } catch {
        return [];
      }
    },
    tempDir: () => mkdtempSync(join(tmpdir(), 'pairrun-doctor-')),
    version: pairrunVersion(),
    log: (line) => {
      io.stderr(`${line}\n`);
    },
  };
  const server = new McpServer((message) => {
    write(`${JSON.stringify(message)}\n`);
  }, deps);
  io.stderr(`pairrun mcp ${deps.version}: serving on stdin/stdout in ${cwd}\n`);
  const lines = createInterface({ input: options.input ?? process.stdin, crlfDelay: Infinity });
  const ended = new Promise<void>((done) => {
    lines.on('close', done);
    signal?.addEventListener(
      'abort',
      () => {
        lines.close();
      },
      { once: true },
    );
  });
  lines.on('line', (line) => {
    server.handleLine(line);
  });
  await ended;
  await server.close();
  return signal?.aborted === true ? EXIT.interrupted : EXIT.pass;
}

/** `node <bin> <args>` in `cwd`, with no shell; its lines go to `onLine`. */
function spawnPairrun(
  bin: string,
  args: readonly string[],
  cwd: string,
  onLine: (stream: 'stdout' | 'stderr', line: string) => void,
): Child {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    onLine('stdout', line);
  });
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => {
    onLine('stderr', line);
  });
  const exit = new Promise<{ code: number }>((done, fail) => {
    child.once('error', fail);
    child.once('close', (code) => {
      done({ code: code ?? EXIT.interrupted });
    });
  });
  return {
    exit,
    stop: () => {
      if (child.exitCode === null) child.kill('SIGINT');
    },
  };
}
