// A shopper buys one thing as a guest: product, cart, checkout, confirmation.
// Plain Playwright test: runs with `npx playwright test` and as a pairrun flow.
import { expect, test } from '@playwright/test';

// A guest: starts logged out, though the other flows start logged in (perf/login.setup.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test('checkout', async ({ page }) => {
  await test.step('open product', async () => {
    await page.goto('/products/enamel-coffee-pot');
    await expect(page.getByRole('heading', { level: 1, name: 'Enamel Coffee Pot' })).toBeVisible();
  });

  await test.step('add to cart', async () => {
    // The button is disabled until the page is interactive; click waits for that.
    await page.getByRole('button', { name: 'Add to cart' }).click();
    await expect(page.getByRole('link', { name: 'Cart, 1 item' })).toBeVisible();
  });

  await test.step('open cart', async () => {
    await page.getByRole('link', { name: 'Cart, 1 item' }).click();
    await expect(page.getByRole('heading', { name: 'Your cart' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Enamel Coffee Pot' })).toBeVisible();
  });

  await test.step('open checkout', async () => {
    await page.getByRole('link', { name: 'Checkout' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Checkout' })).toBeVisible();
  });

  await test.step('place order', async () => {
    // exact: a plain 'Name' would also match the "Remove Enamel Coffee Pot" button.
    await page.getByLabel('Name', { exact: true }).fill('Sam Rivera');
    await page.getByLabel('Email', { exact: true }).fill('sam@example.com');
    await page.getByLabel('Address', { exact: true }).fill('2 Sample Road, Springfield');
    await page.getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('heading', { name: 'Thank you, Sam Rivera!' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Cart, 0 items' })).toBeVisible();
  });
});
