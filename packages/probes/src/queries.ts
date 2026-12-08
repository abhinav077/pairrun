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
  /** The request it ran during (`GET /products/:id`), or its sqlcommenter route (spec F1). */
  readonly route?: string;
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
