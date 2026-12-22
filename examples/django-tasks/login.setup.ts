// Logs in once per side with the demo user; every flow then starts logged in (pairrun.yml's
// auth.setup).
import { expect, test as setup } from '@playwright/test';

setup('log in', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Username').fill('demo');
  await page.getByLabel('Password').fill('tasks-demo-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
});
