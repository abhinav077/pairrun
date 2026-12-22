// The reader's loans: needs the login from login.setup.ts.
import { expect, test } from '@playwright/test';

test('account', async ({ page }) => {
  await test.step('open loans', async () => {
    await page.goto('/loans');
    await expect(page.getByRole('heading', { name: "Demo Reader's loans" })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
});
