/**
 * Connect Bitbucket in the browser, driven against the headless mock
 * (`window.__mockBitbucketPreset`). A bitbucket.org link opens the Cloud API
 * token steps (email and token), a Data Center server typed into the Server
 * field switches to the HTTP access token steps, and Bitbucket's refusal text
 * is shown as sent. One boot, one step each, so a failure still names its case.
 */
import { test, expect } from '@playwright/test';
import { launchPage, createProject, seedUnrelatedSignIn } from './helpers';

test.describe('Connect Bitbucket', () => {
  test('Cloud shows the API token steps, a Data Center server switches to access tokens, and a refusal shows as sent', async () => {
    const { browser, page } = await launchPage();
    await createProject(page, 'bitbucket-connect');

    await test.step('open Connect Bitbucket from Backlog > Import with a Cloud link', async () => {
      // A saved sign-in on another server keeps the add flow from taking its no-sign-in path.
      await seedUnrelatedSignIn(page, {
        presetName: '__mockBitbucketPreset',
        hostsKey: 'servers',
        host: 'bitbucket.unrelated.example',
        signIn: { account: 'ops' },
      });
      await page.evaluate(() => {
        const mockWindow = window as unknown as { __mockBitbucketPreset?: Record<string, unknown> };
        mockWindow.__mockBitbucketPreset = { ...mockWindow.__mockBitbucketPreset, rejectToken: 'bad-token', rejectMessage: 'Token is invalid or expired' };
      });
      await page.locator('[data-testid="view-toggle-backlog"]').click();
      await page.locator('[data-testid="import-sources-btn"]').first().click();
      await page.locator('[data-testid="add-import-source-btn"]').first().click();
      await page.getByRole('button', { name: /Bitbucket/ }).click();
      await page.locator('[data-testid="import-source-url-input"]').fill('https://bitbucket.org/acme/web');
      await page.locator('[data-testid="import-source-connect-btn"]').click();
      await expect(page.locator('[data-testid="bitbucket-connect-dialog"]')).toBeVisible();
    });

    await test.step('Cloud shows the API token steps with email and token fields', async () => {
      await expect(page.locator('[data-testid="bitbucket-connect-server-input"]')).toHaveValue('bitbucket.org');
      await expect(page.locator('[data-testid="bitbucket-connect-email-input"]')).toBeVisible();
      await expect(page.locator('[data-testid="bitbucket-connect-token-input"]')).toBeVisible();
      await expect(page.locator('[data-testid="bitbucket-connect-open-tokens-btn"]')).toBeVisible();
      await expect(page.getByText('Create an API token with scopes')).toBeVisible();
    });

    await test.step('a Data Center server in the Server field switches to the HTTP access token steps', async () => {
      const serverInput = page.locator('[data-testid="bitbucket-connect-server-input"]');
      await serverInput.fill('bitbucket.example.com');
      await serverInput.blur();
      await expect(page.getByText('Create an HTTP access token')).toBeVisible();
      await expect(page.locator('[data-testid="bitbucket-connect-email-input"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="bitbucket-connect-open-tokens-btn"]')).toContainText('bitbucket.example.com');
    });

    await test.step('a rejected token shows the error line and keeps the dialog open', async () => {
      await page.locator('[data-testid="bitbucket-connect-token-input"]').fill('bad-token');
      await page.locator('[data-testid="bitbucket-connect-connect-btn"]').click();
      await expect(page.locator('[data-testid="bitbucket-connect-error"]')).toHaveText('Token is invalid or expired');
      await expect(page.locator('[data-testid="bitbucket-connect-dialog"]')).toBeVisible();
    });

    await browser.close();
  });
});
