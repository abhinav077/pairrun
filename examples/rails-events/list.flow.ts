// The list of events, then one event.
import { expect, test } from '@playwright/test';

test('list', async ({ page }) => {
  await test.step('open events', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Events' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(30);
  });
  await test.step('open an event', async () => {
    await page.getByRole('link', { name: 'Event 7', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Event 7' })).toBeVisible();
  });
});
