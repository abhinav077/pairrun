// The user's recipes: needs the login from login.setup.ts.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open my recipes', async () => {
    await page.goto('/my/recipes');
    await expect(page.getByRole('heading', { name: 'My recipes' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
});
