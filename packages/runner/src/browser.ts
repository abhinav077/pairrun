/**
 * Launch Chrome for a comparison: Playwright's own Chromium if it's installed,
 * otherwise the machine's Google Chrome. One browser serves the whole
 * comparison; every run gets a fresh context (spec C5).
 */

import { chromium, type Browser } from '@playwright/test';

export interface LaunchedBrowser {
  readonly browser: Browser;
  /** "chromium 159.0…" or "chrome 158.0…", recorded with the results. */
  readonly description: string;
}

export async function launchBrowser(): Promise<LaunchedBrowser> {
  try {
    const browser = await chromium.launch();
    return { browser, description: `chromium ${browser.version()}` };
  } catch (bundledError) {
    if (!String(bundledError).includes("Executable doesn't exist")) throw bundledError;
    try {
      const browser = await chromium.launch({ channel: 'chrome' });
      return { browser, description: `chrome ${browser.version()}` };
    } catch {
      throw new Error(
        "No browser found. Install Playwright's Chromium with `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}
