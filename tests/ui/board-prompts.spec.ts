import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { BUILT_IN_BOARD_PROMPT_ID } from '../../src/shared/board-prompts';
import type { SpawnTransientSessionInput } from '../../src/shared/types';
import { APP_WINDOW_FLOOR, gotoVite, waitForViteReady } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const LONG_PROMPT = 'Plan the next release, including all dependencies and the support handoff';

async function boot(page: Page, options: { detached?: boolean; detachedHost?: boolean; holdStart?: boolean; full?: boolean; locale?: string } = {}) {
  await waitForViteReady();
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(({ detached, detachedHost, holdStart, full, locale, longName }) => {
    const mock = window as typeof window & {
      __mockPreConfigure: (seed: (state: {
        projects: Array<Record<string, unknown>>;
        config: Record<string, unknown>;
        projectConfigs: Record<string, unknown>;
        sessions: Array<Record<string, unknown>>;
      }) => { currentProjectId: string }) => void;
      __mockFirePopOutChanged: (keys: string[]) => void;
      __releasePromptStart?: () => void;
    };
    mock.__mockPreConfigure((state) => {
      const now = new Date().toISOString();
      state.config.displayLanguage = locale ?? 'en';
      state.config.hasAnsweredLanguageSuggestion = true;
      for (const [id, name] of [['project-a', 'Board Alpha'], ['project-b', 'Board Beta']]) {
        state.projects.push({
          id, name, path: `/mock/${id}`, github_url: null,
          default_agent: 'claude', last_opened: now, created_at: now,
        });
        state.projectConfigs[`/mock/${id}`] = {
          boardPrompts: {
            custom: [
              { id: `pin-${id}`, name: longName, body: `First line\nSecond line ${id}`, icon: 'layers', pin: 'label' },
              { id: `second-${id}`, name: 'Review dependencies', body: 'Take a look.', icon: 'git-fork', pin: 'icon' },
            ],
          },
        };
      }
      if (full) {
        for (let index = 1; index <= 4; index++) {
          state.sessions.push({
            id: `existing-${index}`, taskId: `existing-${index}`, projectId: 'project-a',
            status: 'running', cwd: '/mock/project-a', startedAt: now, transient: true,
            commandTerminalSlot: `slot-${index}`, commandTerminalBranch: 'main',
          });
        }
      }
      return { currentProjectId: 'project-a' };
    });
    if (detached) mock.__mockFirePopOutChanged(['command-terminal:project-a']);
    if (detachedHost) {
      window.electronAPI.popOut.descriptor = {
        kind: 'command-terminal',
        params: { projectId: 'project-a', projectName: 'Board Alpha' },
      };
    }
    if (holdStart) {
      const spawn = window.electronAPI.sessions.spawnTransient;
      window.electronAPI.sessions.spawnTransient = (input) => new Promise((resolve, reject) => {
        mock.__releasePromptStart = () => { void spawn(input).then(resolve, reject); };
      });
    }
  }, { ...options, longName: LONG_PROMPT });
  await gotoVite(page, VITE_URL);
  await expect(page.getByTestId(options.detachedHost ? 'command-terminal-detached' : 'board-prompt-pin-pin-project-a'))
    .toBeVisible({ timeout: 15_000 });
}

function spawnCalls(page: Page): Promise<SpawnTransientSessionInput[]> {
  return page.evaluate(() => (window as typeof window & {
    __mockSpawnTransientCalls?: SpawnTransientSessionInput[];
  }).__mockSpawnTransientCalls ?? []);
}

test('opens and dismisses the portaled picker by keyboard and runs the built-in once', async ({ page }) => {
  await boot(page);
  const picker = page.getByTestId('board-prompts-picker');
  const menu = page.getByTestId('board-prompts-menu');
  const builtIn = page.getByRole('menuitem', { name: 'Plan a workflow' });
  await picker.focus();
  await page.keyboard.press('ArrowDown');
  await expect(builtIn).toBeFocused();
  expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true);
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: 'Review dependencies' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  await expect(picker).toHaveAttribute('aria-expanded', 'false');

  await picker.press('Enter');
  await expect(builtIn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-terminal-window')).toHaveAttribute('data-command-slot', 'slot-1');
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: BUILT_IN_BOARD_PROMPT_ID }]);
});

test('a direct pin preserves its project across a switch and shares the pending guard', async ({ page }) => {
  await boot(page, { holdStart: true });
  const pin = page.getByTestId('board-prompt-pin-pin-project-a');
  await pin.dblclick();
  await expect(pin).toHaveAttribute('aria-busy', 'true');
  await page.evaluate(async () => {
    const mock = window as typeof window & {
      __zustandStores: { project: { getState: () => { openProject: (id: string) => Promise<unknown> } } };
    };
    await mock.__zustandStores.project.getState().openProject('project-b');
  });
  await expect(page.getByTestId('board-prompt-pin-pin-project-b')).toBeVisible();
  await expect(pin).toHaveCount(0);
  await page.evaluate(() => {
    (window as typeof window & { __releasePromptStart: () => void }).__releasePromptStart();
  });
  await expect.poll(() => spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'pin-project-a' }]);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await expect(page.getByTestId('quick-session-button')).toHaveAttribute('data-count', '0');
});

test('a pending prompt leaves a subsequently opened cross-project page alone', async ({ page }) => {
  await boot(page, { holdStart: true });
  const pin = page.getByTestId('board-prompt-pin-pin-project-a');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-busy', 'true');
  const usage = page.getByRole('button', { name: 'Usage Stats' });
  await usage.click();
  await expect(page.getByTestId('stats-page')).toBeVisible();
  await expect(page.getByTestId('board-prompts-picker')).toHaveCount(0);
  await page.evaluate(() => {
    (window as typeof window & { __releasePromptStart: () => void }).__releasePromptStart();
  });
  await expect.poll(() => page.evaluate(async () => (
    (await window.electronAPI.sessions.list()).filter((session) => session.projectId === 'project-a' && session.transient).length
  ))).toBe(1);
  await expect(page.getByTestId('stats-page')).toBeVisible();
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await usage.click();
  await expect(pin).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByTestId('quick-session-button')).toHaveAttribute('data-count', '1');
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'pin-project-a' }]);
});

test('hands the allocated session to the already detached window', async ({ page }) => {
  await boot(page, { detached: true });
  await page.getByTestId('board-prompt-pin-pin-project-a').click();
  await expect.poll(async () => page.evaluate(() => {
    const mock = window as typeof window & {
      __mockPopOut: { getCalls: () => Array<{ type: string; kind: string; params: { projectId: string; focusSessionId?: string } }> };
    };
    return mock.__mockPopOut.getCalls().find((call) => call.kind === 'command-terminal' && call.type === 'focus');
  })).toMatchObject({ params: { projectId: 'project-a', focusSessionId: expect.any(String) } });
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'pin-project-a' }]);
});

test('an open detached host adds and focuses the supplied slot without another spawn', async ({ page }) => {
  await boot(page, { detached: true, detachedHost: true });
  await expect.poll(() => spawnCalls(page)).toEqual([expect.objectContaining({ projectId: 'project-a', slot: 'slot-1' })]);
  const slot = await page.evaluate(async () => {
    const result = await window.electronAPI.sessions.spawnTransient({ projectId: 'project-a', boardPromptId: 'pin-project-a' });
    await window.electronAPI.popOut.focus('command-terminal', {
      projectId: 'project-a',
      projectName: 'Board Alpha',
      focusSessionId: result.session.id,
    });
    return result.slot;
  });
  expect(slot).toBe('slot-2');
  const chosen = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-2"]');
  await expect(chosen).toBeVisible();
  await expect(chosen.locator('.xterm-helper-textarea')).toBeFocused();
  expect(await spawnCalls(page)).toHaveLength(2);
});

test('a full project keeps its count and does not open the panel when a prompt is refused', async ({ page }) => {
  await boot(page, { full: true });
  await page.getByTestId('board-prompt-pin-pin-project-a').click();
  await expect(page.getByText("Couldn't run Board Prompt")).toBeVisible();
  await expect(page.getByTestId('quick-session-button')).toHaveAttribute('data-count', '4');
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await expect(page.getByTestId('board-prompt-pin-pin-project-a')).toHaveAttribute('aria-busy', 'false');
});

test('fits the narrow title bar and keeps both pin names reachable', async ({ page }) => {
  await boot(page, { locale: 'ru' });
  await expect(page.getByTestId('board-prompt-pin-second-project-a')).toBeVisible();
  await expect(page.getByTestId('board-prompt-pin-pin-project-a').getByText(LONG_PROMPT)).toBeVisible();
  await page.setViewportSize(APP_WINDOW_FLOOR);
  const first = page.getByTestId('board-prompt-pin-pin-project-a');
  await expect(first).toHaveAccessibleName(LONG_PROMPT);
  await expect(first.getByText(LONG_PROMPT)).not.toBeVisible();
  await expect(page.getByTestId('board-prompt-pin-second-project-a')).not.toBeVisible();
  const order = await page.evaluate(() => {
    const rect = (id: string) => document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
    const name = rect('titlebar-project-name');
    const picker = rect('board-prompts-picker');
    const pin = rect('board-prompt-pin-pin-project-a');
    const terminal = rect('quick-session-button');
    return [
      name.right <= picker.left + 1,
      picker.right <= pin.left + 1,
      pin.right <= terminal.left + 1,
      terminal.right <= window.innerWidth + 1,
    ];
  });
  expect(order).toEqual([true, true, true, true]);
  await page.getByTestId('board-prompts-picker').click();
  await expect(page.getByRole('menuitem', { name: 'Review dependencies' })).toBeVisible();
});
