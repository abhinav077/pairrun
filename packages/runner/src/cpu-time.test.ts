import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  cgroupCpuMs,
  cgroupDirOf,
  cpuDeltaMs,
  listProcesses,
  parseProcStat,
  parseSchedstat,
  processGroupSnapshot,
  rendererSnapshot,
} from './cpu-time.js';

/**
 * A `/proc/<pid>/stat` line: pid (comm) state ppid pgrp, then the fields up to starttime (field
 * 22), with utime, stime, cutime and cstime (fields 14–17) in ticks.
 */
function statLine(
  pid: number,
  comm: string,
  ppid: number,
  pgrp: number,
  start = 100,
  ticks: readonly [number, number, number, number] = [0, 0, 0, 0],
): string {
  // After pgrp: session tty_nr tpgid flags minflt cminflt majflt cmajflt, then the ticks,
  // then priority nice num_threads itrealvalue, then starttime.
  const middle = ['0', '0', '0', '0', '0', '0', '0', '0', ...ticks.map(String), '0', '0', '1', '0'];
  return `${String(pid)} (${comm}) S ${String(ppid)} ${String(pgrp)} ${middle.join(' ')} ${String(start)} 0 0\n`;
}

let proc: string;

interface FakeProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly pgrp?: number;
  readonly comm?: string;
  readonly cmdline?: string;
  /** ns per thread id; the first is the main thread (its id is the pid). */
  readonly threads?: readonly number[];
  readonly start?: number;
  /** utime, stime, cutime, cstime in ticks of 10 ms. */
  readonly ticks?: readonly [number, number, number, number];
}

function addProcess(p: FakeProcess): void {
  const dir = join(proc, String(p.pid));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'stat'),
    statLine(p.pid, p.comm ?? 'x', p.ppid, p.pgrp ?? p.pid, p.start, p.ticks),
  );
  writeFileSync(join(dir, 'cmdline'), (p.cmdline ?? 'x').replaceAll(' ', '\0'));
  (p.threads ?? [0]).forEach((ns, i) => {
    const tid = i === 0 ? p.pid : p.pid * 100 + i;
    mkdirSync(join(dir, 'task', String(tid)), { recursive: true });
    writeFileSync(join(dir, 'task', String(tid), 'schedstat'), `${String(ns)} 5000 12\n`);
  });
}

beforeEach(() => {
  proc = mkdtempSync(join(tmpdir(), 'pairrun-proc-'));
});

afterEach(() => {
  rmSync(proc, { recursive: true, force: true });
});

describe('parseProcStat', () => {
  it('reads the fields after the command name, even one with spaces and brackets', () => {
    expect(parseProcStat(statLine(42, 'Web Content (x)', 7, 9, 555, [3, 4, 5, 6]))).toEqual({
      ppid: 7,
      pgrp: 9,
      startTime: '555',
      ownTicks: 7,
      childTicks: 11,
    });
  });

  it('gives undefined for text that is not a stat line', () => {
    expect(parseProcStat('nonsense')).toBeUndefined();
    expect(parseProcStat('1 (x) S')).toBeUndefined();
  });
});

describe('parseSchedstat', () => {
  it('reads the time on CPU, in ns', () => {
    expect(parseSchedstat('123456789 1000 3\n')).toBe(123_456_789);
    expect(parseSchedstat('')).toBeUndefined();
  });
});

describe('rendererSnapshot', () => {
  it('adds up the main threads of the page processes started by pairrun, and nothing else', () => {
    addProcess({ pid: 10, ppid: 1, comm: 'node' }); // pairrun
    addProcess({ pid: 11, ppid: 10, comm: 'chrome', cmdline: 'chrome --remote-debugging-pipe' });
    addProcess({ pid: 12, ppid: 11, comm: 'chrome', cmdline: 'chrome --type=zygote' });
    // A renderer: the main thread counts, its other threads don't.
    addProcess({
      pid: 13,
      ppid: 12,
      cmdline: 'chrome --type=renderer --lang=en',
      threads: [5_000_000, 9_000_000],
    });
    addProcess({ pid: 14, ppid: 11, cmdline: 'chrome --type=gpu-process', threads: [7_000_000] });
    // Someone else's Chrome.
    addProcess({ pid: 20, ppid: 1, cmdline: 'chrome --type=renderer', threads: [3_000_000] });

    const snapshot = rendererSnapshot(10, proc);
    expect(snapshot).toEqual(new Map([['13:100', 5_000_000]]));
  });

  it('is undefined without /proc', () => {
    expect(rendererSnapshot(10, join(proc, 'missing'))).toBeUndefined();
  });
});

describe('processGroupSnapshot', () => {
  it('adds up every thread of every process in the group', () => {
    addProcess({ pid: 30, ppid: 1, pgrp: 30, threads: [1_000_000] }); // sh
    addProcess({ pid: 31, ppid: 30, pgrp: 30, threads: [2_000_000, 3_000_000] }); // next
    addProcess({ pid: 40, ppid: 1, pgrp: 40, threads: [9_000_000] }); // another group
    expect(processGroupSnapshot(30, proc)).toEqual(
      new Map([
        ['30:100', 1_000_000],
        ['31:100', 5_000_000],
      ]),
    );
  });
});

describe('processGroupSnapshot: ended threads and children', () => {
  it("counts a process's ended threads and waited-for children from its tick counts", () => {
    // Live threads add up to 15 ms, but the process has used 40 ms (a thread ended) and its
    // finished helper programs 120 ms.
    addProcess({
      pid: 50,
      ppid: 1,
      pgrp: 50,
      threads: [5_000_000, 10_000_000],
      ticks: [3, 1, 10, 2],
    });
    expect(processGroupSnapshot(50, proc)).toEqual(new Map([['50:100', 160_000_000]]));
  });

  it('keeps the precise live-thread time while it is the larger one', () => {
    addProcess({ pid: 51, ppid: 1, pgrp: 51, threads: [12_345_678], ticks: [1, 0, 0, 0] });
    expect(processGroupSnapshot(51, proc)).toEqual(new Map([['51:100', 12_345_678]]));
  });
});

describe('cpuDeltaMs', () => {
  it('adds up each process growth, counting a new process from 0 and a gone one as nothing', () => {
    const before = new Map([
      ['1:5', 1_000_000],
      ['2:5', 4_000_000],
    ]);
    const after = new Map([
      ['1:5', 3_500_000], // +2.5 ms
      ['3:9', 1_000_000], // new: +1 ms
    ]);
    expect(cpuDeltaMs(before, after)).toBe(3.5);
  });

  it('treats a reused pid (another start time) as a new process', () => {
    expect(cpuDeltaMs(new Map([['1:5', 9_000_000]]), new Map([['1:6', 2_000_000]]))).toBe(2);
  });

  it('is undefined when either reading is', () => {
    expect(cpuDeltaMs(undefined, new Map())).toBeUndefined();
    expect(cpuDeltaMs(new Map(), undefined)).toBeUndefined();
  });
});

describe('cgroups', () => {
  it("finds a process's cgroup v2 folder and reads its CPU time", () => {
    mkdirSync(join(proc, '77'), { recursive: true });
    writeFileSync(join(proc, '77', 'cgroup'), '0::/system.slice/docker-abc.scope\n');
    const root = join(proc, 'cgroup');
    const id = 'abc123def456' + '0'.repeat(52);
    writeFileSync(join(proc, '77', 'cgroup'), `0::/system.slice/docker-${id}.scope\n`);
    // A short id (docker ps) names the same container.
    expect(cgroupDirOf(77, 'abc123def456', proc, root)).toBe(
      join(root, `system.slice/docker-${id}.scope`),
    );
    const dir = cgroupDirOf(77, id, proc, root);
    expect(dir).toBe(join(root, `system.slice/docker-${id}.scope`));
    mkdirSync(dir ?? '', { recursive: true });
    writeFileSync(
      join(dir ?? '', 'cpu.stat'),
      'usage_usec 2500\nuser_usec 2000\nsystem_usec 500\n',
    );
    expect(cgroupCpuMs(dir ?? '')).toBe(2.5);
  });

  it('gives undefined on cgroup v1 or a missing file', () => {
    mkdirSync(join(proc, '78'), { recursive: true });
    writeFileSync(join(proc, '78', 'cgroup'), '12:cpu,cpuacct:/docker/abc\n');
    expect(cgroupDirOf(78, 'abc123def456', proc)).toBeUndefined();
    expect(cgroupDirOf(79, 'abc123def456', proc)).toBeUndefined();
  });

  it("refuses a cgroup that isn't the container's: pairrun can't see Docker's processes", () => {
    mkdirSync(join(proc, '80'), { recursive: true });
    writeFileSync(join(proc, '80', 'cgroup'), '0::/\n');
    expect(cgroupDirOf(80, 'abc123def456', proc)).toBeUndefined();
    writeFileSync(join(proc, '80', 'cgroup'), '0::/user.slice/user-1000.slice/session-2.scope\n');
    expect(cgroupDirOf(80, 'abc123def456', proc)).toBeUndefined();
    expect(cgroupCpuMs(join(proc, 'nowhere'))).toBeUndefined();
  });
});

describe.runIf(process.platform === 'linux')('on this Linux machine', () => {
  it('lists real processes, this one included', () => {
    expect(listProcesses().some((p) => p.pid === process.pid)).toBe(true);
  });
});
