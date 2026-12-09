/**
 * Settings > Performance > Pausing agents.
 *
 * One switch, When idle (on by default). The idle timer's minutes are its own
 * value, so they sit on a second line of its tile, under a hairline, and show
 * only while it is on. A click on that line must never flip the switch above
 * it. Idle timeout left Behavior > Sessions for this card.
 *
 * Each case owns its page, so no case relies on a switch an earlier case left on.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage, createProject } from './helpers';

interface AgentConfigSlice {
  agent: { idleTimeoutEnabled: boolean; idleTimeoutMinutes: number };
}

async function openSettings(page: Page): Promise<void> {
  await page.locator('[data-testid="settings-button"]').click();
  await page.locator('h2:has-text("Settings")').waitFor({ state: 'visible', timeout: 5000 });
}

async function openTab(page: Page, name: string): Promise<void> {
  await page.getByTestId('settings-tab-list').getByRole('button', { name, exact: true }).click();
}

async function readAgentConfig(page: Page): Promise<AgentConfigSlice['agent']> {
  const globalConfig = await page.evaluate(() => window.electronAPI.config.getGlobal());
  return (globalConfig as AgentConfigSlice).agent;
}

async function openPausingAgents(page: Page): Promise<void> {
  await createProject(page, `settings-pausing-agents-${Date.now()}`);
  await openSettings(page);
  await openTab(page, 'Performance');
  await expect(page.getByTestId('settings-card-pausing-agents')).toBeVisible();
}

test.describe('Settings > Performance > Pausing agents', () => {
  test('starts with the idle timer on at 30 minutes', async () => {
    const { browser, page } = await launchPage();
    try {
      await openPausingAgents(page);

      await expect(page.getByTestId('setting-row-agent.idleTimeoutEnabled')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('setting-row-agent.idleTimeoutMinutes')).toBeVisible();
      await expect(page.getByTestId('idle-timeout-minutes-value')).toHaveValue('30');
    } finally {
      await browser.close();
    }
  });

  test('turning When idle off and on shows Minutes idle, and the stepper writes the minutes', async () => {
    const { browser, page } = await launchPage();
    try {
      await openPausingAgents(page);

      const idleSwitch = page.getByTestId('setting-row-agent.idleTimeoutEnabled');
      await idleSwitch.click();
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutEnabled, { timeout: 3000 }).toBe(false);
      await idleSwitch.click();
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutEnabled, { timeout: 3000 }).toBe(true);

      const minutesLine = page.getByTestId('setting-row-agent.idleTimeoutMinutes');
      await expect(minutesLine).toBeVisible();
      await expect(minutesLine).toContainText('Minutes idle');
      await expect(page.getByTestId('idle-timeout-minutes-value')).toHaveValue('30');

      await page.getByTestId('idle-timeout-minutes-increment').click();
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutMinutes, { timeout: 3000 }).toBe(31);

      // A typed value commits on Enter.
      const value = page.getByTestId('idle-timeout-minutes-value');
      await value.fill('45');
      await value.press('Enter');
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutMinutes, { timeout: 3000 }).toBe(45);
    } finally {
      await browser.close();
    }
  });

  test('a click on the Minutes idle line never flips When idle', async () => {
    const { browser, page } = await launchPage();
    try {
      await openPausingAgents(page);
      const minutesLine = page.getByTestId('setting-row-agent.idleTimeoutMinutes');
      await expect(minutesLine).toBeVisible();

      // The line's label, away from the stepper.
      await minutesLine.getByText('Minutes idle').click();

      await expect(page.getByTestId('setting-row-agent.idleTimeoutEnabled')).toHaveAttribute('aria-checked', 'true');
      await expect(minutesLine).toBeVisible();
      expect((await readAgentConfig(page)).idleTimeoutEnabled).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('turning When idle off hides the minutes and keeps their value for next time', async () => {
    const { browser, page } = await launchPage();
    try {
      await openPausingAgents(page);
      const idleSwitch = page.getByTestId('setting-row-agent.idleTimeoutEnabled');
      await page.getByTestId('idle-timeout-minutes-increment').click();
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutMinutes, { timeout: 3000 }).toBe(31);

      await idleSwitch.click();

      await expect(page.getByTestId('setting-row-agent.idleTimeoutMinutes')).toHaveCount(0);
      await expect.poll(async () => (await readAgentConfig(page)).idleTimeoutEnabled, { timeout: 3000 }).toBe(false);
      expect((await readAgentConfig(page)).idleTimeoutMinutes).toBe(31);
    } finally {
      await browser.close();
    }
  });

  test('Behavior no longer lists an idle timeout or the agent cap', async () => {
    const { browser, page } = await launchPage();
    try {
      await createProject(page, `settings-pausing-agents-behavior-${Date.now()}`);
      await openSettings(page);
      await openTab(page, 'Behavior');
      await expect(page.getByTestId('setting-row-autoFocusIdleSession')).toBeVisible();

      await expect(page.getByText('Idle timeout', { exact: false })).toHaveCount(0);
      await expect(page.getByTestId('settings-card-pausing-agents')).toHaveCount(0);
      await expect(page.getByTestId('setting-row-agent.maxConcurrentSessions')).toHaveCount(0);
    } finally {
      await browser.close();
    }
  });
});

/**
 * Settings > Performance > Agent queue (#1409). The cap left Behavior for this card, above
 * Pausing agents. Its header switch is on by default with the cap at 8. Off means no limit and
 * hides the stepper, and the number is kept for when the switch comes back on. The stepper
 * commits per step, never per keystroke, so clearing the field to type 20 cannot save 0 or 2.
 */
interface AgentQueueSlice {
  agent: { maxConcurrentSessionsEnabled: boolean; maxConcurrentSessions: number };
}

async function readAgentQueue(page: Page): Promise<AgentQueueSlice['agent']> {
  const globalConfig = await page.evaluate(() => window.electronAPI.config.getGlobal());
  return (globalConfig as AgentQueueSlice).agent;
}

test.describe('Settings > Performance > Agent queue', () => {
  test('sits above Pausing agents; the stepper writes the cap, and off hides it and keeps the number', async () => {
    const { browser, page } = await launchPage();
    try {
      await openPausingAgents(page);
      const card = page.getByTestId('settings-card-agent-queue');
      const queueSwitch = page.getByTestId('setting-row-agent.maxConcurrentSessionsEnabled');

      await test.step('on by default at 8, above Pausing agents', async () => {
        await expect(card).toBeVisible();
        await expect(queueSwitch).toHaveAttribute('aria-checked', 'true');
        await expect(page.getByTestId('max-concurrent-sessions-value')).toHaveValue('8');
        const queueBox = await card.boundingBox();
        const pausingBox = await page.getByTestId('settings-card-pausing-agents').boundingBox();
        expect(queueBox && pausingBox && queueBox.y < pausingBox.y).toBe(true);
      });

      await test.step('the stepper writes the cap', async () => {
        await page.getByTestId('max-concurrent-sessions-increment').click();
        await expect.poll(async () => (await readAgentQueue(page)).maxConcurrentSessions, { timeout: 3000 }).toBe(9);
        const value = page.getByTestId('max-concurrent-sessions-value');
        await value.fill('20');
        await value.press('Enter');
        await expect.poll(async () => (await readAgentQueue(page)).maxConcurrentSessions, { timeout: 3000 }).toBe(20);
      });

      await test.step('off means no limit: the stepper goes and the number is kept', async () => {
        await queueSwitch.click();
        await expect.poll(async () => (await readAgentQueue(page)).maxConcurrentSessionsEnabled, { timeout: 3000 }).toBe(false);
        await expect(page.getByTestId('setting-row-agent.maxConcurrentSessions')).toHaveCount(0);
        expect((await readAgentQueue(page)).maxConcurrentSessions).toBe(20);
      });

      await test.step('on again shows the kept number', async () => {
        await queueSwitch.click();
        await expect.poll(async () => (await readAgentQueue(page)).maxConcurrentSessionsEnabled, { timeout: 3000 }).toBe(true);
        await expect(page.getByTestId('max-concurrent-sessions-value')).toHaveValue('20');
      });
    } finally {
      await browser.close();
    }
  });
});
