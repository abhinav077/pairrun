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
  needsImageCommand,
  openQueryLog,
  QueryLog,
  statementLogFromImage,
  tooOldForStatementLog,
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
      if (entry.event !== event) continue;
      // Like Node: only 'error' comes with an Error.
      if (event === 'error') entry.listener(new Error('spawn docker ENOENT'));
      else (entry.listener as () => void)();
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
  it("gives a service without a command its image's own command plus the flags, when that is postgres", () => {
    for (const db of [{}, { command: null }, { command: [] }]) {
      const result = withStatementLog(model(db), 'db', ['postgres']);
      expect(result.on).toBe(true);
      expect(result.model.services['db']?.['command']).toEqual(['postgres', ...POSTGRES_LOG_FLAGS]);
    }
    // A Dockerfile's own flags stay (setting `command` replaces the image's whole CMD).
    const cmd = ['postgres', '-c', 'shared_preload_libraries=pg_cron', '-c', 'wal_level=logical'];
    const result = withStatementLog(model({}), 'db', cmd);
    expect(result.on).toBe(true);
    expect(result.model.services['db']?.['command']).toEqual([...cmd, ...POSTGRES_LOG_FLAGS]);
  });

  it("leaves a service without a command alone when its image runs something else, or isn't known", () => {
    const cases: [readonly string[] | undefined, RegExp][] = [
      // A start script, as in bitnami's image: bare `postgres` would skip its setup.
      [
        ['/opt/bitnami/scripts/postgresql/run.sh'],
        /^the "db" service uses an image with its own start command \("\/opt\/bitnami\/scripts\/postgresql\/run\.sh"\)/,
      ],
      [[], /^the "db" service uses an image with its own start command \(no start command/],
      // Not known: never guessed to be `postgres`.
      [undefined, /^the "db" service has no command, and pairrun doesn't know what its image runs/],
    ];
    for (const [imageCommand, reason] of cases) {
      for (const db of [{}, { command: null }, { command: [] }]) {
        const input = model(db);
        const result = withStatementLog(input, 'db', imageCommand);
        expect(result.model).toBe(input);
        expect(result.on).toBe(false);
        if (result.on) continue;
        expect(result.reason).toMatch(reason);
        expect(result.reason).toContain('-c log_min_duration_statement=0');
      }
    }
  });

  it("goes by the service's own command, not the image's, when it has one", () => {
    const result = withStatementLog(model({ command: ['-c', 'fsync=off'] }), 'db', ['run.sh']);
    expect(result.on).toBe(true);
    expect(result.model.services['db']?.['command']).toEqual([
      '-c',
      'fsync=off',
      ...POSTGRES_LOG_FLAGS,
    ]);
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
    const result = withStatementLog(input, 'db', ['postgres']);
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
    expect(withStatementLog(model({ entrypoint: null }), 'db', ['postgres']).on).toBe(true);
  });

  it('is off for a service the model does not have', () => {
    const input = model({});
    const result = withStatementLog(input, 'database');
    expect(result.model).toBe(input);
    expect(result).toMatchObject({ on: false });
  });
});

describe('needsImageCommand', () => {
  it('is true only for a service with no command and no entrypoint of its own', () => {
    expect(needsImageCommand(model({}), 'db')).toBe(true);
    expect(needsImageCommand(model({ command: null, entrypoint: null }), 'db')).toBe(true);
    expect(needsImageCommand(model({ command: [] }), 'db')).toBe(true);
    expect(needsImageCommand(model({ command: ['postgres'] }), 'db')).toBe(false);
    expect(needsImageCommand(model({ command: ['/start-db.sh'] }), 'db')).toBe(false);
    expect(needsImageCommand(model({ entrypoint: ['/init.sh'] }), 'db')).toBe(false);
    expect(needsImageCommand(model({}), 'database')).toBe(false);
  });
});

describe('statementLogFromImage', () => {
  /** Fake images: `here` maps the images on this machine to their CMD; `remote` can be pulled. */
  function images(
    here: Record<string, readonly string[]>,
    remote: Record<string, readonly string[]> = {},
  ): {
    calls: string[];
    source: Parameters<typeof statementLogFromImage>[2];
  } {
    const calls: string[] = [];
    return {
      calls,
      source: {
        command: (image) => {
          calls.push(`inspect ${image}`);
          return Promise.resolve(here[image]);
        },
        pull: (service) => {
          calls.push(`pull ${service}`);
          const image = Object.keys(remote)[0];
          if (image === undefined) return Promise.reject(new Error('pull access denied'));
          here[image] = remote[image] ?? [];
          return Promise.resolve();
        },
      },
    };
  }

  it('adds the flags to the official image without downloading anything when it is here', async () => {
    const { calls, source } = images({ 'postgres:17': ['postgres'] });
    const result = await statementLogFromImage(model({}), 'db', source);
    expect(result.on).toBe(true);
    expect(result.model.services['db']?.['command']).toEqual(['postgres', ...POSTGRES_LOG_FLAGS]);
    expect(calls).toEqual(['inspect postgres:17']);
  });

  it("downloads the image first when it isn't on this machine, as `up` would", async () => {
    const { calls, source } = images({}, { 'postgres:17': ['postgres'] });
    const result = await statementLogFromImage(model({}), 'db', source);
    expect(result.on).toBe(true);
    expect(calls).toEqual(['inspect postgres:17', 'pull db', 'inspect postgres:17']);
  });

  it("leaves an image with a start script alone: its command isn't replaced", async () => {
    const { source } = images({ 'postgres:17': ['/opt/bitnami/scripts/postgresql/run.sh'] });
    const input = model({});
    const result = await statementLogFromImage(input, 'db', source);
    expect(result.model).toBe(input);
    expect(result).toMatchObject({ on: false });
    if (!result.on) expect(result.reason).toMatch(/uses an image with its own start command/);
  });

  it("leaves the service alone, with the reason, when the image can't be looked at", async () => {
    const cases: [Readonly<Record<string, unknown>>, RegExp, string[]][] = [
      // The download fails: `up` will report that itself.
      [{}, /\(pull access denied\)/, ['inspect postgres:17', 'pull db', 'inspect postgres:17']],
      // A service that builds its image is never pulled.
      [{ build: { context: '.' } }, /its image hasn't been built/, ['inspect postgres:17']],
      [{ pull_policy: 'never' }, /its pull_policy is "never"/, ['inspect postgres:17']],
    ];
    for (const [db, reason, expected] of cases) {
      const { calls, source } = images({});
      const input = model(db);
      const result = await statementLogFromImage(input, 'db', source);
      expect(result.model).toBe(input);
      expect(result.on).toBe(false);
      if (result.on) continue;
      expect(result.reason).toMatch(
        /^pairrun couldn't find out what the "db" service's image runs when it starts/,
      );
      expect(result.reason).toMatch(reason);
      expect(result.reason).toContain('give the service "command: postgres"');
      expect(calls.slice(0, expected.length)).toEqual(expected.slice(0, calls.length));
    }
  });

  it('never rejects, even when docker itself throws', async () => {
    const result = await statementLogFromImage(model({}), 'db', {
      command: () => Promise.reject(new Error('docker is not running')),
      pull: () => Promise.resolve(),
    });
    expect(result).toMatchObject({ on: false });
    if (!result.on) expect(result.reason).toMatch(/docker is not running/);
  });
});

describe('tooOldForStatementLog', () => {
  it('says that pairrun needs Postgres 15 when the server refused the logging settings', () => {
    const tail = [
      'db-1  | PostgreSQL Database directory appears to contain a database; Skipping initialization',
      'db-1  | 2026-12-08 10:00:00.000 UTC [1] FATAL:  unrecognized configuration parameter "compute_query_id"',
    ];
    expect(tooOldForStatementLog('db', tail)).toBe(
      'pairrun needs Postgres 15 or newer; the "db" service runs an older one, which doesn\'t know the logging settings pairrun adds. Use a newer image for the database service, such as postgres:17.',
    );
    expect(
      tooOldForStatementLog('db', [
        'FATAL:  unrecognized configuration parameter "log_parameter_max_length"',
      ]),
    ).toMatch(/needs Postgres 15 or newer/);
  });

  it('is undefined for any other failure', () => {
    expect(tooOldForStatementLog('db', [])).toBeUndefined();
    expect(
      tooOldForStatementLog('db', [
        'db-1  | FATAL:  unrecognized configuration parameter "my_extension.setting"',
        'db-1  | FATAL:  password authentication failed for user "shop"',
      ]),
    ).toBeUndefined();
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

  it('starts the follower again between runs when it has ended, never inside a run', async () => {
    const { log, followers, follower, sent, parsed } = setup();
    const [first] = followers;
    first?.end();
    // beginRun() is inside the measured part of a run: it starts no process, and the run has
    // no query data.
    expect(await log.beginRun().finish([])).toBeUndefined();
    expect(followers.length).toBe(1);
    // ensureFollowing() is what the side calls before each run.
    log.ensureFollowing();
    expect(followers.length).toBe(2);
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
    log.ensureFollowing();
    expect(followers.length).toBe(2);
    // One that couldn't be started at all ('error') is replaced too.
    follower().end('error');
    log.ensureFollowing();
    expect(followers.length).toBe(3);
    expect(log.gaveUp).toBeUndefined();
    log.stop();
  });

  it('gives up after two followers in a row that delivered nothing, and says what docker said', async () => {
    const { log, followers, follower } = setup();
    for (let round = 0; round < 2; round += 1) {
      follower().stderr.write(
        'Error response from daemon: configured logging driver does not support reading\n',
      );
      follower().end();
      // 'error' and 'close' for the same process count once.
      follower().end('error');
      expect(log.gaveUp).toBeUndefined();
      log.ensureFollowing();
    }
    // Two were started (the first one, and one more try); no third.
    expect(followers.length).toBe(2);
    expect(log.gaveUp).toBe(
      '"docker logs" on the database\'s container ended 2 times in a row without delivering the log (docker said: Error response from daemon: configured logging driver does not support reading)',
    );
    for (let run = 0; run < 3; run += 1) {
      log.ensureFollowing();
      expect(await log.beginRun().finish([])).toBeUndefined();
    }
    expect(followers.length).toBe(2);
    log.stop();
  });

  it('forgets earlier failures once a marker has been read through a follower', async () => {
    const { log, followers, follower, sent } = setup();
    follower().end();
    log.ensureFollowing();
    // The second follower works: a run's closing marker comes through it.
    const finished = log.beginRun().finish([]);
    await tick();
    follower().stderr.write(`${sent.at(-1) ?? ''}\n`);
    expect(await finished).toBe(QUERIES);
    // So when it ends later, the count starts again: two more tries.
    follower().end();
    log.ensureFollowing();
    follower().end();
    log.ensureFollowing();
    expect(followers.length).toBe(4);
    expect(log.gaveUp).toBeUndefined();
    follower().end();
    log.ensureFollowing();
    expect(followers.length).toBe(4);
    expect(log.gaveUp).toMatch(/ended 2 times in a row/);
    log.stop();
  });

  it('never quotes a Postgres log line as what docker said', () => {
    const { log, follower } = setup();
    follower().stderr.write(
      "1765224000.010 [77] 0 shop LOG:  duration: 0.050 ms  statement: SELECT 'Error: alice@example.com'\n",
    );
    follower().end();
    expect(log.dockerSaid).toBeUndefined();
    log.stop();
  });

  it('check() is true once a marker shows up in the log, even if the first ones were missed', async () => {
    // docker attaches late: the first two markers are logged before it reads anything.
    const followers: FakeFollower[] = [];
    const sent: string[] = [];
    const log = new QueryLog({
      container: 'c0ffee',
      env: {},
      mark: (sql) => {
        sent.push(sql);
        if (sent.length > 2) followers.at(-1)?.stderr.write(`LOG:  statement: ${sql}\n`);
        return Promise.resolve();
      },
      spawn: () => {
        const follower = new FakeFollower();
        followers.push(follower);
        return follower;
      },
      checkWaitMs: 5,
    });
    expect(await log.check()).toBe(true);
    // It stopped at the first marker that came through.
    expect(sent.length).toBe(3);
    expect(sent.every((sql) => sql.startsWith("SELECT 'pairrun:mark:"))).toBe(true);
    log.stop();
  });

  it('check() is false when the follower ends, the log stays silent, or a marker fails', async () => {
    // `docker logs` can't read the log (logging driver "none"): it ends at once.
    const ended = setup();
    ended
      .follower()
      .stderr.write(
        'Error response from daemon: configured logging driver does not support reading\n',
      );
    ended.follower().end();
    expect(await ended.log.check()).toBe(false);
    expect(ended.sent).toEqual([]);
    expect(ended.log.dockerSaid).toBe(
      'Error response from daemon: configured logging driver does not support reading',
    );
    // check() itself starts no follower.
    expect(ended.followers.length).toBe(1);
    ended.log.stop();

    // The follower runs, but no marker ever shows up: 20 tries, then no.
    const followers: FakeFollower[] = [];
    let tries = 0;
    const silent = new QueryLog({
      container: 'c0ffee',
      env: {},
      mark: () => {
        tries += 1;
        return Promise.resolve();
      },
      spawn: () => {
        const follower = new FakeFollower();
        followers.push(follower);
        return follower;
      },
      checkWaitMs: 1,
    });
    expect(await silent.check()).toBe(false);
    expect(tries).toBe(20);
    silent.stop();

    const refused = setup({ mark: () => Promise.reject(new Error('connection lost')) });
    expect(await refused.log.check()).toBe(false);
    refused.log.stop();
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
    // Not being able to start docker counts as a failed follower, and its error is kept.
    log.ensureFollowing();
    log.ensureFollowing();
    expect(log.gaveUp).toMatch(/ended 2 times in a row.*\(docker said: spawn docker ENOENT\)/);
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

describe('openQueryLog', () => {
  /** openQueryLog() on fakes: a database that answers SHOW, a container, and a fake follower. */
  function open(
    options: {
      readonly show?: () => Promise<string | undefined>;
      readonly containers?: () => Promise<readonly string[]>;
      /** What the follower does with each marker. Default: logs it, as a working one does. */
      readonly onMark?: (follower: FakeFollower, sql: string) => void;
    } = {},
  ): { result: ReturnType<typeof openQueryLog>; followers: FakeFollower[]; asked: string[] } {
    const followers: FakeFollower[] = [];
    const asked: string[] = [];
    const result = openQueryLog({
      service: 'db',
      show: (name) => {
        asked.push(name);
        return options.show?.() ?? Promise.resolve('0');
      },
      containers: options.containers ?? (() => Promise.resolve(['c0ffee'])),
      queryLog: {
        env: {},
        mark: (sql) => {
          const follower = followers.at(-1);
          if (follower === undefined) return Promise.resolve();
          if (options.onMark === undefined) follower.stderr.write(`LOG:  statement: ${sql}\n`);
          else options.onMark(follower, sql);
          return Promise.resolve();
        },
        spawn: () => {
          const follower = new FakeFollower();
          followers.push(follower);
          return follower;
        },
        checkWaitMs: 1,
      },
    });
    return { result, followers, asked };
  }

  it('is on when the statement log is on and a marker can be read back from the log', async () => {
    const { result, followers, asked } = open();
    const opened = await result;
    expect(opened.on).toBe(true);
    expect(asked).toEqual(['log_min_duration_statement']);
    expect(followers.length).toBe(1);
    if (opened.on) opened.queryLog.stop();
  });

  it("is off, with the setting's value, when Postgres didn't get the flags", async () => {
    // '0' as text is the only "on": -1 is Postgres's default (off), 250 logs slow queries only.
    for (const [logged, shown] of [
      ['-1', '-1'],
      ['250ms', '250ms'],
      [undefined, 'not set'],
    ] as const) {
      const { result, followers } = open({ show: () => Promise.resolve(logged) });
      expect(await result).toEqual({
        on: false,
        reason: `the "db" database didn't start with its statement log on (log_min_duration_statement is ${shown}, not 0), so its image doesn't seem to pass the command's flags on to Postgres`,
      });
      // Nothing was started.
      expect(followers).toEqual([]);
    }
  });

  it('is off, with the reason, when the service has no running container', async () => {
    const { result, followers } = open({ containers: () => Promise.resolve([]) });
    expect(await result).toEqual({
      on: false,
      reason: 'the "db" service has no running container to read the log from',
    });
    expect(followers).toEqual([]);
  });

  it("is off, with docker's own message, when the log can't be followed", async () => {
    const { result, followers } = open({
      // As with `logging: { driver: none }`: docker says why and ends.
      onMark: (follower) => {
        follower.stderr.write(
          'Error response from daemon: configured logging driver does not support reading\n',
        );
        follower.end();
      },
    });
    expect(await result).toEqual({
      on: false,
      reason:
        'pairrun couldn\'t read the "db" database\'s log with "docker logs": Error response from daemon: configured logging driver does not support reading (is the service\'s logging driver "none", or another one docker can\'t read from?)',
    });
    // The follower isn't left running, and no second one was tried.
    expect(followers.length).toBe(1);
  });

  it('is off when the follower runs but the markers never show up, and stops the follower', async () => {
    const { result, followers } = open({ onMark: () => undefined });
    const opened = await result;
    expect(opened).toMatchObject({ on: false });
    if (!opened.on) expect(opened.reason).toMatch(/^pairrun couldn't read the "db" database's log/);
    expect(followers[0]?.kills).toBe(1);
  });

  it('never rejects: a failing SHOW or docker only switches the probe off', async () => {
    const show = open({ show: () => Promise.reject(new Error('the connection is closed')) });
    expect(await show.result).toEqual({
      on: false,
      reason: 'pairrun couldn\'t read the "db" database\'s log: the connection is closed',
    });
    const docker = open({ containers: () => Promise.reject(new Error('docker is not running')) });
    expect(await docker.result).toEqual({
      on: false,
      reason: 'pairrun couldn\'t read the "db" database\'s log: docker is not running',
    });
  });
});
