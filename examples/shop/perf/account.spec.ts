// A logged-in customer opens their account and a past order. It starts logged
// in: perf/login.setup.ts logged in first.
// Plain Playwright test: runs with `npx playwright test` and as a pairrun flow.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open account', async () => {
    await page.goto('/account');
    await expect(page.getByRole('heading', { name: 'Welcome back, Demo Shopper' })).toBeVisible();
  });

  await test.step('open order', async () => {
    await page.getByRole('link', { name: 'Order #2', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Order #2', exact: true })).toBeVisible();
  });
});
