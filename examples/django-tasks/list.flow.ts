// The list of projects, then one project.
import { expect, test } from '@playwright/test';

test('list', async ({ page }) => {
  await test.step('open projects', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(30);
  });
  await test.step('open a project', async () => {
    await page.getByRole('link', { name: 'Project 7', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Project 7' })).toBeVisible();
  });
});
