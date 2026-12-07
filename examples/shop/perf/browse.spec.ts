// A shopper looks around: the home page, a category, a product.
// Plain Playwright test: runs with `npx playwright test` and as a pairrun flow.
import { expect, test } from '@playwright/test';

test('browse', async ({ page }) => {
  await test.step('open shop', async () => {
    // goto waits for the load event, so the hero image (the page's LCP) has loaded.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Good things for every day' })).toBeVisible();
    // The promotion arrives after the page shows; wait for it so the step includes it.
    await expect(page.getByRole('heading', { name: 'Winter sale' })).toBeVisible();
  });

  await test.step('open category', async () => {
    await page
      .getByRole('navigation', { name: 'Categories' })
      .getByRole('link', { name: 'Outdoors' })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Outdoors' })).toBeVisible();
  });

  await test.step('open product', async () => {
    await page.getByRole('link', { name: 'Wool Camp Blanket' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Wool Camp Blanket' })).toBeVisible();
  });
});
