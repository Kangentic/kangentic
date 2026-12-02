/**
 * UI test for ChangesPanel's fetchFiles in-flight/pending-rerun guard.
 *
 * Background: a rapid string of fs.watch fires (e.g. an agent writing many
 * files in a burst) would otherwise queue multiple concurrent `diffFiles` IPC
 * calls whose responses can resolve out of order. `fetchFiles` guards against
 * this: while a call is in flight, a new trigger just marks a pending
 * re-fetch and returns; once the in-flight call resolves, the pending
 * re-fetch runs exactly once, through `fetchFilesRef` so it picks up the
 * LATEST scope/selection rather than the params captured when it was queued.
 * See src/renderer/components/dialogs/task-detail/changes/ChangesPanel.tsx.
 *
 * fetchFiles is the panel's ONLY `diffFiles` call site. In the Working view
 * one fetch is a pair: the scope's own call, which always carries a
 * `commitOid` key (even when its value is undefined, the mock's
 * `hasCommitOidKey` flag), and a 'staged' call for the Staged Changes group,
 * which carries none. Every other view is the one call.
 *
 * This spec locks two properties:
 *   1. Coalescing - two `onDiffChanged` triggers that land while a fetch is
 *      in flight produce zero extra calls (not one call per trigger).
 *   2. Latest params - when scope changes while the initial call is still in
 *      flight, the queued rerun fires with the NEW scope, not the one
 *      captured when fetchFiles was first invoked; the panel settles on the
 *      new scope's files.
 *
 * Tier: UI (headless Chromium). window.__mockGitDiffFilesDeferred holds each
 * diffFiles call open until its resolver is invoked, and
 * window.__mockGitDiffFilesCalls records every call's params - both test
 * hooks added to tests/ui/mock-electron-api.js for this spec. No PTY or real
 * git needed.
 */
import { test, expect } from '@playwright/test';
import { chromium, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { waitForViteReady, gotoVite, settleFrames } from './helpers';

const MOCK_SCRIPT = path.join(__dirname, 'mock-electron-api.js');
const VITE_URL = `http://localhost:${process.env.PLAYWRIGHT_VITE_PORT || '5173'}`;

const RUN_ID = Date.now();
const PROJECT_ID = `proj-fetch-guard-${RUN_ID}`;
const TASK_ID = `task-fetch-guard-${RUN_ID}`;
const SESSION_ID = `sess-fetch-guard-${RUN_ID}`;

// Distinct fixtures per scope so the test can tell, from the rendered file
// tree, which scope's result actually won the race.
const WORKING_FIXTURE = {
  files: [
    { path: 'src/working-only.ts', status: 'M', insertions: 1, deletions: 0, original: 'a', modified: 'b', language: 'typescript' },
  ],
};
const STAGED_FIXTURE = {
  files: [
    { path: 'src/staged-only.ts', status: 'M', insertions: 2, deletions: 0, original: 'c', modified: 'd', language: 'typescript' },
  ],
};
const BRANCH_FIXTURE = {
  files: [
    { path: 'src/branch-only.ts', status: 'M', insertions: 2, deletions: 0, original: 'c', modified: 'd', language: 'typescript' },
    { path: 'src/branch-second.ts', status: 'A', insertions: 3, deletions: 0, original: '', modified: 'e', language: 'typescript' },
  ],
};

interface MockDiffFilesCall {
  scope: string;
  commitOid: string | null;
  hasCommitOidKey: boolean;
}

async function getAllCalls(page: Page): Promise<MockDiffFilesCall[]> {
  return page.evaluate(() => (window as unknown as { __mockGitDiffFilesCalls?: MockDiffFilesCall[] }).__mockGitDiffFilesCalls ?? []);
}

/** One call per fetch: the scope's own, not the Working view's 'staged' partner
 *  (see file header: only the scope's call sends a `commitOid` key). */
async function getFetchFilesCalls(page: Page): Promise<MockDiffFilesCall[]> {
  return (await getAllCalls(page)).filter((call) => call.hasCommitOidKey);
}

/** Resolve the Nth diffFiles call (0-indexed, across every call in call order). */
async function resolveDiffFilesCall(page: Page, index: number): Promise<void> {
  await page.evaluate((callIndex) => {
    const resolvers = (window as unknown as { __mockGitDiffFilesResolvers?: Array<() => void> }).__mockGitDiffFilesResolvers ?? [];
    const resolve = resolvers[callIndex];
    if (!resolve) throw new Error(`No diffFiles resolver queued at index ${callIndex}`);
    resolve();
  }, index);
}

/**
 * Launch a headless page with a project, an Executing lane, a task with a
 * suspended session (so the dialog opens in view mode and the suspended body
 * branch renders Changes without a live TerminalTab / PTY), and the
 * working/staged diff fixtures seeded. Mirrors
 * tests/ui/changes-panel-diff-disposal.spec.ts's launch helper.
 */
async function launchWithFetchGuardTask(): Promise<{ browser: Browser; page: Page }> {
  await waitForViteReady(VITE_URL);
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();

  await page.addInitScript({ path: MOCK_SCRIPT });

  await page.addInitScript(`
    window.__mockGitDiffByScope = {
      working: ${JSON.stringify(WORKING_FIXTURE)},
      staged: ${JSON.stringify(STAGED_FIXTURE)},
      branch: ${JSON.stringify(BRANCH_FIXTURE)},
    };
    window.__mockPreConfigure(function (state) {
      var ts = new Date().toISOString();

      state.projects.push({
        id: '${PROJECT_ID}',
        name: 'Fetch Guard Test ${RUN_ID}',
        path: '/mock/fetch-guard-${RUN_ID}',
        github_url: null,
        default_agent: 'claude',
        last_opened: ts,
        created_at: ts,
      });

      var executingLaneId = null;
      state.DEFAULT_SWIMLANES.forEach(function (template, index) {
        var laneId = 'lane-fetch-guard-' + template.name.toLowerCase().replace(/\\s+/g, '-') + '-${RUN_ID}';
        if (template.name === 'Executing') executingLaneId = laneId;
        state.swimlanes.push(Object.assign({}, template, {
          id: laneId,
          position: index,
          created_at: ts,
        }));
      });

      state.sessions.push({
        id: '${SESSION_ID}',
        taskId: '${TASK_ID}',
        projectId: '${PROJECT_ID}',
        pid: null,
        status: 'suspended',
        shell: 'bash',
        cwd: '/mock/fetch-guard-${RUN_ID}',
        startedAt: ts,
        exitCode: null,
        resuming: false,
      });

      state.tasks.push({
        id: '${TASK_ID}',
        title: 'Fetch Guard Task ${RUN_ID}',
        description: 'Verifies the fetchFiles overlapping-fetch guard',
        swimlane_id: executingLaneId,
        position: 0,
        agent: 'claude',
        session_id: null,
        worktree_path: null,
        branch_name: null,
        pr_number: null,
        pr_url: null,
        base_branch: null,
        labels: [],
        priority: 0,
        archived_at: null,
        created_at: ts,
        updated_at: ts,
      });

      return { currentProjectId: '${PROJECT_ID}' };
    });
  `);

  await gotoVite(page, VITE_URL);
  await page.waitForLoadState('load');
  await page.waitForSelector('text=Kangentic', { timeout: 15000 });
  await page.locator('[data-swimlane-name="Executing"]').waitFor({ state: 'visible', timeout: 10000 });

  // Keep the session suspended: the dialog's reconcile-on-mount probe must not
  // heal it into a live (terminal) session, which would change the body branch.
  await page.evaluate(() => {
    window.electronAPI.sessions.reconcile = async function () {
      return null;
    };
  });

  return { browser, page };
}

test.describe('ChangesPanel - fetchFiles overlapping-fetch guard', () => {
  let browser: Browser;
  let page: Page;

  test.beforeAll(async () => {
    ({ browser, page } = await launchWithFetchGuardTask());
  });

  test.afterAll(async () => {
    await browser?.close();
  });

  test('coalesces bursts of triggers in flight and reruns with the latest scope', async () => {
    // Hold every diffFiles call open until its resolver is explicitly invoked.
    await page.evaluate(() => {
      (window as unknown as { __mockGitDiffFilesDeferred: boolean }).__mockGitDiffFilesDeferred = true;
    });

    const card = page.locator(`[data-task-id="${TASK_ID}"]`);
    await card.waitFor({ state: 'visible', timeout: 8000 });
    await card.click();
    const dialog = page.locator('[data-testid="task-detail-dialog"]');
    await dialog.waitFor({ state: 'visible', timeout: 8000 });

    const changesToggle = page.locator('[data-testid="changes-toggle"]');
    await changesToggle.waitFor({ state: 'visible', timeout: 8000 });
    await changesToggle.click();

    // Opening Changes mounts ChangesPanel, whose mount effect fires the
    // initial fetchFiles(): in the Working view, one 'working' call and its
    // 'staged' partner, both held open by the deferred hook above.
    await expect.poll(async () => (await getAllCalls(page)).length, { timeout: 8000 }).toBe(2);
    expect((await getFetchFilesCalls(page)).map((call) => call.scope)).toEqual(['working']); // diffDefaultScope
    expect((await getAllCalls(page)).map((call) => call.scope).sort()).toEqual(['staged', 'working']);

    // Fire two rapid fs.watch triggers while that fetch is still in flight.
    // Both must just mark a pending re-fetch (fetchFilesRef.current() hits
    // the in-flight guard) - neither should start another diffFiles call.
    await page.evaluate(() => {
      const fire = (window as unknown as { __mockFireDiffChanged?: () => void }).__mockFireDiffChanged;
      fire?.();
      fire?.();
    });

    // Give any (incorrect) extra call a fixed budget to appear - this is a
    // negative assertion (no additional call fires), which cannot be proven
    // by polling for absence. 500ms is ample: a real overlapping call would
    // be recorded synchronously within the same task-queue turn the trigger
    // ran in, well under this window.
    await page.waitForTimeout(500);
    expect((await getAllCalls(page)).length).toBe(2);

    // Now change scope while the ORIGINAL fetch is still in flight - a third
    // trigger of fetchFiles's call site, again just coalesced into the same
    // pending flag.
    const scopeSelect = page.locator('[data-testid="changes-scope-select"]');
    await scopeSelect.waitFor({ state: 'visible', timeout: 8000 });
    await page.locator('[data-testid="changes-scope-branch"]').click();
    await expect(page.locator('[data-testid="changes-scope-branch"]')).toHaveAttribute('aria-checked', 'true');
    await settleFrames(page);
    // Still only the first pair outstanding - the scope change did not spawn
    // another call despite being the third trigger received while the first
    // fetch was in flight, and nothing else asks for one.
    expect((await getAllCalls(page)).length).toBe(2);

    // Resolve the in-flight pair. The fetch's `finally` sees the pending flag
    // and fires exactly ONE rerun - through fetchFilesRef, so it picks up the
    // CURRENT (branch) scope, not the 'working' scope captured when the
    // original call was queued - despite THREE triggers (two watch fires + the
    // scope change) having landed while it was in flight. Branch has no
    // groups, so the rerun is a single call.
    await resolveDiffFilesCall(page, 0);
    await resolveDiffFilesCall(page, 1);
    await expect.poll(async () => (await getAllCalls(page)).length, { timeout: 8000 }).toBe(3);
    const fetchFilesCalls = await getFetchFilesCalls(page);
    expect(fetchFilesCalls.map((call) => call.scope)).toEqual(['working', 'branch']);
    await resolveDiffFilesCall(page, 2);

    // Final state reflects the branch fixture (the scope actually selected),
    // not a stale Working result from the coalesced race. The tree groups
    // files under a shared "src/" directory node and shows each leaf name once
    // (no repeated "src/" prefix per file), so match on leaf names.
    const tree = page.locator('[data-testid="changes-file-tree"]');
    await expect(tree).toContainText('branch-only.ts', { timeout: 8000 });
    await expect(tree).toContainText('branch-second.ts');
    const treeText = await tree.textContent();
    expect(treeText).not.toContain('working-only.ts');
    expect(treeText).not.toContain('staged-only.ts');

    // Across the whole sequence (initial fetch + 2 watch fires + 1 scope
    // change = 4 total triggers of fetchFiles's call site), the guard
    // coalesced them into exactly 2 fetches - never 3 or 4.
    expect((await getFetchFilesCalls(page)).length).toBe(2);
    expect((await getAllCalls(page)).length).toBe(3);
  });
});
