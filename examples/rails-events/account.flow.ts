// The user's events: needs the login from login.setup.ts.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open my events', async () => {
    await page.goto('/my/events');
    await expect(page.getByRole('heading', { name: 'My events' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
});
