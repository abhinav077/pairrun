// The user's trails: needs the login from login.setup.ts.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open my trails', async () => {
    await page.goto('/my/trails');
    await expect(page.getByRole('heading', { name: 'My trails' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
});
