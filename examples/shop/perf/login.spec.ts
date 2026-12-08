// A returning customer logs in and looks at a past order.
// Plain Playwright test: runs with `npx playwright test` and as a pairrun flow.
// The demo account comes from the seed data (scripts/seed.ts).
import { expect, test } from '@playwright/test';

// Starts logged out, though the other flows start logged in (perf/login.setup.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test('login', async ({ page }) => {
  await test.step('open login', async () => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { level: 1, name: 'Log in' })).toBeVisible();
  });

  await test.step('log in', async () => {
    await page.getByLabel('Email', { exact: true }).fill('demo@example.com');
    await page.getByLabel('Password', { exact: true }).fill('pairrun-demo-password');
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page.getByRole('heading', { name: 'Welcome back, Demo Shopper' })).toBeVisible();
  });

  await test.step('open order', async () => {
    await page.getByRole('link', { name: 'Order #1', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Order #1', exact: true })).toBeVisible();
  });
});
