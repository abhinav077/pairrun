// Runs the flows in perf/ as ordinary Playwright tests: `npm run test:flows`.
// Uses the app at BASE_URL if set; otherwise starts the built app (`npm start`)
// on port 3100. Build and seed first.

import { existsSync } from 'node:fs';

import { chromium, defineConfig } from '@playwright/test';

const port = 3100;
const baseURL = process.env.BASE_URL ?? `http://localhost:${port}`;

export default defineConfig({
  testDir: './perf',
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    // Playwright's own Chromium if it's installed, otherwise the machine's Google Chrome.
    channel: existsSync(chromium.executablePath()) ? undefined : 'chrome',
    trace: 'retain-on-failure',
  },
  webServer:
    process.env.BASE_URL === undefined
      ? {
          command: `npm start -- --port ${port}`,
          url: `${baseURL}/healthz`,
          reuseExistingServer: true,
          timeout: 60_000,
        }
      : undefined,
});
