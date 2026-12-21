/**
 * Settings > Artifacts > Design agent (#1370): the Agent, Model, Effort and Permission rows.
 *
 * The permission default is a unit rule (design-agent-choice). This pins what the card does
 * with it: a chosen agent shows the Permission row on the agent's own list, changing the agent
 * drops the stored mode so the new agent's list decides, and clearing the agent takes the rows
 * back to the task's agent.
 *
 * What a user loses if this goes: a Design agent launched with a permission mode its CLI does
 * not know, which fails its start, or a Permission row left on screen for an agent nobody chose.
 */
import { test, expect, chromium } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const PROJECT_ID = 'settings-artifacts-proj';

// Claude offers Plan (Read-Only). Codex is found here too, and its list has no such label.
const seedScript = `
  // Claude's adapter declares a design effort of high, which main sends on the agent list.
  window.__mockAgentListOverrides = {
    claude: { designEffort: 'high' },
    codex: { found: true, path: '/usr/bin/codex', version: '1.0.0', capabilities: { supportsModelOverride: true } },
  };
  window.__mockPreConfigure(function (state) {
    var ts = new Date().toISOString();
    state.config.artifacts = { designAgent: { agent: 'claude', model: null, effort: null, permissionMode: 'plan' } };
    state.projects.push({ id: '${PROJECT_ID}', name: 'kangentic', path: '/mock/kangentic', github_url: null, default_agent: 'claude', group_id: null, position: 0, last_opened: ts, created_at: ts });
    state.DEFAULT_SWIMLANES.forEach(function (swimlane, index) {
      state.swimlanes.push(Object.assign({}, swimlane, { id: 'lane-' + index, position: index, created_at: ts }));
    });
    return { currentProjectId: '${PROJECT_ID}' };
  });
`;

test('the Design agent card: Permission follows the chosen agent, resets when the agent changes, and goes with a cleared agent', async () => {
  test.setTimeout(45_000);
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1700, height: 950 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(seedScript);
    await gotoVite(page, VITE_URL);
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
    const card = page.getByTestId('settings-card-design-agent');
    await expect(async () => {
      if (!(await page.getByTestId('settings-panel').isVisible())) await page.getByTestId('settings-button').click();
      await page.getByTestId('settings-tab-artifacts').click({ timeout: 2000 });
      await expect(card).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 12_000 });

    const agent = page.getByTestId('design-agent-setting-agent');
    const model = page.getByTestId('design-agent-setting-model');
    const permission = page.getByTestId('design-agent-setting-permission');
    const storedPermission = () => page.evaluate(async () => (await window.electronAPI.config.getGlobal()).artifacts?.designAgent?.permissionMode ?? null);

    await test.step('a chosen agent shows its Model and its stored Permission', async () => {
      await expect(agent).toHaveValue('Claude Code');
      await expect(model).toBeVisible();
      await expect(permission).toHaveValue('Plan (Read-Only)');
      expect(await storedPermission()).toBe('plan');
    });

    await test.step('an unset Effort shows the adapter\'s design effort as its default, and a pick replaces it', async () => {
      const effort = page.getByTestId('design-agent-setting-effort');
      const storedEffort = () => page.evaluate(async () => (await window.electronAPI.config.getGlobal()).artifacts?.designAgent?.effort ?? null);
      await expect(effort).toHaveValue('');
      await expect(effort).toHaveAttribute('placeholder', 'high');
      expect(await storedEffort()).toBeNull();
      await effort.click();
      await page.getByTestId('design-agent-setting-effort-option-low').click();
      await expect(effort).toHaveValue('low');
      await expect.poll(storedEffort).toBe('low');
      // Clearing the pick returns to the default rather than to a stored level.
      await card.getByRole('button', { name: 'Clear' }).nth(1).click();
      await expect(effort).toHaveValue('');
      await expect(effort).toHaveAttribute('placeholder', 'high');
      await expect.poll(storedEffort).toBeNull();
      // Clear leaves the list open, and it covers the Permissions field below.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('design-agent-setting-effort-menu')).toBeHidden();
    });

    await test.step('picking Permission stores it', async () => {
      await permission.click();
      await page.getByTestId('design-agent-setting-permission-option-acceptEdits').click();
      await expect(permission).toHaveValue('Accept Edits');
      await expect.poll(storedPermission).toBe('acceptEdits');
    });

    await test.step('changing the agent drops the stored mode, so the new agent\'s list decides', async () => {
      await agent.click();
      await page.getByTestId('design-agent-setting-agent-option-codex').click();
      await expect(agent).toHaveValue('Codex CLI');
      await expect.poll(storedPermission).toBeNull();
      // Bypass is what the Design agent defaults to, and Codex offers it as Full Access.
      await expect(permission).toHaveValue('Full Access');
      // Codex has no model of its own for designs, and the row is optional, so it asks for nothing.
      await expect(model).toHaveAttribute('placeholder', 'Agent default');
    });

    await test.step('clearing the agent hands the design to the task\'s agent and hides the rows', async () => {
      await card.getByRole('button', { name: 'Clear' }).first().click();
      await expect(agent).toHaveValue('');
      await expect(permission).toHaveCount(0);
      await expect(model).toHaveCount(0);
    });
  } finally {
    await browser.close();
  }
});

// Detecting the installed agents takes seconds after a launch. "Task's agent" is what an unset
// Design agent means, so showing it for a stored one tells the user the wrong agent draws.
test('the Design agent card: a stored agent never reads as the task\'s agent while agents are detected', async () => {
  test.setTimeout(45_000);
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1700, height: 950 } })).newPage();
    await page.addInitScript({ path: MOCK_SCRIPT });
    await page.addInitScript(seedScript);
    await page.addInitScript(`
      const listAgents = window.electronAPI.agents.list;
      const detected = new Promise((resolve) => { window.__finishAgentDetection = resolve; });
      window.electronAPI.agents.list = async (...listArguments) => { await detected; return listAgents(...listArguments); };
    `);
    await gotoVite(page, VITE_URL);
    await page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
    const agent = page.getByTestId('design-agent-setting-agent');
    await expect(async () => {
      if (!(await page.getByTestId('settings-panel').isVisible())) await page.getByTestId('settings-button').click();
      await page.getByTestId('settings-tab-artifacts').click({ timeout: 2000 });
      await expect(agent).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 12_000 });

    await expect(agent).toHaveAttribute('placeholder', 'Checking...');
    await page.evaluate(() => (window as unknown as { __finishAgentDetection: () => void }).__finishAgentDetection());
    await expect(agent).toHaveValue('Claude Code');
    await expect(agent).toHaveAttribute('placeholder', "Task's agent");
  } finally {
    await browser.close();
  }
});
