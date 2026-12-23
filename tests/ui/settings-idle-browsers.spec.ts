/**
 * Settings > Performance > Idle browsers (task #1518).
 *
 * One header switch, on by default, saved to global config. What a user loses
 * if this goes: a switch that does not show the setting in force, or one that
 * never reaches the saved config, so pages keep closing after it was turned
 * off. What the sweep closes is pinned in tests/unit/idle-browser-sweep.test.ts.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

async function savedCloseIdleBrowsers(page: Page): Promise<unknown> {
  const globalConfig = await page.evaluate(() => window.electronAPI.config.getGlobal());
  return (globalConfig as { closeIdleBrowsers?: boolean }).closeIdleBrowsers;
}

test('Settings > Performance > Idle browsers is on by default, and the switch saves both ways', async () => {
  const { browser, page } = await launchPage();
  try {
    await createProject(page, `settings-idle-browsers-${Date.now()}`);
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });
    await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Performance', exact: true }).click();

    const card = page.getByTestId('settings-card-idle-browsers');
    await expect(card.getByRole('heading', { name: 'Idle browsers', exact: true })).toBeVisible();
    await expect(card).toContainText('Closes unused browsers after 30 minutes.');

    const idleBrowsersSwitch = page.getByTestId('setting-row-closeIdleBrowsers');
    await expect(idleBrowsersSwitch).toHaveAttribute('aria-checked', 'true');

    await idleBrowsersSwitch.click();
    await expect(idleBrowsersSwitch).toHaveAttribute('aria-checked', 'false');
    await expect.poll(() => savedCloseIdleBrowsers(page), { timeout: 3000 }).toBe(false);

    await idleBrowsersSwitch.click();
    await expect.poll(() => savedCloseIdleBrowsers(page), { timeout: 3000 }).toBe(true);
  } finally {
    await browser.close();
  }
});
