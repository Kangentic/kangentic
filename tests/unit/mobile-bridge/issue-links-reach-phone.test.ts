/**
 * A task's issue links reach a paired phone, end to end on this side of the
 * wire: a real project database written through the real repositories, the
 * real board bus, and a phone subscribed through `handleReadBoard`. Each case
 * makes one kind of change (a link added, a link removed, a title the desktop
 * looked up later), announces it the way its writer does, and asserts the
 * phone hears a `task-updated` board event for the task and that the next
 * snapshot it reads shows the change.
 *
 * The writers' own announcements are pinned where they live, so this file does
 * not re-prove them:
 * - the desktop edit form (TASK_UPDATE): task-write-announce.test.ts
 * - kangentic_link_issue add and remove: mcp-link-issue-handler.test.ts calls
 *   `onTaskUpdated`, and mcp-project-context.test.ts turns that into the bus's
 *   `task-updated`
 * - kangentic_link_pr dropping a same-PR link: mcp-task-pr-fields.test.ts
 * - the title refresh at project open: project-open-lifecycle.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDatabase } from '../helpers/test-database';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));

let projectDatabase: Database.Database;
vi.mock('../../../src/main/db/database', () => ({
  getProjectDb: () => projectDatabase,
}));
vi.mock('../../../src/main/ipc/helpers/project-repos', async () => {
  const { TaskRepository } = await import('../../../src/main/db/repositories/task-repository');
  const { SwimlaneRepository } = await import('../../../src/main/db/repositories/swimlane-repository');
  const { BoardRepository } = await import('../../../src/main/db/repositories/board-repository');
  return {
    getProjectRepos: () => ({ tasks: new TaskRepository(projectDatabase), swimlanes: new SwimlaneRepository(projectDatabase), boards: new BoardRepository(projectDatabase) }),
  };
});
// No task here is in a workflow or a queue; both have their own tests.
vi.mock('../../../src/main/mobile-bridge/handlers/workflow-wire', () => ({ workflowWireFacts: () => new Map() }));
vi.mock('../../../src/main/ipc/helpers/queue-snapshot', () => ({ readQueueSnapshot: () => ({ columns: [], global: [] }) }));
vi.mock('../../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: vi.fn(),
  issueLinkServers: () => ({ gitlab: new Set<string>() }),
}));

const { runProjectMigrations } = await import('../../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../../src/main/db/repositories/swimlane-repository');
const { TaskRepository } = await import('../../../src/main/db/repositories/task-repository');
const { refreshIssueLinkTitles } = await import('../../../src/main/issue-links/issue-link-refresh');
const { BoardEventBus } = await import('../../../src/main/mobile-bridge/board-event-bus');
const { announceTaskBoardChange } = await import('../../../src/main/ipc/helpers/task-write-announce');
const { handleReadBoard } = await import('../../../src/main/mobile-bridge/handlers/read-board');
const { SubscriptionRegistry } = await import('../../../src/main/mobile-bridge/session/subscription-registry');
const { NO_CONNECTED_SERVERS } = await import('../../../src/shared/issue-links/issue-reference');
const { parseBoardTaskWire } = await import('@kangentic/protocol');

import type { CapabilityRequestMessage, JsonValue, BoardTaskIssueLinkWire } from '@kangentic/protocol';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';
import type { BridgeSession } from '../../../src/main/mobile-bridge/session/bridge-session';
import type { TaskIssueLink } from '../../../src/shared/types';

const PROJECT_ID = 'project-issue-links';

const crashOnSave: TaskIssueLink = {
  url: 'https://github.com/acme/app/issues/1089', tracker: 'github', issue_id: '1089', display_id: '#1089', repository: 'acme/app', title: 'Crash on save',
};
const upstreamFix: TaskIssueLink = {
  url: 'https://github.com/other/repo/pull/12', tracker: 'github', issue_id: '12', display_id: '#12', repository: 'other/repo', title: null,
};

interface Phone {
  session: BridgeSession;
  sendMessage: ReturnType<typeof vi.fn>;
}

function phone(): Phone {
  const sendMessage = vi.fn();
  return { session: { deviceId: 'device-1', isEstablished: true, sendMessage, capabilities: new Set(['read-board']) } as unknown as BridgeSession, sendMessage };
}

function desktop(boardEvents: InstanceType<typeof BoardEventBus>): IpcContext {
  return {
    projectRepo: { getById: () => ({ id: PROJECT_ID, name: 'Acme', path: 'C:/projects/acme' }) },
    boardEvents,
    mainWindow: null,
    sessionManager: {
      listSessions: () => [],
      getActivityCache: () => ({}),
      getActivityReason: () => null,
      listColumnHolders: () => [],
      listColumnClaims: () => new Set<string>(),
    },
    configManager: { getEffectiveConfig: () => ({}) },
  } as unknown as IpcContext;
}

function readBoard(): CapabilityRequestMessage {
  return { type: 'capability-request', requestId: 'req-1', verb: 'read-board', payload: { projectId: PROJECT_ID } };
}

const noFeed = {
  spawnProgress: { onTaskSpawnProgressChanged: () => () => undefined },
  queuePlaces: { onQueuePlacesChanged: () => () => undefined },
  pushRegistrations: { registrationState: () => 'absent' as const },
};

async function snapshotIssueLinks(context: IpcContext, device: Phone, taskId: string): Promise<BoardTaskIssueLinkWire[] | null | undefined> {
  const response = await handleReadBoard(readBoard(), device.session, context, new SubscriptionRegistry(), noFeed.spawnProgress, noFeed.queuePlaces, noFeed.pushRegistrations);
  const tasks = (response.payload as { tasks: JsonValue[] }).tasks.map((task) => parseBoardTaskWire(task));
  return tasks.find((task) => task.id === taskId)?.issue_links;
}

function boardEventsSent(device: Phone): Array<{ change: string; ids: string[]; taskId?: string }> {
  return device.sendMessage.mock.calls
    .map(([message]) => (message as { event: { kind: string; taskId?: string; payload: { change: string; ids: string[] } } }).event)
    .filter((event) => event.kind === 'board')
    .map((event) => ({ ...event.payload, taskId: event.taskId }));
}

describe('a task issue link change reaches a paired phone', () => {
  let tasks: InstanceType<typeof TaskRepository>;
  let taskId: string;
  let context: IpcContext;
  let device: Phone;

  beforeEach(async () => {
    projectDatabase = openTestDatabase();
    runProjectMigrations(projectDatabase);
    const todo = new SwimlaneRepository(projectDatabase).listAll().find((lane) => lane.role === 'todo')!;
    tasks = new TaskRepository(projectDatabase);
    taskId = tasks.create({ title: 'Fix the save crash', description: '', swimlane_id: todo.id }).id;
    context = desktop(new BoardEventBus());
    device = phone();
    // The phone opens the board, which subscribes it to the project's changes.
    expect(await snapshotIssueLinks(context, device, taskId)).toEqual([]);
    device.sendMessage.mockClear();
  });

  it('a link added, then a cross-repo pull request linked beside it, in the order the card draws them', async () => {
    tasks.update({ id: taskId, issueLinkChanges: { add: [crashOnSave] } });
    announceTaskBoardChange(context, PROJECT_ID, { change: 'task-updated', ids: [taskId] });
    tasks.update({ id: taskId, issueLinkChanges: { add: [upstreamFix] } });
    announceTaskBoardChange(context, PROJECT_ID, { change: 'task-updated', ids: [taskId] });

    expect(boardEventsSent(device)).toEqual([
      { change: 'task-updated', ids: [taskId], taskId },
      { change: 'task-updated', ids: [taskId], taskId },
    ]);
    expect(await snapshotIssueLinks(context, device, taskId)).toEqual([
      { url: crashOnSave.url, tracker: 'github', display_id: '#1089', title: 'Crash on save' },
      { url: upstreamFix.url, tracker: 'github', display_id: '#12', title: null },
    ]);
  });

  it('a link removed', async () => {
    tasks.update({ id: taskId, issueLinkChanges: { add: [crashOnSave, upstreamFix] } });
    device.sendMessage.mockClear();

    tasks.update({ id: taskId, issueLinkChanges: { remove: [crashOnSave.url] } });
    announceTaskBoardChange(context, PROJECT_ID, { change: 'task-updated', ids: [taskId] });

    expect(boardEventsSent(device)).toEqual([{ change: 'task-updated', ids: [taskId], taskId }]);
    expect((await snapshotIssueLinks(context, device, taskId))?.map((link) => link.url)).toEqual([upstreamFix.url]);
  });

  it('a title the desktop looked up after the link was made', async () => {
    tasks.update({ id: taskId, issueLinkChanges: { add: [upstreamFix] } });
    device.sendMessage.mockClear();

    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Upstream fix' });
    const touched = await refreshIssueLinkTitles(PROJECT_ID, projectDatabase, { lookUp, servers: NO_CONNECTED_SERVERS });
    // What startIssueTitleRefresh does with the ids the refresh hands back.
    announceTaskBoardChange(context, PROJECT_ID, { change: 'task-updated', ids: touched });

    expect(touched).toEqual([taskId]);
    expect(boardEventsSent(device)).toEqual([{ change: 'task-updated', ids: [taskId], taskId }]);
    expect(await snapshotIssueLinks(context, device, taskId)).toEqual([
      { url: upstreamFix.url, tracker: 'github', display_id: '#12', title: 'Upstream fix' },
    ]);
  });
});
