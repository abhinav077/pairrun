// Adds a recipe, so it writes to the database. The list has the seed's five first: with a row left
// over from an earlier run, the flow would fail. (CI runs it on MySQL.)
import { expect, test } from '@playwright/test';

test('add', async ({ page }) => {
  await test.step('open my recipes', async () => {
    await page.goto('/my/recipes');
    await expect(page.getByRole('listitem')).toHaveCount(5);
  });
  await test.step('add a recipe', async () => {
    await page.getByLabel('Name').fill('Pancakes');
    await page.getByRole('button', { name: 'Add recipe' }).click();
    await expect(page.getByRole('listitem')).toHaveCount(6);
  });
});
