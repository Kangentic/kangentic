/**
 * Consolidated E2E coverage for the suspend/resume pipeline across every
 * agent that supports `--resume <id>`. Replaces four single-test specs
 * (codex/gemini/kimi/qwen) with one parameterised describe block sharing
 * one Electron launch.
 *
 * For each agent the flow is:
 *   1. Move a task into Planning -> mock prints `MOCK_<AGENT>_SESSION:<uuid>`.
 *   2. Move to Done -> session suspends.
 *   3. Unarchive back to Planning -> resume command passes the captured UUID
 *      to the mock, which echoes `MOCK_<AGENT>_RESUMED:<uuid>`.
 *   4. Assert the resumed UUID matches the original.
 *
 * Gemini and Qwen also assert that the merged `.<agent>/settings.json` file
 * was written into the project cwd by the hook manager - that's the hook
 * plumbing path real CLIs depend on.
 *
 * Qwen has one extra test: the fresh-spawn prompt delivery regression guard.
 * The command builder must emit `-i <prompt>` (interactive) rather than a
 * bare positional argument, otherwise the real CLI would exit immediately
 * in one-shot headless mode. The mock prints `MOCK_QWEN_PROMPT:<text>` only
 * when -i is used, so the assertion is a black-box check on the flag.
 */
import { test, expect } from '@playwright/test';
import {
  launchApp,
  createProject,
  createTask,
  createTempProject,
  cleanupTempProject,
  getTestDataDir,
  cleanupTestDataDir,
  mockAgentPath,
  setProjectDefaultAgent,
  waitForScrollback,
  waitForTaskScrollback,
  waitForRunningSession,
  waitForTaskSessionNotRunning,
  getTaskIdByTitle,
  getSwimlaneIds,
  moveTaskIpc,
  closeApp,
  type AgentName,
} from './helpers';
import type { ElectronApplication, Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';

const TEST_NAME = 'agent-session-resume';
const runId = Date.now();
const PROJECT_NAME = `Agent Resume Test ${runId}`;

interface ResumeCase {
  agent: AgentName;
  spawnMarker: string;
  resumeMarker: string;
  uuidPattern: RegExp;
  /**
   * Optional sanity check on hook plumbing - settings file must exist with
   * hooks. Default shape is a `hooks` wrapper key (Gemini/Qwen settings.json);
   * `namedHookKey` instead asserts a top-level named hook (Antigravity's
   * hooks.json maps hook names at the root).
   */
  expectSettingsFile?: { relative: string; namedHookKey?: string };
}

const CASES: ResumeCase[] = [
  {
    agent: 'codex',
    spawnMarker: 'MOCK_CODEX_SESSION:',
    resumeMarker: 'MOCK_CODEX_RESUMED:',
    uuidPattern: /MOCK_CODEX_(SESSION|RESUMED):([a-f0-9-]+)/,
  },
  {
    agent: 'gemini',
    spawnMarker: 'MOCK_GEMINI_SESSION:',
    resumeMarker: 'MOCK_GEMINI_RESUMED:',
    uuidPattern: /MOCK_GEMINI_(SESSION|RESUMED):([a-f0-9-]+)/,
    expectSettingsFile: { relative: path.join('.gemini', 'settings.json') },
  },
  {
    agent: 'kimi',
    spawnMarker: 'MOCK_KIMI_SESSION:',
    resumeMarker: 'MOCK_KIMI_RESUMED:',
    uuidPattern: /MOCK_KIMI_(SESSION|RESUMED):(session_[a-f0-9-]+)/,
  },
  {
    agent: 'qwen',
    spawnMarker: 'MOCK_QWEN_SESSION:',
    resumeMarker: 'MOCK_QWEN_RESUMED:',
    uuidPattern: /MOCK_QWEN_(SESSION|RESUMED):([a-f0-9-]+)/,
    expectSettingsFile: { relative: path.join('.qwen', 'settings.json') },
  },
  {
    // Antigravity prints its conversation id ONLY in the graceful-shutdown
    // summary (`agy --conversation=<uuid>`), so this case exercises the
    // suspend-time fromOutput capture path rather than a boot-time header.
    agent: 'antigravity',
    spawnMarker: 'MOCK_AGY_SESSION:',
    resumeMarker: 'MOCK_AGY_RESUMED:',
    uuidPattern: /MOCK_AGY_(SESSION|RESUMED):([a-f0-9-]+)/,
    expectSettingsFile: { relative: path.join('.agents', 'hooks.json'), namedHookKey: 'kangentic-events' },
  },
  {
    agent: 'hermes',
    spawnMarker: 'MOCK_HERMES_SESSION:',
    resumeMarker: 'MOCK_HERMES_RESUMED:',
    uuidPattern: /MOCK_HERMES_(SESSION|RESUMED):(local-[a-f0-9]{64})/,
  },
];

function extractSessionId(
  scrollback: string,
  pattern: RegExp,
  marker: 'SESSION' | 'RESUMED',
): string | null {
  const re = new RegExp(pattern.source.replace(/\(SESSION\|RESUMED\)/, marker));
  const match = scrollback.match(re);
  return match ? match[1] : null;
}

test.describe('Agent suspend/resume pipeline', () => {
  let app: ElectronApplication;
  let page: Page;
  let tmpDir: string;
  let dataDir: string;

  test.beforeAll(async () => {
    tmpDir = createTempProject(TEST_NAME);
    dataDir = getTestDataDir(TEST_NAME);
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        agent: {
          cliPaths: {
            codex: mockAgentPath('codex'),
            gemini: mockAgentPath('gemini'),
            kimi: mockAgentPath('kimi'),
            qwen: mockAgentPath('qwen'),
            antigravity: mockAgentPath('antigravity'),
            hermes: mockAgentPath('hermes'),
          },
          permissionMode: 'acceptEdits',
          maxConcurrentSessions: 10,
        },
        git: { worktreesEnabled: false },
        notifications: { muted: true },
      }),
    );
    const result = await launchApp({ dataDir });
    app = result.app;
    page = result.page;
    await createProject(page, PROJECT_NAME, tmpDir);
  });

  test.afterAll(async () => {
    await closeApp(app);
    cleanupTempProject(TEST_NAME);
    cleanupTestDataDir(TEST_NAME);
  });

  for (const caseSpec of CASES) {
    test(`${caseSpec.agent}: moving Planning -> Done -> unarchive resumes with same session ID`, async () => {
      await setProjectDefaultAgent(page, caseSpec.agent);

      const taskTitle = `${caseSpec.agent} Resume ${runId}`;
      await createTask(page, taskTitle, `Suspend/resume parity for ${caseSpec.agent}`);

      const swimlaneIds = await getSwimlaneIds(page);
      const taskId = await getTaskIdByTitle(page, taskTitle);

      await moveTaskIpc(page, taskId, swimlaneIds.planning);
      await waitForRunningSession(page);

      const spawnScrollback = await waitForScrollback(page, caseSpec.spawnMarker);
      const originalSessionId = extractSessionId(spawnScrollback, caseSpec.uuidPattern, 'SESSION');
      expect(originalSessionId).toBeTruthy();

      // Hook-plumbing sanity for adapters that write merged settings files
      // into the project cwd. Without these, real CLIs would never fire
      // hooks even with the adapter wired correctly.
      if (caseSpec.expectSettingsFile) {
        const settingsPath = path.join(tmpDir, caseSpec.expectSettingsFile.relative);
        expect(fs.existsSync(settingsPath)).toBe(true);
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
        const hookValue = caseSpec.expectSettingsFile.namedHookKey
          ? parsed[caseSpec.expectSettingsFile.namedHookKey]
          : parsed.hooks;
        expect(hookValue).toBeTruthy();
      }

      await moveTaskIpc(page, taskId, swimlaneIds.done);
      // This task's session, not the whole app: the earlier cases' resumed
      // sessions are still running in this shared app.
      await waitForTaskSessionNotRunning(page, taskId);

      // Wait until move-to-Done has committed AND the session-id was
      // persisted before unarchiving, so resume picks up the captured UUID.
      await expect.poll(async () => {
        return page.evaluate(async (id) => {
          const archived: Array<{ id: string }> =
            await window.electronAPI.tasks.listArchived();
          return archived.some((task) => task.id === id);
        }, taskId);
      }, { timeout: 15000, intervals: [200, 500, 1000] }).toBe(true);

      await page.evaluate(async ({ taskId: id, swimlaneId }) => {
        await window.electronAPI.tasks.unarchive({ id, targetSwimlaneId: swimlaneId });
      }, { taskId, swimlaneId: swimlaneIds.planning });

      await waitForRunningSession(page);
      const resumeScrollback = await waitForScrollback(page, caseSpec.resumeMarker);
      const resumedSessionId = extractSessionId(resumeScrollback, caseSpec.uuidPattern, 'RESUMED');
      expect(resumedSessionId).toBeTruthy();
      expect(resumedSessionId).toBe(originalSessionId);
    });
  }

  test('Qwen: fresh spawn with a description delivers -i <prompt> to the mock CLI', async () => {
    // Regression guard for the `-i <prompt>` flag (was once a bare
    // positional, which would trigger Qwen's headless one-shot mode).
    await setProjectDefaultAgent(page, 'qwen');

    const taskTitle = `Qwen Prompt Test ${runId}`;
    const promptText = 'Refactor the auth module';
    await createTask(page, taskTitle, promptText);

    const swimlaneIds = await getSwimlaneIds(page);
    const taskId = await getTaskIdByTitle(page, taskTitle);

    await moveTaskIpc(page, taskId, swimlaneIds.planning);
    await waitForRunningSession(page);

    const scrollback = await waitForScrollback(page, 'MOCK_QWEN_PROMPT:');
    const markerIndex = scrollback.indexOf('MOCK_QWEN_PROMPT:');
    const afterMarker = scrollback.slice(markerIndex + 'MOCK_QWEN_PROMPT:'.length);
    const receivedPrompt = afterMarker.split(/[\r\n]/)[0];
    expect(receivedPrompt.length).toBeGreaterThan(0);
    expect(scrollback).toContain('MOCK_QWEN_SESSION:');
  });

  test('Hermes: independent worktrees resume their own conversations after a verdict move', async () => {
    await page.getByTestId('settings-button').click();
    await page.getByRole('button', { name: 'Agent', exact: true }).click();
    await page.getByTestId('project-default-agent').click();
    const option = page.getByTestId('project-default-agent-option-hermes');
    await expect(option).toContainText('Hermes Agent');
    await option.click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeHidden();
    const { projectId, executingId, reviewId } = await page.evaluate(async () => {
      const project = await window.electronAPI.projects.getCurrent();
      const lanes = await window.electronAPI.swimlanes.list();
      const executing = lanes.find((lane) => lane.name === 'Executing');
      const review = lanes.find((lane) => lane.name === 'Code Review');
      if (!project || !executing || !review) throw new Error('The default board did not open');
      const overrides = await window.electronAPI.config.getProjectOverrides();
      await window.electronAPI.config.setProjectOverrides({
        ...overrides,
        git: { ...overrides?.git, worktreesEnabled: true },
      });
      await window.electronAPI.automations.replaceForColumn(executing.id, [{
        name: 'Hermes verdict move',
        type: 'move_to_column',
        trigger: 'turn_end',
        enabled: true,
        config: { targetColumn: review.name },
        final_line: 'Verdict: Pass',
        text_match_source: 'agent',
        filter: null,
      }], project.id);
      return { projectId: project.id, executingId: executing.id, reviewId: review.id };
    });

    const taskIds = [];
    for (const index of [1, 2]) {
      const title = `Hermes worktree ${runId} ${test.info().retry} ${index}`;
      await createTask(page, title, `Opening prompt for Hermes worktree ${index}`);
      taskIds.push(await getTaskIdByTitle(page, title));
    }
    await Promise.all(taskIds.map((id) => moveTaskIpc(page, id, executingId)));

    const originals = await Promise.all(taskIds.map(async (id, index) => {
      const { scrollback } = await waitForTaskScrollback(page, id, 'MOCK_HERMES_TURN_DONE');
      expect(scrollback.match(/MOCK_HERMES_PROMPT:/g)).toHaveLength(1);
      expect(scrollback).toContain(`Opening prompt for Hermes worktree ${index + 1}`);
      const conversationId = /MOCK_HERMES_SESSION:(local-[a-f0-9]{64})/.exec(scrollback)?.[1];
      expect(conversationId).toBeTruthy();
      return conversationId;
    }));
    expect(originals[0]).not.toBe(originals[1]);

    await expect.poll(() => page.evaluate(async (ids) => {
      const tasks = await window.electronAPI.tasks.list();
      return ids.map((id) => tasks.find((task) => task.id === id)?.swimlane_id);
    }, taskIds), { timeout: 20_000 }).toEqual([reviewId, reviewId]);
    const worktrees = await page.evaluate(async (ids) => {
      const tasks = await window.electronAPI.tasks.list();
      return ids.map((id) => tasks.find((task) => task.id === id)?.worktree_path);
    }, taskIds);
    expect(worktrees[0]).toBeTruthy();
    expect(worktrees[1]).toBeTruthy();
    expect(worktrees[0]).not.toBe(worktrees[1]);

    for (const taskId of taskIds) {
      await page.evaluate(({ id, project }) => window.electronAPI.sessions.suspend(id, project), {
        id: taskId, project: projectId,
      });
      await waitForTaskSessionNotRunning(page, taskId);
    }
    await page.evaluate(async ({ ids, project }) => {
      for (const id of ids) await window.electronAPI.sessions.resume(id, undefined, project);
    }, { ids: taskIds, project: projectId });
    await Promise.all(taskIds.map(async (id, index) => {
      await waitForTaskScrollback(page, id, `MOCK_HERMES_RESUMED:${originals[index]}`);
      const verdictRuns = await page.evaluate(async (taskId) => {
        const runs = await window.electronAPI.automations.runsForTask(taskId);
        return runs.filter((run) => run.automation_name === 'Hermes verdict move').map((run) => run.status);
      }, id);
      expect(verdictRuns).toEqual(['succeeded']);
    }));
  });

  for (const [originalMode, requestedMode] of [['default', 'bypassPermissions'], ['bypassPermissions', 'default']] as const) {
    test(`Hermes: refuses ${originalMode} to ${requestedMode} resume and preserves the conversation`, async () => {
      await setProjectDefaultAgent(page, 'hermes');
      const title = `Hermes permission resume ${runId} ${originalMode}`;
      await createTask(page, title, 'Test the saved permission mode');
      const taskId = await getTaskIdByTitle(page, title);
      const review = await page.evaluate(async () => {
        const lane = (await window.electronAPI.swimlanes.list()).find((column) => column.name === 'Code Review');
        if (!lane) throw new Error('Code Review column is missing');
        return lane.id;
      });
      const projectId = await page.evaluate(async () => (await window.electronAPI.projects.getCurrent())!.id);
      const setMode = (mode: typeof originalMode | typeof requestedMode) => page.evaluate(
        ({ id, project, value }) => window.electronAPI.tasks.update({ id, permission_mode: value }, project),
        { id: taskId, project: projectId, value: mode },
      );
      const resume = () => page.evaluate(({ id, project }) => window.electronAPI.sessions.resume(id, undefined, project), {
        id: taskId, project: projectId,
      });
      await setMode(originalMode);
      await moveTaskIpc(page, taskId, review);
      const { scrollback } = await waitForTaskScrollback(page, taskId, 'MOCK_HERMES_TURN_DONE');
      const conversationId = /MOCK_HERMES_SESSION:(local-[a-f0-9]{64})/.exec(scrollback)?.[1];
      expect(conversationId).toBeTruthy();
      await page.evaluate(({ id, project }) => window.electronAPI.sessions.suspend(id, project), { id: taskId, project: projectId });
      await waitForTaskSessionNotRunning(page, taskId);
      await setMode(requestedMode);
      await expect(resume()).rejects.toThrow('The saved conversation has a different permission mode');
      await waitForTaskSessionNotRunning(page, taskId);
      await setMode(originalMode);
      await resume();
      await waitForTaskScrollback(page, taskId, `MOCK_HERMES_RESUMED:${conversationId}`);
    });
  }

  test('Hermes: a used Command Terminal is available in Earlier and resumes its exact ID', async () => {
    await setProjectDefaultAgent(page, 'hermes');
    const projectId = await page.evaluate(async () => {
      const project = await window.electronAPI.projects.getCurrent();
      if (!project) throw new Error('The default board did not open');
      return project.id;
    });
    const { session: { id: sessionId } } = await page.evaluate((id) => window.electronAPI.sessions.spawnTransient({ projectId: id }), projectId);
    const scrollback = (id: string) => page.evaluate((terminalId) => window.electronAPI.sessions.getScrollback(terminalId), id);
    await expect.poll(() => scrollback(sessionId)).toContain('MOCK_HERMES_SESSION:');
    const agentSessionId = /MOCK_HERMES_SESSION:(local-[a-f0-9]{64})/.exec(await scrollback(sessionId))?.[1];
    if (!agentSessionId) throw new Error('The Hermes session ID was not printed');
    await page.evaluate((id) => window.electronAPI.sessions.write(id, 'Test terminal prompt\r'), sessionId);
    await expect.poll(() => scrollback(sessionId)).toContain('MOCK_HERMES_TURN_DONE');
    await page.evaluate((id) => window.electronAPI.sessions.killTransient(id), sessionId);
    await expect.poll(() => page.evaluate(
      (id) => window.electronAPI.sessions.listCommandTerminalHistory(id), projectId,
    )).toContainEqual(expect.objectContaining({ agentSessionId, agentName: 'hermes' }));
    const resumed = await page.evaluate(({ project, conversation }) =>
      window.electronAPI.sessions.spawnTransient({ projectId: project, resumeAgentSessionId: conversation }),
    { project: projectId, conversation: agentSessionId });
    await expect.poll(() => scrollback(resumed.session.id)).toContain(`MOCK_HERMES_RESUMED:${agentSessionId}`);
    await page.evaluate((id) => window.electronAPI.sessions.killTransient(id), resumed.session.id);
  });
});
