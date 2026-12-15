/**
 * The lockfiles pairrun reads for dependency bumps (spec F10), by file name. Here so the
 * runner (which reads them at both commits) and the analysis (which parses them) agree.
 */

export const LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
] as const;

/** True for a lockfile pairrun reads, by its file name. */
export function isLockfile(path: string): boolean {
  const name = path.split('/').at(-1) ?? '';
  return (LOCKFILES as readonly string[]).includes(name);
}
