// A flow is a plain Playwright test file. This one also runs with `npx playwright test`.
import { expect, test } from '@playwright/test';

test('home page', async ({ page }) => {
  await test.step('open home', async () => {
    await page.goto('/');
    await expect(page.locator('#hero')).toBeVisible();
  });
});
