/**
 * The Prompts menu in a browser: the board toolbar's menu starts a prompt in a
 * new Command Terminal, and a task's header button, a task's menu and a
 * Command Terminal's menu send one to a running agent. What only a browser
 * proves: the portaled menu's keyboard and focus, the start's project held
 * across a switch, the detached panel hand-off, and which send shows a toast.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import { starterPromptId } from '../../src/shared/board/board-prompts';
import type { SpawnTransientSessionInput } from '../../src/shared/types';
import { gotoVite, waitForViteReady, openCommandTerminal, settleFrames, toastCountRightNow } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;
const RUNNING_TASK_ID = 'task-prompts-running';
const IDLE_TASK_ID = 'task-prompts-idle';
const DONE_TASK_ID = 'task-prompts-done';

const STARTER_IDS = ['review-board', 'right-size-models', 'review-backlog', 'suggest-prompts'] as const;

async function boot(page: Page, options: { detached?: boolean; detachedHost?: boolean; holdStart?: boolean; holdDelivery?: boolean; liveTerminals?: number; queuedTerminal?: boolean; emptyList?: boolean } = {}) {
  await waitForViteReady();
  // The saved prompts are read when the mock loads, so they are seeded ahead of it. Each project
  // keeps the four starters as shipped plus two prompts of its own in the Team file; an empty list
  // has every starter removed and none of its own.
  await page.addInitScript(({ emptyList, starterIds }) => {
    const files: Record<string, { team: Array<Record<string, unknown>>; local: Array<Record<string, unknown>> }> = {};
    for (const id of ['project-a', 'project-b']) {
      files[`/mock/${id}`] = emptyList
        ? { team: starterIds.map((starter) => ({ starter, removed: true })), local: [] }
        : {
          team: [
            { id: `release-${id}`, name: 'Plan the release', message: `First line\nSecond line ${id}`, icon: 'layers' },
            { id: `deps-${id}`, name: 'Review dependencies', message: 'Take a look.', icon: 'git-fork' },
          ],
          local: [],
        };
    }
    window.__mockBoardPromptFiles = files;
  }, { emptyList: options.emptyList === true, starterIds: [...STARTER_IDS] });
  await page.addInitScript({ path: MOCK_SCRIPT });
  await page.addInitScript(({ detached, detachedHost, holdStart, holdDelivery, liveTerminals, queuedTerminal, runningTaskId, idleTaskId, doneTaskId }) => {
    const mock = window as typeof window & {
      __mockPreConfigure: (seed: (state: {
        projects: Array<Record<string, unknown>>;
        config: Record<string, unknown>;
        projectConfigs: Record<string, unknown>;
        sessions: Array<Record<string, unknown>>;
        swimlanes: Array<Record<string, unknown>>;
        tasks: Array<Record<string, unknown>>;
        DEFAULT_SWIMLANES: Array<Record<string, unknown>>;
      }) => { currentProjectId: string }) => void;
      __mockFirePopOutChanged: (keys: string[]) => void;
      __releasePromptStart?: () => void;
      __failPromptDelivery?: (message: string) => void;
    };
    mock.__mockPreConfigure((state) => {
      const now = new Date().toISOString();
      state.config.hasAnsweredLanguageSuggestion = true;
      for (const [id, name] of [['project-a', 'Board Alpha'], ['project-b', 'Board Beta']]) {
        state.projects.push({
          id, name, path: `/mock/${id}`, github_url: null,
          default_agent: 'claude', last_opened: now, created_at: now,
        });
      }
      const laneIds: Record<string, string> = {};
      state.DEFAULT_SWIMLANES.forEach((swimlane, index) => {
        const laneId = `lane-prompts-${index}`;
        laneIds[String(swimlane.name)] = laneId;
        state.swimlanes.push({ ...swimlane, id: laneId, position: index, created_at: now });
      });
      for (const [taskId, title, position] of [[runningTaskId, 'Running task', 0], [idleTaskId, 'Idle task', 1]] as const) {
        state.tasks.push({
          id: taskId, title, description: '', swimlane_id: laneIds['Code Review'], position,
          agent: null, session_id: null, worktree_path: null, branch_name: null, pr_number: null, pr_url: null,
          base_branch: null, archived_at: null, created_at: now, updated_at: now,
        });
      }
      state.tasks.push({
        id: doneTaskId, title: 'Finished task', description: '', swimlane_id: laneIds['Done'], position: 0,
        agent: null, session_id: null, worktree_path: null, branch_name: null, pr_number: null, pr_url: null,
        base_branch: null, archived_at: null, created_at: now, updated_at: now,
      });
      state.sessions.push({
        id: 'session-prompts-running', taskId: runningTaskId, projectId: 'project-a',
        pid: 4242, status: 'running', shell: 'bash', cwd: '/mock/project-a', startedAt: now, exitCode: null, resuming: false,
      });
      if (queuedTerminal) {
        // A restored terminal waiting at the session cap: it holds its slot and has no PTY yet.
        state.sessions.push({
          id: 'queued-terminal', taskId: 'tag-queued-terminal', projectId: 'project-a',
          pid: 4343, status: 'queued', shell: 'bash', cwd: '/mock/project-a', startedAt: now, exitCode: null, resuming: true,
          transient: true, commandTerminalSlot: 'slot-1', commandTerminalBranch: 'main',
        });
      }
      if (liveTerminals) {
        for (let index = 1; index <= liveTerminals; index++) {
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
    if (holdDelivery) {
      // A prompt that has to be typed in: main announces the terminal, and answers the start only
      // once the prompt is delivered. A start with no prompt is answered at once.
      const spawn = window.electronAPI.sessions.spawnTransient;
      window.electronAPI.sessions.spawnTransient = async (input) => {
        const result = await spawn(input);
        if (!input.boardPromptId) return result;
        return new Promise((resolve, reject) => {
          mock.__releasePromptStart = () => resolve(result);
          mock.__failPromptDelivery = (message) => reject(new Error(message));
        });
      };
    }
  }, { queuedTerminal: false, ...options, runningTaskId: RUNNING_TASK_ID, idleTaskId: IDLE_TASK_ID, doneTaskId: DONE_TASK_ID });
  await gotoVite(page, VITE_URL);
  await expect(page.getByTestId(options.detachedHost ? 'command-terminal-detached' : 'board-prompts-picker'))
    .toBeVisible({ timeout: 15_000 });
}

function spawnCalls(page: Page): Promise<SpawnTransientSessionInput[]> {
  return page.evaluate(() => (window as typeof window & {
    __mockSpawnTransientCalls?: SpawnTransientSessionInput[];
  }).__mockSpawnTransientCalls ?? []);
}

function releasePromptStart(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as typeof window & { __releasePromptStart: () => void }).__releasePromptStart();
  });
}

/**
 * Holds main's restore wait, as a boot's restore does, so the panel's open waits on it.
 * `releaseRestore` answers it inside the caller's own task, so what a test does in the
 * same task is in place when the open goes on.
 */
function holdRestore(page: Page): Promise<void> {
  return page.evaluate(() => {
    const held = window as typeof window & { __releaseRestore?: () => void };
    const waiting: Array<(restored: boolean) => void> = [];
    held.__releaseRestore = () => { for (const answer of waiting.splice(0)) answer(true); };
    window.electronAPI.sessions.waitForCommandTerminalRestore = () => ({
      then: (answer: (restored: boolean) => void) => { waiting.push(answer); },
    }) as unknown as Promise<boolean>;
  });
}

function releaseRestore(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as typeof window & { __releaseRestore: () => void }).__releaseRestore();
  });
}

function hidePanel(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as unknown as {
      __zustandStores: { session: { getState: () => { requestHideCommandBar: () => void } } };
    }).__zustandStores.session.getState().requestHideCommandBar();
  });
}

function switchProject(page: Page, projectId: string): Promise<void> {
  return page.evaluate(async (id) => {
    await (window as unknown as {
      __zustandStores: { project: { getState: () => { openProject: (projectId: string) => Promise<unknown> } } };
    }).__zustandStores.project.getState().openProject(id);
  }, projectId);
}

/** The terminal and branch the store pairs with project A's first slot. */
function firstSlotEntry(page: Page): Promise<{ sessionId: string; branch: string | null } | undefined> {
  return page.evaluate(() => (window as unknown as {
    __zustandStores: { session: { getState: () => {
      transientSessions: Record<string, { sessionId: string; branch: string | null }>;
    } } };
  }).__zustandStores.session.getState().transientSessions['project-a::slot-1']);
}

/** The agent in slot 1 is on screen, which lifts the terminal's starting cover. */
function showAgentInFirstTerminal(page: Page): Promise<void> {
  return page.evaluate(() => {
    const mock = window as unknown as {
      __mockFireFirstOutput: (sessionId: string) => void;
      __zustandStores: { session: { getState: () => { transientSessions: Record<string, { sessionId: string }> } } };
    };
    mock.__mockFireFirstOutput(mock.__zustandStores.session.getState().transientSessions['project-a::slot-1'].sessionId);
  });
}

/** Records whether the empty panel's New conversation target is ever drawn, for a frame included. */
async function watchForStartTarget(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(() => {
    const watched = window as typeof window & { __sawStartTarget?: boolean };
    watched.__sawStartTarget = false;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="command-terminal-start-new"]')) watched.__sawStartTarget = true;
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => (window as typeof window & { __sawStartTarget?: boolean }).__sawStartTarget === true);
}

/** Open a prompt from the toolbar menu by its id. */
async function pickFromToolbar(page: Page, promptId: string): Promise<void> {
  await page.getByTestId('board-prompts-picker').click();
  await page.getByTestId(`board-prompt-option-${promptId}`).click();
}

async function openTaskDetail(page: Page, taskId: string): Promise<void> {
  await page.evaluate((id) => {
    const stores = (window as unknown as {
      __zustandStores: { session: { getState: () => { setDetailTaskId: (taskId: string) => void } } };
    }).__zustandStores;
    stores.session.getState().setDetailTaskId(id);
  }, taskId);
  // A second open adds a window beside the first, and the newest is last.
  await expect(page.getByTestId('task-detail-dialog').last()).toBeVisible();
}

/** A narrow header folds Prompts into the window menu, so the window takes the full width. */
async function openMaximizedTaskDetail(page: Page, taskId: string): Promise<void> {
  await openTaskDetail(page, taskId);
  await page.getByTestId('task-detail-dialog').last().getByTestId('task-detail-maximize').click();
}

/** Saves enough prompts that a list of them all would be taller than any menu. */
async function addExtraPrompts(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (let index = 1; index <= 8; index++) {
      await window.electronAPI.boardConfig.applyPromptChange('/mock/project-a', {
        kind: 'create', prompt: { id: `extra-${index}`, name: `Extra ${index}`, body: 'Extra.', icon: 'layers' }, scope: 'team',
      });
    }
  });
}

/** Whether an open Prompts flyout keeps within the top and bottom edges of the menu it belongs to. */
function staysInsideItsMenu(flyout: Locator): Promise<boolean> {
  return flyout.evaluate((element) => {
    const within = element.getBoundingClientRect();
    const bounds = element.parentElement!.closest('[role="menu"]')!.getBoundingClientRect();
    return within.top >= bounds.top - 1 && within.bottom <= bounds.bottom + 1;
  });
}

function taskSends(page: Page): Promise<Array<{ taskId: string; promptId: string; projectId: string | null }>> {
  return page.evaluate(() => (window as typeof window & {
    __mockSendBoardPromptCalls?: Array<{ taskId: string; promptId: string; projectId: string | null }>;
  }).__mockSendBoardPromptCalls ?? []);
}

test('opens and dismisses the portaled toolbar menu by keyboard and starts the built-in once', async ({ page }) => {
  await boot(page);
  const picker = page.getByTestId('board-prompts-picker');
  const menu = page.getByTestId('board-prompts-menu');
  const builtIn = page.getByRole('menuitem', { name: 'Review my board' });
  await picker.focus();
  await page.keyboard.press('ArrowDown');
  await expect(builtIn).toBeFocused();
  expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true);
  // The list ends in Manage prompts, below a divider, so End lands there.
  await page.keyboard.press('End');
  await expect(page.getByTestId('board-prompt-option-manage')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker).toBeFocused();
  await expect(picker).toHaveAttribute('aria-expanded', 'false');

  await picker.press('Enter');
  await expect(builtIn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('command-terminal-window')).toHaveAttribute('data-command-slot', 'slot-1');
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', slot: 'slot-1', boardPromptId: starterPromptId('review-board') }]);
});

/** Settings is open on the Prompts tab for the project the menu belonged to. */
async function expectPromptSettingsOpen(page: Page, projectPath: string): Promise<void> {
  await expect(page.getByTestId('settings-card-boardPrompts')).toBeVisible();
  await expect(page.getByTestId('settings-project-switcher')).toHaveValue(projectPath);
}

test('Manage prompts in the toolbar menu and in a kebab flyout opens Settings on Prompts', async ({ page }) => {
  await boot(page);
  await page.getByTestId('board-prompts-picker').click();
  const menu = page.getByTestId('board-prompts-menu');
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toBeVisible();
  await page.getByTestId('board-prompt-option-manage').click();
  await expect(menu).toHaveCount(0);
  await expectPromptSettingsOpen(page, '/mock/project-a');
  expect(await spawnCalls(page)).toEqual([]);

  // The same row ends a task's ... menu flyout, and opens the same tab.
  await page.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);
  await openTaskDetail(page, IDLE_TASK_ID);
  await page.locator('[data-testid="task-detail-dialog"] [aria-label="Actions"]').last().click();
  await page.getByTestId('kebab-prompts').hover();
  await page.getByTestId('kebab-prompt-manage').click();
  await expectPromptSettingsOpen(page, '/mock/project-a');
  expect(await taskSends(page)).toEqual([]);
});

test('an empty list says there are no prompts and still leads to Manage prompts', async ({ page }) => {
  await boot(page, { emptyList: true });
  await page.getByTestId('board-prompts-picker').click();
  await expect(page.getByTestId('board-prompt-option-empty')).toHaveText('No prompts yet');
  await expect(page.getByTestId('board-prompts-menu').getByRole('menuitem')).toHaveCount(1);
  // The toolbar's chevron names nothing, so its menu does.
  await expect(page.getByTestId('board-prompts-menu-heading')).toHaveText('Prompts');
  await expect(page.getByTestId('board-prompt-option-manage')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('board-prompts-menu')).toHaveCount(0);

  // The ... menu keeps its Prompts row for an empty list: its flyout says so and leads to Settings.
  await openTaskDetail(page, IDLE_TASK_ID);
  await page.locator('[data-testid="task-detail-dialog"] [aria-label="Actions"]').last().click();
  await page.getByTestId('kebab-prompts').hover();
  await expect(page.getByTestId('kebab-prompt-empty')).toHaveText('No prompts yet');
  await expect(page.getByTestId('kebab-prompt-manage')).toBeVisible();
});

test('a picked prompt opens the panel on its starting terminal at once', async ({ page }) => {
  await boot(page, { holdStart: true });
  const sawStartTarget = await watchForStartTarget(page);
  await pickFromToolbar(page, 'release-project-a');
  // The start has not answered, so nothing but the pick itself can have opened these.
  await expect(page.getByTestId('command-terminal-window')).toHaveAttribute('data-command-slot', 'slot-1');
  await expect(page.getByText('Starting Command Terminal...')).toBeVisible();
  expect(await spawnCalls(page)).toEqual([]);
  await releasePromptStart(page);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '1');
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', slot: 'slot-1', boardPromptId: 'release-project-a' }]);
  expect(await sawStartTarget()).toBe(false);
});

test('a prompt still being delivered shows its terminal, and the agent once it is on screen', async ({ page }) => {
  await boot(page, { holdDelivery: true });
  await pickFromToolbar(page, 'release-project-a');
  const terminal = page.getByTestId('command-terminal-window');
  await expect(page.getByText('Starting Command Terminal...')).toBeVisible();
  // The pane mounts under the cover, so its fit sizes the terminal before the agent draws.
  await expect(terminal.locator('.xterm')).toHaveCount(1);
  await showAgentInFirstTerminal(page);
  await expect(page.getByText('Starting Command Terminal...')).toHaveCount(0);

  // A Stop meanwhile is the user's own end: main then refuses the start, and nothing says it failed.
  await terminal.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await page.evaluate(async () => {
    (window as typeof window & { __failPromptDelivery: (message: string) => void })
      .__failPromptDelivery('The Command Terminal closed before its prompt could be confirmed.');
    // The rejection is handled in microtasks, all of them ahead of this timer.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settleFrames(page);
  expect(await toastCountRightNow(page, "Couldn't run the prompt")).toBe(0);
});

test('a start that fails says so and leaves no empty terminal behind', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    window.electronAPI.sessions.spawnTransient = async () => { throw new Error('That prompt is no longer saved in this project.'); };
  });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByText("Couldn't run the prompt")).toBeVisible();
  await expect(page.getByTestId('command-terminal-window')).toHaveCount(0);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
});

test('a prompt whose slot another terminal just took runs in the next one', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const spawn = window.electronAPI.sessions.spawnTransient;
    window.electronAPI.sessions.spawnTransient = async (input) => {
      if (input.slot === 'slot-1') {
        throw new Error("Error invoking remote method 'session:spawnTransient': CommandTerminalSlotTakenError: Command Terminal 1 is already running.");
      }
      return spawn(input);
    };
  });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByTestId('command-terminal-window')).toHaveAttribute('data-command-slot', 'slot-2');
  await expect.poll(() => spawnCalls(page)).toEqual([{ projectId: 'project-a', slot: 'slot-2', boardPromptId: 'release-project-a' }]);
  // Read once: a retrying count would outlast the toast and pass either way.
  await settleFrames(page);
  expect(await toastCountRightNow(page, "Couldn't run the prompt")).toBe(0);
});

test('a prompt picked while the panel waits runs in its own project after a switch', async ({ page }) => {
  await boot(page);
  // A boot's restore holds the panel, so the switch lands before it can take the prompt.
  await page.evaluate(() => {
    window.electronAPI.sessions.waitForCommandTerminalRestore = () => new Promise(() => {});
  });
  await pickFromToolbar(page, 'release-project-a');
  expect(await spawnCalls(page)).toEqual([]);
  await page.evaluate(async () => {
    const mock = window as typeof window & {
      __zustandStores: { project: { getState: () => { openProject: (id: string) => Promise<unknown> } } };
    };
    await mock.__zustandStores.project.getState().openProject('project-b');
  });
  await expect.poll(() => spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'release-project-a' }]);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '0');
});

test('a prompt whose panel never comes up runs once, in the background', async ({ page }) => {
  await boot(page);
  await holdRestore(page);
  const panel = page.getByTestId('command-terminal-panel');
  const runningCount = page.getByTestId('board-command-terminal');
  // A start in the background names no slot: main picks it.
  const inBackground = (promptId: string) => ({ projectId: 'project-a', boardPromptId: promptId });

  await test.step('the panel is hidden in the same project while its open waits', async () => {
    await pickFromToolbar(page, 'release-project-a');
    expect(await spawnCalls(page)).toEqual([]);
    await hidePanel(page);
    await expect.poll(() => spawnCalls(page)).toEqual([inBackground('release-project-a')]);
    await releaseRestore(page);
    await expect(runningCount).toHaveAttribute('data-count', '1');
    await settleFrames(page);
    await expect(panel).toHaveCount(0);
    expect(await spawnCalls(page)).toHaveLength(1);
  });

  await test.step('a page that spans projects opens while the open waits', async () => {
    await pickFromToolbar(page, 'deps-project-a');
    // Answered in the same task as the page opens, so the open itself has to see the page,
    // ahead of the hide the page asks for once it has rendered.
    await page.evaluate(() => {
      const held = window as unknown as {
        __releaseRestore: () => void;
        __zustandStores: { usageDashboard: { getState: () => { open: () => void } } };
      };
      held.__zustandStores.usageDashboard.getState().open();
      held.__releaseRestore();
    });
    await expect.poll(() => spawnCalls(page)).toEqual([inBackground('release-project-a'), inBackground('deps-project-a')]);
    await settleFrames(page);
    await expect(page.getByTestId('stats-page')).toBeVisible();
    await expect(panel).toHaveCount(0);
    expect(await spawnCalls(page)).toHaveLength(2);
    await page.getByTestId('app-rail-projects').click();
    await expect(page.getByTestId('stats-page')).toHaveCount(0);
  });

  await test.step('the Command Terminal moves to a window of its own while the open waits', async () => {
    await pickFromToolbar(page, starterPromptId('review-board'));
    await page.evaluate(() => {
      (window as typeof window & { __mockFirePopOutChanged: (keys: string[]) => void })
        .__mockFirePopOutChanged(['command-terminal:project-a']);
    });
    await releaseRestore(page);
    await expect.poll(() => spawnCalls(page)).toEqual([
      inBackground('release-project-a'), inBackground('deps-project-a'), inBackground(starterPromptId('review-board')),
    ]);
    await settleFrames(page);
    await expect(panel).toHaveCount(0);
    expect(await spawnCalls(page)).toHaveLength(3);
  });
});

test('a second prompt picked while the first waits runs in a terminal of its own', async ({ page }) => {
  await boot(page);
  await holdRestore(page);
  await pickFromToolbar(page, 'release-project-a');
  await pickFromToolbar(page, 'deps-project-a');
  expect(await spawnCalls(page)).toEqual([]);
  await releaseRestore(page);
  await expect(page.getByTestId('command-terminal-window')).toHaveCount(2);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '2');
  await settleFrames(page);
  expect(await spawnCalls(page)).toEqual([
    { projectId: 'project-a', slot: 'slot-1', boardPromptId: 'release-project-a' },
    { projectId: 'project-a', slot: 'slot-2', boardPromptId: 'deps-project-a' },
  ]);
});

test('prompts still waiting count toward the cap of four terminals', async ({ page }) => {
  await boot(page, { liveTerminals: 3 });
  await holdRestore(page);
  await pickFromToolbar(page, 'release-project-a');
  await pickFromToolbar(page, 'deps-project-a');
  // Refused at the pick, while the panel is still waiting.
  await expect(page.getByText('Stop a terminal first.')).toBeVisible();
  await releaseRestore(page);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '4');
  await settleFrames(page);
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', slot: 'slot-4', boardPromptId: 'release-project-a' }]);
});

test('a prompt left with no free slot when the panel comes up says so and starts nothing', async ({ page }) => {
  await boot(page, { liveTerminals: 3 });
  await holdRestore(page);
  await pickFromToolbar(page, 'release-project-a');
  const refused = page.getByText('Stop a terminal first.');
  // Three run at the pick, so it is taken. The toast below is the panel's own.
  await settleFrames(page);
  expect(await toastCountRightNow(page, 'Stop a terminal first.')).toBe(0);
  // A terminal a phone started takes the last slot while the open still waits.
  await page.evaluate(() => {
    const host = window as unknown as {
      __mockPreConfigure: (configure: (state: { sessions: unknown[] }) => void) => void;
      __zustandStores: { session: { getState: () => { upsertSession: (session: unknown) => void } } };
    };
    const row = {
      id: 'from-phone', taskId: 'from-phone', projectId: 'project-a', pid: 4242, status: 'running', shell: 'bash',
      cwd: '/mock/project-a', startedAt: new Date().toISOString(), exitCode: null, resuming: false,
      transient: true, commandTerminalSlot: 'slot-4', commandTerminalBranch: 'main',
    };
    host.__mockPreConfigure((state) => { state.sessions.push(row); });
    host.__zustandStores.session.getState().upsertSession(row);
  });
  await releaseRestore(page);
  await expect(refused).toBeVisible();
  await expect(page.getByTestId('command-terminal-window')).toHaveCount(4);
  await settleFrames(page);
  expect(await spawnCalls(page)).toEqual([]);
});

/** Picks a prompt and asks an Earlier conversation of the slot it will take, both before the panel is up. */
async function pickWithResumeWaiting(page: Page): Promise<void> {
  await holdRestore(page);
  await pickFromToolbar(page, 'release-project-a');
  await page.evaluate(() => {
    (window as unknown as {
      __zustandStores: { session: { getState: () => {
        requestCommandTerminalResume: (projectId: string, slot: string, agentSessionId: string) => void;
      } } };
    }).__zustandStores.session.getState().requestCommandTerminalResume('project-a', 'slot-1', 'earlier-conversation');
  });
  await releaseRestore(page);
}

test('a prompt starts ahead of an Earlier conversation waiting on its slot', async ({ page }) => {
  await boot(page);
  await pickWithResumeWaiting(page);
  await expect(page.getByTestId('command-terminal-window')).toHaveCount(2);
  await expect.poll(() => spawnCalls(page)).toEqual([
    { projectId: 'project-a', slot: 'slot-1', boardPromptId: 'release-project-a' },
    { projectId: 'project-a', slot: 'slot-2', resumeAgentSessionId: 'earlier-conversation' },
  ]);
});

test('a refused slot moves a prompt and the conversation waiting with it, and keeps both', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const spawn = window.electronAPI.sessions.spawnTransient;
    window.electronAPI.sessions.spawnTransient = async (input) => {
      if (input.slot === 'slot-1') {
        throw new Error("Error invoking remote method 'session:spawnTransient': CommandTerminalSlotTakenError: Command Terminal 1 is already running.");
      }
      return spawn(input);
    };
  });
  await pickWithResumeWaiting(page);
  await expect.poll(() => spawnCalls(page)).toEqual([
    { projectId: 'project-a', slot: 'slot-2', boardPromptId: 'release-project-a' },
    { projectId: 'project-a', slot: 'slot-3', resumeAgentSessionId: 'earlier-conversation' },
  ]);
  await expect(page.getByTestId('command-terminal-window')).toHaveCount(2);
});

test('a prompt delivered after a branch switch leaves the new terminal in place', async ({ page }) => {
  await boot(page, { holdDelivery: true });
  await pickFromToolbar(page, 'release-project-a');
  // The pane mounts once the window pairs with the terminal main announced.
  await expect(page.getByTestId('command-bar-terminal-pane')).toHaveCount(1);
  await showAgentInFirstTerminal(page);
  const firstSessionId = (await firstSlotEntry(page))!.sessionId;

  await page.getByTestId('branch-picker-chip').click();
  await page.locator('button:has-text("develop")').click();
  await expect.poll(async () => {
    const entry = await firstSlotEntry(page);
    return entry !== undefined && entry.sessionId !== firstSessionId;
  }).toBe(true);
  const switched = (await firstSlotEntry(page))!;
  expect(switched.branch).toBe('develop');
  const pane = page.getByTestId('command-bar-terminal-pane');
  await expect(pane).toHaveAttribute('data-session-id', switched.sessionId);

  await releasePromptStart(page);
  await settleFrames(page);
  expect(await firstSlotEntry(page)).toEqual(switched);
  await expect(pane).toHaveAttribute('data-session-id', switched.sessionId);
  expect(await page.evaluate(() => (window as unknown as {
    __zustandStores: { session: { getState: () => { sessions: Array<{ id: string }> } } };
  }).__zustandStores.session.getState().sessions.map((session) => session.id))).not.toContain(firstSessionId);
});

test('a prompt that started only partly right warns, unless another project is open', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const spawn = window.electronAPI.sessions.spawnTransient;
    const held = window as typeof window & { __holdStarts?: boolean; __heldStarts?: Array<() => void> };
    held.__holdStarts = true;
    held.__heldStarts = [];
    window.electronAPI.sessions.spawnTransient = async (input) => {
      if (held.__holdStarts) await new Promise<void>((resolve) => { held.__heldStarts!.push(resolve); });
      const result = await spawn(input);
      return input.boardPromptId?.startsWith('release-')
        ? { ...result, promptDeliveryError: true as const }
        : { ...result, checkoutError: 'The branch has uncommitted changes.' };
    };
  });
  const uncertain = 'Prompt delivery uncertain';
  const checkout = "Couldn't check out branch";

  await test.step('both starts answer after a switch to another project', async () => {
    await holdRestore(page);
    await pickFromToolbar(page, 'release-project-a');
    await pickFromToolbar(page, 'deps-project-a');
    await releaseRestore(page);
    const heldCount = () => page.evaluate(() => (window as typeof window & { __heldStarts: Array<() => void> }).__heldStarts.length);
    await expect.poll(heldCount).toBe(2);
    await switchProject(page, 'project-b');
    await page.evaluate(async () => {
      const held = window as typeof window & { __holdStarts: boolean; __heldStarts: Array<() => void> };
      held.__holdStarts = false;
      for (const release of held.__heldStarts) release();
      // Both answers are handled in microtasks, all of them ahead of this timer.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settleFrames(page);
    expect(await spawnCalls(page)).toHaveLength(2);
    expect(await toastCountRightNow(page, uncertain)).toBe(0);
    expect(await toastCountRightNow(page, checkout)).toBe(0);
    await page.evaluate(() => {
      window.electronAPI.sessions.waitForCommandTerminalRestore = async () => true;
    });
  });

  await test.step('each start warns in the project it was picked in', async () => {
    await pickFromToolbar(page, 'release-project-b');
    await expect(page.getByTestId('toast').filter({ hasText: uncertain })).toBeVisible();
    await hidePanel(page);
    await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
    await pickFromToolbar(page, 'deps-project-b');
    await expect(page.getByTestId('toast').filter({ hasText: checkout })).toContainText('The branch has uncommitted changes.');
  });
});

test('a slot refused after the panel was hidden still runs the prompt, in the background', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const spawn = window.electronAPI.sessions.spawnTransient;
    window.electronAPI.sessions.spawnTransient = (input) => {
      if (!input.slot) return spawn(input);
      return new Promise((_resolve, reject) => {
        (window as typeof window & { __refuseStart?: () => void }).__refuseStart = () => reject(new Error(
          "Error invoking remote method 'session:spawnTransient': CommandTerminalSlotTakenError: Command Terminal 1 is already running.",
        ));
      });
    };
  });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByTestId('command-terminal-window')).toBeVisible();
  await hidePanel(page);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await page.evaluate(() => {
    (window as typeof window & { __refuseStart: () => void }).__refuseStart();
  });
  await expect.poll(() => spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'release-project-a' }]);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '1');
  await settleFrames(page);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  expect(await spawnCalls(page)).toHaveLength(1);
  expect(await toastCountRightNow(page, "Couldn't run the prompt")).toBe(0);
});

test('a start keeps its project across a switch', async ({ page }) => {
  await boot(page, { holdStart: true });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByTestId('command-terminal-window')).toBeVisible();
  await page.evaluate(async () => {
    const mock = window as typeof window & {
      __zustandStores: { project: { getState: () => { openProject: (id: string) => Promise<unknown> } } };
    };
    await mock.__zustandStores.project.getState().openProject('project-b');
  });
  await releasePromptStart(page);
  await expect.poll(() => spawnCalls(page)).toEqual([{ projectId: 'project-a', slot: 'slot-1', boardPromptId: 'release-project-a' }]);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '0');
});

test('hands the started session to the already detached window', async ({ page }) => {
  await boot(page, { detached: true });
  await pickFromToolbar(page, 'release-project-a');
  await expect.poll(async () => page.evaluate(() => {
    const mock = window as typeof window & {
      __mockPopOut: { getCalls: () => Array<{ type: string; kind: string; params: { projectId: string; focusSessionId?: string } }> };
    };
    return mock.__mockPopOut.getCalls().filter((call) => call.kind === 'command-terminal' && call.type === 'focus');
    // The pick brings the window forward at once, and the start then names its terminal.
  })).toMatchObject([
    { params: { projectId: 'project-a' } },
    { params: { projectId: 'project-a', focusSessionId: expect.any(String) } },
  ]);
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  expect(await spawnCalls(page)).toEqual([{ projectId: 'project-a', boardPromptId: 'release-project-a' }]);
});

test('a start with no panel to show it in still says when it fails', async ({ page }) => {
  await boot(page, { detached: true });
  await page.evaluate(() => {
    window.electronAPI.sessions.spawnTransient = async () => { throw new Error('That prompt is no longer saved in this project.'); };
  });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByTestId('toast').filter({ hasText: "Couldn't run the prompt" })).toContainText('That prompt is no longer saved in this project.');
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
});

test('a reveal asked for the panel is cleared when the window is detached by the time it opens', async ({ page }) => {
  await boot(page, { detached: true });
  // The detached window's focus is refused (it closed a moment ago) while the store still lists it open,
  // so the start falls through to a panel reveal that `open` then finds detached.
  await page.evaluate(() => {
    const counted = window as typeof window & { __focusAttempts?: number };
    counted.__focusAttempts = 0;
    window.electronAPI.popOut.focus = async () => {
      counted.__focusAttempts = (counted.__focusAttempts ?? 0) + 1;
      return false;
    };
  });
  await pickFromToolbar(page, 'release-project-a');
  // One attempt from the pick, one from the start, one from `open` bringing the detached window forward.
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __focusAttempts?: number }).__focusAttempts)).toBe(3);
  // Nothing consumes a reveal while the panel never mounts, so `open` must clear it,
  // or the panel would show on a later re-attach.
  expect(await page.evaluate(() => (window as unknown as {
    __zustandStores: { session: { getState: () => { commandTerminalReveal: unknown } } };
  }).__zustandStores.session.getState().commandTerminalReveal)).toBeNull();
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
});

test('an open detached host adds and focuses the supplied slot without another spawn', async ({ page }) => {
  await boot(page, { detached: true, detachedHost: true });
  // With nothing running the window opens on New conversation and starts nothing.
  await page.getByTestId('command-terminal-start-new').click();
  await expect.poll(() => spawnCalls(page)).toEqual([expect.objectContaining({ projectId: 'project-a', slot: 'slot-1' })]);
  const slot = await page.evaluate(async () => {
    const result = await window.electronAPI.sessions.spawnTransient({ projectId: 'project-a', boardPromptId: 'release-project-a' });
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

test('a full project keeps its count and does not open the panel for a prompt', async ({ page }) => {
  await boot(page, { liveTerminals: 4 });
  await pickFromToolbar(page, 'release-project-a');
  await expect(page.getByText("Couldn't run the prompt")).toBeVisible();
  await expect(page.getByTestId('board-command-terminal')).toHaveAttribute('data-count', '4');
  await expect(page.getByTestId('command-terminal-panel')).toHaveCount(0);
  expect(await spawnCalls(page)).toEqual([]);
});

test('a task header send reaches a running agent with no toast, and an idle task holds it with one', async ({ page }) => {
  await boot(page);
  await openMaximizedTaskDetail(page, RUNNING_TASK_ID);
  await page.getByTestId('task-prompts-button').click();
  const menu = page.getByTestId('task-prompts-menu');
  expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true);
  // Opened from a button that says Prompts, so it has no heading.
  await expect(page.getByTestId('task-prompts-menu-heading')).toHaveCount(0);
  await page.getByTestId('task-prompt-option-deps-project-a').click();
  await expect(menu).toHaveCount(0);
  await expect.poll(() => taskSends(page)).toEqual([{ taskId: RUNNING_TASK_ID, promptId: 'deps-project-a', projectId: 'project-a' }]);
  await expect(page.getByText('Held for the next agent')).toHaveCount(0);

  await openTaskDetail(page, IDLE_TASK_ID);
  await page.locator('[data-testid="task-detail-dialog"] [aria-label="Actions"]').last().click();
  await page.getByTestId('kebab-prompts').hover();
  await page.getByTestId('kebab-prompt-release-project-a').click();
  await expect(page.getByText('Held for the next agent')).toBeVisible();
  await expect.poll(async () => (await taskSends(page)).at(-1)).toEqual({ taskId: IDLE_TASK_ID, promptId: 'release-project-a', projectId: 'project-a' });

  // Main refuses a send to a Done task, so its window offers none: no header button, no kebab item.
  await openTaskDetail(page, DONE_TASK_ID);
  const doneWindow = page.getByTestId('task-detail-dialog').last();
  await expect(doneWindow).toContainText('Finished task');
  await expect(doneWindow.getByTestId('task-prompts-button')).toHaveCount(0);
  await doneWindow.locator('[aria-label="Actions"]').click();
  await expect(page.getByTestId('kebab-commands-button').or(page.getByTestId('kebab-toggle-workflow'))
    .or(page.getByRole('button', { name: 'Move to' })).first()).toBeVisible();
  await expect(page.getByTestId('kebab-prompts')).toHaveCount(0);
});

test('the Prompts flyout stays inside its menu and scrolls past five prompts', async ({ page }) => {
  await page.setViewportSize({ width: 964, height: 600 });
  await boot(page);
  await addExtraPrompts(page);
  await openTaskDetail(page, RUNNING_TASK_ID);
  await page.getByTestId('task-detail-dialog').locator('[aria-label="Actions"]').click();
  const menu = page.getByRole('menu').and(page.locator('[data-dismissable-layer]'));
  await page.getByTestId('kebab-prompts').hover();
  const flyout = page.getByTestId('kebab-prompts-menu');
  await expect(flyout.getByTestId('kebab-prompt-extra-8')).toBeAttached();

  await expect.poll(() => staysInsideItsMenu(flyout)).toBe(true);

  // About five of the fourteen rows show, and Manage prompts stays in reach below them.
  const list = flyout.getByTestId('kebab-prompt-extra-8').locator('..');
  const rows = await list.evaluate((element) => ({
    shown: element.clientHeight / (element.firstElementChild as HTMLElement).offsetHeight,
    scrolls: element.scrollHeight > element.clientHeight,
  }));
  expect(rows.scrolls).toBe(true);
  expect(rows.shown).toBeGreaterThanOrEqual(3);
  expect(rows.shown).toBeLessThan(5.5);
  await expect(flyout.getByTestId('kebab-prompt-manage')).toBeInViewport();

  await flyout.getByTestId('kebab-prompt-extra-8').click();
  await expect.poll(() => taskSends(page)).toEqual([{ taskId: RUNNING_TASK_ID, promptId: 'extra-8', projectId: 'project-a' }]);
  await expect(menu).toHaveCount(0);
});

test('a failed task send shows why', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    (window as typeof window & { __mockSendBoardPromptResult?: () => never }).__mockSendBoardPromptResult = () => {
      throw new Error('That prompt is no longer saved in this project.');
    };
  });
  await openMaximizedTaskDetail(page, RUNNING_TASK_ID);
  await page.getByTestId('task-prompts-button').click();
  await page.getByTestId('task-prompt-option-deps-project-a').click();
  await expect(page.getByText("Couldn't send the prompt")).toBeVisible();
  await expect(page.getByText('That prompt is no longer saved in this project.')).toBeVisible();
});

test('a Command Terminal that is still starting offers no Prompts, and does once it runs', async ({ page }) => {
  await boot(page, { queuedTerminal: true });
  await openCommandTerminal(page);
  const terminal = page.locator('[data-testid="command-terminal-window"][data-command-slot="slot-1"]');
  await expect(terminal.getByTestId('launch-overlay')).toBeVisible();
  const row = page.locator('[data-testid="command-terminal-running-row"][data-command-slot="slot-1"]');

  // The header's menu and the rail row's menu are one item list. Both are open
  // (their other items prove it) with no Prompts while nothing is running.
  await terminal.locator('[aria-label="Actions"]').click();
  await expect(page.getByTestId('command-bar-kebab-commands')).toBeVisible();
  await expect(page.getByTestId('command-bar-kebab-prompts')).toHaveCount(0);
  await page.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await expect(page.getByTestId('command-bar-kebab-commands')).toHaveCount(0);
  await row.click({ button: 'right' });
  await expect(page.getByTestId('command-terminal-row-menu-commands')).toBeVisible();
  await expect(page.getByTestId('command-terminal-row-menu-prompts')).toHaveCount(0);
  await page.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await expect(page.getByTestId('command-terminal-row-menu-commands')).toHaveCount(0);

  // Main starts the agent: the session runs and its first output arrives.
  await page.evaluate(() => {
    const stores = (window as unknown as {
      __zustandStores: { session: {
        getState: () => { sessions: Array<{ id: string; status: string }>; sessionFirstOutput: Record<string, boolean> };
        setState: (partial: { sessions: Array<{ id: string; status: string }>; sessionFirstOutput: Record<string, boolean> }) => void;
      } };
    }).__zustandStores;
    const current = stores.session.getState();
    stores.session.setState({
      sessions: current.sessions.map((session) => (session.id === 'queued-terminal' ? { ...session, status: 'running' } : session)),
      sessionFirstOutput: { ...current.sessionFirstOutput, 'queued-terminal': true },
    });
  });
  await expect(terminal.getByTestId('launch-overlay')).toHaveCount(0);
  await terminal.locator('[aria-label="Actions"]').click();
  await expect(page.getByTestId('command-bar-kebab-prompts')).toBeVisible();
  await page.evaluate(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await expect(page.getByTestId('command-bar-kebab-commands')).toHaveCount(0);
  await row.click({ button: 'right' });
  await expect(page.getByTestId('command-terminal-row-menu-prompts')).toBeVisible();
});

test('a menu open on the prompts follows a change to the project\'s saved prompts', async ({ page }) => {
  await boot(page);
  const picker = page.getByTestId('board-prompts-picker');
  await picker.click();
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toBeVisible();
  await expect(page.getByTestId('board-prompt-option-fresh-project-a')).toHaveCount(0);

  // A save in Settings or through an MCP tool lands in the board files and main pushes prompts-changed.
  await page.evaluate(async () => {
    await window.electronAPI.boardConfig.applyPromptChange('/mock/project-a', {
      kind: 'create',
      prompt: { id: 'fresh-project-a', name: 'Fresh prompt', body: 'Newly saved.', icon: 'layers' },
      scope: 'team',
    });
  });
  await expect(page.getByTestId('board-prompt-option-fresh-project-a')).toBeVisible();
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toBeVisible();
});

test('a shut prompts menu reads nothing as it closes or on a prompts change, and reads once as it reopens', async ({ page }) => {
  await boot(page);
  const picker = page.getByTestId('board-prompts-picker');
  await picker.click();
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toBeVisible();

  // Count the menu's reads from here on. Nothing else in the renderer reads a project's prompts.
  await page.evaluate(() => {
    const boardConfig = window.electronAPI.boardConfig;
    const read = boardConfig.getPrompts.bind(boardConfig);
    const counted = window as typeof window & { __promptReads: number };
    counted.__promptReads = 0;
    boardConfig.getPrompts = (projectPath: string) => {
      counted.__promptReads += 1;
      return read(projectPath);
    };
  });
  const reads = () => page.evaluate(() => (window as typeof window & { __promptReads: number }).__promptReads);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toHaveCount(0);
  await page.evaluate(async () => {
    // Two writes while the menu is shut: each pushes prompts-changed, and a shut menu hears neither.
    for (const id of ['quiet-one', 'quiet-two']) {
      await window.electronAPI.boardConfig.applyPromptChange('/mock/project-a', {
        kind: 'create', prompt: { id, name: id, body: 'Quiet.', icon: 'layers' }, scope: 'team',
      });
    }
    // A read this would start runs from an effect after the next commit: let two frames pass.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  expect(await reads()).toBe(0);

  await picker.click();
  await expect(page.getByTestId('board-prompt-option-release-project-a')).toBeVisible();
  await expect.poll(reads).toBe(1);
});

test('a running Command Terminal takes a prompt from its own menu', async ({ page }) => {
  await boot(page);
  await addExtraPrompts(page);
  await pickFromToolbar(page, starterPromptId('review-board'));
  const terminal = page.getByTestId('command-terminal-window');
  await expect(terminal).toBeVisible();
  const sessionId = await page.evaluate(async () => (await window.electronAPI.sessions.list()).find((session) => session.transient)?.id);
  expect(sessionId).toBeTruthy();
  await showAgentInFirstTerminal(page);
  await terminal.locator('[aria-label="Actions"]').click();
  await page.getByTestId('command-bar-kebab-prompts').hover();
  await expect(page.getByTestId('command-bar-kebab-prompt-manage')).toBeVisible();
  await expect(page.getByTestId('command-bar-kebab-prompt-extra-8')).toBeAttached();
  await expect.poll(() => staysInsideItsMenu(page.getByTestId('command-bar-kebab-prompts-menu'))).toBe(true);
  await page.getByTestId('command-bar-kebab-prompt-deps-project-a').click();
  await expect.poll(() => page.evaluate(() => (window as typeof window & {
    __mockSendTerminalPromptCalls?: Array<{ sessionId: string; promptId: string }>;
  }).__mockSendTerminalPromptCalls ?? [])).toEqual([{ sessionId, promptId: 'deps-project-a' }]);
  await expect(page.getByText("Couldn't send the prompt")).toHaveCount(0);
});
