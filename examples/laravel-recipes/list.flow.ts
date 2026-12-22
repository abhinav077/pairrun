// The list of recipes, then one recipe.
import { expect, test } from '@playwright/test';

test('list', async ({ page }) => {
  await test.step('open recipes', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Recipes' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(30);
  });
  await test.step('open a recipe', async () => {
    await page.getByRole('link', { name: 'Recipe 7', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Recipe 7' })).toBeVisible();
  });
});
