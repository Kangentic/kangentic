/**
 * The Updates page (task #1264): the one place an update is found and installed,
 * replacing the release-notes and What's New dialogs. What only a browser proves
 * is here: the new-update toast leads to the page, the sections and their Show N
 * more, earlier releases folded until opened, the header's one action per state
 * (Restart to update, Cancel, the blocked message and its command, Check for
 * updates), the Automatic updates switch, and the first launch on a new version
 * (task #1425), which opens on the page and gives the keyboard back when the user
 * leaves it. The store and decision logic have unit tests (updater-store,
 * update-notices, release-notes-sections).
 *
 * The mock runs version 0.1.0 (mock-electron-api.js), so 0.2.0 is the update.
 */
import { test, expect, chromium, type Page } from '@playwright/test';
import path from 'node:path';
import { gotoVite, launchPage, waitForViteReady, openCommandTerminal } from './helpers';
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

    await test.step('the new-update toast says so once, and a click on its card opens the page and takes the toast down', async () => {
      const toast = page.getByTestId('toast').filter({ hasText: 'A new update to Kangentic is available' });
      await expect(toast).toBeVisible();
      await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.0 is ready to install.');
      await expect.poll(() => savedMarker(page, 'lastSeenReleaseNotesVersion')).toBe('0.2.0');
      await toast.getByTestId('toast-body').click();
      await expect(updatesPage).toBeVisible();
      expect(await mockCalls(page, '__mockInstallUpdateCalls')).toBe(0);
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

test('Restart to update on the toast restarts from there, and opens the page only to show a wait', async () => {
  test.setTimeout(60000);
  const { browser, page } = await launchPage({});
  try {
    const toast = page.getByTestId('toast').filter({ hasText: 'A new update to Kangentic is available' });
    const restart = toast.getByTestId('toast-action');
    const updatesPage = page.getByTestId('updates-page');

    await test.step('with no agent working it restarts, with no page in between', async () => {
      await fireStatus(page, READY);
      await expect(restart).toHaveText('Restart to update');
      await restart.click();
      await expect.poll(() => mockCalls(page, '__mockInstallUpdateCalls')).toBe(1);
      // toast-count-ok: this toast is persistent, so the count reaches 0 only when it was dismissed.
      await expect(toast).toHaveCount(0);
      await expect(updatesPage).toHaveCount(0);
    });

    await test.step('with agents working it opens the page on the wait, and after Cancel the toast stays closed', async () => {
      await page.evaluate(() => { window.__mockInstallUpdateAnswer = 'waiting'; });
      await fireStatus(page, { ...READY, version: '0.2.1' });
      await restart.click();
      await expect(updatesPage).toBeVisible();
      await fireStatus(page, { ...READY, version: '0.2.1', phase: 'waiting', waitingAgentCount: 1 });
      await page.getByTestId('updates-cancel-restart').click();
      await fireStatus(page, { ...READY, version: '0.2.1' });
      await expect(page.getByTestId('updates-restart')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
      // Intentional fixed wait: a toast that comes back cannot be polled for.
      await page.waitForTimeout(500);
      // toast-count-ok: a late toast would be persistent, so it could not time out and pass this.
      await expect(toast).toHaveCount(0);
    });

    await test.step('a restart the app could not ask for leaves the toast up, with no page', async () => {
      await page.evaluate(() => {
        window.__mockInstallUpdateAnswer = 'restarting';
        window.__mockInstallUpdateError = 'No handler registered';
      });
      await fireStatus(page, { ...READY, version: '0.2.2' });
      // The toast has to be up first, or the missing lock proves nothing.
      await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.2 is ready to install.');
      await expect(restart.locator('svg.lucide-lock')).toHaveCount(0);
      const callsBefore = await mockCalls(page, '__mockInstallUpdateCalls');
      await restart.click();
      await expect.poll(() => mockCalls(page, '__mockInstallUpdateCalls')).toBe(callsBefore + 1);
      // Intentional fixed wait: a toast that closes or a page that opens after the
      // rejection cannot be polled for by their absence.
      await page.waitForTimeout(500);
      await expect(toast).toBeVisible();
      await expect(updatesPage).toHaveCount(0);
      await page.evaluate(() => { window.__mockInstallUpdateError = undefined; });
    });

    await test.step('an install that asks for a password says so and keeps the toast, and one that gets blocked takes it down', async () => {
      await fireStatus(page, { ...READY, version: '0.2.3', passwordRequired: true });
      await expect(toast.getByTestId('toast-body')).toHaveText('Version 0.2.3 is ready to install.');
      await expect(restart).toHaveAccessibleDescription('Asks for your password');
      await expect(restart.locator('svg.lucide-lock')).toHaveCount(1);
      // A cancelled prompt leaves the app open, and this version is never toasted again.
      const callsBefore = await mockCalls(page, '__mockInstallUpdateCalls');
      await restart.click();
      await expect.poll(() => mockCalls(page, '__mockInstallUpdateCalls')).toBe(callsBefore + 1);
      // Intentional fixed wait, as above: a toast that closes after the answer.
      await page.waitForTimeout(500);
      await expect(toast).toBeVisible();
      await expect(updatesPage).toHaveCount(0);
      await fireStatus(page, { ...READY, version: '0.2.3', phase: 'blocked', blocked: { message: 'Free up disk space to install this update.' } });
      // toast-count-ok: this toast is persistent, so the count reaches 0 only when it was dismissed.
      await expect(toast).toHaveCount(0);
      await expect(updatesPage).toHaveCount(0);
    });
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

const LANDING_PROJECT_ID = 'proj-updates-landing';
const LANDING_TASK_ID = 'task-updates-landing';
const LANDING_SESSION_ID = 'sess-updates-landing';
const LANDING_TERMINAL_ID = 'sess-updates-landing-terminal';
/** HISTORY, plus the release the first landing test was last seen on. */
const LANDING_HISTORY: ReleaseHistoryResult = {
  ok: true,
  releases: [
    ...(HISTORY.ok ? HISTORY.releases : []),
    { version: '0.0.8', publishedAt: '2026-11-20T12:00:00Z', body: '## Fixes\n- The fix they already had.' },
  ],
};

/** One project with one running task, whose detail window the saved layout reopens. */
const landingProjectScript = (commandTerminal: boolean) => `
  var landingSearchHits = [{
    kind: 'conversation', projectId: '${LANDING_PROJECT_ID}', projectName: 'Landing Project',
    taskId: '${LANDING_TASK_ID}', taskTitle: 'Landing task', sessionId: 'sess-landing-conversation',
    agentName: 'Claude Code', chunkId: 1, turnUuid: 'turn-landing-1', turnKind: 'assistant',
    turnTs: Date.now(), score: 0.95, matchKind: 'lexical', snippet: 'We reworked the auth flow',
    matchStart: 15, matchEnd: 19, sessionActive: false,
  }];
  window.__mockPreConfigure(function (state) {
    var timestamp = new Date().toISOString();
    state.projects.push({
      id: '${LANDING_PROJECT_ID}', name: 'Landing Project', path: '/mock/landing', github_url: null,
      default_agent: 'claude', last_opened: timestamp, created_at: timestamp,
    });
    var executingLaneId = null;
    state.DEFAULT_SWIMLANES.forEach(function (lane, index) {
      var laneId = 'lane-landing-' + index;
      if (lane.name === 'Executing') executingLaneId = laneId;
      state.swimlanes.push(Object.assign({}, lane, { id: laneId, position: index, created_at: timestamp }));
    });
    state.sessions.push({
      id: '${LANDING_SESSION_ID}', taskId: '${LANDING_TASK_ID}', projectId: '${LANDING_PROJECT_ID}', pid: 7301,
      status: 'running', shell: 'bash', cwd: '/mock/landing', startedAt: timestamp, exitCode: null, resuming: false,
    });
    state.tasks.push({
      id: '${LANDING_TASK_ID}', display_id: 1, title: 'Landing task', description: '', swimlane_id: executingLaneId,
      position: 0, agent: 'claude', session_id: '${LANDING_SESSION_ID}', worktree_path: null, branch_name: null,
      pr_number: null, pr_url: null, base_branch: null, archived_at: null, created_at: timestamp, updated_at: timestamp,
    });
    if (${commandTerminal}) state.sessions.push({
      id: '${LANDING_TERMINAL_ID}', taskId: 'tag-landing-terminal', projectId: '${LANDING_PROJECT_ID}', pid: 7302,
      status: 'running', shell: 'bash', cwd: '/mock/landing', startedAt: timestamp, exitCode: null, resuming: false,
      transient: true, commandTerminalSlot: 'slot-1', commandTerminalBranch: 'main',
    });
    return { currentProjectId: '${LANDING_PROJECT_ID}', searchHits: landingSearchHits };
  });
`;

/** A saved layout with the task's window open, so it restores under the page. */
const LANDING_WORKSPACE = {
  version: 1,
  windows: [{
    taskId: LANDING_TASK_ID,
    title: 'Landing task',
    geometry: { x: 0.1, y: 0.1, w: 0.6, h: 0.6 },
    restoreGeometry: null,
    state: 'floating',
  }],
  tileTree: null,
  tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
  focusedTaskId: LANDING_TASK_ID,
};

/**
 * Boot over the project above. The config override has to land before the mock
 * builds its config, so this adds its scripts itself rather than through
 * launchPage. `lastSeen` is the version the user last left the Updates page on.
 * A `held` version is answered by window.__releaseVersion. `commandTerminal`
 * boots as if the panel was showing at quit.
 */
async function bootLanding(options: { lastSeen: string; windowOpen: boolean; version?: 'failed' | 'held'; commandTerminal?: boolean; configFails?: boolean }) {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  await page.addInitScript(({ history, config }) => {
    const target = window as unknown as { __mockConfigOverrides: Record<string, unknown>; __mockReleaseHistory: unknown };
    target.__mockConfigOverrides = config;
    target.__mockReleaseHistory = history;
    // Right after a restart main has not checked yet.
    window.__mockUpdateStatus = { phase: 'idle', passwordRequired: false, supported: true };
    // What painted before the Updates page did. Read by the first test below.
    const paintedFirst = { board: false, taskWindow: false };
    (window as unknown as { __paintedFirst: typeof paintedFirst }).__paintedFirst = paintedFirst;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="updates-page"]')) return;
      if (document.querySelector('[data-swimlane-name]')) paintedFirst.board = true;
      if (document.querySelector('[data-testid^="window-frame-"]')) paintedFirst.taskWindow = true;
    }).observe(document, { childList: true, subtree: true });
  }, {
    history: LANDING_HISTORY,
    config: {
      lastWhatsNewShownVersion: options.lastSeen,
      ...(options.commandTerminal ? { commandTerminalOpenProjectId: LANDING_PROJECT_ID } : {}),
      ...(options.windowOpen ? { workspaceByProject: { [LANDING_PROJECT_ID]: LANDING_WORKSPACE } } : {}),
    },
  });
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(landingProjectScript(options.commandTerminal === true));
  if (options.version) {
    await page.addInitScript((version) => {
      window.electronAPI.app.getVersion = version === 'failed'
        ? async () => { throw new Error('no version'); }
        : () => new Promise<string>((resolve) => {
          (window as unknown as { __releaseVersion: () => void }).__releaseVersion = () => resolve('0.1.0');
        });
    }, options.version);
  }
  if (options.configFails) {
    await page.addInitScript(() => {
      // The saved config stays readable through the original, so a test can see
      // what was written; the app's own reads reject.
      const config = window.electronAPI.config;
      const target = window as unknown as { __readSavedConfig: typeof config.get };
      target.__readSavedConfig = config.get.bind(config);
      config.get = async () => { throw new Error('no config'); };
    });
  }
  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  return { browser, page };
}

test('the first launch on a new version opens on the Updates page, and one Escape gives the project back', async () => {
  // 0.0.8, so the running 0.1.0 and the skipped 0.0.9 are both new to this user.
  const { browser, page } = await bootLanding({ lastSeen: '0.0.8', windowOpen: true });
  try {
    const updatesPage = page.getByTestId('updates-page');
    const taskWindow = page.getByTestId('task-detail-dialog');

    await test.step('the page is what paints first, with no toast, and the version is not seen yet', async () => {
      await expect(updatesPage).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('updates-version')).toHaveText('Kangentic 0.1.0');
      await expect(page.getByTestId('updates-status-pill')).toHaveText('Updated');
      // The project restores underneath while the page is up.
      await expect(taskWindow).toHaveCount(1);
      expect(await page.evaluate(() => (window as unknown as { __paintedFirst: unknown }).__paintedFirst))
        .toEqual({ board: false, taskWindow: false });
      // toast-count-ok: nothing raised one; a toast from the launch would still be up this soon after it.
      await expect(page.getByTestId('toast')).toHaveCount(0);
      expect(await savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.0.8');
    });

    const newChip = (version: string) => page.locator(`[data-testid="earlier-release"][data-version="${version}"]`)
      .getByTestId('earlier-release-new-chip');
    await test.step('a release they skipped past is new to them, and the one they came from is not', async () => {
      await expect(newChip('0.0.9')).toBeVisible();
      await expect(page.locator('[data-testid="earlier-release"][data-version="0.0.8"]')).toBeVisible();
      await expect(newChip('0.0.8')).toHaveCount(0);
    });

    await test.step('one Escape leaves the page, keeps the task window, and puts the keyboard in its terminal', async () => {
      // The agent has drawn, so the window shows its terminal rather than the launch overlay.
      await page.evaluate((sessionId) => {
        const stores = (window as unknown as {
          __zustandStores: { session: { getState: () => { markFirstOutput: (id: string) => void } } };
        }).__zustandStores;
        stores.session.getState().markFirstOutput(sessionId);
      }, LANDING_SESSION_ID);
      await expect(taskWindow.locator('.xterm-helper-textarea')).toHaveCount(1);

      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
      await expect(taskWindow).toBeVisible();
      await expect(taskWindow.locator('.xterm-helper-textarea')).toBeFocused();
      await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
      // Intentional fixed wait: a window the same Escape closed stays up for its
      // exit animation, so a check any sooner passes over a closing one.
      await page.waitForTimeout(500);
      await expect(taskWindow).toBeVisible();
    });

    await test.step('the version pill opens the page again, with the same releases marked', async () => {
      await page.getByTestId('status-bar-version-pill').click();
      await expect(updatesPage).toBeVisible();
      await expect(newChip('0.0.9')).toBeVisible();
    });
  } finally {
    await browser.close();
  }
});

test('the board waits for the launch check, and opening a task from the landing leaves the page', async () => {
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: false, version: 'held' });
  try {
    // The board has everything it needs to paint, and the check is still out.
    await expect.poll(() => page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores?: { board: { getState: () => { tasks: unknown[] } } };
      }).__zustandStores;
      return stores?.board.getState().tasks.length ?? 0;
    }), { timeout: 15000 }).toBe(1);
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(page.locator('[data-swimlane-name]')).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __releaseVersion: () => void }).__releaseVersion());
    await expect(page.getByTestId('updates-page')).toBeVisible();

    // What a notification, a toast card, Find and a link all call.
    await page.evaluate((taskId) => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { setDetailTaskId: (id: string | null) => void } } };
      }).__zustandStores;
      stores.session.getState().setDetailTaskId(taskId);
    }, LANDING_TASK_ID);
    await expect(page.getByTestId('updates-page')).toHaveCount(0);
    await expect(page.getByTestId('task-detail-dialog')).toBeVisible();
    await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
  } finally {
    await browser.close();
  }
});

test('the Command Terminal showing at quit comes back once the page is left, with the keyboard', async () => {
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: true, commandTerminal: true });
  try {
    await expect(page.getByTestId('updates-page')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('task-detail-dialog').locator('.xterm-helper-textarea')).toHaveCount(1);
    await expect(page.getByTestId('command-terminal-window')).toHaveCount(0);
    // Both agents have drawn, so each window shows its terminal rather than the launch overlay.
    await page.evaluate((sessionIds) => {
      const stores = (window as unknown as {
        __zustandStores: { session: { getState: () => { markFirstOutput: (id: string) => void } } };
      }).__zustandStores;
      for (const id of sessionIds) stores.session.getState().markFirstOutput(id);
    }, [LANDING_SESSION_ID, LANDING_TERMINAL_ID]);

    await page.keyboard.press('Escape');
    const commandWindow = page.getByTestId('command-terminal-window');
    await expect(commandWindow).toHaveCount(1);
    // Never the task's terminal, which the panel covers.
    await expect(commandWindow.locator('.xterm-helper-textarea')).toBeFocused();
  } finally {
    await browser.close();
  }
});

test('a version already seen, or one that could not be read, opens on the board', async () => {
  for (const boot of [{ lastSeen: '0.1.0' }, { lastSeen: '0.0.9', version: 'failed' as const }]) {
    const { browser, page } = await bootLanding({ ...boot, windowOpen: false });
    try {
      await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId('updates-page')).toHaveCount(0);
      expect(await savedMarker(page, 'lastWhatsNewShownVersion')).toBe(boot.lastSeen);
    } finally {
      await browser.close();
    }
  }
});

const newUpdateToast = (page: Page) => page.getByTestId('toast').filter({ hasText: 'A new update to Kangentic is available' });

/** The agent has drawn, so the windows show their terminals rather than the launch overlay. */
const markAgentDrawn = (page: Page, sessionId: string) => page.evaluate((id) => {
  const stores = (window as unknown as {
    __zustandStores: { session: { getState: () => { markFirstOutput: (sessionId: string) => void } } };
  }).__zustandStores;
  stores.session.getState().markFirstOutput(id);
}, sessionId);

const terminalIsFocused = (page: Page, hostSelector: string) => page.evaluate(
  (selector) => document.activeElement === document.querySelector(`${selector} .xterm-helper-textarea`),
  hostSelector,
);

test('leaving the landing with an update ready tells that version, so it does not toast, and the keyboard goes to the bottom panel', async () => {
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: false });
  try {
    const updatesPage = page.getByTestId('updates-page');
    await expect(updatesPage).toBeVisible({ timeout: 15000 });
    await markAgentDrawn(page, LANDING_SESSION_ID);

    await test.step('an update that arrives behind the landing reads Update ready, not Updated, and raises no toast', async () => {
      await expect(page.getByTestId('updates-status-pill')).toHaveText('Updated');
      await fireStatus(page, READY);
      await expect(page.getByTestId('updates-status-pill')).toHaveText('Update ready');
      // toast-count-ok: the landing keeps the toast away, and a toast from the push would be up by now.
      await expect(newUpdateToast(page)).toHaveCount(0);
    });

    await test.step('leaving marks the version told: saved beside the running one, never toasted', async () => {
      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
      await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
      await expect.poll(() => savedMarker(page, 'lastSeenReleaseNotesVersion')).toBe('0.2.0');
      // Intentional fixed wait: a toast that should not appear cannot be polled for.
      await page.waitForTimeout(500);
      // toast-count-ok: a late toast would be persistent, so it could not time out and pass this.
      await expect(newUpdateToast(page)).toHaveCount(0);
    });

    await test.step('with no task window open the keyboard lands in the bottom panel terminal', async () => {
      await expect(page.locator('[data-testid="terminal-panel-container"] .xterm-helper-textarea')).toHaveCount(1);
      await expect.poll(() => terminalIsFocused(page, '[data-testid="terminal-panel-container"]')).toBe(true);
    });
  } finally {
    await browser.close();
  }
});

test('an update still downloading is not told by leaving the landing, and every way off the page closes it', async () => {
  test.setTimeout(60000);
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: false });
  try {
    const updatesPage = page.getByTestId('updates-page');
    await expect(updatesPage).toBeVisible({ timeout: 15000 });
    await fireStatus(page, { phase: 'downloading', version: '0.2.0', passwordRequired: false, supported: true });

    await test.step('picking a search result that is not a task window closes the page, and a download is not told', async () => {
      await page.keyboard.press('Control+Shift+F');
      await page.getByTestId('search-palette-input').fill('auth');
      await page.locator('[data-result-kind="conversation"]').click();
      await expect(updatesPage).toHaveCount(0);
      await expect(page.getByTestId('conversation-window')).toBeVisible();
      await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
      expect(await savedMarker(page, 'lastSeenReleaseNotesVersion')).toBeFalsy();
    });

    await test.step('the download finishing afterwards still toasts, and its card opens the page', async () => {
      await fireStatus(page, READY);
      const toast = newUpdateToast(page);
      await expect(toast).toBeVisible();
      await toast.getByTestId('toast-body').click();
      await expect(updatesPage).toBeVisible();
    });

    await test.step('a notification click that names a project and no task closes the page', async () => {
      await page.evaluate((projectId) => {
        const fire = (window as unknown as { __mockFireNotificationClicked: (id: string, taskId?: string) => void }).__mockFireNotificationClicked;
        fire(projectId);
      }, LANDING_PROJECT_ID);
      await expect(updatesPage).toHaveCount(0);
    });

    await test.step('the Command Terminal shortcut closes the page and shows the panel', async () => {
      await page.getByTestId('status-bar-version-pill').click();
      await expect(updatesPage).toBeVisible();
      await openCommandTerminal(page);
      await expect(updatesPage).toHaveCount(0);
      await expect(page.getByTestId('command-terminal-window').first()).toBeVisible();
    });
  } finally {
    await browser.close();
  }
});

test('leaving the landing for another page leaves the keyboard alone, and a board conversation window stands down under a page', async () => {
  test.setTimeout(60000);
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: true });
  try {
    const updatesPage = page.getByTestId('updates-page');
    const taskWindow = page.getByTestId('task-detail-dialog');
    await expect(updatesPage).toBeVisible({ timeout: 15000 });
    await markAgentDrawn(page, LANDING_SESSION_ID);
    await expect(taskWindow.locator('.xterm-helper-textarea')).toHaveCount(1);

    await test.step('going to Usage puts the keyboard in no terminal', async () => {
      await page.getByTestId('usage-stats-button').click();
      await expect(page.getByTestId('stats-page')).toBeVisible();
      await expect(updatesPage).toHaveCount(0);
      await expect.poll(() => savedMarker(page, 'lastWhatsNewShownVersion')).toBe('0.1.0');
      // Two frames: the focus call runs a frame after the page closes.
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      expect(await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea') ?? false)).toBe(false);
      await page.getByTestId('usage-stats-button').click();
      await expect(page.getByTestId('stats-page')).toHaveCount(0);
    });

    const conversationWindow = page.getByTestId('conversation-window');
    await test.step('a board conversation window ignores the close key under the page and answers it once the page is gone', async () => {
      await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores: { session: { getState: () => { setConversationSessionId: (id: string) => void } } };
        }).__zustandStores;
        stores.session.getState().setConversationSessionId('sess-landing-conversation');
      });
      await expect(conversationWindow).toBeVisible();
      await page.getByTestId('status-bar-version-pill').click();
      await expect(updatesPage).toBeVisible();
      await page.keyboard.press('Control+Shift+W');
      // Intentional fixed wait: a window the key closed stays up for its exit animation.
      await page.waitForTimeout(500);
      await expect(conversationWindow).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(updatesPage).toHaveCount(0);
      await expect(conversationWindow).toBeVisible();
      await page.keyboard.press('Control+Shift+W');
      await expect(conversationWindow).toHaveCount(0);
    });

    await test.step('a Knowledge Graph conversation window still answers the close key', async () => {
      await page.getByTestId('knowledge-graph-button').click();
      await expect(page.getByTestId('knowledge-graph-page')).toBeVisible();
      await page.evaluate(() => {
        const stores = (window as unknown as {
          __zustandStores: { knowledgeGraphWindows: { getState: () => { openWindow: (input: { kind: 'conversation'; anchor: string }) => unknown } } };
        }).__zustandStores;
        stores.knowledgeGraphWindows.getState().openWindow({ kind: 'conversation', anchor: 'sess-landing-conversation' });
      });
      await expect(conversationWindow).toBeVisible();
      await page.keyboard.press('Control+Shift+W');
      await expect(conversationWindow).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

test('a config that fails to load still finishes the launch check, on the board, with the version unmarked', async () => {
  const { browser, page } = await bootLanding({ lastSeen: '0.0.9', windowOpen: false, configFails: true });
  try {
    // The rejection from the board's own load is not what this pins.
    await expect(page.locator('[data-swimlane-name="To Do"]')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('updates-page')).toHaveCount(0);
    const saved = await page.evaluate(async () => {
      const read = (window as unknown as { __readSavedConfig: () => Promise<{ lastWhatsNewShownVersion?: string }> }).__readSavedConfig;
      return (await read()).lastWhatsNewShownVersion;
    });
    expect(saved).toBe('0.0.9');
  } finally {
    await browser.close();
  }
});
