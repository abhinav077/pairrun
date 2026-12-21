// The list, one note, and back to the list through the app's links: the memory check's
// flow (spec D4.1, §13 D4.3). Every page is a whole page load, so the check reads the
// server's heap only.
import { expect, test } from '@playwright/test';

test('browse', async ({ page }) => {
  await test.step('open notes', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  });
  await test.step('open a note', async () => {
    await page.getByRole('link', { name: 'Note 3', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Note 3' })).toBeVisible();
  });
  await test.step('back to the list', async () => {
    await page.getByRole('link', { name: 'All notes' }).click();
    await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
  });
});
