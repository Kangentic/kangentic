import path from 'node:path';
import { agentRegistry } from '../../agent/agent-registry';
import { shellForTarget, toStoredCliTarget } from '../../agent/shared/cli-target';
import { getExistingProjectDb, getProjectDb } from '../../db/database';
import { RemoteCommandTerminalRepository, type RemoteCommandTerminalRecord } from '../../db/repositories/remote-command-terminal-repository';
import { resolveRemoteLaunch } from '../../remote/remote-launch';
import { remoteHostReporter } from '../../remote/remote-report';
import type { HelperSessionRecord } from '../../remote/protocol/messages';
import { isShuttingDown } from '../../shutdown-state';
import { sessionOutputPaths } from '../../transition-engine/session-paths';
import { isCommandTerminalSlotId } from '../../../shared/command-terminal/command-terminal-name';
import type { Project, SpawnSessionInput } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';

const launching = new Set<string>();

export function recordRemoteCommandTerminal(input: SpawnSessionInput): () => void {
  if (!input.remote) return () => {};
  const { id, commandTerminalSlot, agentName } = input;
  if (!id || !commandTerminalSlot || !isCommandTerminalSlotId(commandTerminalSlot) || !agentName) {
    throw new Error('A remote Command Terminal needs a persistent session id, slot and agent.');
  }
  new RemoteCommandTerminalRepository(getProjectDb(input.projectId)).record({
    sessionId: id,
    hostId: input.remote.hostId,
    taskTag: input.taskId,
    slot: commandTerminalSlot,
    cwd: input.cwd,
    hostCwd: input.remote.cwd,
    agentName,
    agentSessionId: input.agentSessionId ?? null,
    branch: input.commandTerminalBranch ?? null,
    permissionMode: input.permissionMode ?? null,
    used: input.hasUserInput ? 1 : 0,
    cols: input.restoredGrid?.cols ?? input.cols ?? null,
    rows: input.restoredGrid?.rows ?? input.rows ?? null,
  });
  launching.add(id);
  return () => { launching.delete(id); };
}

/** Whether the record's start is still in flight; a take-back never touches one. */
export function isRemoteCommandTerminalLaunching(sessionId: string): boolean {
  return launching.has(sessionId);
}

export function listRemoteCommandTerminals(projectId: string): RemoteCommandTerminalRecord[] {
  const database = getExistingProjectDb(projectId);
  return database ? new RemoteCommandTerminalRepository(database).list() : [];
}

export function remoteCommandTerminalSlots(projectId: string): Set<string> {
  return new Set(listRemoteCommandTerminals(projectId).map((record) => record.slot));
}

export function updateRemoteCommandTerminalConversation(projectId: string, sessionId: string, agentSessionId: string): void {
  const database = getExistingProjectDb(projectId);
  if (database) new RemoteCommandTerminalRepository(database).setConversation(sessionId, agentSessionId);
}

export function endRemoteCommandTerminal(projectId: string, sessionId: string): void {
  const database = getExistingProjectDb(projectId);
  if (database) new RemoteCommandTerminalRepository(database).end(sessionId);
}

/** An unanswered spawn must retain its ownership until its own host proves that it is gone. */
export async function settleFailedRemoteCommandTerminal(context: IpcContext, project: Project, sessionId: string): Promise<void> {
  const hostId = project.remote?.hostId;
  const hosting = context.remoteHosting;
  if (!hostId || !hosting || hosting.status?.get(hostId)?.state !== 'connected' || isShuttingDown()) return;
  try {
    const { sessions } = await hosting.hostService.snapshot(hostId);
    if (!sessions.some((session) => session.sessionId === sessionId && session.alive)) {
      endRemoteCommandTerminal(project.id, sessionId);
    }
  } catch (error) {
    remoteHostReporter.report(error, { tags: { stage: 'command_terminal_settle' } });
  }
}

const recoveryByContext = new WeakMap<IpcContext, Map<string, Promise<void>>>();

/** A project's cold open and its host's connect event share one recovery. Never rejects. */
export function recoverRemoteCommandTerminals(context: IpcContext, project: Project): Promise<void> {
  const hostId = project.remote?.hostId;
  if (!hostId || context.remoteHosting?.status?.get(hostId)?.state !== 'connected' || isShuttingDown()) {
    return Promise.resolve();
  }
  let passes = recoveryByContext.get(context);
  if (!passes) recoveryByContext.set(context, passes = new Map());
  const pending = passes.get(project.id);
  if (pending) return pending;
  const active = passes;
  const recovery = takeBackRemoteTerminals(context, project, hostId)
    .catch((error) => { remoteHostReporter.report(error, { tags: { stage: 'command_terminal_recover' } }); })
    .finally(() => active.delete(project.id));
  active.set(project.id, recovery);
  return recovery;
}

async function takeBackRemoteTerminals(context: IpcContext, project: Project, hostId: string): Promise<void> {
  const hosting = context.remoteHosting;
  if (!hosting) return;
  const records = listRemoteCommandTerminals(project.id)
    .filter((record) => record.hostId === hostId && !launching.has(record.sessionId)
      && !context.sessionManager.getSession(record.sessionId));
  if (records.length === 0) return;
  const snapshot = async () => (await hosting.hostService.snapshot(hostId)).sessions;
  const sessions = await snapshot();
  for (const record of records) {
    if (isShuttingDown()) return;
    try {
      await takeBackRemoteTerminal(context, project, record, sessions, snapshot);
    } catch (error) {
      remoteHostReporter.report(error, { tags: { stage: 'command_terminal_adopt' } });
    }
  }
}

async function takeBackRemoteTerminal(
  context: IpcContext,
  project: Project,
  record: RemoteCommandTerminalRecord,
  sessions: readonly HelperSessionRecord[],
  snapshot: () => Promise<readonly HelperSessionRecord[]>,
): Promise<void> {
  const original = sessions.find((session) => session.sessionId === record.sessionId && session.alive);
  const history = context.commandTerminalHistory;
  const conversation = record.agentSessionId ? history?.find(project.id, record.agentSessionId) : null;
  // A PTY the host says belongs elsewhere is left alone: ending the row would hand an agent
  // this record cannot vouch for to the host's unowned sweep.
  if (original && (original.projectId !== project.id || original.taskId !== record.taskTag)) return;
  // A record this app can never take back (its agent is gone, its slot is unreadable, or the
  // project now lives elsewhere) is ended, not kept: a kept record holds its slot toward the
  // cap and its conversation out of Earlier on every launch.
  if (original) {
    const adapter = agentRegistry.get(record.agentName);
    if (!adapter || !isCommandTerminalSlotId(record.slot)) {
      endRemoteCommandTerminal(project.id, record.sessionId);
      return;
    }
    const launch = await resolveRemoteLaunch({ projectPath: project.path, cwd: record.cwd, adapter });
    if (isShuttingDown()) return;
    if (!launch || launch.remote.hostId !== record.hostId || launch.remote.cwd !== record.hostCwd) {
      endRemoteCommandTerminal(project.id, record.sessionId);
      return;
    }
    const outputPaths = sessionOutputPaths(path.join(record.cwd, '.kangentic', 'sessions', record.sessionId));
    const cols = conversation?.last_pty_cols ?? record.cols;
    const rows = conversation?.last_pty_rows ?? record.rows;
    const session = await context.sessionManager.adoptRemoteSession({
      id: record.sessionId,
      taskId: record.taskTag,
      projectId: project.id,
      command: '',
      cwd: record.cwd,
      startPath: 'startup_recovery',
      ...outputPaths,
      transient: true,
      commandTerminalSlot: record.slot,
      commandTerminalBranch: record.branch,
      agentParser: adapter,
      agentName: record.agentName,
      agentSessionId: record.agentSessionId,
      hasUserInput: record.used === 1 || Boolean(conversation?.touched_at),
      permissionMode: record.permissionMode,
      exitSequence: adapter.getExitSequence?.() ?? ['\x03'],
      shell: shellForTarget(launch.place) ?? undefined,
      cliTarget: toStoredCliTarget(launch.place),
      remote: launch.remote,
      ...(cols && rows ? { restoredGrid: { cols, rows } } : {}),
    });
    if (session) {
      if (conversation?.named_by_user) context.sessionManager.renameCommandTerminal(session.id, conversation.label);
      else if (conversation?.label) context.sessionManager.setCommandTerminalLabel(session.id, conversation.label);
      const agentSessionId = context.sessionManager.getSession(session.id)?.agentSessionId ?? session.agentSessionId;
      if (agentSessionId) {
        context.sessionManager.emit('agent-session-id', session.id, session.taskId, project.id, agentSessionId);
      }
      return;
    }
    // A rebind failure also returns null. A fresh host answer must confirm the PTY ended.
    if ((await snapshot()).some((entry) => entry.sessionId === record.sessionId && entry.alive)) return;
  }
  endRemoteCommandTerminal(project.id, record.sessionId);
}
