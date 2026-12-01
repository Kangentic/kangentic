/**
 * The Updates page (task #1264): the one place an update is found and installed,
 * replacing the release-notes and What's New dialogs. What only a browser proves
 * is here: the new-update toast leads to the page, the sections and their Show N
 * more, earlier releases folded until opened, the header's one action per state
 * (Restart to update, Cancel, the blocked message and its command, Check for
 * updates), the Automatic updates switch, and the "Updated to" toast after a
 * restart. The store and decision logic have unit tests (updater-store,
 * should-show-updated-toast, release-notes-sections).
 *
 * The mock runs version 0.1.0 (mock-electron-api.js), so 0.2.0 is the update.
 */
import { test, expect, chromium, type Page } from '@playwright/test';
import path from 'node:path';
import { gotoVite, launchPage, waitForViteReady } from './helpers';
import type { ReleaseHistoryResult, UpdateStatus } from '../../src/shared/types';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const FIXES = Array.from({ length: 8 }, (_, index) => `- Fix number ${index + 1}.`).join('\n');
const PULL_REQUEST_URL = 'https://github.com/Kangentic/kangentic/pull/965';
const PENDING_NOTES = `## Breaking changes\n- A source is removed.\n## Features\n- A new page. ([#965](${PULL_REQUEST_URL}))\n## Fixes\n${FIXES}\n## Other\n- Docs caught up.`;

const READY: UpdateStatus = {
  phase: 'ready',
  version: '0.2.0',
  releaseNotes: PENDING_NOTES,
  releaseDate: '2026-11-30T12:00:00Z',
  passwordRequired: false,
  supported: true,
};

const HISTORY: ReleaseHistoryResult = {
  ok: true,
  releases: [
    { version: '0.2.0', publishedAt: '2026-11-30T12:00:00Z', body: PENDING_NOTES },
    { version: '0.1.1', publishedAt: '2026-11-27T12:00:00Z', body: "## What's New\n- Older feature.\n## Bug Fixes\n- Older fix." },
    { version: '0.1.0', publishedAt: '2026-11-25T12:00:00Z', body: '## Features\n- Running version feature.' },
    { version: '0.0.9', publishedAt: '2026-11-22T12:00:00Z', body: '## Fixes\n- Ancient fix.' },
  ],
};

async function fireStatus(page: Page, status: UpdateStatus): Promise<void> {
  await page.evaluate((next) => {
    const hook = window.__mockFireUpdateStatus;
    if (!hook) throw new Error('window.__mockFireUpdateStatus is not installed by the mock');
    hook(next);
  }, status);
}

const mockCalls = (page: Page, name: '__mockInstallUpdateCalls' | '__mockCancelInstallCalls' | '__mockCheckForUpdateCalls') =>
  page.evaluate((key) => (window[key] ?? []).length, name);

/** A saved "already told" version, which keeps a toast from coming back on the next launch. */
const savedMarker = (page: Page, key: 'lastSeenReleaseNotesVersion' | 'lastWhatsNewShownVersion') =>
  page.evaluate(async (configKey) => (await window.electronAPI.config.get())[configKey], key);

test('a ready update leads from its toast to the Updates page, which shows each state and acts on it', async () => {
  test.setTimeout(60000);
  const { browser, page } = await launchPage({
    beforeLoad: async (target) => {
      await target.addInitScript(({ status, history }) => {
        window.__mockUpdateStatus = status;
        window.__mockReleaseHistory = history;
      }, { status: READY, history: HISTORY });
    },
  });
  try {
    const updatesPage = page.getByTestId('updates-page');

    await test.step('the new-update toast says so once, and See update opens the page and takes the toast down', async () => {
      const toast = page.getByTestId('toast').filter({ hasText: 'A new update to Kangentic is available' });
      await expect(toast).toBeVisible();
      await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.0 is ready to install.');
      await expect.poll(() => savedMarker(page, 'lastSeenReleaseNotesVersion')).toBe('0.2.0');
      await toast.getByTestId('toast-action').click();
      await expect(updatesPage).toBeVisible();
      // toast-count-ok: this toast is persistent, so the count reaches 0 only when it was dismissed.
      await expect(toast).toHaveCount(0);
    });

    await test.step('the header shows the status, the version, its date and one action', async () => {
      await expect(page.getByTestId('updates-status-pill')).toHaveAttribute('data-phase', 'ready');
      await expect(page.getByTestId('updates-version')).toHaveText('Kangentic 0.2.0');
      await expect(page.getByTestId('updates-meta')).toHaveText(/^Released /);
      await expect(page.getByTestId('updates-restart')).toBeVisible();
      await expect(page.getByTestId('updates-check')).toHaveCount(0);
    });

    await test.step('every section shows in the changelog order, and a long one opens in place', async () => {
      const hero = page.getByTestId('updates-hero');
      const sections = hero.getByTestId('release-section');
      await expect(sections).toHaveCount(4);
      expect(await sections.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-section'))))
        .toEqual(['breaking', 'features', 'fixes', 'other']);
      const fixes = hero.locator('[data-section="fixes"]');
      await expect(fixes.getByTestId('release-section-count')).toHaveText('8');
      await expect(fixes.locator('li')).toHaveCount(5);
      await fixes.getByTestId('release-section-show-more').click();
      await expect(fixes.locator('li')).toHaveCount(8);
      await expect(fixes.getByTestId('release-section-show-more')).toHaveCount(0);
    });

    await test.step('a link in the notes and Full notes on GitHub open outside the app', async () => {
      const hero = page.getByTestId('updates-hero');
      // Whether the click's default (navigating the app window away) was stopped.
      // A window listener runs after React's own, so it reads the final answer.
      await page.evaluate(() => {
        window.addEventListener('click', (event) => {
          document.body.dataset.clickDefaultPrevented = String(event.defaultPrevented);
        }, { once: true });
      });
      await hero.getByRole('link', { name: '#965' }).click();
      await expect(page.locator('body')).toHaveAttribute('data-click-default-prevented', 'true');
      await expect.poll(() => page.evaluate(() => window.__openedExternalUrls ?? [])).toEqual([PULL_REQUEST_URL]);

      await hero.getByTestId('release-full-notes-link').click();
      await expect.poll(() => page.evaluate(() => window.__openedExternalUrls ?? []))
        .toEqual([PULL_REQUEST_URL, 'https://github.com/Kangentic/kangentic/releases/tag/v0.2.0']);
    });

    await test.step('earlier releases are folded rows that open to the same sections', async () => {
      const rows = page.getByTestId('earlier-release');
      await expect(rows).toHaveCount(3);
      expect(await rows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-version'))))
        .toEqual(['0.1.1', '0.1.0', '0.0.9']);
      const row = page.locator('[data-testid="earlier-release"][data-version="0.1.1"]');
      await expect(row).toHaveAttribute('data-expanded', 'false');
      await expect(row.getByTestId('earlier-release-new-chip')).toBeVisible();
      await expect(page.locator('[data-testid="earlier-release"][data-version="0.1.0"]').getByTestId('earlier-release-new-chip')).toHaveCount(0);
      await expect(row.getByTestId('release-section')).toHaveCount(0);
      await row.getByTestId('earlier-release-toggle').click();
      await expect(row).toHaveAttribute('data-expanded', 'true');
      // The old headings read as the new sections.
      expect(await row.getByTestId('release-section').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-section'))))
        .toEqual(['features', 'fixes']);
    });

    await test.step('Restart to update asks main to restart', async () => {
      await page.getByTestId('updates-restart').click();
      await expect.poll(() => mockCalls(page, '__mockInstallUpdateCalls')).toBe(1);
    });

    await test.step('while agents work the header says so and offers Cancel', async () => {
      await fireStatus(page, { ...READY, phase: 'waiting', waitingAgentCount: 2 });
      await expect(page.getByTestId('updates-meta')).toHaveText('2 agents are still working. Kangentic restarts when they finish.');
      await page.getByTestId('updates-cancel-restart').click();
      await expect.poll(() => mockCalls(page, '__mockCancelInstallCalls')).toBe(1);
    });

    await test.step('a Linux install that needs a password says so on the button', async () => {
      await fireStatus(page, { ...READY, passwordRequired: true });
      await expect(page.getByTestId('updates-restart')).toHaveAccessibleDescription('Asks for your password');
    });

    await test.step('a blocked install shows the reason and the command to run, with no Restart', async () => {
      await fireStatus(page, {
        ...READY,
        phase: 'blocked',
        blocked: {
          message: 'No graphical password prompt, such as pkexec, is installed.',
          installCommand: 'sudo apt install /home/dev/.cache/kangentic-updater/pending/kangentic_0.2.0_amd64.deb',
        },
      });
      await expect(page.getByTestId('updates-blocked-message')).toHaveText('No graphical password prompt, such as pkexec, is installed.');
      await expect(page.getByTestId('updates-install-command')).toHaveText(/^sudo apt install /);
      await expect(page.getByTestId('updates-copy-command')).toBeVisible();
      await expect(page.getByTestId('updates-restart')).toHaveCount(0);
    });

    await test.step('up to date offers Check for updates and shows the running version', async () => {
      await fireStatus(page, { phase: 'up-to-date', passwordRequired: false, supported: true });
      await expect(page.getByTestId('updates-version')).toHaveText('Kangentic 0.1.0');
      await page.getByTestId('updates-check').click();
      await expect.poll(() => mockCalls(page, '__mockCheckForUpdateCalls')).toBeGreaterThanOrEqual(1);
    });

    await test.step('the header switch is the Automatic updates setting', async () => {
      const autoSwitch = page.getByTestId('updates-auto-update-switch');
      await expect(autoSwitch).toHaveAttribute('aria-checked', 'true');
      await autoSwitch.click();
      await expect(autoSwitch).toHaveAttribute('aria-checked', 'false');
    });

    await test.step('Escape closes the page', async () => {
      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

/** Twelve releases older than 0.2.0, newest first, so the page has more rows than it lists. */
const TWELVE_OLDER_RELEASES = Array.from({ length: 12 }, (_, index) => ({
  version: `0.1.${12 - index}`,
  publishedAt: `2026-11-${String(20 - index).padStart(2, '0')}T12:00:00Z`,
  body: '## Fixes\n- An older fix.',
}));

const LONG_HISTORY: ReleaseHistoryResult = {
  ok: true,
  releases: [{ version: '0.2.0', publishedAt: '2026-11-30T12:00:00Z', body: PENDING_NOTES }, ...TWELVE_OLDER_RELEASES],
};

async function bootWith(status: UpdateStatus, history: ReleaseHistoryResult) {
  return launchPage({
    beforeLoad: async (target) => {
      await target.addInitScript((seed) => {
        window.__mockUpdateStatus = seed.status;
        window.__mockReleaseHistory = seed.history;
      }, { status, history });
    },
  });
}

test('a newer ready version updates the one "A new update" toast in place, and opening the page takes it down', async () => {
  const { browser, page } = await launchPage({});
  try {
    const toast = page.getByTestId('toast').filter({ hasText: 'A new update to Kangentic is available' });
    await fireStatus(page, { ...READY, version: '0.2.0' });
    await expect(toast).toHaveCount(1);
    await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.0 is ready to install.');

    await fireStatus(page, { ...READY, version: '0.2.1' });
    await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.1 is ready to install.');
    await expect(toast).toHaveCount(1);

    // Intentional fixed wait: a duplicate toast for the same version cannot be
    // polled for, so give a latent one a budget to show up before asserting none did.
    await fireStatus(page, { ...READY, version: '0.2.1' });
    await page.waitForTimeout(500);
    await expect(toast).toHaveCount(1);

    await page.getByTestId('update-available-button').click();
    await expect(page.getByTestId('updates-page')).toBeVisible();
    // toast-count-ok: this toast is persistent, so the count reaches 0 only when it was dismissed.
    await expect(toast).toHaveCount(0);

    // A version landing while the page is open is already on screen: it is saved
    // as told, so closing the page does not toast it.
    await fireStatus(page, { ...READY, version: '0.3.0' });
    await expect.poll(() => savedMarker(page, 'lastSeenReleaseNotesVersion')).toBe('0.3.0');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('updates-page')).toHaveCount(0);
    // Intentional fixed wait, as above: a late toast cannot be polled for.
    await page.waitForTimeout(500);
    // toast-count-ok: a late toast would be persistent, so it could not time out and pass this.
    await expect(toast).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('the page closes for every other rail page, Escape yields to Settings, and a blocked install copies and links', async () => {
  test.setTimeout(60000);
  const { browser, page } = await bootWith(READY, LONG_HISTORY);
  try {
    const updatesPage = page.getByTestId('updates-page');
    const updateItem = page.getByTestId('update-available-button');

    await test.step('opening News, Usage, Monitor and Graph each closes Updates, and Updates closes News', async () => {
      const others = [
        { railId: 'announcements-button', pageId: 'announcements-page' },
        { railId: 'usage-stats-button', pageId: 'stats-page' },
        { railId: 'agent-monitor-button', pageId: 'monitor-page' },
        { railId: 'knowledge-graph-button', pageId: 'knowledge-graph-page' },
      ];
      for (const { railId, pageId } of others) {
        await updateItem.click();
        await expect(updatesPage, `${railId}: Updates opens`).toBeVisible();
        await page.getByTestId(railId).click();
        await expect(page.getByTestId(pageId), `${railId} opens its page`).toBeVisible();
        await expect(updatesPage, `${railId} closes Updates`).toHaveCount(0);
        // The rail item toggles its page off again, so the next case starts on the board.
        await page.getByTestId(railId).click();
        await expect(page.getByTestId(pageId)).toHaveCount(0);
      }
      await page.getByTestId('announcements-button').click();
      await expect(page.getByTestId('announcements-page')).toBeVisible();
      await updateItem.click();
      await expect(updatesPage).toBeVisible();
      await expect(page.getByTestId('announcements-page')).toHaveCount(0);
    });

    await test.step('Escape leaves the page open under Settings, and closes it once Settings is closed', async () => {
      await page.getByTestId('settings-button').click();
      await expect(page.getByTestId('settings-panel').first()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('settings-panel')).toHaveCount(0);
      await expect(updatesPage).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
      await updateItem.click();
      await expect(updatesPage).toBeVisible();
    });

    await test.step('earlier releases list ten rows of the twelve older ones', async () => {
      await expect(page.getByTestId('earlier-release')).toHaveCount(10);
    });

    await test.step('the header switch and Settings > Behavior show one Automatic updates value', async () => {
      const pageSwitch = page.getByTestId('updates-auto-update-switch');
      const settingsSwitch = page.getByTestId('setting-row-autoUpdate');
      const openBehavior = async () => {
        await page.getByTestId('settings-button').click();
        await page.getByTestId('settings-tab-behavior').click();
        await expect(settingsSwitch).toBeVisible();
      };
      await expect(pageSwitch).toHaveAttribute('aria-checked', 'true');
      await pageSwitch.click();
      await expect(pageSwitch).toHaveAttribute('aria-checked', 'false');
      await openBehavior();
      await expect(settingsSwitch).toHaveAttribute('aria-checked', 'false');
      await settingsSwitch.click();
      await expect(settingsSwitch).toHaveAttribute('aria-checked', 'true');
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('settings-panel')).toHaveCount(0);
      await expect(updatesPage).toBeVisible();
      await expect(pageSwitch).toHaveAttribute('aria-checked', 'true');
    });

    await test.step('a blocked install copies its command and opens its download link', async () => {
      const installCommand = 'sudo apt install /home/dev/.cache/kangentic-updater/pending/kangentic_0.2.0_amd64.deb';
      const downloadUrl = 'https://example.invalid/releases/kangentic_0.2.0_amd64.deb';
      await page.evaluate(() => {
        const copied = window as unknown as { __copiedText?: string };
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => { copied.__copiedText = text; } },
        });
      });
      await fireStatus(page, {
        ...READY,
        phase: 'blocked',
        blocked: { message: 'No graphical password prompt is installed.', installCommand, downloadUrl },
      });
      await page.getByTestId('updates-copy-command').click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __copiedText?: string }).__copiedText)).toBe(installCommand);
      await page.getByTestId('updates-download-link').click();
      await expect.poll(() => page.evaluate(() => window.__openedExternalUrls ?? [])).toContain(downloadUrl);
    });

    await test.step('Check for updates asks as manual, and the network coming back asks as network', async () => {
      await fireStatus(page, { phase: 'up-to-date', passwordRequired: false, supported: true });
      await page.getByTestId('updates-check').click();
      await expect.poll(() => page.evaluate(() => window.__mockCheckForUpdateCalls ?? [])).toContain('manual');
      await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
      await expect.poll(() => page.evaluate(() => window.__mockCheckForUpdateCalls ?? [])).toContain('network');
    });
  } finally {
    await browser.close();
  }
});

test('a release list that fails to load says so and the page still shows its own notes', async () => {
  const { browser, page } = await bootWith(READY, { ok: false });
  try {
    await page.getByTestId('update-available-button').click();
    await expect(page.getByTestId('updates-page')).toBeVisible();
    await expect(page.getByTestId('earlier-releases-error')).toBeVisible();
    await expect(page.getByTestId('earlier-release')).toHaveCount(0);
    await expect(page.getByTestId('updates-version')).toHaveText('Kangentic 0.2.0');
    await expect(page.getByTestId('updates-hero').getByTestId('release-section')).toHaveCount(4);
  } finally {
    await browser.close();
  }
});

test('after an update the "Updated to" toast and the version pill both open the Updates page', async () => {
  // The config override has to land before the mock builds its config, so this
  // boot adds its own script ahead of the mock rather than through launchPage.
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript((history) => {
    const target = window as unknown as { __mockConfigOverrides: Record<string, unknown>; __mockReleaseHistory: unknown };
    target.__mockConfigOverrides = { lastWhatsNewShownVersion: '0.0.9' };
    target.__mockReleaseHistory = history;
  }, HISTORY);
  await page.addInitScript({ path: MOCK_SCRIPT });
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  try {
    const updatesPage = page.getByTestId('updates-page');
    const toast = page.getByTestId('toast').filter({ hasText: 'Updated to v0.1.0' });
    await expect(toast).toBeVisible();
    await expect(toast.getByTestId('toast-body')).toHaveText('See what changed since v0.0.9.');
    await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
    await toast.getByTestId('toast-title').click();
    await expect(updatesPage).toBeVisible();
    await expect(page.getByTestId('updates-version')).toHaveText('Kangentic 0.1.0');

    await page.keyboard.press('Escape');
    await expect(updatesPage).toHaveCount(0);
    await page.getByTestId('status-bar-version-pill').click();
    await expect(updatesPage).toBeVisible();
  } finally {
    await browser.close();
  }
});
