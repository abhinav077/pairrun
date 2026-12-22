// The user's tasks: needs the login from login.setup.ts.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open my tasks', async () => {
    await page.goto('/mine');
    await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
});
