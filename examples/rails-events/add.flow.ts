// Adds an event, so it writes to the database. The list has the seed's five first: with a row left
// over from an earlier run, the flow would fail. (CI runs it on SQLite.)
import { expect, test } from '@playwright/test';

test('add', async ({ page }) => {
  await test.step('open my events', async () => {
    await page.goto('/my/events');
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
  await test.step('add an event', async () => {
    await page.getByLabel('Name').fill('Summer party');
    await page.getByRole('button', { name: 'Add event' }).click();
    await expect(page.getByRole('listitem')).toHaveCount(6);
  });
});
