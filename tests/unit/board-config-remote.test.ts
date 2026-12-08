/**
 * A remote project's team board file is the host's `kangentic.json` (#1070).
 * The shell folder on this computer is not a copy of it. Personal overrides
 * stay in this computer's `kangentic.local.json`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { list() { return []; } },
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class { list() { return []; } listTransitions() { return []; } },
}));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class { listAll() { return []; } listForColumn() { return []; } },
}));
vi.mock('../../src/main/config/board-config/apply-config', () => ({
  applyBoardConfigToDb: vi.fn(() => ({ warnings: [], applied: true })),
}));
vi.mock('../../src/main/config/board-config/split-config', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/config/board-config/split-config')>();
  return {
    ...original,
    buildSplitBoardConfigFromDb: vi.fn(() => ({
      team: {
        version: 1,
        defaultBaseBranch: 'main',
        columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
        actions: [],
        transitions: [],
      },
      localColumns: null,
    })),
  };
});

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { serializeBoardJson } from '../../src/main/config/board-config/atomic-write';
import { LOCAL_FILE, TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import {
  HOST_TEAM_POLL_MS,
  HOST_TEAM_UNREACHABLE_REASON,
  setRemoteTeamFileHost,
} from '../../src/main/remote/remote-board-config';
import type { HostFileWrite } from '../../src/main/remote/protocol/messages';
import { IPC } from '../../src/shared/ipc-channels';

const HOST_ID = 'host-1';
const HOST_PROJECT = '/home/dev/app';
const HOST_TEAM_PATH = `${HOST_PROJECT}/${TEAM_FILE}`;
const TEAM = {
  version: 1,
  columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
  actions: [],
  transitions: [],
};

function fakeWindow() {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
  };
}

describe('BoardConfigManager remote team file', () => {
  let shellFolder: string;
  let hostFiles: Map<string, string>;
  let writes: HostFileWrite[];
  let readError: Error | null;
  let writeError: Error | null;
  let manager: BoardConfigManager | null;

  beforeEach(() => {
    shellFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-remote-'));
    hostFiles = new Map();
    writes = [];
    readError = null;
    writeError = null;
    manager = null;
    setRemoteProjectLookup((projectPath) => (
      projectPath === shellFolder ? { hostId: HOST_ID, path: HOST_PROJECT } : null
    ));
    setRemoteTeamFileHost({
      readFile: async (_hostId, filePath) => {
        if (readError) throw readError;
        if (!hostFiles.has(filePath)) return { exists: false, content: null };
        return { exists: true, content: hostFiles.get(filePath) ?? null };
      },
      writeFiles: async (_hostId, files) => {
        if (writeError) throw writeError;
        const conflicts: string[] = [];
        for (const file of files) {
          writes.push(file);
          if (file.expect !== undefined && (hostFiles.get(file.path) ?? null) !== file.expect) {
            conflicts.push(file.path);
            continue;
          }
          hostFiles.set(file.path, file.content);
        }
        return conflicts.length > 0 ? { written: files.length - conflicts.length, conflicts } : { written: files.length };
      },
    });
  });

  afterEach(() => {
    manager?.detach();
    manager = null;
    setRemoteProjectLookup(null);
    setRemoteTeamFileHost(null);
    fs.rmSync(shellFolder, { recursive: true, force: true });
  });

  it('readyForReconcile waits for the host, and exists() follows that answer', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    expect(manager.exists()).toBe(false);
    await manager.readyForReconcile();
    expect(manager.exists()).toBe(true);
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
  });

  it('teamReconcileBlockedReason names an unreachable host, and does not treat it as missing', async () => {
    readError = new Error('link is down');
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_UNREACHABLE_REASON);
    expect(manager.exists()).toBe(false);
    const skipped = manager.writeBackForProject('proj-1', shellFolder);
    expect(skipped).toContain(HOST_TEAM_UNREACHABLE_REASON);
    expect(writes).toEqual([]);
  });

  it('writeBackForProject sends the host the new bytes with expect of the cached text', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, previous);
    const skipped = manager.writeBackForProject('proj-1', shellFolder);
    expect(skipped).toBeNull();
    await vi.waitFor(() => {
      expect(writes.length).toBeGreaterThan(0);
    });
    expect(writes[0]).toMatchObject({
      path: HOST_TEAM_PATH,
      expect: previous,
      keepExistingMode: true,
    });
    expect(writes[0]?.content).toBe(serializeBoardJson({
      version: 1,
      defaultBaseBranch: 'main',
      columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
      actions: [],
      transitions: [],
    }));
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
  });

  it('reverts the cache when the host write fails', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    writeError = new Error('link is down');
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, previous);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await vi.waitFor(() => {
      expect(manager.writeBackForProject('proj-1', shellFolder)).toContain(HOST_TEAM_UNREACHABLE_REASON);
    });
    writeError = null;
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.exists()).toBe(true);
  });

  it('leaves kangentic.local.json on this computer', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const localPath = path.join(shellFolder, LOCAL_FILE);
    fs.writeFileSync(localPath, JSON.stringify({ stopScript: 'echo local' }));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.getStopScriptForPath(shellFolder)).toBe('echo local');
    expect(hostFiles.has(`${HOST_PROJECT}/${LOCAL_FILE}`)).toBe(false);
  });

  it('poll raises BOARD_CONFIG_CHANGED when the host file changes after apply', async () => {
    vi.useFakeTimers();
    try {
      hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
      const window = fakeWindow();
      manager = new BoardConfigManager({ ephemeral: false });
      manager.attach('proj-1', shellFolder, window as never);
      await manager.readyForReconcile();
      manager.applyConfigOnOpen();
      window.webContents.send.mockClear();
      hostFiles.set(HOST_TEAM_PATH, JSON.stringify({ ...TEAM, defaultBaseBranch: 'dev' }));
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      expect(window.webContents.send).toHaveBeenCalledWith(IPC.BOARD_CONFIG_CHANGED, 'proj-1');
    } finally {
      vi.useRealTimers();
    }
  });
});
