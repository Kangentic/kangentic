/**
 * Settings > Artifacts > Design guide (#1510): the card's count, the diff with Undo, the whole guide as
 * one text, Reset, and the toast an agent's change raises.
 *
 * How changes layer and how a text becomes changes are unit rules (design-guide-changes). This pins the
 * wiring: what each control writes, and that nothing is written before Save.
 *
 * What a user loses if this goes: an Undo that never saves, a Save that drops the rules it did not
 * touch, or a rule an agent added with no way to see it.
 */
import { test, expect, chromium, type Page } from '@playwright/test';
import path from 'node:path';
import type { DesignGuideChange } from '../../src/shared/types';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const REWORDED = 'The owner picks from the picture alone.';
const LEARNED = 'Put the recommended option first, right after Current.';

const seedScript = `
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.config.artifacts = { designGuideChanges: [
      { id: 'purpose', at: null, text: ${JSON.stringify(REWORDED)}, after: null },
      { id: 'added-1', at: new Date(Date.now() - 3600000).toISOString(), text: ${JSON.stringify(LEARNED)}, after: 'purpose' },
    ] };
    state.projects.push({ id: 'design-guide-proj', name: 'kangentic', path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: ts, created_at: ts });
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + index, position: index, created_at: ts }));
    });
    return { currentProjectId: 'design-guide-proj' };
  });
`;

const storedChanges = (page: Page): Promise<DesignGuideChange[]> => page.evaluate(
  async () => (await window.electronAPI.config.getGlobal()).artifacts?.designGuideChanges ?? [],
);
const storedTexts = async (page: Page): Promise<(string | null)[]> => (await storedChanges(page)).map((change) => change.text);

test('the design guide: count, diff, Undo, hand edit, Reset, and the toast for an agent\'s change', async () => {
  test.setTimeout(60_000);
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(seedScript);
    await gotoVite(page, VITE_URL);
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
    const card = page.getByTestId('settings-card-design-guide');
    await expect(async () => {
      if (!(await page.getByTestId('settings-panel').isVisible())) await page.getByTestId('settings-button').click();
      await page.getByTestId('settings-tab-artifacts').click({ timeout: 2000 });
      await expect(card).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 12_000 });

    const summary = page.getByTestId('design-guide-summary');
    const dialog = page.getByTestId('design-guide-dialog');
    const rows = page.getByTestId('design-guide-change');
    const field = page.getByTestId('design-guide-dialog-field');
    const save = page.getByTestId('design-guide-dialog-save');

    await test.step('the card counts the changes and dates the newest', async () => {
      await expect(summary).toHaveText(/^2 changes\s*1 hour ago$/);
    });

    await test.step('the dialog opens on the diff, in guide order', async () => {
      await page.getByTestId('design-guide-expand').click();
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('- The owner reviews every save');
      await expect(rows.nth(0)).toContainText(`+ ${REWORDED}`);
      await expect(rows.nth(1)).toContainText(`+ ${LEARNED}`);
      await expect(rows.nth(1)).toContainText('1 hour ago');
    });

    await test.step('Undo waits for Save, and takes back only its own change', async () => {
      await rows.nth(0).getByTestId('design-guide-undo').click();
      await expect(rows).toHaveCount(1);
      expect(await storedTexts(page)).toEqual([REWORDED, LEARNED]);
      await save.click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => storedTexts(page)).toEqual([LEARNED]);
      await expect(summary).toContainText('1 change');
    });

    await test.step('an edit of the full text is one more change, listed before it is saved', async () => {
      await page.getByTestId('design-guide-expand').click();
      await page.getByTestId('design-guide-view-text').click();
      await expect(field).toHaveValue(/^The owner reviews every save/);
      await field.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type('\n\nNever draw a phone frame.');
      await page.getByTestId('design-guide-view-changes').click();
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText('+ Never draw a phone frame.');
      await save.click();
      await expect.poll(() => storedTexts(page)).toEqual([LEARNED, 'Never draw a phone frame.']);
      expect((await storedChanges(page))[1].at).not.toBeNull();
    });

    await test.step('Reset asks first, then leaves the full text alone in the dialog', async () => {
      await page.getByTestId('design-guide-reset').click();
      const confirm = page.getByTestId('design-guide-reset-confirm');
      await expect(confirm).toContainText('This removes your 2 changes to it.');
      expect(await storedTexts(page)).toHaveLength(2);
      await page.getByTestId('design-guide-reset-confirm-confirm').click();
      await expect.poll(() => storedTexts(page)).toEqual([]);
      await expect(summary).toHaveText('No changes');
      await expect(page.getByTestId('design-guide-reset')).toHaveCount(0);

      await page.getByTestId('design-guide-expand').click();
      await expect(field).toBeVisible();
      await expect(page.getByTestId('design-guide-view')).toHaveCount(0);
      await page.getByTestId('design-guide-dialog-cancel').click();
      await expect(dialog).toBeHidden();
    });

    await test.step('an agent\'s change raises a toast with no button, and a click on it opens the card', async () => {
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('settings-panel')).toBeHidden();
      await page.evaluate((text) => {
        const mock = window as unknown as { __mockDesignGuideChanged: (changes: unknown[], summary: string) => void };
        mock.__mockDesignGuideChanged([{ id: 'added-1', at: new Date().toISOString(), text, after: 'board-size' }], 'Recommended option goes first');
      }, LEARNED);
      const toast = page.getByTestId('toast');
      await expect(toast.getByTestId('toast-title')).toHaveText('Design guide updated');
      await expect(toast.getByTestId('toast-body')).toContainText('Recommended option goes first');
      // Read once, right now: a retrying toHaveCount(0) would pass after the toast auto-dismisses.
      expect(await toast.getByTestId('toast-action').count()).toBe(0);
      await toast.getByTestId('toast-body').click();
      await expect(summary).toHaveText(/^1 change\s*Just now$/);
    });
  } finally {
    await browser.close();
  }
});
