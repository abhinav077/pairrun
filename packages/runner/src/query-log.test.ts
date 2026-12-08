/**
 * Tests for query-log.ts. No Docker and no database: the process that follows the log is a
 * fake whose output the test writes chunk by chunk, and the marker queries go to a fake that
 * records them. Most tests also replace the log parser with a fake, so they only test what
 * QueryLog itself does; one reads a real piece of Postgres log with the real parser.
 */

import { POSTGRES_LOG_FLAGS, type QueryMark, type RunQueries } from '@pairrun/probes';
import { describe, expect, it } from 'vitest';

import type { ComposeModel } from './compose.js';
import {
  QueryLog,
  withStatementLog,
  type LogFollower,
  type LogReader,
  type TextStream,
} from './query-log.js';

/** One output stream of the fake follower: `write` hands a chunk to whoever listens. */
class FakeStream implements TextStream {
  encoding: string | undefined;
  readonly #listeners: ((chunk: string) => void)[] = [];

  setEncoding(encoding: 'utf8'): void {
    this.encoding = encoding;
  }

  on(_event: 'data', listener: (chunk: string) => void): void {
    this.#listeners.push(listener);
  }

  write(chunk: string): void {
    for (const listener of this.#listeners) listener(chunk);
  }
}

/** A stand-in for the `docker logs --follow` process. */
class FakeFollower implements LogFollower {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  kills = 0;
  readonly #listeners: { event: string; listener: (error: Error) => void }[] = [];

  on(event: 'close' | 'error', listener: (() => void) | ((error: Error) => void)): void {
    this.#listeners.push({ event, listener });
  }

  kill(): void {
    this.kills += 1;
  }

  /** The process ends, as when its container is removed. */
  end(event: 'close' | 'error' = 'close'): void {
    for (const entry of this.#listeners) {
      if (entry.event === event) entry.listener(new Error('spawn docker ENOENT'));
    }
  }
}

interface Setup {
  readonly log: QueryLog;
  /** Every follower started, in order. */
  readonly followers: FakeFollower[];
  /** The newest follower. */
  readonly follower: () => FakeFollower;
  /** The marker queries sent, in order. */
  readonly sent: string[];
  /** The text the fake parser was given. */
  readonly parsed: string[];
  /** What the fake runQueries was given. */
  readonly summarized: { run: string; marks: readonly QueryMark[]; requests: unknown }[];
}

const QUERIES: RunQueries = { steps: [{ step: '', queries: [], ms: 0 }] };

/** A QueryLog on fakes. `mark` answers each marker query; by default they all succeed. */
function setup(
  options: {
    readonly mark?: (sql: string, index: number) => Promise<void>;
    readonly timeoutMs?: number;
    readonly reader?: Partial<LogReader>;
  } = {},
): Setup {
  const followers: FakeFollower[] = [];
  const sent: string[] = [];
  const parsed: string[] = [];
  const summarized: Setup['summarized'] = [];
  let clock = 1_000;
  const log = new QueryLog({
    container: 'c0ffee',
    env: {},
    mark: (sql) => {
      sent.push(sql);
      return options.mark?.(sql, sent.length - 1) ?? Promise.resolve();
    },
    spawn: () => {
      const follower = new FakeFollower();
      followers.push(follower);
      return follower;
    },
    // Each reading is 10 ms after the last.
    now: () => (clock += 10),
    closingMarkerTimeoutMs: options.timeoutMs ?? 1_000,
    reader: options.reader ?? {
      markerSql: (run, index) => `MARK ${run} ${String(index)};`,
      parsePostgresLog: (text) => {
        parsed.push(text);
        return [];
      },
      runQueries: (_statements, summary) => {
        summarized.push({
          run: summary.run,
          marks: summary.marks,
          requests: summary.requests,
        });
        return QUERIES;
      },
    },
  });
  const follower = (): FakeFollower => {
    const newest = followers.at(-1);
    if (newest === undefined) throw new Error('no follower was started');
    return newest;
  };
  return { log, followers, follower, sent, parsed, summarized };
}

/** Lets promise callbacks that are ready run (a marker's answer being noted, say). */
async function tick(): Promise<void> {
  await new Promise((done) => {
    setImmediate(done);
  });
}

const model = (db: Readonly<Record<string, unknown>>): ComposeModel => ({
  name: 'shop',
  services: { web: { image: 'shop' }, db: { image: 'postgres:17', ...db } },
});

describe('withStatementLog', () => {
  it('gives a service without a command `postgres` plus the flags', () => {
    for (const db of [{}, { command: null }, { command: [] }]) {
      const result = withStatementLog(model(db), 'db');
      expect(result.on).toBe(true);
      expect(result.model.services['db']?.['command']).toEqual(['postgres', ...POSTGRES_LOG_FLAGS]);
    }
  });

  it("adds the flags after the service's own, when its command starts with postgres or a flag", () => {
    const own = ['postgres', '-c', 'max_connections=200', '-c', 'log_min_duration_statement=500'];
    const result = withStatementLog(model({ command: own }), 'db');
    expect(result.on).toBe(true);
    // After the service's own flags: for a setting given twice, Postgres takes the last.
    expect(result.model.services['db']?.['command']).toEqual([...own, ...POSTGRES_LOG_FLAGS]);

    const flagsOnly = withStatementLog(model({ command: ['-c', 'fsync=off'] }), 'db');
    expect(flagsOnly.on).toBe(true);
    expect(flagsOnly.model.services['db']?.['command']).toEqual([
      '-c',
      'fsync=off',
      ...POSTGRES_LOG_FLAGS,
    ]);
  });

  it('leaves the other services, and everything else about the database service, as they are', () => {
    const input = model({ environment: { POSTGRES_PASSWORD: 'pw' }, ports: [{ target: 5432 }] });
    const result = withStatementLog(input, 'db');
    expect(result.model.name).toBe('shop');
    expect(result.model.services['web']).toBe(input.services['web']);
    expect(result.model.services['db']).toEqual({
      ...input.services['db'],
      command: ['postgres', ...POSTGRES_LOG_FLAGS],
    });
  });

  it('never changes the model it was given', () => {
    const own = ['postgres', '-c', 'fsync=off'];
    const input = model({ command: own });
    const before = structuredClone(input);
    const result = withStatementLog(input, 'db');
    expect(result.model).not.toBe(input);
    expect(input).toEqual(before);
    expect(own).toEqual(['postgres', '-c', 'fsync=off']);
  });

  it('leaves a command that runs something else alone, and says which flags to add by hand', () => {
    const commands: unknown[] = [
      ['docker-entrypoint-custom.sh', 'postgres'],
      ['sh', '-c', 'exec postgres'],
      'postgres -c fsync=off',
    ];
    for (const command of commands) {
      const input = model({ command });
      const result = withStatementLog(input, 'db');
      expect(result.model).toBe(input);
      expect(result.on).toBe(false);
      if (result.on) continue;
      expect(result.reason).toMatch(/^the "db" service runs its own command/);
      expect(result.reason).toMatch(/the database probe is off for this comparison/);
      expect(result.reason).toContain('-c log_min_duration_statement=0 -c compute_query_id=on');
      // A flag with spaces in it is shown in quotes, as it would be typed.
      expect(result.reason).toContain('-c "log_line_prefix=%n [%p] %Q %a "');
    }
  });

  it('leaves a service with its own entrypoint alone, whatever its command', () => {
    const input = model({ entrypoint: ['/init.sh'], command: ['postgres'] });
    const result = withStatementLog(input, 'db');
    expect(result.model).toBe(input);
    expect(result).toMatchObject({ on: false });
    if (!result.on) expect(result.reason).toMatch(/^the "db" service has its own entrypoint/);

    // `entrypoint: null` is how the resolved model writes "not set".
    expect(withStatementLog(model({ entrypoint: null }), 'db').on).toBe(true);
  });

  it('is off for a service the model does not have', () => {
    const input = model({});
    const result = withStatementLog(input, 'database');
    expect(result.model).toBe(input);
    expect(result).toMatchObject({ on: false });
  });
});

describe('QueryLog', () => {
  it('follows both streams as text from the start, and sends the first marker when a run begins', () => {
    const { log, followers, follower, sent } = setup();
    expect(followers.length).toBe(1);
    expect(follower().stdout.encoding).toBe('utf8');
    expect(follower().stderr.encoding).toBe('utf8');
    expect(sent).toEqual([]);
    log.beginRun();
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatch(/^MARK [0-9a-f]{12} 0;$/);
    log.stop();
  });

  it('records the marks in order, with when each was sent and answered', async () => {
    const { log, follower, sent, summarized } = setup();
    const recorder = log.beginRun();
    recorder.mark('open shop');
    recorder.mark('');
    // The first goes out at once; each next one when the one before has its answer.
    expect(sent.map((sql) => sql.split(' ')[2])).toEqual(['0;']);
    await tick();
    expect(sent.map((sql) => sql.split(' ')[2])).toEqual(['0;', '1;', '2;']);
    const requests = [{ key: 'GET /', started: 1, ended: 2 }];
    const finished = recorder.finish(requests);
    const closing = sent.at(-1) ?? '';
    expect(closing).toMatch(/ 3;$/);
    await tick();
    follower().stderr.write(`log line ${closing}\n`);
    expect(await finished).toBe(QUERIES);

    const [summary] = summarized;
    expect(summary?.run).toMatch(/^[0-9a-f]{12}$/);
    expect(sent[0]).toBe(`MARK ${summary?.run ?? ''} 0;`);
    expect(summary?.requests).toBe(requests);
    expect(summary?.marks.map((mark) => [mark.index, mark.step])).toEqual([
      [0, ''],
      [1, 'open shop'],
      [2, ''],
      [3, ''],
    ]);
    for (const mark of summary?.marks ?? []) {
      expect(mark.answeredAt).toBeGreaterThan(mark.sentAt);
    }
    log.stop();
  });

  it('keeps text only while a run is recording, and parses it only after the run', async () => {
    const { log, follower, sent, parsed } = setup();
    follower().stderr.write('before any run\n');
    const first = log.beginRun();
    follower().stderr.write('during the first run\n');
    expect(parsed).toEqual([]);
    const finished = first.finish([]);
    expect(parsed).toEqual([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    await finished;
    expect(parsed).toEqual([`during the first run\n${sent.at(-1) ?? ''}\n`]);

    follower().stderr.write('between runs\n');
    const second = log.beginRun();
    follower().stderr.write('during the second run\n');
    const finishedSecond = second.finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    await finishedSecond;
    expect(parsed[1]).toBe(`during the second run\n${sent.at(-1) ?? ''}\n`);
    log.stop();
  });

  it('puts together lines and a closing marker that arrive in pieces', async () => {
    const { log, follower, sent, parsed } = setup();
    const recorder = log.beginRun();
    follower().stderr.write('first li');
    follower().stderr.write('ne\nsecond line\n');
    let done = false;
    const finished = recorder.finish([]).then((queries) => {
      done = true;
      return queries;
    });
    await tick();
    const closing = sent.at(-1) ?? '';
    const half = Math.floor(closing.length / 2);
    follower().stderr.write(`prefix ${closing.slice(0, half)}`);
    await tick();
    expect(done).toBe(false);
    follower().stderr.write(closing.slice(half));
    await tick();
    // The marker's text is all there, but its line hasn't ended: more of it could follow.
    expect(done).toBe(false);
    follower().stderr.write('\n');
    expect(await finished).toBe(QUERIES);
    expect(parsed).toEqual([`first line\nsecond line\nprefix ${closing}\n`]);
    log.stop();
  });

  it('keeps the two streams apart, and reads the one the markers are on', async () => {
    const { log, follower, sent, parsed } = setup();
    const recorder = log.beginRun();
    // A chunk from the other stream lands in the middle of a line.
    follower().stderr.write('a line on std');
    follower().stdout.write('something on stdout\n');
    follower().stderr.write('err\n');
    const finished = recorder.finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    await finished;
    expect(parsed).toEqual([`a line on stderr\n${sent.at(-1) ?? ''}\n`]);

    // With `tty: true` Docker puts the whole log on stdout.
    const onTty = log.beginRun();
    follower().stdout.write('a line on stdout\n');
    const finishedOnTty = onTty.finish([]);
    await tick();
    follower().stdout.write(`${sent.at(-1) ?? ''}\n`);
    await finishedOnTty;
    expect(parsed[1]).toBe(`a line on stdout\n${sent.at(-1) ?? ''}\n`);
    log.stop();
  });

  it('finds a closing marker that was logged before finish() got its answer', async () => {
    const { log, follower, sent, parsed } = setup({
      mark: async (sql, index) => {
        // The log line is out before the query's answer is back.
        if (index === 1) follower().stderr.write(`${sql}\n`);
        await tick();
      },
    });
    const recorder = log.beginRun();
    expect(await recorder.finish([])).toBe(QUERIES);
    expect(parsed).toEqual([`${sent[1] ?? ''}\n`]);
    log.stop();
  });

  it('gives no queries when the closing marker never shows up in the log', async () => {
    const { log, follower, parsed } = setup({ timeoutMs: 30 });
    const recorder = log.beginRun();
    follower().stderr.write('a query\n');
    const started = performance.now();
    expect(await recorder.finish([])).toBeUndefined();
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    expect(parsed).toEqual([]);

    log.stop();
  });

  it('survives a marker the database refused: no unhandled error, and the run still finishes', async () => {
    const { log, follower, sent, summarized } = setup({
      mark: (_sql, index) =>
        index === 1 ? Promise.reject(new Error('connection lost')) : Promise.resolve(),
    });
    const recorder = log.beginRun();
    recorder.mark('open shop');
    recorder.mark('');
    const finished = recorder.finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    expect(await finished).toBe(QUERIES);
    // The refused marker is still listed, without an answer time: the parser decides what
    // a marker missing from the log means.
    expect(summarized[0]?.marks.map((mark) => mark.answeredAt !== undefined)).toEqual([
      true,
      false,
      true,
      true,
    ]);
    log.stop();
  });

  it('gives no queries, without waiting, when the closing marker itself fails or throws', async () => {
    for (const mark of [
      (_sql: string, index: number): Promise<void> =>
        index === 1 ? Promise.reject(new Error('connection lost')) : Promise.resolve(),
      (_sql: string, index: number): Promise<void> => {
        if (index === 1) throw new Error('the connection to Postgres is closed');
        return Promise.resolve();
      },
    ]) {
      const { log } = setup({ mark, timeoutMs: 60_000 });
      const started = performance.now();
      expect(await log.beginRun().finish([])).toBeUndefined();
      expect(performance.now() - started).toBeLessThan(5_000);
      log.stop();
    }
  });

  it('never throws from finish(), even when reading the log does', async () => {
    const { log, follower, sent } = setup({
      reader: {
        markerSql: (run, index) => `MARK ${run} ${String(index)};`,
        parsePostgresLog: () => {
          throw new Error('not a log');
        },
      },
    });
    const finished = log.beginRun().finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    expect(await finished).toBeUndefined();
    log.stop();
  });

  it('ignores marks after finish(), and a second finish()', async () => {
    const { log, follower, sent } = setup();
    const recorder = log.beginRun();
    await tick();
    const finished = recorder.finish([]);
    // A flow that timed out can still be running its steps.
    recorder.mark('late step');
    expect(sent.length).toBe(2);
    expect(await recorder.finish([])).toBeUndefined();
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    expect(await finished).toBe(QUERIES);
    log.stop();
  });

  it('starts the follower again when it has ended before the next run', async () => {
    const { log, followers, follower, sent, parsed } = setup();
    const [first] = followers;
    first?.end();
    expect(followers.length).toBe(1);
    const recorder = log.beginRun();
    expect(followers.length).toBe(2);
    // Whatever the old process still prints isn't kept.
    first?.stderr.write('from the old follower\n');
    follower().stderr.write('from the new follower\n');
    const finished = recorder.finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    await finished;
    expect(parsed).toEqual([`from the new follower\n${sent.at(-1) ?? ''}\n`]);

    // A follower that is still running is kept.
    log.beginRun();
    expect(followers.length).toBe(2);
    // One that couldn't be started at all ('error') is replaced too.
    follower().end('error');
    log.beginRun();
    expect(followers.length).toBe(3);
    log.stop();
  });

  it('stops waiting for the closing marker when the follower ends', async () => {
    const { log, follower } = setup({ timeoutMs: 60_000 });
    const finished = log.beginRun().finish([]);
    await tick();
    follower().end();
    expect(await finished).toBeUndefined();
    log.stop();
  });

  it('stop() ends the follower once, and is safe to call again', () => {
    const { log, followers, follower } = setup();
    log.stop();
    log.stop();
    expect(follower().kills).toBe(1);
    // Nothing is started again after stop().
    log.beginRun();
    expect(followers.length).toBe(1);

    // A follower that already ended isn't killed.
    const other = setup();
    other.follower().end();
    other.log.stop();
    expect(other.follower().kills).toBe(0);
  });

  it("gives runs no queries when the follower can't be started", async () => {
    const log = new QueryLog({
      container: 'c0ffee',
      env: {},
      mark: () => Promise.resolve(),
      spawn: () => {
        throw new Error('spawn docker ENOENT');
      },
      closingMarkerTimeoutMs: 60_000,
    });
    expect(await log.beginRun().finish([])).toBeUndefined();
    log.stop();
  });

  it('reads a real piece of Postgres log with the real parser', async () => {
    const followers: FakeFollower[] = [];
    let seconds = 1_765_224_000;
    const logged = (application: string, sql: string): string => {
      seconds += 0.01;
      return `${seconds.toFixed(3)} [77] 0 ${application} LOG:  duration: 0.050 ms  statement: ${sql}\n`;
    };
    const log = new QueryLog({
      container: 'c0ffee',
      env: {},
      // Like the database: the marker's log line is out before its answer.
      mark: (sql) => {
        followers.at(-1)?.stderr.write(logged('pairrun', sql));
        return Promise.resolve();
      },
      spawn: () => {
        const follower = new FakeFollower();
        followers.push(follower);
        return follower;
      },
    });
    const recorder = log.beginRun();
    await tick();
    recorder.mark('open shop');
    await tick();
    followers.at(-1)?.stderr.write(logged('shop', 'SELECT * FROM products WHERE id = 7'));
    followers.at(-1)?.stderr.write(logged('shop', 'SELECT * FROM products WHERE id = 8'));
    recorder.mark('');
    const queries = await recorder.finish([]);
    expect(queries?.perFlow).toBeUndefined();
    const step = queries?.steps.find((entry) => entry.step === 'open shop');
    expect(step?.queries.map((query) => query.count)).toEqual([2]);
    log.stop();
  });
});
