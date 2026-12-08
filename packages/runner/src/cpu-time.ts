/**
 * CPU time, the "work" metrics (spec D1.6, D1.7): how much CPU a run used,
 * which waiting (network, timers, a busy machine) doesn't change, so it should
 * move less from run to run than the times a user sees.
 *
 * - **Main-thread CPU time** (D1.6): the CPU time of the main thread of each of
 *   Chrome's page (renderer) processes, from `/proc/<pid>/task/<pid>/schedstat`
 *   (nanoseconds). Chrome's own counter (CDP `Performance.getMetrics`,
 *   `TaskDuration`) starts again at 0 on every page load, so it can't add up a
 *   flow that visits several pages; found in M5.
 * - **Server CPU time** (D1.7): with plain commands, every thread of every
 *   process in the app's process group; with Docker Compose, the app
 *   container's cgroup (`cpu.stat`, `usage_usec`).
 *
 * Linux only: elsewhere every reading is undefined, and the metrics are left
 * out. A process that ends during a run takes its CPU time with it (its last
 * reading is lost); a process that starts during one counts from 0. In the
 * app's process group, a process also counts the threads that already ended
 * and the child processes it waited for (`/proc/<pid>/stat`, in 10 ms ticks),
 * so a server that starts a helper program per request is still counted. A
 * child that leaves the process group (`setsid`, a detached daemon) isn't.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** CPU time per process so far, in ns, keyed by `pid:start time` (so a reused pid is a new key). */
export type CpuSnapshot = ReadonlyMap<string, number>;

/** One process from `/proc/<pid>/stat`. */
export interface ProcEntry {
  readonly pid: number;
  readonly ppid: number;
  /** Its process group. */
  readonly pgrp: number;
  /** When it started, in clock ticks after boot: with the pid, it names one process. */
  readonly startTime: string;
  /**
   * CPU time in clock ticks (1/100 s): its own (`utime + stime`, threads that ended included) and
   * its waited-for children's (`cutime + cstime`).
   */
  readonly ownTicks: number;
  readonly childTicks: number;
}

/** Linux reports CPU time in /proc/<pid>/stat in ticks of 1/100 s (USER_HZ), so 10⁷ ns each. */
const NS_PER_TICK = 10_000_000;

/**
 * The fields of `/proc/<pid>/stat`. The second field, the command name in brackets, may itself
 * contain spaces and brackets, so the rest is read after the last `)`.
 */
export function parseProcStat(text: string): Omit<ProcEntry, 'pid'> | undefined {
  const close = text.lastIndexOf(')');
  if (close === -1) return undefined;
  // After ")": state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime
  // stime cutime cstime priority nice num_threads itrealvalue starttime …
  const fields = text
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const [ppid, pgrp, utime, stime, cutime, cstime] = [1, 2, 11, 12, 13, 14].map((i) =>
    Number(fields[i]),
  );
  const startTime = fields[19];
  const numbers = [ppid, pgrp, utime, stime, cutime, cstime];
  if (!numbers.every((n) => Number.isInteger(n)) || startTime === undefined) return undefined;
  return {
    ppid: ppid ?? 0,
    pgrp: pgrp ?? 0,
    startTime,
    ownTicks: (utime ?? 0) + (stime ?? 0),
    childTicks: (cutime ?? 0) + (cstime ?? 0),
  };
}

/** Every process this user can see, from `/proc`. Empty where there's no `/proc`. */
export function listProcesses(proc = '/proc'): ProcEntry[] {
  let names: string[];
  try {
    names = readdirSync(proc);
  } catch {
    return [];
  }
  const entries: ProcEntry[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readText(join(proc, name, 'stat'));
    const parsed = stat === undefined ? undefined : parseProcStat(stat);
    if (parsed !== undefined) entries.push({ pid: Number(name), ...parsed });
  }
  return entries;
}

/** The first number of a `schedstat` file: time spent on a CPU, in ns. */
export function parseSchedstat(text: string): number | undefined {
  const first = text.trim().split(/\s+/)[0];
  if (first === undefined || !/^\d+$/.test(first)) return undefined;
  return Number(first);
}

/**
 * The main-thread CPU time of each of Chrome's page processes started by this one (`root`,
 * default: pairrun's own process). undefined where there's no `/proc`.
 */
export function rendererSnapshot(root = process.pid, proc = '/proc'): CpuSnapshot | undefined {
  const processes = listProcesses(proc);
  if (processes.length === 0) return undefined;
  const snapshot = new Map<string, number>();
  for (const entry of descendants(processes, root)) {
    const commandLine = readText(join(proc, String(entry.pid), 'cmdline'));
    if (commandLine?.includes('--type=renderer') !== true) continue;
    // The main thread's id is the process's own id.
    const ns = readSchedstat(join(proc, String(entry.pid), 'task', String(entry.pid), 'schedstat'));
    if (ns !== undefined) snapshot.set(key(entry), ns);
  }
  return snapshot;
}

/**
 * The CPU time of every process in a process group: its live threads in ns (`schedstat`), or its
 * tick count when that's higher (a thread ended), plus its waited-for children. undefined where
 * there's no `/proc`; empty once the group has ended.
 */
export function processGroupSnapshot(pgid: number, proc = '/proc'): CpuSnapshot | undefined {
  const processes = listProcesses(proc);
  if (processes.length === 0) return undefined;
  const snapshot = new Map<string, number>();
  for (const entry of processes) {
    if (entry.pgrp !== pgid) continue;
    const live = threadsTotal(join(proc, String(entry.pid), 'task'));
    if (live === undefined) continue;
    const own = Math.max(live, entry.ownTicks * NS_PER_TICK);
    snapshot.set(key(entry), own + entry.childTicks * NS_PER_TICK);
  }
  return snapshot;
}

/**
 * CPU used between two snapshots, in ms: each process's growth, counting a process that
 * appeared from 0. undefined when either snapshot is.
 */
export function cpuDeltaMs(
  before: CpuSnapshot | undefined,
  after: CpuSnapshot | undefined,
): number | undefined {
  if (before === undefined || after === undefined) return undefined;
  let ns = 0;
  for (const [name, value] of after) ns += Math.max(0, value - (before.get(name) ?? 0));
  return ns / 1e6;
}

/**
 * The cgroup (v2) folder of a container's main process, from `/proc/<pid>/cgroup`'s `0::/path`
 * line, e.g. `/sys/fs/cgroup/system.slice/docker-<id>.scope`. Only a path that names the
 * container (`containerId`, or its short form) is taken: when pairrun can't see Docker's
 * processes (it runs in a container itself, or Docker runs elsewhere), that pid is another
 * process, or none. undefined then, on cgroup v1, and without `/proc`.
 */
export function cgroupDirOf(
  pid: number,
  containerId: string,
  proc = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
): string | undefined {
  const text = readText(join(proc, String(pid), 'cgroup'));
  const line = text?.split('\n').find((l) => l.startsWith('0::'));
  if (line === undefined) return undefined;
  const path = line.slice(3).trim();
  const id = containerId.slice(0, 12);
  if (!path.startsWith('/') || id.length < 12 || !path.includes(id)) return undefined;
  return join(cgroupRoot, path);
}

/** The CPU time a cgroup has used so far, in ms (`cpu.stat`, `usage_usec`). */
export function cgroupCpuMs(dir: string): number | undefined {
  const text = readText(join(dir, 'cpu.stat'));
  const line = text?.split('\n').find((l) => l.startsWith('usage_usec '));
  const usec = line === undefined ? undefined : Number(line.slice('usage_usec '.length));
  return usec === undefined || !Number.isFinite(usec) ? undefined : usec / 1000;
}

/** Everything started by `root`, at any depth, not `root` itself. */
function descendants(processes: readonly ProcEntry[], root: number): ProcEntry[] {
  const children = new Map<number, ProcEntry[]>();
  for (const entry of processes) {
    const list = children.get(entry.ppid);
    if (list === undefined) children.set(entry.ppid, [entry]);
    else list.push(entry);
  }
  const found: ProcEntry[] = [];
  const queue = [root];
  const seen = new Set(queue);
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/** All threads of one process together, in ns; undefined once it's gone. */
function threadsTotal(taskDir: string): number | undefined {
  let threads: string[];
  try {
    threads = readdirSync(taskDir);
  } catch {
    return undefined;
  }
  let total = 0;
  for (const thread of threads) total += readSchedstat(join(taskDir, thread, 'schedstat')) ?? 0;
  return total;
}

function readSchedstat(path: string): number | undefined {
  const text = readText(path);
  return text === undefined ? undefined : parseSchedstat(text);
}

function key(entry: ProcEntry): string {
  return `${String(entry.pid)}:${entry.startTime}`;
}

/** A file's text, or undefined when it can't be read (gone, not allowed, not Linux). */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
