/**
 * The shell pane (#1302, GitHub #1067): a plain interactive shell beside a
 * task's agent, or beside a Command Terminal's. It runs no agent. Its session
 * is transient (no `sessions` row, no transcript, no turn-end, no
 * notification) and registers under its own made-up task id, so it never
 * stands in for the owner's agent in any per-task lookup. Its owner rides on
 * the session as `shellFor` (src/shared/sessions/session-owner.ts).
 *
 * One live shell per owner. A start for an owner that has one answers with it.
 * The shell ends when it exits (the spawn flow's `onPtyExited` removes it), at
 * Done (`endTaskShellPanes`, before the reap), when the task's sessions are
 * removed (`SessionManager.removeByTaskId`), when its Command Terminal ends
 * for good (the slot cleanup in `ipc/helpers/command-terminal-browser.ts`,
 * which skips a respawn and a crash restore), when its project is hidden,
 * before an SSH host's program update, and at quit. Nothing restores it.
 */

import * as fs from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import type { IpcContext } from '../ipc/ipc-context';
import { getProjectRepos, resolveProjectContext } from '../ipc/helpers/project-repos';
import { resolveShellRemote } from '../remote/remote-launch';
import { findLiveCommandTerminalSession, shellPaneOwnerMatches } from '../../shared/sessions/session-owner';
import { RefusalError } from '../../shared/error-reporting/refusal';
import type { Session, ShellPaneOwner } from '../../shared/types';

interface StartInFlight {
  projectId: string;
  owner: ShellPaneOwner;
  start: Promise<Session>;
}

/**
 * Starts in flight, so two quick presses of the button start one shell, and an
 * end that lands mid-start waits for the start and ends the shell it made.
 */
const startsInFlight = new Map<string, StartInFlight>();

/** Wait for the in-flight starts that match, ignoring how they ended: a failed start left no shell. */
async function settleStartsInFlight(matches: (entry: StartInFlight) => boolean): Promise<void> {
  const pending = [...startsInFlight.values()].filter(matches).map((entry) => entry.start);
  // A rejection already reached the start's own caller; here it only means there is no shell to end.
  await Promise.allSettled(pending);
}

function ownerKey(projectId: string, owner: ShellPaneOwner): string {
  return owner.kind === 'task'
    ? `${projectId}::task::${owner.taskId}`
    : `${projectId}::command-terminal::${owner.slot}`;
}

interface ShellPlace {
  cwd: string;
  /** The `KANGENTIC_TASK_ID` the shell carries: its owner's, so the owner's reap stops what it leaves. */
  processTag: string;
}

/**
 * Where an owner's shell starts. A task's in its worktree when it has one, else
 * the project folder; a Command Terminal's in the project folder, as its agent's.
 */
function shellPlaceFor(context: IpcContext, projectId: string, projectPath: string, owner: ShellPaneOwner): ShellPlace {
  if (owner.kind === 'command-terminal') {
    const terminal = findLiveCommandTerminalSession(context.sessionManager.listSessions(), projectId, owner.slot);
    if (!terminal) throw new RefusalError('This Command Terminal is not running.');
    return { cwd: projectPath, processTag: terminal.taskId };
  }
  const task = getProjectRepos(context, projectId).tasks.getById(owner.taskId);
  if (!task) throw new RefusalError('This task no longer exists.');
  // A task on a remote project keeps an empty stand-in folder here at its worktree's
  // path, and only the host proves a path absent (ssh-remote.md), so the stand-in is
  // taken as given. On this computer a worktree folder that is gone falls back to the
  // project folder, as a task with no worktree starts there.
  const worktreePath = task.worktree_path;
  const cwd = worktreePath && (context.projectRepo.getById(projectId)?.remote != null || fs.existsSync(worktreePath))
    ? worktreePath
    : projectPath;
  return { cwd, processTag: task.id };
}

async function spawnShellPane(context: IpcContext, projectId: string, owner: ShellPaneOwner): Promise<Session> {
  const { projectPath } = resolveProjectContext(context, projectId);
  if (!projectPath) throw new RefusalError('This project is not open.');
  const place = shellPlaceFor(context, projectId, projectPath, owner);
  const remote = await resolveShellRemote({ projectPath, cwd: place.cwd });
  const shell = await context.sessionManager.spawn({
    taskId: uuidv4(),
    projectId,
    // No command: the PTY is the user's own shell and nothing is typed into it.
    command: '',
    cwd: place.cwd,
    startPath: 'shell_pane',
    transient: true,
    shellFor: owner,
    processTag: place.processTag,
    exitSequence: [],
    ...(remote ? { remote } : {}),
  });
  // A task deleted while the shell started removed its sessions before this
  // one had a row, so nothing else would end it, and it would hold the folder
  // the delete is removing.
  if (owner.kind === 'task' && !getProjectRepos(context, projectId).tasks.getById(owner.taskId)) {
    await context.sessionManager.endShellPane(shell.id);
    throw new RefusalError('This task no longer exists.');
  }
  return shell;
}

/**
 * The owner's live shell, started if it has none. Idempotent: a second call
 * while one starts, or once it runs, answers with that shell.
 */
export function startShellPane(context: IpcContext, projectId: string, owner: ShellPaneOwner): Promise<Session> {
  const live = context.sessionManager.findLiveShellPane(projectId, owner);
  if (live) return Promise.resolve(live);
  const key = ownerKey(projectId, owner);
  const inFlight = startsInFlight.get(key);
  if (inFlight) return inFlight.start;
  const start = spawnShellPane(context, projectId, owner).finally(() => {
    startsInFlight.delete(key);
  });
  startsInFlight.set(key, { projectId, owner, start });
  return start;
}

/**
 * End every shell a task owns and wait for each to exit. Called at Done before
 * the reap: a live PTY root protects its own tree from the reap, and the shell
 * holds the worktree open.
 */
export async function endTaskShellPanes(context: IpcContext, taskId: string): Promise<void> {
  await settleStartsInFlight((entry) => entry.owner.kind === 'task' && entry.owner.taskId === taskId);
  const shells = context.sessionManager.listShellPanesOfTask(taskId);
  await Promise.all(shells.map((shell) => context.sessionManager.endShellPane(shell.id)));
}

/** End the shell of a Command Terminal's slot, if it has one. */
export async function endCommandTerminalShellPane(context: IpcContext, projectId: string, slot: string): Promise<void> {
  const owner: ShellPaneOwner = { kind: 'command-terminal', slot };
  await settleStartsInFlight((entry) => entry.projectId === projectId && shellPaneOwnerMatches(entry.owner, owner));
  const shells = context.sessionManager.listShellPanes(owner, projectId);
  await Promise.all(shells.map((shell) => context.sessionManager.endShellPane(shell.id)));
}
