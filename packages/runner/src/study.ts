/**
 * Switches for the noise study (spec H7, M5): each turns one of pairrun's
 * noise techniques off, or tries another way, so its effect on run-to-run
 * spread can be measured. Normal comparisons use DEFAULT_STUDY.
 *
 * - `pause`: freeze the idle side between its runs (C10). Off: it keeps
 *   running (its app is still frozen during its own database reset, as C5 says).
 * - `block`: how other sites are kept out (C12). `dns`, the default since the
 *   M5 study: Chrome can't resolve their names (`--host-resolver-rules`), so
 *   they fail at once, and the cache stays on; `route`: Playwright answers
 *   them with an empty 204 (the browser's HTTP cache is then off, and every
 *   request is intercepted, which made LCP about 14% noisier); `off`: nothing
 *   is blocked.
 * - `cpuset`: Chrome (with pairrun) and the apps (with their services) on
 *   separate CPU cores (C6), with `taskset` and Compose's `cpuset`. Linux only.
 * - `ramDisk`: the database's data folder in memory (`tmpfs`), so resets and
 *   queries never wait for the disk.
 * - `healthchecks`: `quiet` makes Compose health checks run every second
 *   while a container starts, then once an hour, so they don't use CPU
 *   during the runs.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type BlockMode = 'route' | 'dns' | 'off';

export interface StudySettings {
  readonly pause: boolean;
  readonly block: BlockMode;
  readonly cpuset: boolean;
  readonly ramDisk: boolean;
  readonly healthchecks: 'as-is' | 'quiet';
}

/** What every normal comparison does. */
export const DEFAULT_STUDY: StudySettings = {
  pause: true,
  block: 'dns',
  cpuset: false,
  ramDisk: false,
  healthchecks: 'as-is',
};

const ON_OFF: Readonly<Record<string, boolean>> = { on: true, off: false };

/**
 * Reads `pause=off,block=dns,cpuset=on,ramdisk=on,healthchecks=quiet` (any subset, any order;
 * `default` alone, or an empty text, is DEFAULT_STUDY). Throws a plain error on anything else.
 */
export function parseStudy(text: string): StudySettings {
  const settings: { -readonly [K in keyof StudySettings]: StudySettings[K] } = { ...DEFAULT_STUDY };
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === 'default') return settings;
  for (const part of trimmed.split(',')) {
    const [name = '', value = '', extra] = part.split('=').map((s) => s.trim().toLowerCase());
    const bad = (): Error =>
      new Error(
        `--study: "${part.trim()}" isn't a setting. Use pause=on|off, block=route|dns|off, cpuset=on|off, ramdisk=on|off, healthchecks=as-is|quiet.`,
      );
    if (extra !== undefined) throw bad();
    if (name === 'pause' && value in ON_OFF) settings.pause = ON_OFF[value] === true;
    else if (name === 'cpuset' && value in ON_OFF) settings.cpuset = ON_OFF[value] === true;
    else if (name === 'ramdisk' && value in ON_OFF) settings.ramDisk = ON_OFF[value] === true;
    else if (name === 'block' && (value === 'route' || value === 'dns' || value === 'off')) {
      settings.block = value;
    } else if (name === 'healthchecks' && (value === 'as-is' || value === 'quiet')) {
      settings.healthchecks = value;
    } else throw bad();
  }
  return settings;
}

/** `default`, or the settings that differ from it, e.g. `pause=off,block=dns`. */
export function studyLabel(settings: StudySettings): string {
  const parts: string[] = [];
  if (settings.pause !== DEFAULT_STUDY.pause) parts.push(`pause=${settings.pause ? 'on' : 'off'}`);
  if (settings.block !== DEFAULT_STUDY.block) parts.push(`block=${settings.block}`);
  if (settings.cpuset !== DEFAULT_STUDY.cpuset)
    parts.push(`cpuset=${settings.cpuset ? 'on' : 'off'}`);
  if (settings.ramDisk !== DEFAULT_STUDY.ramDisk) {
    parts.push(`ramdisk=${settings.ramDisk ? 'on' : 'off'}`);
  }
  if (settings.healthchecks !== DEFAULT_STUDY.healthchecks) {
    parts.push(`healthchecks=${settings.healthchecks}`);
  }
  return parts.length === 0 ? 'default' : parts.join(',');
}

/** Which CPUs Chrome gets and which the apps get, as `taskset` and Compose write them: `0,4`. */
export interface CpuSplit {
  readonly browser: string;
  readonly apps: string;
}

/**
 * Splits the CPUs pairrun may use in two, by physical core where it can (so the two halves don't
 * share a core's hyperthreads): the first half of the cores for Chrome, the rest for the apps.
 * A machine with one core and two threads gets one thread each. undefined with a single CPU, or
 * where Linux's CPU folder can't be read.
 */
export function cpuSplit(
  cpuDir = '/sys/devices/system/cpu',
  statusFile = '/proc/self/status',
): CpuSplit | undefined {
  const online = readText(join(cpuDir, 'online'));
  // Only the CPUs pairrun may use (a container or `taskset` can limit them): taskset refuses others.
  const allowedLine = readText(statusFile)
    ?.split('\n')
    .find((line) => line.startsWith('Cpus_allowed_list:'));
  const allowed =
    allowedLine === undefined
      ? undefined
      : new Set(parseCpuList(allowedLine.slice('Cpus_allowed_list:'.length)));
  const cpus = (online === undefined ? [] : parseCpuList(online)).filter(
    (cpu) => allowed?.has(cpu) ?? true,
  );
  if (cpus.length < 2) return undefined;
  // Threads of the same core share package and core id.
  const cores = new Map<string, number[]>();
  for (const cpu of cpus) {
    const topology = join(cpuDir, `cpu${String(cpu)}`, 'topology');
    const id = `${readText(join(topology, 'physical_package_id'))?.trim() ?? '0'}:${
      readText(join(topology, 'core_id'))?.trim() ?? String(cpu)
    }`;
    const list = cores.get(id);
    if (list === undefined) cores.set(id, [cpu]);
    else list.push(cpu);
  }
  const groups = [...cores.values()];
  const halves =
    groups.length >= 2
      ? [
          groups.slice(0, Math.floor(groups.length / 2)).flat(),
          groups.slice(Math.floor(groups.length / 2)).flat(),
        ]
      : [cpus.slice(0, Math.floor(cpus.length / 2)), cpus.slice(Math.floor(cpus.length / 2))];
  const [browser = [], apps = []] = halves.map((half) => [...half].sort((a, b) => a - b));
  return { browser: browser.join(','), apps: apps.join(',') };
}

/** Reads a kernel CPU list such as `0-3,6,8-9`. */
export function parseCpuList(text: string): number[] {
  const cpus: number[] = [];
  for (const part of text.trim().split(',')) {
    if (part === '') continue;
    const [from, to] = part.split('-').map(Number);
    if (from === undefined || !Number.isInteger(from)) return [];
    const last = to ?? from;
    if (!Number.isInteger(last) || last < from) return [];
    for (let cpu = from; cpu <= last; cpu++) cpus.push(cpu);
  }
  return cpus;
}

/**
 * Moves pairrun's own process, every thread, to these CPUs (`taskset -a -p`). Chrome, launched
 * after it, starts there too. False when `taskset` isn't there or refused.
 */
export function pinThisProcess(cpus: string): boolean {
  const result = spawnSync('taskset', ['-a', '-p', '-c', cpus, String(process.pid)], {
    stdio: 'ignore',
  });
  return result.status === 0;
}

/** `taskset -c <cpus> /bin/sh -c '<command>'`: the command, run on these CPUs. */
export function onCpus(cpus: string, command: string): string {
  return `taskset -c ${cpus} /bin/sh -c ${shellQuote(command)}`;
}

/**
 * Chrome's flag for `block: dns`: every host name fails to resolve, except localhost and the
 * names in `allow`: `network.allow`'s patterns and, for two running apps (J4), their own hosts.
 */
export function hostResolverRules(allow: readonly string[]): string {
  // An address (an IP) never goes through name resolution, so only names need excluding.
  const keep = ['localhost', '127.0.0.1', '[::1]', ...allow];
  return `--host-resolver-rules=MAP * ~NOTFOUND, ${keep.map((host) => `EXCLUDE ${host}`).join(', ')}`;
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
