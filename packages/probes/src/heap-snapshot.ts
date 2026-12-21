/**
 * What holds leaked memory (spec §13 D4.2): two heap snapshots of one page, taken after loop 2
 * and after loop 6 of the evidence run, compared.
 *
 * V8 numbers objects in the order they were made, so an object in the second snapshot whose id
 * is above the first snapshot's highest was made after loop 2 and was still alive after loop 6.
 * Those objects are grouped by kind and name (`Object`, `closure onResize`, `string`…), and for
 * the biggest groups pairrun finds the shortest paths that hold them: from the snapshot's root,
 * over strong edges only, as DevTools' "Retainers" panel would show it. A group mixes objects
 * of many owners, so it gets the path most of a sample of its objects share.
 * Chrome's own C++ objects on the way (`blink::…`) are folded away; an event listener shows as
 * one "(event listener)" step.
 *
 * A snapshot is parsed in pairrun's own process and can be many times the page's heap, hence
 * the caps the runner checks (HEAP_SNAPSHOT_MAX_HEAP_MB, HEAP_SNAPSHOT_MAX_TEXT_BYTES). Nothing
 * of the page's data is kept: kinds, names of constructors, functions and properties, sizes.
 */

import type { HeapSamplingSummary } from './profiles.js';

/** No snapshots when the page's used heap is above this before the first one (MB). */
export const HEAP_SNAPSHOT_MAX_HEAP_MB = 256;
/** A snapshot whose text is longer than this is dropped (bytes, as UTF-16 code units). */
export const HEAP_SNAPSHOT_MAX_TEXT_BYTES = 512 * 1024 * 1024;
/** Objects of a group kept as a sample for its path, and how many of them get a path. */
const PATH_SAMPLE = 1000;
const PATHS_TRIED = 15;
/** Groups that get a retainer path. */
export const MAX_KEPT_GROUPS = 5;
/** Steps kept in a path: the first one (the root object) and the ones nearest the object. */
export const MAX_PATH_STEPS = 8;

/** Where a closure's code is: V8's script id, 0-based line and column. */
export interface ScriptPosition {
  readonly scriptId: string;
  readonly line: number;
  readonly column: number;
}

/** One step of a retainer path. */
export interface RetainerStep {
  /** The edge from the step before: a property name, `[3]`, `context`; undefined for the first. */
  readonly via?: string;
  /** What it is: `Window`, `(event listener)`, `onResize`, `Array`, `(closure scope)`, `…`. */
  readonly name: string;
  readonly kind: 'object' | 'closure' | 'native' | 'string' | 'internal' | 'gap';
  /** For a closure: where its code is, as V8 knows it (the runner maps it to `source`). */
  readonly at?: ScriptPosition;
  /** For a closure: the app's own file and line its code is on. */
  readonly source?: { readonly file: string; readonly line: number };
}

/** What a memory evidence run found in one place on one side (§13 F4, D4.2). */
export interface LeakEvidence {
  /** Where the memory that stayed alive was allocated (F4). */
  readonly allocations?: HeapSamplingSummary;
  /** Objects made between the snapshots and still alive (D4.2): the browser only. */
  readonly kept?: SnapshotDiff;
  /** Why a part is missing, in plain sentences. */
  readonly notes: readonly string[];
}

/** Objects of one kind made between the snapshots and still alive. */
export interface KeptGroup {
  /** `Object`, `closure onResize`, `string`, `Detached <div>`… */
  readonly name: string;
  readonly count: number;
  /** Their own sizes, plus V8's hidden parts that only they hold (elements, property stores). */
  readonly bytes: number;
  /** The shortest path holding the group's first object, root first. */
  readonly path?: readonly RetainerStep[];
}

export interface SnapshotDiff {
  /** Objects made between the snapshots and still alive, in all. */
  readonly count: number;
  readonly bytes: number;
  /** Biggest first, at most 20; the first MAX_KEPT_GROUPS have a path. */
  readonly groups: readonly KeptGroup[];
}

interface SnapshotJson {
  readonly snapshot: {
    readonly meta: {
      readonly node_fields: readonly string[];
      readonly node_types: readonly unknown[];
      readonly edge_fields: readonly string[];
      readonly edge_types: readonly unknown[];
      readonly location_fields?: readonly string[];
    };
  };
  readonly nodes: readonly number[];
  readonly edges: readonly number[];
  readonly strings: readonly string[];
  readonly locations?: readonly number[];
}

/** The highest object id in a snapshot's text. Throws on text that isn't a snapshot. */
export function maxObjectId(text: string): number {
  const json = parseSnapshot(text);
  const fields = json.snapshot.meta.node_fields;
  const width = fields.length;
  const idAt = fields.indexOf('id');
  let max = 0;
  for (let i = idAt; i < json.nodes.length; i += width) max = Math.max(max, json.nodes[i] ?? 0);
  return max;
}

function parseSnapshot(text: string): SnapshotJson {
  const json = JSON.parse(text) as Partial<SnapshotJson>;
  const meta = json.snapshot?.meta;
  if (
    meta === undefined ||
    !Array.isArray(json.nodes) ||
    !Array.isArray(json.edges) ||
    !Array.isArray(json.strings) ||
    !meta.node_fields.includes('id')
  ) {
    throw new Error('not a V8 heap snapshot');
  }
  return json as SnapshotJson;
}

/** Kinds shown as groups; others (V8's hidden parts) are counted with what holds them. */
const VISIBLE = new Set([
  'object',
  'closure',
  'regexp',
  'string',
  'concatenated string',
  'sliced string',
  'number',
  'bigint',
  'symbol',
]);
const STRINGS = new Set(['string', 'concatenated string', 'sliced string']);
/** Chrome's names for the parts of an event listener registration. */
const LISTENER = /^(?:V8EventListener|JSEventListener|EventListener|RegisteredEventListener)\b/;

/**
 * Objects in `after` with an id above `beforeMaxId`, grouped, with retainer paths for the
 * biggest groups. Throws on text that isn't a snapshot.
 */
export function diffSnapshots(beforeMaxId: number, after: string): SnapshotDiff {
  const json = parseSnapshot(after);
  const { meta } = json.snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const field = (name: string): number => meta.node_fields.indexOf(name);
  const TYPE = field('type');
  const NAME = field('name');
  const ID = field('id');
  const SELF = field('self_size');
  const EDGES = field('edge_count');
  const E_TYPE = meta.edge_fields.indexOf('type');
  const E_NAME = meta.edge_fields.indexOf('name_or_index');
  const E_TO = meta.edge_fields.indexOf('to_node');
  const nodeTypes = (meta.node_types[0] ?? []) as readonly string[];
  const edgeTypes = (meta.edge_types[0] ?? []) as readonly string[];
  const { nodes, edges, strings } = json;
  const count = Math.floor(nodes.length / nodeWidth);

  const typeOf = (n: number): string => nodeTypes[nodes[n * nodeWidth + TYPE] ?? -1] ?? '';
  const nameOf = (n: number): string => strings[nodes[n * nodeWidth + NAME] ?? -1] ?? '';
  const idOf = (n: number): number => nodes[n * nodeWidth + ID] ?? 0;
  const selfOf = (n: number): number => nodes[n * nodeWidth + SELF] ?? 0;

  // Where each node's edges start.
  const firstEdge = new Uint32Array(count + 1);
  for (let n = 0, e = 0; n < count; n++) {
    firstEdge[n] = e;
    e += (nodes[n * nodeWidth + EDGES] ?? 0) * edgeWidth;
  }
  firstEdge[count] = edges.length;

  // Shortest paths from the root (node 0), over strong edges.
  const parent = new Int32Array(count).fill(-1);
  const parentEdge = new Int32Array(count).fill(-1);
  if (count > 0) parent[0] = 0;
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;
  if (count > 0) queue[tail++] = 0;
  while (head < tail) {
    const from = queue[head++] ?? 0;
    for (let e = firstEdge[from] ?? 0; e < (firstEdge[from + 1] ?? 0); e += edgeWidth) {
      const kind = edgeTypes[edges[e + E_TYPE] ?? -1];
      if (kind === 'weak' || kind === 'shortcut') continue;
      const to = Math.floor((edges[e + E_TO] ?? 0) / nodeWidth);
      if (to < 0 || to >= count || parent[to] !== -1) continue;
      parent[to] = from;
      parentEdge[to] = e;
      queue[tail++] = to;
    }
  }

  const isNew = (n: number): boolean => idOf(n) > beforeMaxId && parent[n] !== -1;
  const groupName = (n: number): string | undefined => {
    const type = typeOf(n);
    const name = nameOf(n);
    if (type === 'native' && name.startsWith('Detached ')) return name.split(' / ')[0];
    if (!VISIBLE.has(type)) return undefined;
    if (STRINGS.has(type)) return 'string';
    if (type === 'closure') return `closure ${name === '' ? '(anonymous)' : name}`;
    if (type === 'object') return objectName(name);
    return type;
  };

  // Each group keeps a fair sample of its objects (reservoir sampling with a fixed seed), so
  // its path can be the one most of them share rather than whatever object came first.
  const groups = new Map<string, { count: number; bytes: number; members: number[] }>();
  let seed = 0x2545f491;
  const random = (below: number): number => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed % below;
  };
  let total = 0;
  let totalBytes = 0;
  for (let n = 0; n < count; n++) {
    if (!isNew(n)) continue;
    total++;
    totalBytes += selfOf(n);
    let name = groupName(n);
    let owner = n;
    // A hidden part counts with the nearest new visible object holding it.
    for (let hops = 0; name === undefined && hops < 4; hops++) {
      owner = parent[owner] ?? 0;
      if (owner === 0 || !isNew(owner)) break;
      name = groupName(owner);
    }
    if (name === undefined) continue;
    const group = groups.get(name) ?? { count: 0, bytes: 0, members: [] };
    if (owner === n) {
      group.count++;
      if (group.members.length < PATH_SAMPLE) group.members.push(n);
      else {
        const slot = random(group.count);
        if (slot < PATH_SAMPLE) group.members[slot] = n;
      }
    } else if (group.members.length === 0) group.members.push(owner);
    group.bytes += selfOf(n);
    groups.set(name, group);
  }

  const location = locations(json, nodeWidth);
  const stepOf = (n: number, via: string | undefined): RetainerStep | undefined => {
    const type = typeOf(n);
    const name = nameOf(n);
    const base = via === undefined ? {} : { via };
    if (type === 'synthetic' || type === 'hidden' || type === 'array' || type === 'code') {
      if (name === 'system / Context' || name.startsWith('system / Context')) {
        return { ...base, name: '(closure scope)', kind: 'internal' };
      }
      return undefined;
    }
    if (type === 'object shape') return undefined;
    if (type === 'native') {
      if (LISTENER.test(name)) return { name: '(event listener)', kind: 'native' };
      if (name.startsWith('Window')) return { name: 'Window', kind: 'native' };
      if (name.startsWith('Detached '))
        return { name: name.split(' / ')[0] ?? name, kind: 'native' };
      if (/^(?:HTML|SVG)\w*Element\b|^Document\b|^Text\b/.test(name)) {
        return { ...base, name: name.split(' ')[0] ?? name, kind: 'native' };
      }
      return undefined;
    }
    if (type === 'closure') {
      const at = location.get(n);
      return {
        ...base,
        name: name === '' ? '(anonymous)' : name,
        kind: 'closure',
        ...(at === undefined ? {} : { at }),
      };
    }
    if (type === 'object' && name.startsWith('system / Context')) {
      return { ...base, name: '(closure scope)', kind: 'internal' };
    }
    if (STRINGS.has(type)) return { ...base, name: 'string', kind: 'string' };
    if (type === 'object') return { ...base, name: objectName(name), kind: 'object' };
    return { ...base, name: type, kind: 'object' };
  };
  const edgeName = (e: number): string => {
    const kind = edgeTypes[edges[e + E_TYPE] ?? -1];
    const value = edges[e + E_NAME] ?? 0;
    if (kind === 'element' || kind === 'hidden') return `[${String(value)}]`;
    return strings[value] ?? '';
  };
  const pathTo = (target: number): RetainerStep[] => {
    const chain: number[] = [];
    for (let n = target; n !== 0 && chain.length < 200; n = parent[n] ?? 0) chain.push(n);
    chain.reverse();
    const steps: RetainerStep[] = [];
    // The property names since the last shown step, so a folded step keeps the way in.
    let via: string | undefined;
    for (const n of chain) {
      const e = parentEdge[n] ?? -1;
      const name = e < 0 ? undefined : edgeName(e);
      // The edge out of one of Chrome's own objects is a slot number: no help to anyone.
      const shownVia =
        steps.length === 0 || steps.at(-1)?.kind === 'native' ? undefined : (name ?? via);
      const step = stepOf(n, shownVia);
      if (step === undefined) {
        via = name;
        continue;
      }
      via = undefined;
      const last = steps.at(-1);
      // One "(event listener)" for Chrome's several listener objects in a row.
      if (last?.name === step.name && step.kind === 'native') continue;
      steps.push(step);
    }
    if (steps.length <= MAX_PATH_STEPS) return steps;
    const first = steps[0];
    const tailSteps = steps.slice(steps.length - (MAX_PATH_STEPS - 2));
    return [
      ...(first === undefined ? [] : [first]),
      { name: '…', kind: 'gap' as const },
      ...tailSteps,
    ];
  };

  // The path most of a group's sampled objects share (by the steps shown), shortest on a tie.
  const commonPath = (members: readonly number[]): RetainerStep[] => {
    const tried = new Map<string, { path: RetainerStep[]; seen: number }>();
    const step = Math.max(1, Math.floor(members.length / PATHS_TRIED));
    for (let i = 0; i < members.length; i += step) {
      const path = pathTo(members[i] ?? 0);
      const key = path.map((s) => s.name).join('>');
      const known = tried.get(key);
      if (known === undefined) tried.set(key, { path, seen: 1 });
      else known.seen++;
    }
    let best: { path: RetainerStep[]; seen: number } | undefined;
    for (const candidate of tried.values()) {
      if (
        best === undefined ||
        candidate.seen > best.seen ||
        (candidate.seen === best.seen && candidate.path.length < best.path.length)
      ) {
        best = candidate;
      }
    }
    return best?.path ?? [];
  };

  const ordered = [...groups]
    .sort(([a, x], [b, y]) => y.bytes - x.bytes || a.localeCompare(b))
    .slice(0, 20);
  return {
    count: total,
    bytes: totalBytes,
    groups: ordered.map(([name, group], index) => ({
      name,
      count: group.count,
      bytes: group.bytes,
      ...(index < MAX_KEPT_GROUPS ? { path: commonPath(group.members) } : {}),
    })),
  };
}

/** An object's constructor name (V8 adds ` / …` details to some); `Object` when it has none. */
function objectName(name: string): string {
  const first = name.split(' / ')[0] ?? '';
  return first === '' ? 'Object' : first;
}

/** Each closure node's code position, from the snapshot's `locations`. */
function locations(json: SnapshotJson, nodeWidth: number): Map<number, ScriptPosition> {
  const result = new Map<number, ScriptPosition>();
  const fields = json.snapshot.meta.location_fields ?? [];
  const width = fields.length;
  const list = json.locations ?? [];
  if (width === 0) return result;
  const OBJECT = fields.indexOf('object_index');
  const SCRIPT = fields.indexOf('script_id');
  const LINE = fields.indexOf('line');
  const COLUMN = fields.indexOf('column');
  if (OBJECT < 0 || SCRIPT < 0 || LINE < 0 || COLUMN < 0) return result;
  for (let i = 0; i + width <= list.length; i += width) {
    result.set(Math.floor((list[i + OBJECT] ?? 0) / nodeWidth), {
      scriptId: String(list[i + SCRIPT] ?? ''),
      line: list[i + LINE] ?? 0,
      column: list[i + COLUMN] ?? 0,
    });
  }
  return result;
}
