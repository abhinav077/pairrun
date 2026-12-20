/**
 * What a diagnostic run records to find where a finding came from (spec F2,
 * F9), already mapped through the app's source maps to its original files.
 *
 * Paths are the source maps' own, cleaned (sourcePath()): `src/lib/cart.ts`, or
 * `examples/shop/src/lib/cart.ts` when the bundler names files from the
 * repository's top folder. The cause finder matches them against the diff's
 * paths by their endings.
 */

import type { CpuProfileSummary } from './profiles.js';

import type { ErrorKind } from './network-recorder.js';

/** One frame of a stack, in the original file. */
export interface SourceFrame {
  readonly file: string;
  /** 1-based. */
  readonly line: number;
  /** 1-based, when known. */
  readonly column?: number;
  readonly fn?: string;
}

/** Who sent a request: its stack, innermost frame first (the line that called `fetch`). */
export interface RequestEvidence {
  /** The request's key (`GET /api/cart`), as in the findings. */
  readonly key: string;
  /** The host, when it isn't the app's own. */
  readonly host?: string;
  /** Empty when no script sent it (the HTML asked for it, say). */
  readonly frames: readonly SourceFrame[];
  /** npm packages on its stack, innermost first (F10). Missing when none. */
  readonly packages?: readonly string[];
  /** Set when the innermost mapped frame was a package's code, not the app's own. */
  readonly packageFirst?: true;
}

export interface ErrorEvidence {
  readonly kind: ErrorKind;
  /** Normalised like the findings' messages (normalize-message.ts). */
  readonly message: string;
  /**
   * Stacks worth looking at, best first: for a console error, the stack of the Error it
   * logged (where it was thrown), then where `console.error` was called.
   */
  readonly stacks: readonly (readonly SourceFrame[])[];
  /** npm packages on its stacks, innermost first (F10). Missing when none. */
  readonly packages?: readonly string[];
  /** Set when the innermost mapped frame of its first stack was a package's code. */
  readonly packageFirst?: true;
}

/** Lines of one file that ran: sorted, as `[first, last]` ranges. */
export type LineRanges = readonly (readonly [number, number])[];

export interface StepEvidence {
  /** `''` outside steps. */
  readonly step: string;
  readonly requests: readonly RequestEvidence[];
  readonly errors: readonly ErrorEvidence[];
  /** The app's own files (no dependencies) and the lines of each that ran in this step. */
  readonly ran: Readonly<Record<string, LineRanges>>;
  /** npm packages whose code ran in this step (F10), sorted. Missing when none. */
  readonly packages?: readonly string[];
  /** The step's screenshot, taken once it settled (F9). */
  readonly screenshot?: string;
}

/** The largest contentful paint's element (F9). */
export interface LcpElement {
  /** A short CSS selector: `main > section.hero > img`. */
  readonly selector: string;
  /** The picture's address, for an image. */
  readonly url?: string;
}

export interface RunEvidence {
  readonly steps: readonly StepEvidence[];
  /** The element of the flow's first page load's LCP. */
  readonly lcp?: LcpElement;
  /** Every one of the app's own source files a script loaded during the run. */
  readonly loaded: readonly string[];
  /** The run's CPU profile, summarised (F3): diagnostic runs only. */
  readonly cpu?: CpuProfileSummary;
}
