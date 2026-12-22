// The list of trails, then one trail.
import { expect, test } from '@playwright/test';

test('list', async ({ page }) => {
  await test.step('open trails', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Trails' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(30);
  });
  await test.step('open a trail', async () => {
    await page.getByRole('link', { name: 'Trail 7', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Trail 7' })).toBeVisible();
  });
});
