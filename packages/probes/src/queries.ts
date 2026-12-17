/**
 * What the database probe records about one run (spec D3): the queries each
 * flow step ran, grouped by shape. These types are shared by the log parser
 * (postgres-log.ts), the runner, which reads the log, and the analysis.
 */

/** One kind of query in one step. */
export interface QueryCount {
  /** The query's shape: its text with the values stripped (normalize-sql.ts). */
  readonly sql: string;
  /** How many times it ran in the step. */
  readonly count: number;
  /**
   * How long they took, in ms: from each one's start to the next one's start (at most 10 ms
   * past its own end), plus the last one's duration. For a loop of queries that's the loop's
   * wall time, trips to the database included.
   */
  readonly ms: number;
  /**
   * Its executions' own durations added up, in ms (spec §13 D3.3): no gaps between them, and
   * two that overlap both count. `execMs / count` is the time per execution, which D3.3
   * compares. Missing in results saved before M21.
   */
  readonly execMs?: number;
  /** The request it ran during (`GET /products/:id`), or its sqlcommenter route (spec F1). */
  readonly route?: string;
  /**
   * The app's own lines that sent it, innermost first, from the query-source preload (F1b):
   * the stack seen most often among this shape's queries in the step.
   */
  readonly stack?: readonly QueryFrame[];
  /**
   * Other stacks seen for this shape in the step, most often first, at most 3. The first
   * query of a loop often has a longer stack than the rest (a function that returned the
   * loop's promise without awaiting it is only on the first one's), and that line may be
   * the one the PR changed.
   */
  readonly otherStacks?: readonly (readonly QueryFrame[])[];
  /** npm packages on those queries' stacks (F1b, F10), innermost first. */
  readonly packages?: readonly string[];
  /**
   * The database, for queries that came from spans (spec §13 D6d): `mysql`, `sqlite`,
   * `mongodb`… Missing for the Postgres log's queries.
   */
  readonly system?: string;
}

/** One line of a query's stack (F1b). */
export interface QueryFrame {
  readonly file: string;
  /** 1-based. */
  readonly line: number;
}

/** The queries of one step. */
export interface StepQueries {
  /** The step's title; `''` for what ran outside any step. */
  readonly step: string;
  /** Sorted by `sql`. */
  readonly queries: readonly QueryCount[];
  /** How long all the step's queries took, in ms, measured like QueryCount.ms over all of them. */
  readonly ms: number;
}

/** The queries of one run. */
export interface RunQueries {
  /** In the order the steps first ran. A step without queries is still listed. */
  readonly steps: readonly StepQueries[];
  /**
   * Set when a step marker was missing from the log, so the queries couldn't be filed under
   * steps: `steps` then has one entry, `''`, with the whole run's queries.
   */
  readonly perFlow?: true;
}

/** One app request, for tying queries to the request in flight (spec F1). Times in ms since 1970, pairrun's clock. */
export interface RequestWindow {
  /** `METHOD normalised-url`, as in RequestCount.key. */
  readonly key: string;
  readonly started: number;
  /** Missing while the request hasn't finished. */
  readonly ended?: number;
}

/**
 * One marker pairrun wrote into the database's log (`SELECT 'pairrun:mark:<run>:<index>'`).
 * Marker `index` opens the stretch that belongs to `step`; the next marker closes it. The last
 * marker of a run only closes.
 */
export interface QueryMark {
  /** From 0, in the order they were sent. */
  readonly index: number;
  /** The step that starts here; `''` outside steps. */
  readonly step: string;
  /** When pairrun sent it and got its answer, in ms since 1970 (pairrun's clock). */
  readonly sentAt: number;
  readonly answeredAt?: number;
}

/** One outgoing call of the app's server, by key, in one step (spec §13 D6e). */
export interface CallCount {
  /** `METHOD host[:port]/normalised-path`. */
  readonly key: string;
  readonly count: number;
  /** Measured like QueryCount.ms. */
  readonly ms: number;
  readonly route?: string;
  readonly stack?: readonly QueryFrame[];
  readonly otherStacks?: readonly (readonly QueryFrame[])[];
  readonly packages?: readonly string[];
}

/** The outgoing calls of one step. */
export interface StepCalls {
  readonly step: string;
  /** Sorted by `key`. */
  readonly calls: readonly CallCount[];
  readonly ms: number;
}

/** The server's outgoing calls in one run (spec §13 D6e). */
export interface RunServerCalls {
  readonly steps: readonly StepCalls[];
}
