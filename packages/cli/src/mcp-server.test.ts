import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { runMcp } from './mcp-command.js';
import { McpServer, PROGRESS_EVERY_MS, PROTOCOL_VERSIONS, type McpDeps } from './mcp-server.js';
import { checkArguments, TOOLS, toolRun } from './mcp-tools.js';

interface FakeChild {
  readonly args: readonly string[];
  line(stream: 'stdout' | 'stderr', text: string): void;
  end(code: number): Promise<void>;
  stopped: boolean;
}

function setup(files: Record<string, string> = {}) {
  const sent: Record<string, unknown>[] = [];
  const children: FakeChild[] = [];
  let clock = 1_000_000;
  const timers: { fn: () => void; at: number }[] = [];
  const deps: McpDeps = {
    spawn: (args, onLine) => {
      let finish: (exit: { code: number }) => void = () => undefined;
      const exit = new Promise<{ code: number }>((done) => {
        finish = done;
      });
      const child: FakeChild = {
        args,
        stopped: false,
        line: (stream, text) => {
          onLine(stream, text);
        },
        end: async (code) => {
          finish({ code });
          await new Promise((r) => setTimeout(r, 0));
        },
      };
      children.push(child);
      return {
        exit,
        stop: () => {
          child.stopped = true;
        },
      };
    },
    readFile: (path) => files[path],
    listDir: (path) => [
      ...new Set(
        Object.keys(files)
          .filter((key) => key.startsWith(`${path}/`))
          .map((key) => key.slice(path.length + 1).split('/')[0] ?? ''),
      ),
    ],
    tempDir: () => '/tmp/pairrun-doctor-x',
    version: '9.9.9',
    log: () => undefined,
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock + ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      timers.splice(timers.indexOf(timer as (typeof timers)[number]), 1);
    },
  };
  const server = new McpServer((m) => sent.push(m as Record<string, unknown>), deps);
  const send = (message: object): void => {
    server.handleLine(JSON.stringify(message));
  };
  const call = (id: number, name: string, args: object = {}, meta?: object): void => {
    send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    });
  };
  const tick = (ms: number): void => {
    clock += ms;
    for (const timer of [...timers]) {
      if (timer.at <= clock) {
        timers.splice(timers.indexOf(timer), 1);
        timer.fn();
      }
    }
  };
  const answer = (id: number) => sent.find((m) => m['id'] === id);
  return { server, sent, children, send, call, tick, answer, files };
}

const savedResult = JSON.stringify({
  outcome: 'regression',
  results: [
    {
      kind: 'timing',
      flow: 'browse',
      metric: 'LCP',
      unit: 'ms',
      scale: 'log',
      blocking: true,
      pairs: 20,
      base: 400,
      pr: 700,
      shift: Math.log(1.75),
      interval: { low: 0.4, high: 0.7 },
      delta: 0.05,
      verdict: 'regression',
      pWorse: 1,
      pBetter: 0,
      cause: { file: 'src/page.tsx', line: 10, label: 'likely', how: 'url' },
    },
  ],
  findings: [],
  flowIssues: [],
});

describe('pairrun mcp: protocol', () => {
  it('answers initialize with the client version when it knows it, else the newest', () => {
    const t = setup();
    t.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    t.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    expect(t.answer(1)).toMatchObject({
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'pairrun', version: '9.9.9' },
      },
    });
    expect(t.answer(2)).toMatchObject({ result: { protocolVersion: PROTOCOL_VERSIONS[0] } });
  });

  it('lists the four tools, each with a closed input schema', () => {
    const t = setup();
    t.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (t.answer(1)?.['result'] as { tools: { name: string; inputSchema: object }[] })
      .tools;
    expect(tools.map((x) => x.name).sort()).toEqual([
      'pairrun_compare',
      'pairrun_doctor',
      'pairrun_last_result',
      'pairrun_quick',
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });

  it('answers ping, ignores notifications, and refuses what it does not know', () => {
    const t = setup();
    t.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    t.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    t.send({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
    t.server.handleLine('{not json');
    t.server.handleLine('[{"jsonrpc":"2.0","id":3,"method":"ping"}]');
    t.server.handleLine('');
    t.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope' } });
    expect(t.sent).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        error: { code: -32601, message: 'Method not found: resources/list' },
      },
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: not JSON' } },
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } },
      { jsonrpc: '2.0', id: 4, error: { code: -32602, message: 'Unknown tool: nope' } },
    ]);
  });
});

describe('pairrun mcp: arguments', () => {
  const schema = (name: string) =>
    TOOLS.find((t) => t.name === name)?.inputSchema ?? { type: 'object' as const };

  it('refuses unknown keys, wrong types and out-of-range numbers', () => {
    expect(() => {
      checkArguments(schema('pairrun_compare'), { base: 'main', colour: 'red' });
    }).toThrow('unknown argument "colour"');
    expect(() => {
      checkArguments(schema('pairrun_compare'), { base: 3 });
    }).toThrow('base must be a string');
    expect(() => {
      checkArguments(schema('pairrun_quick'), { base: 'main', pairs: 4 });
    }).toThrow('pairs must be at most 3');
    expect(() => {
      checkArguments(schema('pairrun_compare'), { base: 'main', mode: 'fast' });
    }).toThrow('mode must be one of full, quick');
  });

  it('turns a call into pairrun compare, keeping refs from becoming options', () => {
    const temp = () => '/tmp/x';
    expect(
      toolRun(
        'pairrun_compare',
        { base: 'main', pr: 'HEAD', pairs: 10, memory: false, all_flows: true, mode: 'full' },
        temp,
      ),
    ).toEqual({
      kind: 'compare',
      out: '.pairrun',
      args: [
        'compare',
        '--base',
        'main',
        '--pr',
        'HEAD',
        '--all-flows',
        '--full',
        '--pairs',
        '10',
        '--no-memory',
        '--out',
        '.pairrun',
      ],
    });
    expect(toolRun('pairrun_quick', { base: 'origin/main' }, temp)).toMatchObject({
      args: ['compare', '--base', 'origin/main', '--quick', '--out', '.pairrun'],
    });
    expect(() => toolRun('pairrun_compare', { base: '--exec=evil' }, temp)).toThrow(
      'base must not start with "-"',
    );
    expect(() => toolRun('pairrun_compare', { base: 'main; rm -rf /' }, temp)).toThrow(
      'spaces or control characters',
    );
    expect(() => toolRun('pairrun_compare', {}, temp)).toThrow('base is required');
  });

  it('takes two running apps instead of commits, but not both', () => {
    const temp = () => '/tmp/x';
    expect(
      toolRun(
        'pairrun_quick',
        {
          base_url: 'http://localhost:3000',
          pr_url: 'http://localhost:3001',
          flow: 'flows/a.ts',
          allow: ['fonts.googleapis.com'],
        },
        temp,
      ),
    ).toMatchObject({
      args: [
        'compare',
        '--base-url',
        'http://localhost:3000',
        '--pr-url',
        'http://localhost:3001',
        '--flow',
        'flows/a.ts',
        '--allow',
        'fonts.googleapis.com',
        '--quick',
        '--out',
        '.pairrun',
      ],
    });
    expect(() =>
      toolRun(
        'pairrun_quick',
        { base: 'main', base_url: 'http://a', pr_url: 'http://b', flow: 'f' },
        temp,
      ),
    ).toThrow('not both');
    expect(() =>
      toolRun(
        'pairrun_quick',
        { base_url: 'file:///etc/passwd', pr_url: 'http://b', flow: 'f' },
        temp,
      ),
    ).toThrow('http or https');
    expect(() => toolRun('pairrun_quick', { base: 'main', flow: 'f' }, temp)).toThrow(
      'flow goes with base_url',
    );
  });

  it('sends bad arguments back as a tool error the agent can read', () => {
    const t = setup();
    t.call(1, 'pairrun_compare', { base: 'main', pairs: 0 });
    expect(t.answer(1)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: 'pairrun: pairs must be at least 1' }],
      },
    });
    expect(t.children).toHaveLength(0);
  });
});

describe('pairrun mcp: running pairrun', () => {
  it('returns the comment, the outcome and the problems with their ids', async () => {
    const t = setup({
      '.pairrun/compare-2026-12-01T10-00-00-000-aaaa/comment.md': 'an OLD comment',
      '.pairrun/compare-2026-12-01T10-00-00-000-aaaa/result.json': '{"outcome":"pass"}',
    });
    t.call(7, 'pairrun_compare', { base: 'main' });
    expect(t.children[0]?.args).toEqual(['compare', '--base', 'main', '--out', '.pairrun']);
    t.children[0]?.line('stdout', 'the comment');
    // The run saves into a new folder of its own.
    t.files['.pairrun/compare-2026-12-20T10-00-00-000-bbbb/comment.md'] =
      '## pairrun: ⛔ 1 regression\n';
    t.files['.pairrun/compare-2026-12-20T10-00-00-000-bbbb/result.json'] = savedResult;
    await t.children[0]?.end(1);
    const result = t.answer(7)?.['result'] as {
      content: { text: string }[];
      structuredContent: { problems: { id: string; cause?: string }[] };
    };
    expect(result.content[0]?.text).toContain('## pairrun: ⛔ 1 regression');
    expect(result.content[0]?.text).toContain('Outcome: regression (exit code 1)');
    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      outcome: 'regression',
      resultFile: '.pairrun/compare-2026-12-20T10-00-00-000-bbbb/result.json',
      problems: [{ kind: 'lcp', verdict: 'regression', cause: 'src/page.tsx:10' }],
    });
    expect(result.structuredContent.problems[0]?.id).toMatch(/^lcp-[0-9a-f]{6}$/);
  });

  it('returns the end of the log as an error when pairrun fails', async () => {
    const t = setup({
      '.pairrun/compare-2026-12-01T10-00-00-000-aaaa/comment.md': 'an OLD comment',
    });
    t.call(1, 'pairrun_quick', { base: 'main' });
    t.children[0]?.line('stderr', 'pairrun: building base…');
    t.children[0]?.line('stderr', 'pairrun error: the build failed');
    await t.children[0]?.end(3);
    const result = t.answer(1)?.['result'] as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('pairrun failed (exit code 3)');
    expect(result.content[0]?.text).toContain('pairrun error: the build failed');
    expect(result.content[0]?.text).not.toContain('OLD');
  });

  it('runs doctor into a new folder and returns its problems', async () => {
    const t = setup();
    t.call(2, 'pairrun_doctor', { config: 'app/pairrun.yml' });
    expect(t.children[0]?.args).toEqual([
      'doctor',
      '--out',
      '/tmp/pairrun-doctor-x',
      '--config',
      'app/pairrun.yml',
    ]);
    for (const line of [
      'pairrun doctor',
      '✗ PR016 A stateful service is not reset',
      '  redis keeps its data between runs.',
      '  Fix: add app.reset',
      '⚠ PR021 The workflow files are missing',
      '  Fix: npx pairrun init',
    ]) {
      t.children[0]?.line('stdout', line);
    }
    await t.children[0]?.end(4);
    expect(t.answer(2)?.['result']).toMatchObject({
      structuredContent: {
        exitCode: 4,
        files: '/tmp/pairrun-doctor-x',
        problems: [
          {
            code: 'PR016',
            severity: 'error',
            title: 'A stateful service is not reset',
            detail: 'redis keeps its data between runs.',
          },
          { code: 'PR021', severity: 'warning', title: 'The workflow files are missing' },
        ],
      },
    });
    expect(t.answer(2)?.['result']).not.toHaveProperty('isError');
  });

  it('runs doctor without a folder when it only checks the files', async () => {
    const t = setup();
    t.call(3, 'pairrun_doctor', { run: false });
    expect(t.children[0]?.args).toEqual(['doctor', '--no-run']);
    await t.children[0]?.end(0);
    expect(t.answer(3)?.['result']).toMatchObject({
      structuredContent: { exitCode: 0, problems: [] },
    });
    expect(JSON.stringify(t.answer(3))).not.toContain('files');
  });

  it('runs one at a time', async () => {
    const t = setup();
    t.call(1, 'pairrun_quick', { base: 'main' });
    t.call(2, 'pairrun_compare', { base: 'main' });
    expect(t.children).toHaveLength(1);
    expect(t.answer(2)).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(t.answer(2))).toContain('already running pairrun_quick');
    await t.children[0]?.end(0);
    t.call(3, 'pairrun_quick', { base: 'main' });
    expect(t.children).toHaveLength(2);
  });

  it('sends progress at most twice a second, the newest line winning', async () => {
    const t = setup();
    t.call(1, 'pairrun_quick', { base: 'main' }, { progressToken: 'tok' });
    const child = t.children[0];
    child?.line('stderr', 'pairrun: one');
    child?.line('stderr', 'pairrun: two');
    child?.line('stderr', 'some app output');
    child?.line('stderr', 'pairrun: three');
    const progress = () => t.sent.filter((m) => m['method'] === 'notifications/progress');
    expect(progress().map((m) => m['params'])).toEqual([
      { progressToken: 'tok', progress: 1, message: 'pairrun: one' },
    ]);
    t.tick(PROGRESS_EVERY_MS);
    expect(progress().map((m) => m['params'])).toEqual([
      { progressToken: 'tok', progress: 1, message: 'pairrun: one' },
      { progressToken: 'tok', progress: 3, message: 'pairrun: three' },
    ]);
    await child?.end(0);
    expect(t.answer(1)).toBeDefined();
  });

  it('sends no progress without a token', async () => {
    const t = setup();
    t.call(1, 'pairrun_quick', { base: 'main' });
    t.children[0]?.line('stderr', 'pairrun: one');
    await t.children[0]?.end(0);
    expect(t.sent.filter((m) => m['method'] !== undefined)).toEqual([]);
  });

  it('stops the run when the client cancels it, and answers nothing', async () => {
    const t = setup();
    t.call(5, 'pairrun_compare', { base: 'main' });
    t.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4 } });
    expect(t.children[0]?.stopped).toBe(false);
    t.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } });
    expect(t.children[0]?.stopped).toBe(true);
    await t.children[0]?.end(130);
    expect(t.answer(5)).toBeUndefined();
  });

  it('stops a running tool when stdin ends', async () => {
    const t = setup();
    t.call(1, 'pairrun_quick', { base: 'main' });
    const closed = t.server.close();
    expect(t.children[0]?.stopped).toBe(true);
    await t.children[0]?.end(130);
    await closed;
  });

  it('reads the last result without running anything', () => {
    const t = setup({
      'out/compare-2026-12-01T10-00-00-000-aaaa/comment.md': 'older',
      'out/compare-2026-12-02T10-00-00-000-aaaa/comment.md': '## pairrun: ✅ pass\n',
      'out/compare-2026-12-02T10-00-00-000-aaaa/result.json': '{"outcome":"pass"}',
      'out/not-a-run/comment.md': 'not this',
    });
    t.call(1, 'pairrun_last_result', { out: 'out' });
    t.call(2, 'pairrun_last_result');
    expect(t.children).toHaveLength(0);
    expect(t.answer(1)).toMatchObject({
      result: {
        content: [{ text: expect.stringContaining('## pairrun: ✅ pass') as unknown }],
        structuredContent: {
          outcome: 'pass',
          problems: [],
          resultFile: 'out/compare-2026-12-02T10-00-00-000-aaaa/result.json',
        },
      },
    });
    expect(t.answer(2)).toMatchObject({ result: { isError: true } });
  });
});

describe('pairrun mcp: on stdin and stdout', () => {
  it('writes nothing but protocol lines and exits when stdin ends', async () => {
    const input = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    const done = runMcp({ stderr: (t) => err.push(t) }, undefined, {
      input,
      output: (line) => out.push(line),
      bin: '/nonexistent/bin.js',
      cwd: '/tmp',
    });
    input.write(
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n',
    );
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    input.end();
    expect(await done).toBe(0);
    expect(out).toHaveLength(2);
    for (const line of out) {
      expect(line.endsWith('\n')).toBe(true);
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    }
    expect(err.join('')).toContain('pairrun mcp');
  });
});
