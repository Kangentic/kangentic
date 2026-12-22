/**
 * Deleting a project stops the board config watchers only when that project is
 * the open one. One BoardConfigManager serves the whole app and watches the open
 * project's `kangentic.json` and `kangentic.local.json`. `cleanupProject`
 * (src/main/ipc/handlers/projects.ts) used to detach it for every delete, so
 * deleting any other project left the open board deaf to both files until it was
 * opened again.
 *
 * `cleanupProject` and the BoardConfigManager are REAL here, over real config
 * files. Only the OS watch is a double: `edit()` writes the file, then reports the
 * change to every watcher on it that is still open, so no case waits on fs.watch.
 * Both branches of `cleanupProject` run (the deleted folder exists, or is gone).
 *
 * Red-green: call `boardConfigManager.detach()` with no condition and the
 * "another project" cases fail. Drop the call and the "open project" cases fail.
 *
 * Harness: the heavy-module mocks follow
 * project-delete-clears-conversation-expired.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({
  existingPaths: new Set<string>(),
  watchers: [] as Array<{ filePath: string; onChange: () => void; closed: boolean }>,
}));

vi.mock('../../src/main/pty/readers/file-watcher', () => ({
  FileWatcher: class {
    private readonly entry: { filePath: string; onChange: () => void; closed: boolean };
    constructor(options: { filePath: string; onChange: () => void }) {
      this.entry = { filePath: options.filePath, onChange: options.onChange, closed: false };
      state.watchers.push(this.entry);
    }
    close(): void {
      this.entry.closed = true;
    }
  },
}));

// The apply writes the project's database, which is mocked below.
vi.mock('../../src/main/config/board-config/apply-config', () => ({
  applyBoardConfigToDb: vi.fn(() => ({ warnings: [], applied: true })),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../src/main/git/original-fs', () => ({
  default: {
    existsSync: vi.fn((target: string) => state.existingPaths.has(target)),
    unlinkSync: vi.fn(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
  },
}));

vi.mock('../../src/main/ipc/handlers/project-relocate', () => ({
  relocateProject: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/session-startup', () => ({
  resumeSuspendedSessions: vi.fn(async () => {}),
  autoSpawnTasks: vi.fn(async () => {}),
}));

vi.mock('../../src/main/transition-engine/resource-cleanup', () => ({
  cleanupStaleResourcesAsync: vi.fn(async () => {}),
  sweepAutomationRuns: vi.fn(() => 0),
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    static clearQueue = vi.fn();
  },
}));

vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => false),
  isInsideWorktree: vi.fn(() => false),
  isKangenticWorktree: vi.fn(() => false),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: vi.fn(() => []),
    get: vi.fn(),
    getOrThrow: vi.fn(),
  },
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
  getExistingProjectDb: vi.fn(() => ({})),
  closeProjectDb: vi.fn(),
}));

vi.mock('../../src/main/config/apply-runtime-config', () => ({
  applyRuntimeConfig: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  ensureLocalIgnores: vi.fn(async () => {}),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  leftoverSweepOptions: vi.fn(() => ({ stoppingEnabled: () => true, onReport: () => {} })),
}));

vi.mock('../../src/main/ipc/helpers/project-entry-search', () => ({
  searchProjectEntries: vi.fn(),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
}));

vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));

vi.mock('../../src/main/pr/pr-refresh-scheduler', () => ({
  prRefreshScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/git/git-fetch-scheduler', () => ({
  gitFetchScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/retrieval/retrieval-service', () => ({
  retrievalService: { startForProject: vi.fn(), stop: vi.fn(), reconcileEmbedWorker: vi.fn() },
}));

vi.mock('../../src/main/retrieval/retrieval-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/retrieval/retrieval-client')>()),
  retrievalClient: {
    call: vi.fn(async () => ({ breakdowns: {}, unreadable: [] })),
    closeProject: vi.fn(async () => undefined),
  },
}));

vi.mock('../../src/main/ipc/helpers/tool-breakdown-repair', () => ({
  repairToolBreakdownDurations: vi.fn(async () => ({ completed: true, scanned: 0, repaired: 0, unreadable: 0 })),
}));

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    list = () => [];
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = () => [];
    listArchived = () => [];
    countAll = () => 0;
  },
}));

vi.mock('../../src/main/workflows/workflow-project-delete', () => ({
  detachProjectFromWorkflows: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-agent')>()),
  endWorkflowAgentsOfProject: vi.fn(async () => {}),
}));
vi.mock('../../src/main/artifacts/design-agent', () => ({
  endDesignAgentsOfProject: vi.fn(async () => undefined),
}));

import type { BrowserWindow } from 'electron';
import { cleanupProject } from '../../src/main/ipc/handlers/projects';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const OPEN_PROJECT_ID = 'project-open';
const OTHER_PROJECT_ID = 'project-other';

let root: string;
let openProjectPath: string;
let otherProjectPath: string;
let manager: BoardConfigManager;
let sentToRenderer: Array<[channel: string, projectId: unknown]>;
const consoleSpies: Array<{ mockRestore: () => void }> = [];

function boardConfigText(columnName: string): string {
  return JSON.stringify({ version: 1, columns: [{ id: 'lane-1', name: columnName }], actions: [], transitions: [] });
}

/** Save a config file of the open project from outside the app. */
function edit(fileName: string): void {
  const filePath = path.join(openProjectPath, fileName);
  fs.writeFileSync(filePath, boardConfigText('Renamed outside the app'));
  for (const watcher of state.watchers) {
    if (watcher.filePath === filePath && !watcher.closed) watcher.onChange();
  }
}

function makeContext(): IpcContext {
  return {
    boardConfigManager: manager,
    sessionManager: {
      closeProjectInPtyHost: vi.fn(async () => undefined),
      kill: vi.fn(),
      awaitExit: vi.fn(async () => {}),
      remove: vi.fn(),
      removeByTaskId: vi.fn(async () => {}),
      listSessions: vi.fn(() => []),
    },
    currentProjectId: OPEN_PROJECT_ID,
    currentProjectPath: openProjectPath,
    recoveredProjects: new Set<string>(),
    snapshottedProjects: new Set<string>(),
  } as unknown as IpcContext;
}

beforeEach(() => {
  state.existingPaths.clear();
  state.watchers.length = 0;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-delete-board-config-watch-'));
  openProjectPath = path.join(root, 'open');
  otherProjectPath = path.join(root, 'other');
  fs.mkdirSync(openProjectPath);
  for (const fileName of ['kangentic.json', 'kangentic.local.json']) {
    fs.writeFileSync(path.join(openProjectPath, fileName), boardConfigText('Original'));
  }

  sentToRenderer = [];
  manager = new BoardConfigManager();
  manager.attach(OPEN_PROJECT_ID, openProjectPath, {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, projectId: unknown) => { sentToRenderer.push([channel, projectId]); },
    },
  } as unknown as BrowserWindow);

  // cleanupProject logs its progress and the "folder is gone" warning.
  consoleSpies.push(
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  );
});

afterEach(() => {
  // Also cancels the write-back a local change schedules.
  manager.detach();
  fs.rmSync(root, { recursive: true, force: true });
  for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

const FOLDER_BRANCHES = [
  { branch: 'its folder exists', folderExists: true },
  { branch: 'its folder is gone', folderExists: false },
];

describe('deleting another project keeps the open board watching its config files', () => {
  it.each(FOLDER_BRANCHES)('applies a kangentic.local.json edit when $branch', async ({ folderExists }) => {
    if (folderExists) state.existingPaths.add(otherProjectPath);

    await cleanupProject(makeContext(), OTHER_PROJECT_ID, otherProjectPath);
    edit('kangentic.local.json');

    expect(sentToRenderer).toContainEqual([IPC.BOARD_CONFIG_LOCAL_APPLIED, OPEN_PROJECT_ID]);
  });

  it.each(FOLDER_BRANCHES)('offers a kangentic.json edit when $branch', async ({ folderExists }) => {
    if (folderExists) state.existingPaths.add(otherProjectPath);

    await cleanupProject(makeContext(), OTHER_PROJECT_ID, otherProjectPath);
    edit('kangentic.json');

    expect(sentToRenderer).toContainEqual([IPC.BOARD_CONFIG_CHANGED, OPEN_PROJECT_ID]);
  });
});

describe('deleting the open project stops watching its config files', () => {
  it.each(FOLDER_BRANCHES)('ignores later edits to both files when $branch', async ({ folderExists }) => {
    if (folderExists) state.existingPaths.add(openProjectPath);

    await cleanupProject(makeContext(), OPEN_PROJECT_ID, openProjectPath);
    edit('kangentic.local.json');
    edit('kangentic.json');

    expect(sentToRenderer).toEqual([]);
  });
});
