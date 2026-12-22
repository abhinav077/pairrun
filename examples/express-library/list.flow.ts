// The list of books, then one book.
import { expect, test } from '@playwright/test';

test('list', async ({ page }) => {
  await test.step('open books', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Books' })).toBeVisible();
    await expect(page.getByRole('listitem')).toHaveCount(30);
  });
  await test.step('open a book', async () => {
    await page.getByRole('link', { name: 'Book 119', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Book 119' })).toBeVisible();
  });
});
