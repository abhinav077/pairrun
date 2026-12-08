/**
 * Records the machine a comparison ran on (spec C13), so a result says where it
 * came from and a busy moment on a shared machine can be spotted:
 *
 * - what the machine is: CPU model, number of CPUs, memory, operating system,
 *   and where it runs (GitHub's own machines, a self-hosted runner, another CI
 *   service, or someone's own computer);
 * - steal time: CPU time the hypervisor gave to other virtual machines on the
 *   same host. On a shared cloud machine it means "someone else was busy";
 * - a CPU speed check: a fixed bit of arithmetic, timed before each pair of
 *   runs (C3). A pair whose check is more than 20% off the median is flagged.
 *   Pairs are dropped only on these machine signals, never on the metric values.
 */

import { readFileSync } from 'node:fs';
import * as os from 'node:os';

export interface MachineInfo {
  /** The CPU's name, e.g. 'AMD EPYC 7763 64-Core Processor'; 'unknown' if not reported. */
  readonly cpuModel: string;
  /** How many CPUs this process can use. On a cloud machine these are virtual CPUs (vCPUs). */
  readonly vcpus: number;
  /** Total memory in GB, to one decimal. A GB here is 1024³ bytes, the way `free -g` counts. */
  readonly memoryGb: number;
  /** The system, its kernel version and the processor type, e.g. 'Linux 6.8.0-1017-azure x64'. */
  readonly os: string;
  /**
   * Where this runs: GitHub's own machines, a self-hosted runner, another CI service, or a
   * local computer.
   */
  readonly runner: 'local' | 'github-hosted' | 'self-hosted' | 'ci';
  /** The Node.js version, e.g. 'v24.11.0'. */
  readonly node: string;
}

/** Bytes in a GB of memory. Memory comes in powers of 2, so this is 1024³ rather than 10⁹. */
const BYTES_PER_GB = 1024 ** 3;

/**
 * Values of the CI variable that mean "not in CI". Most CI services set CI=true, but some use
 * another value, such as 1, so any other value counts as CI.
 */
const CI_OFF_VALUES = new Set(['', '0', 'false']);

/**
 * Describes this machine, for result.json. The runner type comes from `env` (default
 * `process.env`): inside GitHub Actions (GITHUB_ACTIONS=true) it's 'self-hosted' when
 * RUNNER_ENVIRONMENT=self-hosted, and 'github-hosted' otherwise, also when that variable is
 * missing. Outside GitHub Actions, a CI variable (CI=true) means 'ci'; anything else is 'local'.
 */
export function machineInfo(env: NodeJS.ProcessEnv = process.env): MachineInfo {
  return {
    cpuModel: cpuModel(),
    vcpus: os.availableParallelism(),
    memoryGb: memoryGb(),
    os: operatingSystem(),
    runner: runnerType(env),
    node: process.version,
  };
}

/** The first CPU's name, tidied; 'unknown' when the system doesn't report one. */
function cpuModel(): string {
  // Some CPUs pad their names with runs of spaces, so squeeze those down to one.
  const model = (os.cpus()[0]?.model ?? '').replace(/\s+/g, ' ').trim();
  return model === '' ? 'unknown' : model;
}

/** Total memory in GB, rounded to one decimal. */
function memoryGb(): number {
  return Math.round((os.totalmem() / BYTES_PER_GB) * 10) / 10;
}

/** The system, its kernel version and the processor type, e.g. 'Linux 6.8.0-1017-azure x64'. */
function operatingSystem(): string {
  return `${os.type()} ${os.release()} ${os.arch()}`;
}

/** Where this process runs, read from the environment variables that CI services set. */
function runnerType(env: NodeJS.ProcessEnv): MachineInfo['runner'] {
  if (env['GITHUB_ACTIONS'] === 'true') {
    return env['RUNNER_ENVIRONMENT'] === 'self-hosted' ? 'self-hosted' : 'github-hosted';
  }
  const ci = env['CI'];
  return ci !== undefined && !CI_OFF_VALUES.has(ci) ? 'ci' : 'local';
}

/** Linux counts CPU time in /proc/stat in ticks of 1/100 s (its USER_HZ), so a tick is 10 ms. */
const MS_PER_TICK = 10;

/**
 * Steal is the 8th number on the `cpu` line, after user, nice, system, idle, iowait, irq and
 * softirq. Newer kernels add guest and guest_nice after it.
 */
const STEAL_COLUMN = 8;

/**
 * Steal time so far, in ms, summed over all CPUs, from /proc/stat. undefined where /proc/stat
 * doesn't exist (macOS) or can't be read. Callers take the difference before and after a run.
 */
export function readStealMs(): number | undefined {
  try {
    return parseStealMs(readFileSync('/proc/stat', 'utf8'));
  } catch {
    // No /proc/stat here (macOS, Windows), or it can't be read. Steal time is then unknown,
    // which isn't the same as zero, so say nothing rather than 0.
    return undefined;
  }
}

/**
 * Reads the steal time from the text of /proc/stat: the first line is
 * `cpu  user nice system idle iowait irq softirq steal guest guest_nice`, in ticks of 1/100 s.
 * undefined when the line is missing or has fewer than 8 numbers.
 */
export function parseStealMs(procStat: string): number | undefined {
  // The line for all CPUs together starts "cpu "; the lines for single CPUs start "cpu0", "cpu1"…
  const line = procStat.split('\n').find((text) => text.startsWith('cpu '));
  if (line === undefined) return undefined;

  const fields = line.trim().split(/\s+/); // the label "cpu", then the numbers
  const numbers = fields.slice(1, STEAL_COLUMN + 1);
  const steal = numbers[STEAL_COLUMN - 1];
  // Fewer than 8 numbers: a very old kernel with no steal column, or not /proc/stat at all.
  if (steal === undefined || !numbers.every(isWholeNumber)) return undefined;
  return Number(steal) * MS_PER_TICK;
}

function isWholeNumber(text: string): boolean {
  return /^\d+$/.test(text);
}

export interface SpeedCheck {
  /**
   * Does the fixed amount of work once and returns how long it took, in ms. Before the timed
   * part it runs the same work untimed for a moment, so a CPU that slowed down while the
   * machine was idle is back to full speed and every check starts from the same state.
   */
  run(): number;
  /** The amount of work chosen by calibration: how many steps each `run` times. */
  readonly iterations: number;
}

/**
 * How long to run the work untimed before timing it. Two things need it. V8 (Node's JavaScript
 * engine) first runs new code slowly and compiles it to fast machine code only after it has run
 * for a while. And many CPUs slow down to save power when idle: on a laptop in testing, a check
 * right after 0.4 s of idle took 28% longer, and needed about 20 ms of work to get back to speed.
 */
const WARM_UP_MS = 30;

/** Steps in a warm-up round, and in the first calibration round. */
const FIRST_ROUND = 100_000;

/** A calibration round must last at least this long, so the clock's error is tiny next to it. */
const CALIBRATION_MS = 10;

/** How many times each calibration round is timed. The fastest one counts. */
const CALIBRATION_REPEATS = 3;

/**
 * The result of the last round of work. Each round starts from it and saves its own result, so
 * V8 can't skip the work as unused, or move it outside the two clock readings around it.
 */
let lastResult = 1;

/**
 * Picks a fixed CPU workload that takes about `targetMs` (default 50) here, then returns a check
 * that always does exactly that much work. The work is plain integer arithmetic whose result is
 * kept, so the JIT can't skip it. Calibrate after a short warm-up so the JIT has compiled the loop.
 */
export function createSpeedCheck(targetMs = 50): SpeedCheck {
  if (!Number.isFinite(targetMs) || targetMs <= 0) {
    throw new Error(`The speed check needs a target time above 0 ms, got ${String(targetMs)}.`);
  }
  warmUp();
  const iterations = Math.max(1, Math.round(stepsPerMs() * targetMs));
  return {
    iterations,
    run: () => {
      warmUp();
      return timeWork(iterations);
    },
  };
}

/** Runs the work, untimed, for WARM_UP_MS. */
function warmUp(): void {
  const started = performance.now();
  while (performance.now() - started < WARM_UP_MS) work(FIRST_ROUND);
}

/** How many steps of the work this machine does per ms, once the work is compiled. */
function stepsPerMs(): number {
  // Double the round until even its fastest timing is long enough to measure well.
  let steps = FIRST_ROUND;
  let fastest = fastestTime(steps);
  while (fastest < CALIBRATION_MS) {
    steps *= 2;
    fastest = fastestTime(steps);
  }
  return steps / fastest;
}

/**
 * Times the same round several times and keeps the fastest. Other programs on the machine can
 * only ever slow a round down, so the fastest timing is the closest to the machine's real speed.
 */
function fastestTime(steps: number): number {
  let fastest = Infinity;
  for (let repeat = 0; repeat < CALIBRATION_REPEATS; repeat++) {
    fastest = Math.min(fastest, timeWork(steps));
  }
  return fastest;
}

/** Does `steps` steps of the work and returns how long they took, in ms. */
function timeWork(steps: number): number {
  const started = performance.now();
  work(steps);
  return performance.now() - started;
}

/**
 * The work itself: `steps` rounds of xorshift, a tiny random number generator made of 32-bit
 * shifts and XORs. Each round needs the result of the one before, so the CPU can't run them side
 * by side, and the time depends on the CPU's speed rather than on memory or the operating system.
 */
function work(steps: number): void {
  let x = lastResult;
  for (let step = 0; step < steps; step++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  lastResult = x;
}

/** With fewer checks than this, the median isn't a meaningful "normal speed". */
const MIN_CHECKS = 3;

/**
 * For each check, whether it's more than `tolerance` (default 0.2 = 20%) away from the median of
 * all checks. Fewer than 3 checks → nothing flagged (no meaningful median).
 */
export function flagOffSpeed(checksMs: readonly number[], tolerance = 0.2): boolean[] {
  if (checksMs.length < MIN_CHECKS) return checksMs.map(() => false);
  const middle = median(checksMs);
  return checksMs.map((check) => Math.abs(check - middle) > tolerance * middle);
}

/** The middle value, or the mean of the two middle values when there's an even number of them. */
function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  const upper = sorted[half] ?? Number.NaN;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[half - 1] ?? Number.NaN;
  return (lower + upper) / 2;
}
