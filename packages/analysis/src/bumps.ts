/**
 * Dependency bumps (spec F10): which npm packages a PR moved to another
 * version, read from the lockfile at the merge base and at the PR, and the
 * changed line each one is tied to, so a finding's cause can say
 * "`package.json:14`: chart.js 4.4.1 → 4.5.0".
 *
 * Lockfiles read: `package-lock.json` and `npm-shrinkwrap.json` (v1 to v3),
 * `pnpm-lock.yaml` (v5 to v9), `yarn.lock` (classic and Berry), `bun.lock`.
 * Each is read for what is installed: every package name with the set of its
 * versions. A package whose PR set holds a version its base set didn't is a
 * bump; a package that only went away isn't.
 */

import { isLockfile } from '@pairrun/probes';

import type { ChangedLine, PrDiff } from './diff.js';

export { isLockfile };

/** Package name → its installed versions. */
export type Installed = ReadonlyMap<string, ReadonlySet<string>>;

export interface Bump {
  readonly name: string;
  /** Base's versions, sorted; empty for a package the PR added. */
  readonly from: readonly string[];
  /** The PR's versions, sorted. */
  readonly to: readonly string[];
  /** A changed `package.json` names it: the app depends on it itself. */
  readonly direct: boolean;
  /** The changed line it's tied to. */
  readonly file: string;
  readonly line: number;
}

/** A lockfile's text on each side; `undefined` when the side has none. */
export interface LockfileChange {
  /** From the repository's top folder. */
  readonly path: string;
  readonly base?: string;
  readonly pr?: string;
}

/** True for a file a dependency bump changes: a lockfile or a `package.json`. */
export function isManifest(path: string): boolean {
  return isLockfile(path) || (path.split('/').at(-1) ?? '') === 'package.json';
}

/**
 * What a lockfile says is installed. Throws when the text can't be read as that format; an
 * unknown file name gives an empty map.
 */
export function readLockfile(path: string, text: string): Installed {
  const name = path.split('/').at(-1) ?? '';
  const installed = new Map<string, Set<string>>();
  const add = (pkg: string, version: string): void => {
    if (pkg === '' || version === '' || !/^\d/.test(version)) return;
    let versions = installed.get(pkg);
    if (versions === undefined) installed.set(pkg, (versions = new Set()));
    versions.add(version);
  };
  if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json') readNpm(text, add);
  else if (name === 'pnpm-lock.yaml') readPnpm(text, add);
  else if (name === 'yarn.lock') readYarn(text, add);
  else if (name === 'bun.lock') readBun(text, add);
  return installed;
}

type Add = (name: string, version: string) => void;

function readNpm(text: string, add: Add): void {
  const lock = JSON.parse(text) as {
    packages?: Record<string, { version?: unknown; link?: unknown; name?: unknown }>;
    dependencies?: Record<string, NpmV1>;
  };
  if (lock.packages !== undefined) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      const at = path.lastIndexOf('node_modules/');
      if (at === -1 || entry.link === true || typeof entry.version !== 'string') continue;
      const name =
        typeof entry.name === 'string' ? entry.name : path.slice(at + 'node_modules/'.length);
      add(name, entry.version);
    }
    return;
  }
  const walk = (dependencies: Record<string, NpmV1> | undefined): void => {
    for (const [name, entry] of Object.entries(dependencies ?? {})) {
      if (typeof entry.version === 'string') add(name, entry.version);
      walk(entry.dependencies);
    }
  };
  walk(lock.dependencies);
}

interface NpmV1 {
  readonly version?: unknown;
  readonly dependencies?: Record<string, NpmV1>;
}

/**
 * pnpm: every key of `packages:` (and v9's `snapshots:`) at two spaces' indent:
 * `/name@1.2.3:` (v6), `name@1.2.3(peer@1.0.0):` (v9), `/name/1.2.3_peer@1.0.0:` (v5),
 * quoted when the name has an `@` scope.
 */
function readPnpm(text: string, add: Add): void {
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inPackages = /^(?:packages|snapshots):\s*$/.test(line);
      continue;
    }
    if (!inPackages) continue;
    const key = /^ {2}(?! )(['"]?)(.+?)\1:\s*$/.exec(line)?.[2];
    if (key === undefined) continue;
    const bare = key.replace(/^\//, '').replace(/\(.*$/, '');
    // v5: `name/1.2.3` or `@scope/name/1.2.3`, a peer suffix after `_`.
    const v5 = /^(.+)\/(\d[^/]*)$/.exec(bare);
    if (v5 !== null) {
      add(v5[1] ?? '', (v5[2] ?? '').replace(/_.*$/, ''));
      continue;
    }
    const at = bare.lastIndexOf('@');
    if (at > 0) add(bare.slice(0, at), bare.slice(at + 1));
  }
}

/**
 * Yarn: a block per package, its descriptors on one line at the left (`lodash@^4.17.0, lodash@^4.17.21:`,
 * quoted with a scope, Berry's `"lodash@npm:^4.17.21":`) and its `version` below,
 * `version "4.17.21"` (classic) or `version: 4.17.21` (Berry).
 */
function readYarn(text: string, add: Add): void {
  let name: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#') || line.trim() === '') continue;
    if (/^\S/.test(line)) {
      const first = line.replace(/:\s*$/, '').split(',')[0]?.trim().replace(/^"|"$/g, '') ?? '';
      const at = first.indexOf('@', 1);
      const range = at === -1 ? '' : first.slice(at + 1);
      // Workspaces and links aren't installed packages.
      name =
        at === -1 || first === '__metadata' || /^(?:workspace|link|portal|file):/.test(range)
          ? undefined
          : first.slice(0, at);
      continue;
    }
    const version = /^ {2}version:? "?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (name !== undefined && version !== undefined) add(name, version);
  }
}

/** Bun's text lockfile: JSON with trailing commas; `packages` maps to `["name@1.2.3", …]`. */
function readBun(text: string, add: Add): void {
  const json = text.replace(/,(\s*[}\]])/g, '$1');
  const lock = JSON.parse(json) as { packages?: Record<string, unknown> };
  for (const entry of Object.values(lock.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
    const spec = entry[0];
    const at = spec.lastIndexOf('@');
    if (at <= 0) continue;
    const version = spec.slice(at + 1);
    if (/^(?:workspace|link|file):/.test(version)) continue;
    add(spec.slice(0, at), version.replace(/^npm:/, ''));
  }
}

/**
 * The bumps between each changed lockfile's two sides, tied to the diff's changed lines. A
 * lockfile that can't be read on either side gives none (`unread` names it).
 */
export function dependencyBumps(
  lockfiles: readonly LockfileChange[],
  diff: PrDiff,
): { readonly bumps: readonly Bump[]; readonly unread: readonly string[] } {
  const found = new Map<string, { from: Set<string>; to: Set<string>; lockfile: string }>();
  const unread: string[] = [];
  for (const lockfile of lockfiles) {
    let base: Installed;
    let pr: Installed;
    try {
      base = lockfile.base === undefined ? new Map() : readLockfile(lockfile.path, lockfile.base);
      pr = lockfile.pr === undefined ? new Map() : readLockfile(lockfile.path, lockfile.pr);
    } catch {
      unread.push(lockfile.path);
      continue;
    }
    for (const [name, versions] of pr) {
      const before = base.get(name) ?? new Set<string>();
      if ([...versions].every((version) => before.has(version))) continue;
      const entry = found.get(name) ?? { from: new Set(), to: new Set(), lockfile: lockfile.path };
      for (const version of before) entry.from.add(version);
      for (const version of versions) entry.to.add(version);
      found.set(name, entry);
    }
  }
  const manifests = diff.files.filter(
    (file) => file.status !== 'deleted' && file.path.split('/').at(-1) === 'package.json',
  );
  const bumps = [...found.entries()].map(([name, entry]): Bump => {
    const to = sortVersions(entry.to);
    const named = new RegExp(`"${escapeRegExp(name)}"\\s*:`);
    const inManifest = firstLine(manifests, (line) => named.test(line.text));
    const lock = diff.files.find(
      (file) => file.path === entry.lockfile && file.status !== 'deleted',
    );
    const inLock =
      lock === undefined
        ? undefined
        : (versionLineNear(lock, name, to) ??
          firstLine([lock], (line) => line.text.includes(name)) ??
          firstLine([lock], () => true));
    const where = inManifest ?? inLock ?? { file: entry.lockfile, line: 1 };
    return {
      name,
      from: sortVersions(entry.from),
      to,
      direct: inManifest !== undefined,
      file: where.file,
      line: where.line,
    };
  });
  bumps.sort((a, b) => Number(b.direct) - Number(a.direct) || a.name.localeCompare(b.name));
  return { bumps, unread };
}

/**
 * In a lockfile's diff, the first added line holding one of `versions` at most 10 lines after
 * a line that names the package (`"node_modules/name": {`, `name@1.2.3:`), changed or not.
 */
function versionLineNear(
  file: PrDiff['files'][number],
  name: string,
  versions: readonly string[],
): { file: string; line: number } | undefined {
  const names = new RegExp(`(?:^|[/"'\\s])${escapeRegExp(name)}(?:["'@:]|$)`);
  for (const hunk of file.hunks) {
    for (const [index, line] of hunk.lines.entries()) {
      if (!names.test(line.text)) continue;
      for (const next of hunk.lines.slice(index, index + 11)) {
        const added = file.added.some((a) => a.line === next.line);
        if (added && versions.some((v) => next.text.includes(v))) {
          return { file: file.path, line: next.line };
        }
      }
    }
  }
  return undefined;
}

function firstLine(
  files: PrDiff['files'],
  test: (line: ChangedLine) => boolean,
): { file: string; line: number } | undefined {
  for (const file of files) {
    const line = file.added.find(test);
    if (line !== undefined) return { file: file.path, line: line.line };
  }
  return undefined;
}

/** `chart.js 4.4.1 → 4.5.0`; `left-pad → 1.3.0` for a new one. */
export function bumpText(bump: Pick<Bump, 'name' | 'from' | 'to'>): string {
  const from = bump.from.join(', ');
  return `${bump.name} ${from === '' ? '' : `${from} `}→ ${bump.to.join(', ')}`;
}

/**
 * A bump named as a cause: "chart.js 4.4.1 → 4.5.0", and "and 3 other packages" when it
 * stands for the whole list.
 */
export function causePackageText(pkg: {
  readonly name: string;
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly others?: number;
}): string {
  const others = pkg.others ?? 0;
  const rest = others === 0 ? '' : ` and ${String(others)} other package${others === 1 ? '' : 's'}`;
  return `${bumpText(pkg)}${rest}`;
}

function sortVersions(versions: Iterable<string>): string[] {
  return [...versions].sort(compareVersions);
}

/** Numeric parts compared as numbers: 4.10.0 after 4.9.0; a pre-release before its release. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string): (number | string)[] =>
    v.split(/[.+-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    if (x === undefined) return typeof y === 'string' ? 1 : -1;
    if (y === undefined) return typeof x === 'string' ? -1 : 1;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
