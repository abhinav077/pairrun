/**
 * Fixtures for flows (spec B1e): what `test.extend` adds, and how a run sets
 * them up and tears them down. A fixture asks for others by naming them in its
 * first parameter's `{ … }`, read from the function's source as Playwright
 * reads it.
 *
 * pairrun resets the app before every run, so "worker" fixtures are set up once
 * per run too (spec B1c): anything they made would otherwise be gone.
 */

export type FixtureScope = 'test' | 'worker';

/** `async ({ deps }, use, info) => { …; await use(value); … }` */
export type FixtureFunction = (
  fixtures: Record<string, unknown>,
  use: (value: unknown) => Promise<void>,
  info: unknown,
) => unknown;

/** One definition of a fixture, from one `test.extend` call (or pairrun's own). */
export interface FixtureDef {
  readonly name: string;
  readonly scope: FixtureScope;
  readonly auto: boolean;
  readonly option: boolean;
  /** A function to run, or a plain value. */
  readonly fn?: FixtureFunction;
  readonly value?: unknown;
  /** The fixtures its function asks for. */
  readonly deps: readonly string[];
}

/** The fixtures a `test` knows: each name's definitions, oldest first. Immutable. */
export class FixturePool {
  readonly #defs: ReadonlyMap<string, readonly FixtureDef[]>;

  constructor(defs: ReadonlyMap<string, readonly FixtureDef[]> = new Map()) {
    this.#defs = defs;
  }

  /** A new pool with these definitions on top. */
  extend(defs: readonly FixtureDef[]): FixturePool {
    const next = new Map(this.#defs);
    for (const def of defs) next.set(def.name, [...(next.get(def.name) ?? []), def]);
    return new FixturePool(next);
  }

  /** The definitions of `name`, oldest first. */
  layers(name: string): readonly FixtureDef[] {
    return this.#defs.get(name) ?? [];
  }

  has(name: string): boolean {
    return this.#defs.has(name);
  }

  /** Is the newest definition of `name` an `option: true` fixture? */
  isOption(name: string): boolean {
    return this.#defs.get(name)?.at(-1)?.option ?? false;
  }

  /** This pool, plus the fixtures of `other` it doesn't define itself (a hook declared on another `test`). */
  withMissingFrom(other: FixturePool): FixturePool {
    if (other === this) return this;
    const next = new Map(this.#defs);
    for (const [name, defs] of other.#defs) if (!next.has(name)) next.set(name, defs);
    return new FixturePool(next);
  }

  /** Every name it defines. */
  names(): string[] {
    return [...this.#defs.keys()];
  }

  /** Names of fixtures whose newest definition is `auto`. */
  autoFixtures(scope: FixtureScope): string[] {
    const names: string[] = [];
    for (const [name, defs] of this.#defs) {
      const top = defs.at(-1);
      if (top?.auto === true && top.scope === scope) names.push(name);
    }
    return names;
  }
}

/**
 * Reads `test.extend({...})`'s argument into definitions. Throws with a plain
 * message for a shape it can't use.
 */
export function readFixtureDefs(input: unknown): FixtureDef[] {
  if (typeof input !== 'object' || input === null) {
    throw new Error('test.extend() needs an object of fixtures');
  }
  const defs: FixtureDef[] = [];
  for (const [name, raw] of Object.entries(input)) {
    let body: unknown = raw;
    let options: { scope?: unknown; auto?: unknown; option?: unknown } = {};
    if (Array.isArray(raw)) {
      if (raw.length !== 2 || typeof raw[1] !== 'object' || raw[1] === null) {
        throw new Error(
          `test.extend({ ${name} }) takes a value, a function, or [value or function, { scope, auto, option }]`,
        );
      }
      body = raw[0];
      options = raw[1] as typeof options;
    }
    const scope = options.scope === 'worker' ? 'worker' : 'test';
    if (options.scope !== undefined && options.scope !== 'worker' && options.scope !== 'test') {
      throw new Error(`test.extend({ ${name} }): scope must be 'test' or 'worker'`);
    }
    const auto = options.auto === true || options.auto === 'all-hooks-included';
    const option = options.option === true;
    if (typeof body === 'function') {
      const fn = body as FixtureFunction;
      defs.push({ name, scope, auto, option, fn, deps: fixtureParameterNames(fn) });
    } else {
      defs.push({ name, scope, auto, option, value: body, deps: [] });
    }
  }
  return defs;
}

/**
 * The names in a function's first parameter, `({ page, user: u = x }) => …`
 * gives `page`, `user`. A function with no parameters asks for nothing; one
 * whose first parameter isn't `{ … }` is an error, as in Playwright.
 */
export function fixtureParameterNames(fn: (...args: never[]) => unknown): string[] {
  const source = stripComments(fn.toString());
  const params = firstParameterList(source);
  if (params === undefined) return [];
  const first = splitTopLevel(params)[0]?.trim() ?? '';
  if (first === '') return [];
  if (!first.startsWith('{')) {
    throw new Error(
      `the first argument must use the object destructuring pattern, like ({ page }) => …, not ${first}`,
    );
  }
  const close = matchingClose(first, 0);
  const inner = first.slice(1, close);
  const names: string[] = [];
  for (const part of splitTopLevel(inner)) {
    const entry = part.trim();
    if (entry === '') continue;
    if (entry.startsWith('...')) {
      throw new Error(`a rest property (${entry}) can't say which fixtures it needs`);
    }
    const name = /^(['"]?)([\w$]+)\1/.exec(entry)?.[2];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** The text between a function's first `(` and its match, or undefined for `x => …`. */
function firstParameterList(source: string): string | undefined {
  const open = source.indexOf('(');
  const arrow = source.indexOf('=>');
  // `async x => …` or `x => …`: one plain parameter, no parentheses.
  if (open < 0 || (arrow >= 0 && arrow < open)) {
    const head =
      arrow >= 0
        ? source
            .slice(0, arrow)
            .replace(/^async\s+/, '')
            .trim()
        : '';
    return head === '' ? undefined : head;
  }
  return source.slice(open + 1, matchingClose(source, open));
}

/** The index of the bracket closing the one at `open`, skipping strings. */
function matchingClose(text: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (quote !== undefined) {
      if (char === '\\') i++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

/** Splits on commas outside brackets and strings. */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote !== undefined) {
      if (char === '\\') i++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(' || char === '{' || char === '[') depth++;
    else if (char === ')' || char === '}' || char === ']') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** A built-in fixture's value, and what to do when its scope ends (close a context, say). */
export interface BuiltinValue {
  readonly value: unknown;
  readonly teardown?: () => Promise<void>;
}

/** Where a fixture's value comes from when no `test.extend` defines it. */
export interface BuiltinSource {
  /** Names that are worker fixtures (browser, browserName, playwright). */
  readonly workerNames: ReadonlySet<string>;
  /** Every name pairrun provides, for checking a flow's fixtures as it loads. */
  readonly names: ReadonlySet<string>;
  /** The value, or undefined when pairrun doesn't know the name. */
  get(name: string, instance: FixtureInstance): Promise<BuiltinValue | undefined>;
}

interface Running {
  readonly value: unknown;
  readonly teardown: () => Promise<void>;
}

/**
 * The fixtures set up for one scope: the run's worker fixtures, the test's, or
 * a beforeAll/afterAll hook's own (spec B1c). Each fixture is set up once per
 * instance and torn down in reverse order.
 */
export class FixtureInstance {
  readonly kind: 'worker' | 'test' | 'hook';
  readonly #pool: FixturePool;
  readonly #builtins: BuiltinSource;
  readonly #worker: FixtureInstance | undefined;
  readonly #info: unknown;
  readonly #values = new Map<string, Promise<unknown>>();
  readonly #running: Running[] = [];

  constructor(
    kind: 'worker' | 'test' | 'hook',
    pool: FixturePool,
    builtins: BuiltinSource,
    info: unknown,
    worker?: FixtureInstance,
  ) {
    this.kind = kind;
    this.#pool = pool;
    this.#builtins = builtins;
    this.#info = info;
    this.#worker = worker;
  }

  /** The values of these fixtures, set up as needed, as an object for a function's first argument. */
  async resolve(names: readonly string[]): Promise<Record<string, unknown>> {
    const values: Record<string, unknown> = {};
    for (const name of names) values[name] = await this.get(name);
    return values;
  }

  /** One fixture's value (its newest definition). */
  get(name: string): Promise<unknown> {
    return this.#get(name, this.#pool.layers(name).length - 1, []);
  }

  #isWorker(name: string, layer: number): boolean {
    const def = layer >= 0 ? this.#pool.layers(name)[layer] : undefined;
    return def === undefined ? this.#builtins.workerNames.has(name) : def.scope === 'worker';
  }

  #get(name: string, layer: number, chain: readonly string[]): Promise<unknown> {
    if (this.#isWorker(name, layer) && this.kind !== 'worker' && this.#worker !== undefined) {
      return this.#worker.#get(name, layer, chain);
    }
    const key = `${name}#${String(layer)}`;
    const known = this.#values.get(key);
    if (known !== undefined) return known;
    if (chain.includes(key)) {
      const names = [...chain, key].map((k) => k.split('#')[0]).join(' → ');
      return Promise.reject(new Error(`the fixtures depend on each other in a circle: ${names}`));
    }
    const setting = this.#setUp(name, layer, [...chain, key]);
    this.#values.set(key, setting);
    return setting;
  }

  async #setUp(name: string, layer: number, chain: readonly string[]): Promise<unknown> {
    const def = layer >= 0 ? this.#pool.layers(name)[layer] : undefined;
    if (def === undefined) {
      const builtin = await this.#builtins.get(name, this);
      if (builtin === undefined) {
        throw new Error(`there is no fixture named "${name}"`);
      }
      const { teardown } = builtin;
      if (teardown !== undefined) this.#running.push({ value: builtin.value, teardown });
      return builtin.value;
    }
    if (def.fn === undefined) return def.value;
    if (def.scope === 'worker' && this.kind !== 'worker') {
      throw new Error(`the worker fixture "${name}" was asked for outside the worker scope`);
    }
    const deps: Record<string, unknown> = {};
    for (const dep of def.deps) {
      if (def.scope === 'worker' && !this.#isWorker(dep, this.#depLayer(name, layer, dep))) {
        throw new Error(
          `the worker fixture "${name}" can't use the test fixture "${dep}": worker fixtures only see other worker fixtures (browser, browserName, playwright)`,
        );
      }
      // Asking for its own name means the definition underneath (overriding page, say).
      deps[dep] = await this.#get(dep, this.#depLayer(name, layer, dep), chain);
    }
    const running = await runFixture(def, deps, this.#info);
    this.#running.push(running);
    return running.value;
  }

  #depLayer(name: string, layer: number, dep: string): number {
    return dep === name ? layer - 1 : this.#pool.layers(dep).length - 1;
  }

  /** Tears down every fixture this instance set up, newest first. The first error is thrown at the end. */
  async teardown(): Promise<void> {
    let first: unknown;
    while (this.#running.length > 0) {
      const running = this.#running.pop();
      try {
        await running?.teardown();
      } catch (error) {
        first ??= error;
      }
    }
    this.#values.clear();
    if (first !== undefined) throw first as Error;
  }
}

/** Runs a fixture function up to its `use(value)`; the teardown lets it finish. */
async function runFixture(
  def: FixtureDef,
  deps: Record<string, unknown>,
  info: unknown,
): Promise<Running> {
  const fn = def.fn;
  if (fn === undefined) return { value: def.value, teardown: () => Promise.resolve() };
  let gotValue: (value: unknown) => void = () => undefined;
  const valueReady = new Promise<unknown>((resolve) => {
    gotValue = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let used = false;
  const done = (async () => {
    await fn(
      deps,
      async (value) => {
        if (used) throw new Error(`the fixture "${def.name}" called use() twice`);
        used = true;
        gotValue(value);
        await released;
      },
      info,
    );
  })();
  // Set up: either use() was called, or the function ended (or threw) before it.
  const first = await Promise.race([
    valueReady.then((value) => ({ value })),
    done.then(
      () => ({ ended: true as const }),
      (error: unknown) => ({ error }),
    ),
  ]);
  if ('error' in first) throw first.error;
  if ('ended' in first) {
    throw new Error(`the fixture "${def.name}" never called use(value)`);
  }
  return {
    value: first.value,
    teardown: async () => {
      release();
      await done;
    },
  };
}
