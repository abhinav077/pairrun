// Logs in once with the demo account and saves the login (its cookie), so the
// flows start logged in. Flows that need a logged-out browser opt out with
// test.use (login.spec.ts, checkout.spec.ts).
//
// - Playwright: the "setup" project in playwright.config.ts runs this first,
//   and the flows load the file it writes.
// - pairrun: pairrun.yml's `auth.setup` names this file. pairrun runs it once
//   per side, before it saves the seeded database, and keeps the login in
//   memory (spec B3). The file written here lands in pairrun's own checkout,
//   which is deleted afterwards.
import path from 'node:path';

import { expect, test as setup } from '@playwright/test';

setup('log in', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill('demo@example.com');
  await page.getByLabel('Password', { exact: true }).fill('pairrun-demo-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back, Demo Shopper' })).toBeVisible();
  await page
    .context()
    .storageState({ path: path.join(import.meta.dirname, '../playwright/.auth/user.json') });
});
