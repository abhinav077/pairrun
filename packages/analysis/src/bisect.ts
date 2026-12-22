/**
 * Which commit of a PR introduced a regression (spec §13 F7): the binary search, without the
 * running. `BisectSearch` says which commit to measure next and for which problems, takes each
 * step's verdicts, and gives the answers. `judgeShift` turns one step's paired differences into
 * a verdict. Nothing here changes the comparison's own verdicts.
 */

import { exactSignedRank } from '@pairrun/stats';

/** A PR with more commits than this isn't searched (F7b). */
export const MAX_BISECT_COMMITS = 500;
/** Pairs at which a step looks at its results (F7d); 8 is the fewest that can decide one. */
export const BISECT_CHECKPOINTS = {
  public: [8, 12, 20],
  private: [8, 12, 16],
} as const satisfies Record<string, readonly number[]>;
/** One-sided: how sure a step must be that a commit is on one side of half the slowdown (F7e). */
export const BISECT_ALPHA = 0.005;
/** A target's search stops after this many commits that were too noisy to judge (F7f). */
export const MAX_UNCLEAR = 2;
/** The part of the slowdown outside the named commit that is worth saying (F7g). */
export const OTHER_PART_SHARE = 0.25;

/** One commit of the PR, oldest first. */
export interface BisectCommit {
  readonly sha: string;
  /** The first line of its message. */
  readonly subject: string;
  /** `merge`: never measured. `ignored`: changes only files `ignore` lists, so it's no suspect. */
  readonly kind: 'commit' | 'merge' | 'ignored';
}

/** One ⛔ problem to search for (F7b). */
export interface BisectTarget {
  /** The problem's key (G7a), and its id as the comment shows it. */
  readonly key: string;
  readonly id: string;
  /** `LCP in "browse"`. */
  readonly name: string;
  readonly flow: string;
  /** A finding's type, or undefined for a timing metric. */
  readonly finding?: string;
  /** For a timing metric: the PR's whole shift, on the metric's difference scale. */
  readonly timing?: {
    readonly metric: string;
    readonly scale: 'log' | 'diff';
    /** The merge base's median, to show shifts in ms. */
    readonly base: number;
    readonly shift: number;
  };
}

export type SkipReason = 'merge' | 'build' | 'start' | 'seed' | 'login' | 'run';

/** What one step says about one target. */
export interface StepVerdict {
  readonly key: string;
  /**
   * `bad`: the problem, or at least half of the slowdown, is there already. `partial`: some of
   * the slowdown, clearly neither none nor all. `skipped`: its flow couldn't run there.
   */
  readonly verdict: 'good' | 'bad' | 'partial' | 'unclear' | 'skipped';
  /** Timing metrics: the commit's shift from its merge base. */
  readonly shift?: number;
}

/** A commit that was measured, or couldn't be. */
export interface BisectStep {
  /** The commit's number, from 1. */
  readonly index: number;
  readonly sha: string;
  readonly subject: string;
  readonly skipped?: Exclude<SkipReason, 'merge'>;
  /** Pairs run (quick mode: runs per side). */
  readonly pairs?: number;
  readonly durationMs: number;
  readonly results: readonly StepVerdict[];
}

export interface BisectAnswer {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly timing?: BisectTarget['timing'];
  /** The commit that introduced it, or the first one known to have it when `others` is set. */
  readonly found?: {
    readonly index: number;
    readonly sha: string;
    readonly subject: string;
    readonly merge?: true;
  };
  /** Commits just before `found` that couldn't be ruled out, and why. */
  readonly others?: readonly {
    readonly index: number;
    readonly sha: string;
    readonly why: SkipReason | 'unclear';
  }[];
  /** Timing: the shift already there before `found`, and what came after it, when worth saying. */
  readonly before?: number;
  readonly after?: number;
  /** The slowdown came in at least two parts: how much was there at this commit. */
  readonly parts?: { readonly index: number; readonly sha: string; readonly shift: number };
  /** Not found: it came after commit `from` (0: the merge base) and up to commit `to`. */
  readonly range?: {
    readonly from: number;
    readonly to: number;
    readonly why: 'noise' | 'stopped';
  };
}

/** Why there was nothing to search (F7b). */
export type NothingToBisect =
  'no-regression' | 'app-failed' | 'one-commit' | 'setup' | 'too-many-commits';

/** A bisection, as the result, the report file and the comment have it. */
export interface Bisection {
  /** The PR's commits, along its own line of history. */
  readonly commits: number;
  readonly nothing?: NothingToBisect;
  readonly steps: readonly BisectStep[];
  readonly answers: readonly BisectAnswer[];
  /** Why the search ended before every answer: no time left, the step limit, or an error. */
  readonly stopped?: 'time' | 'steps' | 'error';
  readonly durationMs: number;
}

interface TargetState {
  readonly target: BisectTarget;
  /** The newest good commit's number (0: the merge base) and the oldest bad one's. */
  lo: number;
  hi: number;
  readonly unusable: Map<number, SkipReason | 'unclear'>;
  readonly shifts: Map<number, number>;
  unclear: number;
  parts?: { readonly index: number; readonly shift: number };
}

/** The search (F7f). Commit numbers start at 1; 0 is the merge base. */
export class BisectSearch {
  readonly #commits: readonly BisectCommit[];
  readonly #states: readonly TargetState[];
  readonly #skipped = new Map<number, SkipReason>();
  #steps = 0;

  constructor(commits: readonly BisectCommit[], targets: readonly BisectTarget[]) {
    this.#commits = commits;
    commits.forEach((commit, i) => {
      if (commit.kind === 'merge') this.#skipped.set(i + 1, 'merge');
    });
    this.#states = targets.map((target) => ({
      target,
      lo: 0,
      hi: commits.length,
      unusable: new Map(),
      shifts: new Map([
        [0, 0],
        ...(target.timing === undefined
          ? []
          : [[commits.length, target.timing.shift] as [number, number]]),
      ]),
      unclear: 0,
    }));
  }

  /** At most this many commits are measured, skipped ones included. */
  get maxSteps(): number {
    const suspects = this.#commits.filter((c) => c.kind !== 'ignored').length;
    return 2 * Math.ceil(Math.log2(Math.max(2, suspects))) + 2;
  }

  /** About how many steps are left if none is skipped, for the progress line. */
  get stepsLeft(): number {
    return Math.max(
      0,
      ...this.#states.map((state) =>
        this.#points(state).length === 0 ? 0 : Math.ceil(Math.log2(this.#suspects(state).length)),
      ),
    );
  }

  /** The next commit to measure and the targets it can settle; undefined when it's over. */
  next(): { readonly index: number; readonly targets: readonly BisectTarget[] } | undefined {
    if (this.#steps >= this.maxSteps) return undefined;
    for (const state of this.#states) {
      const index = this.#best(state);
      if (index === undefined) continue;
      return {
        index,
        targets: this.#states
          .filter((other) => this.#points(other).includes(index))
          .map((other) => other.target),
      };
    }
    return undefined;
  }

  /** The commit couldn't be built, started, seeded or logged in to. */
  skip(index: number, reason: SkipReason): void {
    this.#steps += 1;
    this.#skipped.set(index, reason);
  }

  record(index: number, verdicts: readonly StepVerdict[]): void {
    this.#steps += 1;
    for (const { key, verdict, shift } of verdicts) {
      const state = this.#states.find((s) => s.target.key === key);
      if (state === undefined || index <= state.lo || index >= state.hi) continue;
      if (shift !== undefined) state.shifts.set(index, shift);
      if (verdict === 'good') state.lo = index;
      else if (verdict === 'bad') state.hi = index;
      else if (verdict === 'partial') state.parts = { index, shift: shift ?? 0 };
      else if (verdict === 'skipped') state.unusable.set(index, 'run');
      else {
        state.unusable.set(index, 'unclear');
        state.unclear += 1;
      }
    }
  }

  answers(): BisectAnswer[] {
    return this.#states.map((state) => this.#answer(state));
  }

  /** The commits the cause may be in, oldest first. */
  #suspects(state: TargetState): number[] {
    const found: number[] = [];
    for (let i = state.lo + 1; i <= state.hi; i++) {
      if (this.#commits[i - 1]?.kind !== 'ignored') found.push(i);
    }
    return found;
  }

  /** The suspects that can be measured to split the others: never the last, known to be bad. */
  #points(state: TargetState): number[] {
    if (state.parts !== undefined || state.unclear >= MAX_UNCLEAR) return [];
    return this.#suspects(state)
      .slice(0, -1)
      .filter((i) => !this.#skipped.has(i) && !state.unusable.has(i));
  }

  /** The point that leaves the fewest suspects in the worse case; the older one of two. */
  #best(state: TargetState): number | undefined {
    const suspects = this.#suspects(state);
    let best: number | undefined;
    let least = Infinity;
    for (const point of this.#points(state)) {
      const before = suspects.indexOf(point) + 1;
      const worst = Math.max(before, suspects.length - before);
      if (worst < least) [best, least] = [point, worst];
    }
    return best;
  }

  #answer(state: TargetState): BisectAnswer {
    const { target } = state;
    const base = {
      key: target.key,
      id: target.id,
      name: target.name,
      ...(target.timing === undefined ? {} : { timing: target.timing }),
    };
    const sha = (index: number): string => this.#commits[index - 1]?.sha ?? '';
    if (state.parts !== undefined) {
      const { index, shift } = state.parts;
      return { ...base, parts: { index, sha: sha(index), shift } };
    }
    const suspects = this.#suspects(state);
    const last = suspects.at(-1);
    const noisy = suspects.length > 1 && state.unclear >= MAX_UNCLEAR;
    if (last === undefined || noisy || this.#points(state).length > 0) {
      const why = noisy ? 'noise' : 'stopped';
      return { ...base, range: { from: state.lo, to: last ?? state.hi, why } };
    }
    const commit = this.#commits[last - 1];
    const others = suspects.slice(0, -1).map((index) => ({
      index,
      sha: sha(index),
      why: this.#skipped.get(index) ?? state.unusable.get(index) ?? 'run',
    }));
    return {
      ...base,
      found: {
        index: last,
        sha: sha(last),
        subject: commit?.subject ?? '',
        ...(commit?.kind === 'merge' ? { merge: true as const } : {}),
      },
      ...(others.length === 0 ? {} : { others }),
      ...this.#otherParts(state),
    };
  }

  /** What was slower before the named commit, and after it, when it's a real share (F7g). */
  #otherParts(state: TargetState): { readonly before?: number; readonly after?: number } {
    const total = state.target.timing?.shift;
    if (total === undefined || !(total > 0)) return {};
    const before = state.shifts.get(state.lo) ?? 0;
    const after = total - (state.shifts.get(state.hi) ?? total);
    return {
      ...(before / total >= OTHER_PART_SHARE ? { before } : {}),
      ...(after / total >= OTHER_PART_SHARE ? { after } : {}),
    };
  }
}

/**
 * Which side of half the slowdown a commit is on (F7e). `differences` are its paired
 * differences from the merge base (PR − base, log for times); `total` is the whole PR's shift.
 * The test is exact with tied values too, which 8 pairs of rounded times usually have.
 * Before the last checkpoint an open question is undefined; at the last one it's `partial`
 * when the commit has clearly some of the slowdown but not all of it, else `unclear`.
 */
export function judgeShift(
  differences: readonly number[],
  total: number,
  last: boolean,
): 'good' | 'bad' | 'partial' | 'unclear' | undefined {
  const against = (value: number) => exactSignedRank(differences.map((d) => d - value));
  const half = against(total / 2);
  if (half.pGreater < BISECT_ALPHA) return 'bad';
  if (half.pLess < BISECT_ALPHA) return 'good';
  if (!last) return undefined;
  const some = against(0).pGreater < BISECT_ALPHA;
  const notAll = against(total).pLess < BISECT_ALPHA;
  return some && notAll ? 'partial' : 'unclear';
}
