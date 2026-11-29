/**
 * Settings > Performance > Stay awake (task #1241).
 *
 * One header switch, on by default, saved to global config. What a user loses
 * if this goes: a switch that does not show the setting in force, or one that
 * never reaches the saved config, so the computer keeps holding awake after it
 * was turned off. What the hold itself does is pinned in
 * tests/unit/stay-awake-holder.test.ts.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

async function savedStayAwake(page: Page): Promise<unknown> {
  const globalConfig = await page.evaluate(() => window.electronAPI.config.getGlobal());
  return (globalConfig as { stayAwake?: boolean }).stayAwake;
}

test.describe('Settings > Performance > Stay awake', () => {
  test('shows the card on by default, and the switch saves both ways', async () => {
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `settings-stay-awake-${Date.now()}`);
      await page.locator('[data-testid="settings-button"]').click();
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });
      await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Performance', exact: true }).click();

      const card = page.getByTestId('settings-card-stay-awake');
      await expect(card).toBeVisible();
      await expect(card.getByRole('heading', { name: 'Stay awake', exact: true })).toBeVisible();
      await expect(card).toContainText('Keeps your computer awake while any agent is running.');

      const stayAwakeSwitch = page.getByTestId('setting-row-stayAwake');
      await expect(stayAwakeSwitch).toHaveAttribute('aria-checked', 'true');

      await stayAwakeSwitch.click();
      await expect(stayAwakeSwitch).toHaveAttribute('aria-checked', 'false');
      await expect.poll(() => savedStayAwake(page), { timeout: 3000 }).toBe(false);

      await stayAwakeSwitch.click();
      await expect.poll(() => savedStayAwake(page), { timeout: 3000 }).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('searching for "sleep" finds the setting, which is how the closed-lid caveat is reached', async () => {
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `settings-stay-awake-search-${Date.now()}`);
      await page.locator('[data-testid="settings-button"]').click();
      await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });

      await page.getByTestId('settings-search').fill('sleep');
      await expect(page.getByTestId('setting-row-stayAwake')).toBeVisible();
    } finally {
      await browser.close();
    }
  });
});
