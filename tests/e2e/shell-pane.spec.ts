/**
 * The shell pane's real PTY (#1302).
 *
 * The wiring a mock cannot stand in for: main spawns the configured shell in a
 * real PTY under an id of its own, the shell echoes what is typed into it, and
 * typing `exit` ends the PTY, whose exit removes the session row (the push
 * that closes the pane). The next start is a fresh shell. The pane's UI is the
 * UI tier's (task-detail-shell-pane.spec.ts); where a shell starts and the
 * process tag it carries are the unit tier's (shell-pane-service.test.ts).
 *
 * Uses the shared-app fixture: canonical config, worktrees off, so the task's
 * shell starts in the project folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from './shared-app';
import { createTask, getTaskIdByTitle } from './helpers';
import type { Session } from '../../src/shared/types';

test('a task\'s shell runs in a real PTY, and exit ends it for good', async ({ freshProject }) => {
  const { page, tmpDir } = freshProject;
  const title = `Shell Pane ${Date.now()}`;
  await createTask(page, title, 'Owns a shell pane');
  const taskId = await getTaskIdByTitle(page, title);

  const startShell = () => page.evaluate(async (ownerTaskId) => {
    const project = await window.electronAPI.projects.getCurrent();
    if (!project) throw new Error('no project open');
    return window.electronAPI.sessions.startShell(project.id, { kind: 'task', taskId: ownerTaskId });
  }, taskId);

  const shell: Session = await startShell();
  expect(shell.shellFor).toEqual({ kind: 'task', taskId });
  expect(shell.transient).toBe(true);
  // Its own registry id, never the task's: the agent and the shell never collide.
  expect(shell.taskId).not.toBe(taskId);
  // Real paths on both sides: macOS's temp folder is a symlink, and Windows can hand back an 8.3 name.
  expect(fs.realpathSync.native(shell.cwd)).toBe(fs.realpathSync.native(tmpDir));

  // A second start answers with the live shell instead of spawning another.
  expect((await startShell()).id).toBe(shell.id);

  const marker = `kangentic-shell-${Date.now()}`;
  await page.evaluate(({ sessionId, text }) => {
    window.electronAPI.sessions.write(sessionId, `echo ${text}\r`);
  }, { sessionId: shell.id, text: marker });
  await expect.poll(
    () => page.evaluate((sessionId) => window.electronAPI.sessions.getScrollback(sessionId), shell.id),
    { timeout: 15000 },
  ).toContain(marker);

  await page.evaluate((sessionId) => {
    window.electronAPI.sessions.write(sessionId, 'exit\r');
  }, shell.id);
  await expect.poll(
    () => page.evaluate(async (sessionId) => {
      const sessions: Session[] = await window.electronAPI.sessions.list();
      return sessions.some((session) => session.id === sessionId);
    }, shell.id),
    { timeout: 15000 },
  ).toBe(false);

  const nextShell: Session = await startShell();
  expect(nextShell.id).not.toBe(shell.id);
  expect(nextShell.status).toBe('running');
});
