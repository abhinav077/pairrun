// Logs in once per side with the demo reader; every flow then starts logged in (pairrun.yml's
// auth.setup).
import { expect, test as setup } from '@playwright/test';

setup('log in', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill('demo@example.com');
  await page.getByLabel('Password').fill('library-demo-password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('heading', { name: "Demo Reader's loans" })).toBeVisible();
});
