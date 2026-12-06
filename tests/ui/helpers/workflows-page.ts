/**
 * Reaching the Workflows page, an app rail page, from a spec.
 *
 * The page opens on its list of every project's workflows; a row opens one
 * workflow full width. The rail item restores the page's last view from
 * anywhere else, and on the page goes to its list, so these helpers read where
 * the page is before they click.
 */

import { expect, type Locator, type Page } from '@playwright/test';

/** Open the Workflows page and wait for its list. */
export async function openWorkflowsPage(page: Page): Promise<void> {
  const workflowsPage = page.locator('[data-testid="workflows-page"]');
  if (!(await workflowsPage.isVisible())) {
    await page.locator('[data-testid="app-rail-workflows"]').click();
    await expect(workflowsPage).toBeVisible();
  }
  // The rail restores the last view. A second press shows the list.
  if (!(await page.locator('[data-testid="workflows-list"]').isVisible())) {
    await page.locator('[data-testid="workflows-back"]').click();
  }
  await expect(page.locator('[data-testid="workflows-list"]')).toBeVisible();
}

/** The list's row for a workflow, by its exact title. */
export function workflowRow(page: Page, title: string): Locator {
  return page.locator('[data-testid="workflows-row"]').filter({
    has: page.locator('[data-testid="workflows-row-name"]', { hasText: new RegExp(`^${escapeRegExp(title)}$`) }),
  });
}

/**
 * Open one workflow on the page, by title, or the first one listed when no
 * title is given (Running, then Paused, then Draft, each newest first). Waits
 * for the canvas. A row opens from its name: at a wide window the middle of a
 * row is the Projects column, whose chips open a board.
 */
export async function openWorkflowOnPage(page: Page, title?: string): Promise<void> {
  await openWorkflowsPage(page);
  const row = title
    ? workflowRow(page, title)
    : page.locator('[data-testid="workflows-row"]').first();
  await row.locator('[data-testid="workflows-row-name"]').click();
  await expect(page.locator('[data-testid="workflows-view"]')).toBeVisible();
}

/** Show the page again from the board, on the view it was left on (the rail restores it). */
export async function restoreWorkflowsPage(page: Page): Promise<void> {
  await page.locator('[data-testid="app-rail-workflows"]').click();
  await expect(page.locator('[data-testid="workflows-page"]')).toBeVisible();
}

/** Switch the open workflow to another: back to the list, then that row. */
export async function switchWorkflowOnPage(page: Page, title: string): Promise<void> {
  await page.locator('[data-testid="workflows-back"]').click();
  await workflowRow(page, title).locator('[data-testid="workflows-row-name"]').click();
  await expect(page.locator('[data-testid="workflow-name"]')).toContainText(title);
}

/** Leave the page for the board, as the rail's Projects item does. */
export async function closeWorkflowsPage(page: Page): Promise<void> {
  await page.locator('[data-testid="app-rail-projects"]').click();
  await expect(page.locator('[data-testid="workflows-page"]')).toHaveCount(0);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
