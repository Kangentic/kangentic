import {
  parseCapabilityRequestPayload,
  type BoardColumnWire,
  type BoardTaskWire,
  type BoardTaskWorkflowWire,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type CommandTerminalWire,
  type PriorityLevelWire,
  type ReadBoardArchivedResponsePayload,
  type ReadBoardResponsePayload,
  type ReadBoardSnapshotResponsePayload,
  type SessionSummaryWire,
} from '@kangentic/protocol';
import { getProjectRepos } from '../../ipc/helpers/project-repos';
import { getProjectDb } from '../../db/database';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import type { IpcContext } from '../../ipc/ipc-context';
import type { Session, StartBlockedReason, Task } from '../../../shared/types';
import { isPausedTaskSession, isPauseOffered, isResumeOffered, taskSessionStatesOf } from '../../../shared/sessions/session-resume-eligibility';
import { queuePlacesByTaskId } from '../../../shared/sessions/queue-place';
import { boardNameOf } from '../../../shared/board/project-boards';
import { agentSessionCap } from '../../../shared/agent/agent-session-cap';
import { priorityScaleFrom } from '../../agent/commands/label-and-priority';
import { readQueueSnapshot } from '../../ipc/helpers/queue-snapshot';
import { translateText } from '../../i18n/main-i18n';
import { positionsInRunOrder, readRunGroups } from '../../ipc/helpers/column-run-groups';
import { commandTerminalDisplayName, commandTerminalSlotNumber } from '../../../shared/command-terminal/command-terminal-name';
import { isCommandTerminalSession } from '../../../shared/sessions/session-owner';
import type { BridgeSession } from '../session/bridge-session';
import type { SubscriptionRegistry } from '../session/subscription-registry';
import type { BoardChangedEvent } from '../board-event-bus';
import type { SpawnProgressFeed } from '../spawn-progress-feed';
import type { QueuePlaceFeed } from '../queue-place-feed';
import type { PushRegistrationStore } from '../push/push-registration-store';
import { getInFlightSpawnProgress } from '../../transition-engine/spawn-progress';
import { sendEvent } from './send-event';
import { deriveProjectAccentColor } from './project-color';
import { resolveKnownProject } from './known-project';
import { toActivityReasonWire, toBacklogItemWire, toBoardColumnWire, toBoardTaskWire, toQueuePlaceWire, toSessionSummaryWire, toWireJson } from './wire-mappers';
import { workflowWireFacts } from './workflow-wire';

function subscriptionKeyFor(projectId: string): string {
  return `board:${projectId}`;
}

/** Page size when the phone names none. The repository clamps to 100 regardless. */
const ARCHIVED_PAGE_DEFAULT_LIMIT = 25;

/**
 * The project's live Command Terminals, by slot. A terminal's row leaves the
 * registry when it ends (SessionManager.endCommandTerminal and the PTY-exit
 * end), so a running transient row is exactly a live terminal. A `queued` one
 * (the desktop's concurrency limit was full when it started) is listed too:
 * it already holds its slot against the cap, and `read-stream` reports its
 * status and its promotion. Activity is the snapshot's seed for a first
 * paint; the phone's per-session `read-stream` carries it live from there.
 */
function listCommandTerminalWires(context: IpcContext, projectId: string): CommandTerminalWire[] {
  const activityCache = context.sessionManager.getActivityCache();
  const terminals: CommandTerminalWire[] = [];
  for (const terminalSession of context.sessionManager.listSessions()) {
    if (!isCommandTerminalSession(terminalSession) || terminalSession.projectId !== projectId) continue;
    if (terminalSession.status !== 'running' && terminalSession.status !== 'queued') continue;
    const slotNumber = commandTerminalSlotNumber(terminalSession.commandTerminalSlot);
    if (slotNumber === null) continue;
    const reason = context.sessionManager.getActivityReason(terminalSession.id);
    terminals.push({
      sessionId: terminalSession.id,
      projectId,
      slot: slotNumber,
      name: commandTerminalDisplayName(terminalSession.commandTerminalLabel, terminalSession.commandTerminalSlot, translateText),
      named: Boolean(terminalSession.commandTerminalLabel),
      activity: {
        state: activityCache[terminalSession.id] ?? null,
        reason: reason ? toActivityReasonWire(reason) : null,
      },
    });
  }
  return terminals.sort((left, right) => left.slot - right.slot);
}

/**
 * Why each task's last start never reached an agent, read off the row the
 * desktop card reads (`task-progress.ts`): a paused or ended session's
 * `startBlockedReason`. A task with a live session has none to show, and a
 * paused row's reason wins over an ended one's, as the card shows the paused
 * session. A Command Terminal's row is never a board task's.
 */
export function startBlockedReasonsOf(
  sessions: ReadonlyArray<Pick<Session, 'taskId' | 'status' | 'transient' | 'startBlockedReason'>>,
  liveTaskIds: ReadonlySet<string>,
): Map<string, StartBlockedReason> {
  const reasons = new Map<string, StartBlockedReason>();
  const fromPausedRow = new Set<string>();
  for (const registrySession of sessions) {
    const taskId = registrySession.taskId;
    if (!taskId || registrySession.transient || liveTaskIds.has(taskId)) continue;
    if (isPausedTaskSession(registrySession)) {
      // The last paused row wins, as it does in `taskSessionStatesOf`, so the
      // reason belongs to the row `paused_session_id` names.
      fromPausedRow.add(taskId);
      if (registrySession.startBlockedReason) reasons.set(taskId, registrySession.startBlockedReason);
      else reasons.delete(taskId);
      continue;
    }
    if (registrySession.status !== 'exited' || fromPausedRow.has(taskId)) continue;
    if (registrySession.startBlockedReason) reasons.set(taskId, registrySession.startBlockedReason);
  }
  return reasons;
}

/** The project's priority scale for the wire, read the way the MCP priority tools read it (`priorityScaleFrom`). */
function priorityScaleWire(priorities: ReadonlyArray<{ label: string; color: string }> | undefined): PriorityLevelWire[] {
  return priorityScaleFrom(priorities).map((level) => ({ label: level.label, color: level.color }));
}

/** Non-archived tasks per column. TaskRepository.list() already excludes archived, so every task here counts. */
function countTasksByColumnId(tasks: BoardTaskWire[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const task of tasks) counts[task.swimlane_id] = (counts[task.swimlane_id] ?? 0) + 1;
  return counts;
}

export async function handleReadBoard(
  request: CapabilityRequestMessage,
  session: BridgeSession,
  context: IpcContext,
  subscriptions: SubscriptionRegistry,
  spawnProgressFeed: Pick<SpawnProgressFeed, 'onTaskSpawnProgressChanged'>,
  queuePlaceFeed: Pick<QueuePlaceFeed, 'onQueuePlacesChanged'>,
  pushRegistrations: Pick<PushRegistrationStore, 'registrationState'>,
): Promise<CapabilityResponseMessage> {
  const payload = parseCapabilityRequestPayload('read-board', request.payload);

  if (!payload.projectId) {
    const projects = context.projectRepo.list().map((project) => ({
      id: project.id,
      name: project.name,
      color: deriveProjectAccentColor(project.id),
      // Structure the desktop sidebar already shows, so the phone's picker can
      // render the same grouping instead of one flat list (protocol 0.11.0).
      groupId: project.group_id,
      position: project.position,
    }));
    const groups = context.projectGroupRepo
      .list()
      .map((group) => ({ id: group.id, name: group.name, position: group.position }));
    // Every phone bootstrap reads this list first, and a phone registers for
    // push once per app process, so this is where one whose registration the
    // desktop lost (a corrupt file set aside, Sentry DESKTOP-5H) learns to
    // register again (protocol 0.30.0). Said only for a device that may
    // register, and never while the registrations file will not read.
    const registrationState = session.capabilities.has('register-push')
      ? pushRegistrations.registrationState(session.deviceId)
      : 'unknown';
    const responsePayload: ReadBoardResponsePayload = {
      projects,
      groups,
      ...(registrationState !== 'unknown' ? { pushRegistered: registrationState === 'registered' } : {}),
    };
    return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(responsePayload) };
  }

  const projectId = payload.projectId;
  const subscriptionKey = subscriptionKeyFor(projectId);

  if (payload.action === 'unsubscribe') {
    subscriptions.remove(subscriptionKey);
    return { type: 'capability-response', requestId: request.requestId, ok: true };
  }

  const project = resolveKnownProject(context, projectId);
  if (!project) {
    return { type: 'capability-response', requestId: request.requestId, ok: false, error: `No such project: ${projectId}` };
  }

  const repos = getProjectRepos(context, projectId);
  // Read once per response: each call also sweeps TTL-expired labels.
  const spawnProgressByTaskId = getInFlightSpawnProgress();
  // `paused` needs each task's paused session, `resumable` needs that and the
  // task's column, and `pausable` needs its live session and column. The
  // registry is read once per response, not per task. A pause, a resume, a
  // move, an archive and a session's start and end each already fire a board
  // event, so a phone re-reads all three. `resumable` is derived from the same
  // `paused` answer, so it can never be true while `paused` is false, and one
  // scan yields both the paused and the live set, so `pausable` and `paused`
  // are never both true. `paused` itself is derived from `paused_session_id`,
  // the paused row's registry id, which is the id `send-user-message` holds a
  // message for. A restart re-registers that row under a new id, and its
  // `session-changed` reaches the phone as a board event like any other edge.
  const swimlaneRows = repos.swimlanes.listAll();
  const boards = repos.boards.list();
  const laneRoleById = new Map(swimlaneRows.map((swimlane) => [swimlane.id, swimlane.role]));
  const registrySessions = context.sessionManager.listSessions();
  const { liveTaskIds, pausedSessionIdByTaskId } = taskSessionStatesOf(registrySessions);
  // `paused_by` reads the paused row `paused_session_id` names, the row the
  // desktop card reads its words from, so the two cannot disagree.
  const registrySessionById = new Map(registrySessions.map((registrySession) => [registrySession.id, registrySession]));
  const startBlockedReasonByTaskId = startBlockedReasonsOf(registrySessions, liveTaskIds);
  const effectiveConfig = context.configManager.getEffectiveConfig(project.projectPath || undefined);
  // The line is read once per response, like the registry, and every place in
  // it is computed in one pass. An empty queue reads no database. A queue
  // change reaches the phone as a task-updated for each task whose place moved
  // (QueuePlaceFeed), so a phone re-reads it.
  const queuePlaceByTaskId = queuePlacesByTaskId(readQueueSnapshot(context));
  const globalMaxAgents = agentSessionCap(effectiveConfig.agent);
  const toTaskWire = (task: Task, workflow: BoardTaskWorkflowWire | null): BoardTaskWire => {
    const pausedSessionId = pausedSessionIdByTaskId.get(task.id) ?? null;
    const laneRole = laneRoleById.get(task.swimlane_id);
    const queued = queuePlaceByTaskId.get(task.id);
    return toBoardTaskWire(task, spawnProgressByTaskId[task.id] ?? null, {
      pausedSessionId,
      pausedBy: pausedSessionId === null ? null : registrySessionById.get(pausedSessionId)?.suspendedBy ?? null,
      resumable: isResumeOffered({ hasPausedSession: pausedSessionId !== null, task, laneRole }),
      pausable: isPauseOffered({ hasLiveSession: liveTaskIds.has(task.id), laneRole }),
      queuePlace: queued ? toQueuePlaceWire(queued.place, globalMaxAgents) : null,
      startBlockedReason: startBlockedReasonByTaskId.get(task.id) ?? null,
    }, workflow);
  };

  // One-shot page of completed work. Deliberately NOT part of the snapshot
  // and NOT subscribed: a board subscription re-snapshots on every board
  // change, and archived tasks only grow, so folding them in would repeat an
  // ever-larger payload for the life of the connection.
  if (payload.action === 'archived') {
    const page = repos.tasks.listArchivedPage(payload.limit ?? ARCHIVED_PAGE_DEFAULT_LIMIT, payload.offset ?? 0);
    const sessionRepo = new SessionRepository(getProjectDb(projectId));
    const summariesByTaskId: Record<string, SessionSummaryWire> = {};
    for (const task of page.tasks) {
      const summary = sessionRepo.getSummaryForTask(task.id);
      // Sparse by design: a task archived without ever running an agent has
      // nothing to summarize, which is a normal state rather than an error.
      if (summary) summariesByTaskId[task.id] = toSessionSummaryWire(summary);
    }
    const archivedWorkflows = workflowWireFacts(context, projectId, page.tasks);
    const archivedPayload: ReadBoardArchivedResponsePayload = {
      projectId,
      // A restore from Done labels the task ("Resuming session...") while
      // its row is still archived.
      archivedTasks: page.tasks.map((task) => toTaskWire(task, archivedWorkflows.get(task.id) ?? null)),
      archivedTotalCount: page.totalCount,
      summariesByTaskId,
    };
    return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(archivedPayload) };
  }
  // The app sorts a column by `position`, so in one with an agent limit each
  // task carries its place in the order the column runs. The app never sends
  // a position it read back.
  const boardTasks = positionsInRunOrder(
    repos.tasks.list(),
    swimlaneRows,
    () => readRunGroups(context.sessionManager, projectId),
  );
  const workflows = workflowWireFacts(context, projectId, boardTasks);
  const allTasks = boardTasks.map((task) => toTaskWire(task, workflows.get(task.id) ?? null));

  // A phone that names a `view` (protocol 0.9.0) gets only what it renders:
  // no backlog in either projection, and under 'sessions' only the tasks an
  // agent feed draws. A phone that names none gets the pre-0.9.0 payload
  // verbatim, backlog included.
  //
  // 'sessions' keeps a task with a spawn label in flight even while its
  // session_id is null: a first start has no session yet, and a respawn nulls
  // session_id (task-move.ts suspendLiveSessionForRespawn) for the whole gap
  // the label describes, so the card would otherwise vanish exactly while it
  // has something to say. It keeps a resumable paused task for the same
  // reason: a desktop pause nulls session_id too (applySuspendDbWrites), and
  // without it the feed could show Paused only until the row dropped out. A
  // paused task that offers no Resume (Done, say) stays out on purpose, though
  // its row reads `paused: true` (see `BoardTaskWire.paused`).
  const drawnOnAgentFeed = (task: BoardTaskWire): boolean =>
    task.session_id !== null || typeof task.spawn_progress === 'string' || task.resumable === true;
  const view = payload.view;
  const sessionTasksOnly = view === 'sessions';
  const backlog = view === undefined ? new BacklogRepository(getProjectDb(projectId)).list().map(toBacklogItemWire) : undefined;

  // A phone that does not read `boards` draws the first board alone, the one
  // its creates go to (`requireBoard`). The tasks are never narrowed to it: a
  // phone takes a task missing from the full view as closed, and would drop
  // the alert of an agent waiting on another board.
  const columnsOfBoard = (boardId: string): BoardColumnWire[] =>
    swimlaneRows.filter((column) => column.board_id === boardId).map(toBoardColumnWire);
  const responsePayload: ReadBoardSnapshotResponsePayload = {
    projectId,
    ...(boards.length > 1
      ? {
          columns: columnsOfBoard(boards[0].id),
          boards: boards.map((board) => ({ id: board.id, name: boardNameOf(board), columns: columnsOfBoard(board.id) })),
        }
      : { columns: swimlaneRows.map(toBoardColumnWire) }),
    tasks: sessionTasksOnly ? allTasks.filter(drawnOnAgentFeed) : allTasks,
    ...(backlog !== undefined ? { backlog } : {}),
    projectColor: deriveProjectAccentColor(projectId),
    // The Layout "Ticket Numbers" setting travels with the snapshot so the
    // phone's cards match the desktop's (protocol 0.6.0 additive field).
    showTicketNumbers: effectiveConfig.showTaskNumbers ?? true,
    // Settings > Task > Cards' Priority and Labels switches (protocol 0.29.0),
    // the same way. Settings raise no board event, so a change reaches the
    // phone with its next snapshot.
    showTaskPriority: effectiveConfig.showTaskPriority ?? true,
    showTaskLabels: effectiveConfig.showTaskLabels ?? true,
    // The link row's three switches (#1317), the same way.
    showTaskArtifacts: effectiveConfig.showTaskArtifacts ?? true,
    showTaskIssues: effectiveConfig.showTaskIssues ?? true,
    showTaskPullRequests: effectiveConfig.showTaskPullRequests ?? true,
    ...(view !== undefined ? { view } : {}),
    // Only the filtered projection needs these: a phone appending a card to a
    // column has to know the column's real length, which it cannot get from a
    // task list that dropped everything without a session on it.
    ...(sessionTasksOnly ? { taskCountsByColumnId: countTasksByColumnId(allTasks) } : {}),
    // Both projections: the Board header's Terminals button reads the full
    // one, and the Agents feed lists every project's terminals from its
    // sessions one. A command-terminals-changed board event says to re-read.
    commandTerminals: listCommandTerminalWires(context, projectId),
    // The phone keeps no grant list, so it learns here whether to offer the
    // Terminals button at all: this desktop serves the verb (it is reading
    // this field) and the device holds it.
    commandTerminalsOffered: session.capabilities.has('command-terminal'),
    // The same grant serves the verb's list-earlier and resume actions; this
    // flag is how a phone learns the desktop knows them at all.
    earlierConversationsOffered: session.capabilities.has('command-terminal'),
    // This desktop resumes a task on open through `start-session` (0.28.0),
    // so the flag is the device's grant of that verb.
    resumeOnOpenOffered: session.capabilities.has('start-session'),
    // This desktop takes uploads (0.32.0), so the paperclip shows on the grant.
    attachmentsOffered: session.capabilities.has('upload-attachment'),
    // This desktop reads a pull request's checks and sends its problems
    // (0.34.0). Two grants are involved, so the phone reads those off
    // `grantedCapabilities` and this says only what the desktop serves.
    pullRequestChecksOffered: true,
    // The whole grant (0.33.0): the owner can narrow a phone to View only or a
    // Custom set, and the phone hides what it does not hold. A grant-changed
    // board event says to re-read it.
    grantedCapabilities: [...session.capabilities],
    // The scale the cards draw `priority` against. Settings raise no board
    // event, so a change reaches the phone with its next snapshot.
    priorities: priorityScaleWire(effectiveConfig.backlog?.priorities),
  };

  const listener = (event: BoardChangedEvent): void => {
    if (event.projectId !== projectId) return;
    sendEvent(session, {
      kind: 'board',
      projectId,
      // A Command Terminal change names a session, and the envelope's taskId
      // is for a task; it rides only in `ids`.
      ...(event.change === 'command-terminals-changed' ? {} : { taskId: event.ids[0] }),
      payload: { change: event.change, ids: event.ids },
    });
  };
  const unsubscribeBoard = context.boardEvents.onBoardChanged(listener);
  // A spawn-progress label change reaches the phone as the same task-updated a
  // row change does, so it re-reads `spawn_progress` from the next snapshot.
  // The feed is throttled per task and kept off the board bus; see
  // spawn-progress-feed.ts for both reasons.
  const unsubscribeSpawnProgress = spawnProgressFeed.onTaskSpawnProgressChanged((changedProjectId, taskId) => {
    if (changedProjectId !== projectId) return;
    sendEvent(session, {
      kind: 'board',
      projectId,
      taskId,
      payload: { change: 'task-updated', ids: [taskId] },
    });
  });
  // A queued task's place moving up the line reaches the phone the same way,
  // so it re-reads `queue_place`. Kept off the board bus too; see
  // queue-place-feed.ts.
  const unsubscribeQueuePlaces = queuePlaceFeed.onQueuePlacesChanged((changedProjectId, taskIds) => {
    if (changedProjectId !== projectId) return;
    sendEvent(session, {
      kind: 'board',
      projectId,
      taskId: taskIds[0],
      payload: { change: 'task-updated', ids: taskIds },
    });
  });
  subscriptions.set(subscriptionKey, () => {
    unsubscribeBoard();
    unsubscribeSpawnProgress();
    unsubscribeQueuePlaces();
  });

  return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(responsePayload) };
}
