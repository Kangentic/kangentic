/**
 * Import Tasks' Connect dialog and the way back from every Import sources step,
 * in the browser against the headless mock (`__mockGitLabPreset`,
 * `__mockTrelloPreset`, `__mockLinearPreset`).
 *
 * The dialog used to outlive the step that opened it: the popover sits above the
 * dialog's backdrop, so a click on another provider under an open dialog left its
 * open flag set, and Connect then opened for whichever sign-in provider came
 * next (GitLab over an empty form, Linear while connected). Now the popover is
 * inert while a dialog shows, the dialog belongs to the provider it opened for,
 * GitLab with no sign-in saved asks on pick, and every step ends in one Back row
 * that does what Escape does there.
 */
import { test, expect, type Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

test.describe.configure({ mode: 'parallel' });

async function setPresets(page: Page, presets: Record<string, unknown>): Promise<void> {
  await page.evaluate((values) => {
    for (const [key, value] of Object.entries(values)) (window as unknown as Record<string, unknown>)[key] = value;
  }, presets);
}

async function openAddSource(page: Page): Promise<void> {
  await page.locator('[data-testid="view-toggle-backlog"]').click();
  await page.locator('[data-testid="import-sources-btn"]').first().click();
  await page.locator('[data-testid="add-import-source-btn"]').click();
  await expect(page.locator('[data-testid="import-provider-github"]')).toBeVisible();
}

const popoverOf = (page: Page) => page.locator('[data-testid="import-popover"]');
const backRowOf = (page: Page) => popoverOf(page).locator('[data-testid="import-submenu-back-btn"]');

test.describe('Import sources Connect dialog', () => {
  test('an open Connect dialog takes the popover out of reach, and cancelling it leaves no dialog for the next pick', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-connect-inert');
    await setPresets(page, {
      __mockTrelloPreset: { signInAvailable: true },
      __mockGitLabPreset: { servers: { 'gitlab.com': { account: 'dana' } } },
    });
    await openAddSource(page);

    await page.locator('[data-testid="import-provider-trello"]').click();
    await expect(page.locator('[data-testid="trello-setup-dialog"]')).toBeVisible();
    // The popover is portaled above the dialog's backdrop; inert keeps its rows from taking a click.
    await expect(popoverOf(page)).toHaveAttribute('inert');

    await page.locator('[data-testid="trello-setup-cancel-btn"]').click();
    await expect(page.locator('[data-testid="trello-setup-dialog"]')).toHaveCount(0);
    await expect(popoverOf(page)).not.toHaveAttribute('inert');

    // GitLab has a sign-in saved, so its form opens with no dialog of anyone's.
    await page.locator('[data-testid="import-provider-gitlab"]').click();
    await expect(page.locator('[data-testid="import-source-url-input"]')).toBeVisible();
    await expect(page.locator('[data-testid="gitlab-connect-dialog"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="trello-setup-dialog"]')).toHaveCount(0);
    await browser.close();
  });

  test('GitLab with no sign-in saved opens Connect on pick, and a later pick opens no dialog', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-connect-on-pick');
    await setPresets(page, {
      __mockGitLabPreset: { signInAvailable: true },
      __mockLinearPreset: { state: { connected: true, kind: 'api-key', userName: 'Dev' } },
    });
    await openAddSource(page);

    await page.locator('[data-testid="import-provider-gitlab"]').click();
    const gitlabDialog = page.locator('[data-testid="gitlab-connect-dialog"]');
    await expect(gitlabDialog).toBeVisible();
    await expect(page.locator('[data-testid="import-source-form"]')).toHaveCount(0);

    await gitlabDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(gitlabDialog).toHaveCount(0);
    await expect(page.locator('[data-testid="import-provider-gitlab"]')).toBeVisible();

    // The owner's repro shape: another step, back, then a sign-in provider that is connected.
    await page.locator('[data-testid="import-provider-script"]').click();
    await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();
    await backRowOf(page).click();
    await page.locator('[data-testid="import-provider-linear"]').click();
    await expect(page.locator('[data-testid="linear-team-picker"]')).toBeVisible();
    await expect(page.locator('[data-testid="linear-setup-dialog"]')).toHaveCount(0);
    await expect(gitlabDialog).toHaveCount(0);
    await browser.close();
  });

  test('signing in to GitLab from the pick goes on to its form', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-connect-sign-in-on-pick');
    await setPresets(page, { __mockGitLabPreset: { signInAvailable: true, signInResult: { ok: true, account: 'dana' } } });
    await openAddSource(page);

    await page.locator('[data-testid="import-provider-gitlab"]').click();
    const gitlabDialog = page.locator('[data-testid="gitlab-connect-dialog"]');
    await expect(gitlabDialog).toBeVisible();
    await gitlabDialog.getByText('Sign in with GitLab').click();

    await expect(gitlabDialog).toHaveCount(0);
    await expect(page.locator('[data-testid="import-source-url-input"]')).toBeVisible();
    await browser.close();
  });
});

type HeldCheckWindow = { __holdGitLabCheck?: () => void };

/** Make GitLab's no-target sign-in check wait until the test calls `releaseHeldGitLabCheck`. */
async function holdGitLabCheck(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as unknown as Record<string, unknown>;
    target.__mockGitLabAuthStatusHook = () =>
      new Promise<void>((resolve) => {
        (window as unknown as HeldCheckWindow).__holdGitLabCheck = resolve;
      });
  });
}

async function releaseHeldGitLabCheck(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => typeof (window as unknown as HeldCheckWindow).__holdGitLabCheck)).toBe('function');
  await page.evaluate(() => (window as unknown as HeldCheckWindow).__holdGitLabCheck?.());
}

test.describe('A sign-in check that answers late', () => {
  test('a not-connected answer for a provider the user left opens no dialog over the next step', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-stale-pick-not-connected');
    await setPresets(page, { __mockGitLabPreset: { signInAvailable: true } });
    await holdGitLabCheck(page);
    await openAddSource(page);

    await page.locator('[data-testid="import-provider-gitlab"]').click();
    // Leave while the check runs: Escape at the provider list returns to the saved list.
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="add-import-source-btn"]')).toBeVisible();
    await page.locator('[data-testid="add-import-source-btn"]').click();
    await page.locator('[data-testid="import-provider-script"]').click();
    await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();

    await releaseHeldGitLabCheck(page);
    // The late answer is the only thing left in flight, and it is dropped.
    await expect(page.locator('[data-testid="gitlab-connect-dialog"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();
    await browser.close();
  });

  test('a connected answer for a provider the user left does not replace the step they picked since', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-stale-pick-connected');
    await setPresets(page, {
      __mockGitLabPreset: { servers: { 'gitlab.com': { account: 'dana' } } },
      __mockLinearPreset: { state: { connected: true, kind: 'api-key', userName: 'Dev' } },
    });
    await holdGitLabCheck(page);
    await openAddSource(page);

    await page.locator('[data-testid="import-provider-gitlab"]').click();
    await page.locator('[data-testid="import-provider-linear"]').click();
    await expect(page.locator('[data-testid="linear-team-picker"]')).toBeVisible();

    await releaseHeldGitLabCheck(page);
    // GitLab answered connected, which would open its form over Linear's picker if the pick were not checked.
    await expect(page.locator('[data-testid="import-source-url-input"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="gitlab-connect-dialog"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="linear-team-picker"]')).toBeVisible();
    await browser.close();
  });

  for (const provider of ['jira', 'gitlab'] as const) {
    test(`a sign-in check that fails for ${provider} opens its Connect dialog`, async () => {
      const { browser, page } = await launchPage();
      await createProject(page, `import-status-rejects-${provider}`);
      await setPresets(page, provider === 'gitlab'
        ? { __mockGitLabPreset: { servers: { 'gitlab.com': { account: 'dana' } } } }
        : { __mockJiraPreset: { signInAvailable: true } });
      await page.evaluate((hookName) => {
        (window as unknown as Record<string, unknown>)[hookName] = () => Promise.reject(new Error('status check failed'));
      }, provider === 'gitlab' ? '__mockGitLabAuthStatusHook' : '__mockJiraAuthStatusHook');
      await openAddSource(page);

      await page.locator(`[data-testid="import-provider-${provider}"]`).click();
      await expect(page.locator(`[data-testid="${provider}-connect-dialog"]`)).toBeVisible();
      await expect(page.locator('[data-testid="import-source-form"]')).toHaveCount(0);
      await browser.close();
    });
  }
});

test.describe('The way back from each Import sources step', () => {
  test('the Linear team picker returns to the provider list from its Back row and from Escape', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-linear-picker-back');
    await setPresets(page, { __mockLinearPreset: { state: { connected: true, kind: 'api-key', userName: 'Dev' } } });
    await openAddSource(page);
    const picker = page.locator('[data-testid="linear-team-picker"]');
    const linearRow = page.locator('[data-testid="import-provider-linear"]');

    await test.step('the Back row', async () => {
      await linearRow.click();
      await expect(picker).toBeVisible();
      await expect(picker.locator('[data-testid="import-submenu-header"]')).toHaveText('Linear');
      await backRowOf(page).click();
      await expect(picker).toHaveCount(0);
      await expect(linearRow).toBeVisible();
      await expect(page.locator('[data-testid="linear-setup-dialog"]')).toHaveCount(0);
    });

    await test.step('Escape', async () => {
      await linearRow.click();
      await expect(picker).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await expect(linearRow).toBeVisible();
      await expect(page.locator('[data-testid="linear-setup-dialog"]')).toHaveCount(0);
    });
    await browser.close();
  });


  test('every step ends in one Back row that does what Escape does, and the Import Tasks button closes to the saved list', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'import-back-rows');
    await openAddSource(page);

    await test.step('the provider list has one Back row and no Cancel', async () => {
      await expect(backRowOf(page)).toHaveCount(1);
      await expect(popoverOf(page).getByRole('button', { name: 'Cancel' })).toHaveCount(0);
    });

    await test.step('source types and the form each lead with the provider and end in one Back row', async () => {
      await page.locator('[data-testid="import-provider-github"]').click();
      await expect(popoverOf(page).locator('[data-testid="import-submenu-header"]')).toHaveText('GitHub');
      await expect(backRowOf(page)).toHaveCount(1);
      await page.locator('[data-testid="import-source-type-github_issues"]').click();
      await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();
      await expect(popoverOf(page).locator('[data-testid="import-submenu-header"]')).toHaveText('GitHub Issues');
      await expect(backRowOf(page)).toHaveCount(1);
    });

    await test.step('Back and Escape step back the same way', async () => {
      await backRowOf(page).click();
      await expect(page.locator('[data-testid="import-source-type-github_issues"]')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="import-provider-github"]')).toBeVisible();
      await backRowOf(page).click();
      await expect(page.locator('[data-testid="add-import-source-btn"]')).toBeVisible();
    });

    await test.step('closing with the Import Tasks button opens again on the saved list', async () => {
      await page.locator('[data-testid="add-import-source-btn"]').click();
      await page.locator('[data-testid="import-provider-script"]').click();
      await expect(page.locator('[data-testid="import-source-form"]')).toBeVisible();
      await page.locator('[data-testid="import-sources-btn"]').first().click();
      await expect(popoverOf(page)).toHaveCount(0);
      await page.locator('[data-testid="import-sources-btn"]').first().click();
      await expect(page.locator('[data-testid="add-import-source-btn"]')).toBeVisible();
      await expect(page.locator('[data-testid="import-source-form"]')).toHaveCount(0);
    });
    await browser.close();
  });
});
