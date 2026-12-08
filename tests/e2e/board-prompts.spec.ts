import { expect, test } from '@playwright/test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  cleanupTempProject,
  cleanupTestDataDir,
  closeApp,
  createProject,
  createTempProject,
  dismissOnboardingChecklist,
  getTestDataDir,
  launchApp,
  mockAgentPath,
  waitForBoard,
} from './helpers';

interface LaunchRecord {
  cwd: string;
  prompt: string | null;
  resumed: boolean;
}

function readLaunches(filePath: string): LaunchRecord[] {
  try {
    // Both sides of a cwd comparison go through the native realpath, as the
    // sibling specs do: it expands a Windows short name and a macOS /var link alike.
    return readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
      const record = JSON.parse(line) as LaunchRecord;
      return { ...record, cwd: realpathSync.native(record.cwd) };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

test('a saved prompt opens in its board, and reattaching does not submit it again', async () => {
  // The launch record reads the prompt off the mock CLI's command line. On Windows a
  // multi-line prompt cannot ride a .cmd shim, so it is typed in after the agent is up,
  // and mock-claude never turns on bracketed paste, which a typed saved prompt waits for.
  test.skip(process.platform === 'win32', 'a multi-line prompt is typed in on Windows, which mock-claude cannot accept');
  const suite = 'board-prompts';
  const profile = getTestDataDir(suite);
  cleanupTestDataDir(suite);
  mkdirSync(profile, { recursive: true });
  const fixtureRecord = path.join(profile, 'claude-launches.jsonl');
  writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
    agent: { cliPaths: { claude: mockAgentPath('claude') } },
    git: { worktreesEnabled: false },
  }));
  const boardOne = createTempProject(suite + '-one');
  const boardTwo = createTempProject(suite + '-two');
  const boardOneBody = 'Keep "quoted words" and a $42 budget.\nCheck the résumé and café.';
  const boardTwoBody = 'Use the second board.\nKeep this second line.';
  const promptId = 'e2e-board-prompt';
  let app: Awaited<ReturnType<typeof launchApp>>['app'] | undefined;

  try {
    const launched = await launchApp({
      dataDir: profile,
      extraEnv: { MOCK_CLAUDE_LAUNCH_RECORD: fixtureRecord },
    });
    app = launched.app;
    const { page } = launched;
    for (const [projectPath, body] of [[boardTwo, boardTwoBody], [boardOne, boardOneBody]]) {
      await createProject(page, path.basename(projectPath), projectPath);
      const saved = await page.evaluate(async ({ projectPath, body, promptId }) => {
        const project = await window.electronAPI.projects.getCurrent();
        if (!project) throw new Error('The test project did not open');
        await window.electronAPI.projects.setDefaultAgent(project.id, 'claude');
        const overrides = await window.electronAPI.config.getProjectOverridesByPath(projectPath);
        return window.electronAPI.config.setProjectOverridesByPath(projectPath, {
          ...overrides,
          boardPrompts: { custom: [{
            id: promptId, name: 'Review this board', body, icon: 'workflow',
          }] },
        });
      }, { projectPath, body, promptId });
      expect(saved.persisted).toBe(true);
    }

    await page.getByTestId('board-prompts-picker').click();
    await page.getByTestId('board-prompt-option-' + promptId).click();
    const terminal = page.getByTestId('command-terminal-window');
    await expect(terminal).toHaveCount(1);
    await expect.poll(() => readLaunches(fixtureRecord).filter((row) => row.prompt === boardOneBody)).toEqual([
      expect.objectContaining({ cwd: realpathSync.native(boardOne), resumed: false }),
    ]);
    const pane = terminal.getByTestId('command-bar-terminal-pane');
    await expect(pane).toHaveAttribute('data-session-id', /\S/);
    const firstSession = (await pane.getAttribute('data-session-id')) ?? '';

    await page.reload();
    await dismissOnboardingChecklist(page);
    await waitForBoard(page);
    await expect(pane).toHaveAttribute('data-session-id', firstSession);
    expect(readLaunches(fixtureRecord).filter((row) => row.prompt === boardOneBody)).toHaveLength(1);

    await page.evaluate((projectPath) => window.electronAPI.projects.openByPath(projectPath), boardTwo);
    await page.reload();
    await waitForBoard(page);
    await page.getByTestId('board-prompts-picker').click();
    await page.getByTestId('board-prompt-option-' + promptId).click();
    await expect.poll(() => readLaunches(fixtureRecord).filter((row) => row.prompt === boardTwoBody)).toEqual([
      expect.objectContaining({ cwd: realpathSync.native(boardTwo), resumed: false }),
    ]);
    await expect(terminal).toHaveCount(1);
    await expect(pane).not.toHaveAttribute('data-session-id', firstSession);
  } finally {
    await closeApp(app);
    cleanupTempProject(suite + '-one');
    cleanupTempProject(suite + '-two');
    cleanupTestDataDir(suite);
  }
});
