/**
 * Settings > Accounts, the agent's own login removed from the list (task #1347), on the mock
 * bridge. What only a browser proves: which menu items a signed-out own row offers where Kangentic
 * cannot run the CLI's own sign-in, the confirm text for an own row with no email yet, and that Remove
 * on the own login behaves as main's does (refused when it is the only account, hidden otherwise, and
 * back on the card once removing the last other account leaves it alone). One boot, one seed of
 * three cards, a step each.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

interface MockCall { name: string; args: unknown[] }

async function openAccountsTab(page: Page): Promise<void> {
  await createProject(page, `settings-accounts-own-login-${Date.now()}`);
  await page.locator('[data-testid="settings-button"]').click();
  await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });
  await page.getByTestId('settings-tab-list').getByRole('button', { name: 'Accounts', exact: true }).click();
  await expect(page.getByTestId('accounts-tab')).toBeVisible();
}

function seedAccounts(cards: unknown): (page: Page) => Promise<void> {
  return (page) => page.addInitScript((seed) => {
    (window as unknown as { __mockAccountCards: unknown }).__mockAccountCards = seed;
  }, cards);
}

async function accountCalls(page: Page, name: string): Promise<MockCall[]> {
  const calls = await page.evaluate(() => (window as unknown as { __mockAccountCalls?: MockCall[] }).__mockAccountCalls ?? []);
  return calls.filter((call) => call.name === name);
}

const CARDS = [
  // A key-file card: Kangentic runs no CLI sign-in for it, so the signed-out own row has only Remove.
  { agent: 'codex', kind: 'key-file', accounts: [
    { id: 'codex-own', status: 'signed-out' },
    { id: 'codex-key', kind: 'key-file', keyFilePath: '/keys/work.env', keyNames: ['FIRST_KEY'] },
  ] },
  // A CLI in WSL: its own sign-in cannot be run from here, so the same holds.
  { agent: 'droid', unsupportedTarget: true, reportsUsage: false, accounts: [
    { id: 'droid-own', status: 'signed-out' },
    { id: 'droid-folder', email: 'droid-two@example.com' },
  ] },
  // The own row has no email yet, beside one account.
  { agent: 'claude', accounts: [
    { id: 'claude-own' },
    { id: 'claude-two', email: 'two@example.com', plan: 'Max' },
  ] },
];

test.describe('Settings > Accounts: the own login', () => {
  test('a signed-out own row offers no Sign in where Kangentic cannot run it, and Remove hides then restores the own login', async () => {
    test.setTimeout(45_000);
    const { browser, page } = await launchPage({ beforeLoad: seedAccounts(CARDS) });
    try {
      await openAccountsTab(page);

      await test.step('a signed-out own row on a key-file card has Remove and no Sign in', async () => {
        const row = page.getByTestId('account-row-codex-own');
        await expect(row).toContainText('Not signed in');
        await row.getByTestId('account-menu').click();
        await expect(page.getByRole('menu').getByRole('button')).toHaveText(['Remove']);
        await expect(page.getByTestId('account-sign-in')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
      });

      await test.step('a signed-out own row on a card whose CLI runs elsewhere has Remove and no Sign in', async () => {
        const row = page.getByTestId('account-row-droid-own');
        await expect(row).toContainText('Not signed in');
        await row.getByTestId('account-menu').click();
        await expect(page.getByRole('menu').getByRole('button')).toHaveText(['Remove']);
        await expect(page.getByTestId('account-sign-in')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
      });

      await test.step('an own row with no email asks with the generic confirm text and is taken off the card', async () => {
        await page.getByTestId('account-row-claude-own').getByTestId('account-menu').click();
        await page.getByTestId('account-remove').click();
        const confirm = page.getByTestId('account-remove-confirm');
        await expect(confirm).toContainText('This account will be removed from the account list.');
        await page.getByTestId('account-remove-confirm-confirm').click();
        await expect.poll(async () => (await accountCalls(page, 'remove')).map((call) => call.args), { timeout: 3000 })
          .toEqual([['claude-own']]);
        await expect(page.getByTestId('account-row-claude-own')).toHaveCount(0);
        await expect(page.getByTestId('account-row-claude-two')).toBeVisible();
      });

      await test.step('removing the last other account lists the removed own login again', async () => {
        await page.getByTestId('account-row-claude-two').getByTestId('account-menu').click();
        await page.getByTestId('account-remove').click();
        await expect(page.getByTestId('account-remove-confirm')).toContainText('two@example.com will be removed from the account list.');
        await page.getByTestId('account-remove-confirm-confirm').click();
        await expect(page.getByTestId('account-row-claude-two')).toHaveCount(0);
        await expect(page.getByTestId('account-row-claude-own')).toBeVisible();
      });

      await test.step('the bridge refuses to remove the own login while it is the only account, and the row stays', async () => {
        const removed = await page.evaluate(() => window.electronAPI.accounts.remove('claude-own'));
        expect(removed).toBe(false);
        await expect(page.getByTestId('account-row-claude-own')).toBeVisible();
      });
    } finally {
      await browser.close();
    }
  });
});
