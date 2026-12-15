/**
 * Build files renamed between base and PR (1.1.3). Bundlers put a content hash in
 * a file's name (`UserAvatar-CdetdTyj.js`) so browsers can cache it, and the probe
 * (normalize-url.ts) collapses the hash to `:hash` by its shape. Some hashes look
 * like ordinary names, though (`CdetdTyj`, `cnnmmabi`, `BRG_Y-83`), and no rule on
 * the name alone can tell them from a real one (`vendor-ReactDom.js`).
 *
 * Comparing the two sides can: a file only one side loads, ending in 8 characters
 * after `-` or `.`, is a renamed build file when the other side loads a file that
 * the probe would give the same hashed key (`/assets/:hash.js`,
 * `/static/js/columns.:hash.chunk.js`). It gets that key, so the network findings
 * count it with the files the probe already recognised. A name both sides load is
 * left alone, so `vendor-ReactDom.js` stays itself.
 */

import type { RequestCount, RunMetrics, StepNetwork } from '@pairrun/probes';

/**
 * The key the probe gives a file when it does see the hash: the same rule as
 * normalize-url.ts. In `name-HASH.js` (Vite) the whole `name-HASH` part becomes
 * `:hash`; in `name.HASH.chunk.js` (a dot before the hash) only the hash does.
 * `undefined` when the name has no 8-character tail after `-` or `.`.
 */
export function asHashed(key: string): string | undefined {
  const match =
    /^(.*\/)([^/?#.]*-)?([^/?#]*?\.)?([A-Za-z0-9_-]{8})((?:\.chunk)?\.[A-Za-z0-9]+(?:\.map)?)$/.exec(
      key,
    );
  if (match === null) return undefined;
  const [, dir = '', dashName, dotName, , ext = ''] = match;
  if (dotName !== undefined) return `${dir}${dashName ?? ''}${dotName}:hash${ext}`;
  if (dashName !== undefined) return `${dir}:hash${ext}`;
  return undefined;
}

/** Every request key any of these runs made, in any step. */
function keysOf(runs: readonly RunMetrics[]): Set<string> {
  const keys = new Set<string>();
  for (const run of runs) {
    for (const step of run.steps ?? []) for (const request of step.requests) keys.add(request.key);
  }
  return keys;
}

/**
 * The renamed files of one flow: each key only one side made, whose hashed form
 * the other side made too (as that key, or as its own renamed file), mapped to
 * that hashed form. Empty when nothing was renamed.
 */
export function renamedFiles(
  base: readonly RunMetrics[],
  pr: readonly RunMetrics[],
): Map<string, string> {
  const baseKeys = keysOf(base);
  const prKeys = keysOf(pr);
  /** This side's keys the other side never made, with their hashed form. */
  const onlyHere = (keys: Set<string>, others: Set<string>): Map<string, string> => {
    const found = new Map<string, string>();
    for (const key of keys) {
      if (others.has(key)) continue;
      const hashed = asHashed(key);
      if (hashed !== undefined && hashed !== key) found.set(key, hashed);
    }
    return found;
  };
  const onlyBase = onlyHere(baseKeys, prKeys);
  const onlyPr = onlyHere(prKeys, baseKeys);
  const hashedIn = (keys: Set<string>, renamed: Map<string, string>): Set<string> =>
    new Set([...keys, ...renamed.values()]);
  const baseHashed = hashedIn(baseKeys, onlyBase);
  const prHashed = hashedIn(prKeys, onlyPr);
  const renamed = new Map<string, string>();
  for (const [key, hashed] of onlyBase) if (prHashed.has(hashed)) renamed.set(key, hashed);
  for (const [key, hashed] of onlyPr) if (baseHashed.has(hashed)) renamed.set(key, hashed);
  return renamed;
}

/** One step's requests with the renamed keys replaced, merging any that now share a key. */
function renameStep(step: StepNetwork, renamed: Map<string, string>): StepNetwork {
  if (!step.requests.some((r) => renamed.has(r.key))) return step;
  const merged = new Map<string, RequestCount[]>();
  for (const request of step.requests) {
    const key = renamed.get(request.key) ?? request.key;
    merged.set(key, [...(merged.get(key) ?? []), request]);
  }
  const requests = [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, list]): RequestCount => {
      if (list.length === 1 && list[0] !== undefined) return { ...list[0], key };
      const answered = list.filter((r) => r.cacheable === true);
      const host = list[0]?.host;
      // Added up, as the probe does for requests under one key (D2.6, M19).
      const blockingBytes = list.reduce((sum, r) => sum + (r.blockingBytes ?? 0), 0);
      return {
        key,
        count: list.reduce((sum, r) => sum + r.count, 0),
        same: Math.max(...list.map((r) => r.same)),
        bytes: list.reduce((sum, r) => sum + r.bytes, 0),
        ...(list.every((r) => r.api === true) ? { api: true as const } : {}),
        ...(host === undefined ? {} : { host }),
        ...(answered.length > 0 ? { cacheable: true as const } : {}),
        ...(list.some((r) => r.uncompressed === true) ? { uncompressed: true as const } : {}),
        ...(blockingBytes > 0 ? { blockingBytes } : {}),
        ...(answered.length > 0 && answered.every((r) => r.cacheControl === true)
          ? { cacheControl: true as const }
          : {}),
        ...(answered.length > 0 && answered.every((r) => r.etag === true)
          ? { etag: true as const }
          : {}),
      };
    });
  return { ...step, requests };
}

/** The runs with every renamed file under its shared key. */
export function withRenamedFiles(
  runs: readonly RunMetrics[],
  renamed: Map<string, string>,
): RunMetrics[] {
  if (renamed.size === 0) return [...runs];
  return runs.map((run) =>
    run.steps === undefined
      ? run
      : { ...run, steps: run.steps.map((step) => renameStep(step, renamed)) },
  );
}
