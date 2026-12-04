/**
 * UI tests for #1096 (Sentry DESKTOP-70): turning on a worktree from a task's
 * edit form in a project that cannot have one.
 *
 * Main refuses in English when `ensureTaskWorktree` skips on purpose
 * (`WORKTREE_REFUSALS`), and the edit form's toast names that reason in the
 * session language (`WORKTREE_REFUSAL_MESSAGES`). The toast case runs in German:
 * in English the refusal and the translated message are the same text, so an
 * English run passes whether or not the renderer translates.
 *
 * Past To Do the edit form still offers Worktree to a task with no worktree, so
 * it probes the folder and disables the option where git cannot make one.
 *
 * A past-To-Do task that already has a worktree is not offered the option, so its
 * edit form makes no probe at all.
 *
 * Each case launches its own page, since the two need different languages and
 * probe answers.
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { launchPage } from './helpers';

const PROJECT_ID = 'proj-worktree-refusal';
const TODO_TASK = { id: 'task-worktree-refusal-todo', title: 'Worktree Refusal Todo Task' };
const PAUSED_TASK = { id: 'task-worktree-refusal-paused', title: 'Worktree Refusal Paused Task', sessionId: 'sess-worktree-refusal-paused' };

const WORKTREE_TASK = { id: 'task-worktree-refusal-has-worktree', title: 'Worktree Refusal Has Worktree Task', sessionId: 'sess-worktree-refusal-has-worktree' };

/** What main throws for `not-a-repo`, as Electron hands the rejection to the renderer. */
const NOT_A_REPO_ENGLISH = 'The project folder is not a git repository.';
const NOT_A_REPO_GERMAN = 'Der Projektordner ist kein Git-Repository.';

function seedScript(locale: string): string {
  return `
    window.__mockPreConfigure(function (state) {
      var timestamp = new Date().toISOString();
      state.config.displayLanguage = ${JSON.stringify(locale)};
      state.config.hasAnsweredLanguageSuggestion = true;

      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Worktree Refusal Test',
        path: '/mock/worktree-refusal-test',
        github_url: null,
        default_agent: 'claude',
        last_opened: timestamp,
        created_at: timestamp,
      });

      var laneIds = {};
      state.DEFAULT_SWIMLANES.forEach(function (lane, laneIndex) {
        var id = 'lane-' + lane.name.toLowerCase().replace(/\\s+/g, '-');
        laneIds[lane.name] = id;
        state.swimlanes.push(Object.assign({}, lane, { id: id, position: laneIndex, created_at: timestamp }));
      });

      function seedTask(fixture, laneName, position, worktreePath) {
        state.tasks.push({
          id: fixture.id,
          title: fixture.title,
          description: '',
          swimlane_id: laneIds[laneName],
          position: position,
          agent: 'claude',
          session_id: null,
          worktree_path: worktreePath || null,
          branch_name: null,
          pr_number: null,
          pr_url: null,
          base_branch: null,
          // Pinned to the project folder, so choosing Worktree is a real change.
          use_worktree: 0,
          labels: [],
          run_mode: 'column_settings',
          archived_at: null,
          created_at: timestamp,
          updated_at: timestamp,
        });
      }

      seedTask(${JSON.stringify(TODO_TASK)}, 'To Do', 0);
      // Past To Do with a suspended session and no worktree yet: the edit form
      // still offers Worktree here, and its Save enables one through switchBranch.
      seedTask(${JSON.stringify(PAUSED_TASK)}, 'Executing', 0);
      // Past To Do and ALREADY on a worktree: the edit form does not offer Worktree.
      seedTask(${JSON.stringify(WORKTREE_TASK)}, 'Executing', 1, '/mock/worktree-refusal-test/.kangentic/worktrees/has-worktree');
      ${JSON.stringify([PAUSED_TASK, WORKTREE_TASK])}.forEach(function (fixture) {
        state.sessions.push({
          id: fixture.sessionId,
          taskId: fixture.id,
          projectId: '${PROJECT_ID}',
          pid: 9200,
          status: 'suspended',
          shell: 'bash',
          cwd: '/mock/worktree-refusal-test',
          startedAt: timestamp,
          exitCode: null,
        });
      });

      return { currentProjectId: '${PROJECT_ID}' };
    });
  `;
}

async function launch(locale: string, probeOverrides?: Record<string, unknown>): Promise<{ browser: Browser; page: Page }> {
  const launched = await launchPage({
    beforeLoad: async (page) => {
      if (probeOverrides) {
        await page.addInitScript((overrides) => {
          (window as unknown as { __mockProbePathOverrides: Record<string, unknown> }).__mockProbePathOverrides = overrides;
        }, probeOverrides);
      }
      await page.addInitScript(seedScript(locale));
    },
  });
  await launched.page.locator('[data-swimlane-name="To Do"]').waitFor({ state: 'visible', timeout: 15000 });
  await expect.poll(() => launched.page.evaluate(() => document.documentElement.lang)).toBe(locale);
  return launched;
}

test.describe('Turning on a worktree where the project cannot have one', () => {
  let browser: Browser | null = null;

  test.afterEach(async () => {
    await browser?.close();
    browser = null;
  });

  test("the toast names main's refusal in the session language and the form stays open", async () => {
    const launched = await launch('de');
    browser = launched.browser;
    const page = launched.page;

    // main's refusal as Electron rejects it: the channel, the class, then the English text.
    await page.evaluate((refusal) => {
      (window.electronAPI.tasks as unknown as { switchBranch: () => Promise<never> }).switchBranch = async () => {
        throw new Error(`Error invoking remote method 'task:switchBranch': RefusalError: ${refusal}`);
      };
    }, NOT_A_REPO_ENGLISH);

    // A To Do task opens straight into its edit form.
    await page.locator('[data-swimlane-name="To Do"]').locator(`text=${TODO_TASK.title}`).first().click();
    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    await expect(dialog.locator('[data-testid="task-detail-edit-scroll"]')).toBeVisible({ timeout: 5000 });
    await dialog.locator('[data-testid="worktree-option-worktree"]').click();
    await page.keyboard.press('Control+S');

    const toast = page.locator('[data-testid="toast"]').filter({
      has: page.locator('[data-testid="toast-body"]', { hasText: NOT_A_REPO_GERMAN }),
    });
    await expect(toast).toBeVisible({ timeout: 5000 });
    await expect(toast.locator('[data-testid="toast-body"]')).not.toContainText(NOT_A_REPO_ENGLISH);
    // A refusal is not a defect, so the toast does not say it was reported.
    // Counted once, right after the toast is shown, so a later auto-dismiss cannot fake the zero.
    expect(await toast.locator('[data-testid="toast-reported"]').count()).toBe(0);
    // The form stays open with the choice the user made.
    await expect(dialog.locator('[data-testid="task-detail-edit-scroll"]')).toBeVisible();
  });

  test('past To Do, the Worktree option is disabled when the project folder is not a git repository', async () => {
    const launched = await launch('en', { isGitRepo: false });
    browser = launched.browser;
    const page = launched.page;

    await page.locator('[data-swimlane-name="Executing"]').locator(`text=${PAUSED_TASK.title}`).first().click();
    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 5000 });
    await dialog.locator('[aria-label="Actions"]').click();
    await page.locator('[role="menu"]').locator('text=Edit', { exact: true }).click();
    await expect(dialog.locator('[data-testid="task-detail-edit-scroll"]')).toBeVisible({ timeout: 5000 });

    const worktreeOption = dialog.locator('[data-testid="worktree-option-worktree"]');
    await expect(worktreeOption).toBeDisabled({ timeout: 5000 });
    await expect(worktreeOption).toHaveAccessibleDescription(/Not a git repository/);
  });

  test('past To Do, a task that already has a worktree does not probe the project folder', async () => {
    const launched = await launch('en', { isGitRepo: false });
    browser = launched.browser;
    const page = launched.page;

    // Count the renderer's folder probes from here on.
    await page.evaluate(() => {
      const countingWindow = window as unknown as { __probeCalls: number };
      countingWindow.__probeCalls = 0;
      const projects = window.electronAPI.projects as unknown as { probePath: (projectPath: string) => Promise<unknown> };
      const originalProbePath = projects.probePath.bind(projects);
      projects.probePath = (projectPath: string) => {
        countingWindow.__probeCalls += 1;
        return originalProbePath(projectPath);
      };
    });
    const probeCount = () => page.evaluate(() => (window as unknown as { __probeCalls: number }).__probeCalls);

    async function openEditForm(title: string) {
      await page.locator('[data-swimlane-name="Executing"]').locator(`text=${title}`).first().click();
      const dialog = page.locator('[data-testid="task-detail-dialog"]');
      await dialog.waitFor({ state: 'visible', timeout: 5000 });
      await dialog.locator('[aria-label="Actions"]').click();
      await page.locator('[role="menu"]').locator('text=Edit', { exact: true }).click();
      await expect(dialog.locator('[data-testid="task-detail-edit-scroll"]')).toBeVisible({ timeout: 5000 });
      return dialog;
    }

    // The task with a worktree goes first: the probe cache is keyed by path, so a
    // probe made for the control below would hide one made here.
    const worktreeDialog = await openEditForm(WORKTREE_TASK.title);
    // The probe fires from an effect on mount. Two frames after the form is up, it has run.
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    expect(await probeCount()).toBe(0);
    await expect(worktreeDialog.locator('[data-testid="worktree-option-worktree"]')).toHaveCount(0);

    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await worktreeDialog.waitFor({ state: 'hidden', timeout: 3000 });

    // Control: a past-To-Do task with no worktree DOES probe, so the counter works.
    const controlDialog = await openEditForm(PAUSED_TASK.title);
    await expect(controlDialog.locator('[data-testid="worktree-option-worktree"]')).toBeDisabled({ timeout: 5000 });
    expect(await probeCount()).toBe(1);
  });
});
