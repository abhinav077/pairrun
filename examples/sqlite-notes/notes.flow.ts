// The list of notes: one query for the notes, one for their tags, one call for their ratings.
import { expect, test } from '@playwright/test';

test('notes', async ({ page }) => {
  await test.step('open notes', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(20);
  });
});
