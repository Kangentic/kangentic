/**
 * The reopen toasts (#1334): App.tsx's `tasks.onWorkflowReopenNotice` handler
 * raises one when a person takes a done task out of Done and its workflow
 * pauses around it ("Workflow paused"), and one when the reopened tasks are
 * back in Done and it resumes ("Workflow resumed"). `window.__mockFireWorkflowReopenNotice`
 * stands in for main's push (a `WorkflowReopenNoticeEvent`).
 *
 * One boot, a step each: the toasts stack on one page and each step reads its
 * own by its text.
 */
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { launchPage } from './helpers';

const PROJECT_ID = 'proj-workflow-reopen';
const WORKFLOW_ID = 'wf-reopen';

async function fireNotice(page: Page, kind: 'paused' | 'resumed', taskDisplayIds: number[]): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => typeof window.__mockFireWorkflowReopenNotice === 'function'), {
      message: 'App.tsx is not subscribed to tasks.onWorkflowReopenNotice',
    })
    .toBe(true);
  await page.evaluate((notice) => {
    if (!window.__mockFireWorkflowReopenNotice) throw new Error('window.__mockFireWorkflowReopenNotice is not installed');
    window.__mockFireWorkflowReopenNotice(notice);
  }, { projectId: PROJECT_ID, workflowId: WORKFLOW_ID, kind, taskDisplayIds });
}

test('a reopen pauses and resumes its workflow with a toast each, singular for one task and plural for several', async () => {
  const { browser, page } = await launchPage();
  try {
    // A timed toast closes at durationSeconds (4s by default), inside Playwright's
    // expect timeout: push it out so a vanished toast is never read as one never raised.
    await page.evaluate(() => {
      const stores = (window as unknown as {
        __zustandStores?: { config: { setState: (update: (state: { config: Record<string, unknown> }) => unknown) => void } };
      }).__zustandStores;
      if (!stores?.config) throw new Error('config store not exposed on __zustandStores');
      stores.config.setState((state) => {
        const notifications = state.config.notifications as { toasts: Record<string, unknown> };
        return { config: { ...state.config, notifications: { ...notifications, toasts: { ...notifications.toasts, durationSeconds: 60 } } } };
      });
    });
    const toast = page.getByTestId('toast');

    await test.step('one reopened task pauses the workflow and says when it resumes', async () => {
      await fireNotice(page, 'paused', [15]);
      await expect(toast).toHaveCount(1);
      await expect(toast.getByTestId('toast-title')).toHaveText('Workflow paused');
      await expect(toast.getByTestId('toast-body')).toHaveText('It resumes automatically when Task #15 is moved to Done.');
      await expect(toast).toHaveAttribute('data-variant', 'info');
    });

    await test.step('the tasks being back in Done resumes it, and the toast says so', async () => {
      await fireNotice(page, 'resumed', [15]);
      const resumed = toast.filter({ hasText: 'Workflow resumed' });
      await expect(resumed).toHaveCount(1);
      await expect(resumed.getByTestId('toast-body')).toHaveText('Task #15 was moved to Done.');
    });

    await test.step('two reopened tasks use the plural in both toasts', async () => {
      await fireNotice(page, 'paused', [15, 16]);
      const paused = toast.filter({ hasText: 'It resumes automatically when Tasks' });
      await expect(paused).toHaveCount(1);
      await expect(paused.getByTestId('toast-body')).toHaveText('It resumes automatically when Tasks #15, #16 are moved to Done.');

      await fireNotice(page, 'resumed', [15, 16]);
      const resumed = toast.filter({ hasText: 'Tasks #15, #16 were moved to Done.' });
      await expect(resumed).toHaveCount(1);
      await expect(resumed.getByTestId('toast-title')).toHaveText('Workflow resumed');
    });
  } finally {
    await browser.close();
  }
});
