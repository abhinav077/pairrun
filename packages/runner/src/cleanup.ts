/**
 * Undoing what a comparison set up: apps stopped, containers and their volumes
 * removed, worktrees deleted, the lock released. Each step is added as soon as
 * the thing it undoes exists, and they run newest first, also when the
 * comparison fails or is stopped with Ctrl-C.
 */

export class Cleanup {
  readonly #steps: { readonly label: string; readonly run: () => Promise<unknown> }[] = [];
  #running: Promise<void> | undefined;

  constructor(private readonly log: (line: string) => void = () => undefined) {}

  /** Adds a step. `label` names it in the warning printed if it fails. */
  add(label: string, run: () => Promise<unknown>): void {
    this.#steps.push({ label, run });
  }

  /**
   * Runs every step, newest first, once. A step that fails is reported and the
   * others still run. Calling it again while it runs waits for the same run;
   * afterwards it only runs steps added since.
   */
  async runAll(): Promise<void> {
    if (this.#running !== undefined) {
      await this.#running;
    }
    this.#running = this.#drain();
    try {
      await this.#running;
    } finally {
      this.#running = undefined;
    }
  }

  async #drain(): Promise<void> {
    for (let step = this.#steps.pop(); step !== undefined; step = this.#steps.pop()) {
      try {
        await step.run();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`pairrun: couldn't ${step.label}: ${reason}`);
      }
    }
  }
}
