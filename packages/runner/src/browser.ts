/**
 * Launch Chrome for a comparison: Playwright's own Chromium if it's installed,
 * otherwise the machine's Google Chrome. One browser serves the whole
 * comparison; every run gets a fresh context (spec C5).
 */

import { chromium, selectors, type Browser } from '@playwright/test';

export interface LaunchedBrowser {
  readonly browser: Browser;
  /** "chromium 159.0…" or "chrome 158.0…", recorded with the results. */
  readonly description: string;
}

export interface LaunchOptions {
  /**
   * Let Playwright close the browser and exit on Ctrl-C (its default). Off when
   * pairrun handles Ctrl-C itself, so its own cleanup (containers, worktrees)
   * runs before it exits.
   */
  readonly handleSignals?: boolean;
  /** Extra Chrome flags (the noise study's `block: dns`). */
  readonly args?: readonly string[];
  /**
   * The attribute `getByTestId` matches (pairrun.yml's `test_id_attribute`, B1b). Default
   * Playwright's own, `data-testid`. It's a setting of the whole process, so it's set every time.
   */
  readonly testIdAttribute?: string;
}

/** Playwright's default for `getByTestId`. */
export const DEFAULT_TEST_ID_ATTRIBUTE = 'data-testid';

/** The attribute set at launch, which a flow's own `test.use({ testIdAttribute })` replaces for its runs. */
let launchTestIdAttribute = DEFAULT_TEST_ID_ATTRIBUTE;

/**
 * Sets a flow's `testIdAttribute` (B1d) for one run, and returns how to put back the one set
 * at launch. Runs are one at a time, so the process-wide setting is safe to switch.
 */
export function useTestIdAttribute(name: string | undefined): () => void {
  if (name === undefined || name === launchTestIdAttribute) return () => undefined;
  selectors.setTestIdAttribute(name);
  return () => {
    selectors.setTestIdAttribute(launchTestIdAttribute);
  };
}

export async function launchBrowser(options: LaunchOptions = {}): Promise<LaunchedBrowser> {
  launchTestIdAttribute = options.testIdAttribute ?? DEFAULT_TEST_ID_ATTRIBUTE;
  selectors.setTestIdAttribute(launchTestIdAttribute);
  const signals = options.handleSignals ?? true;
  const launch = {
    handleSIGINT: signals,
    handleSIGTERM: signals,
    handleSIGHUP: signals,
    ...(options.args === undefined ? {} : { args: [...options.args] }),
  };
  try {
    const browser = await chromium.launch(launch);
    return { browser, description: `chromium ${browser.version()}` };
  } catch (bundledError) {
    if (!String(bundledError).includes("Executable doesn't exist")) throw bundledError;
    try {
      const browser = await chromium.launch({ ...launch, channel: 'chrome' });
      return { browser, description: `chrome ${browser.version()}` };
    } catch {
      throw new Error(
        "No browser found. Install Playwright's Chromium with `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}
