// One note, from the list.
import { expect, test } from '@playwright/test';

test('note', async ({ page }) => {
  await test.step('open note', async () => {
    await page.goto('/notes/3');
    await expect(page.getByRole('heading', { name: 'Note 3' })).toBeVisible();
  });
});
