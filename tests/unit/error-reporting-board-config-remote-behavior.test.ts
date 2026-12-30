/**
 * A remote project's team file lives on its host, and every host failure is
 * handed back as a value (`readHostTeamFile` and `writeHostTeamFile` catch the
 * rejection and return it in the result), so the catch sites in those two
 * functions cannot report. `BoardConfigManager` reads the result and reports it
 * through its `board_config` reporter, with a `host_read`, `host_write` or
 * `host_poll` stage. This runs the real manager over a fake host that rejects,
 * and checks each report: its stage, and that neither the host path nor the
 * error's own text left.
 *
 * The chokepoint reporter latches a failure by its tags, class and first stack
 * frame, so each test builds its own error inline: two tests sharing a helper
 * that makes the error would share a frame and the second would be latched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class { listAll() { return []; } listHome() { return []; } listForBoard() { return []; } },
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
import { applyBoardConfigToDb } from '../../src/main/config/board-config/apply-config';
import { TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import {
  HOST_TEAM_POLL_MS,
  HOST_TEAM_WRITE_FAILED_REASON,
  setRemoteTeamFileHost,
} from '../../src/main/remote/remote-board-config';
import { englishText } from '../../src/shared/i18n/english';

const HOST_ID = 'host-1';
const HOST_PROJECT = '/home/dev/acme-intake-app';
const HOST_TEAM_PATH = `${HOST_PROJECT}/${TEAM_FILE}`;
const TEAM_TEXT = JSON.stringify({
  version: 1,
  columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
  actions: [],
  transitions: [],
});

function fakeWindow() {
  return {
    isDestroyed: () => false,
    webContents: { send: vi.fn() },
  };
}

/** The `stage` tag of every report sent so far, in order. */
function reportedStages(): Array<string | undefined> {
  return reportHandledError.mock.calls.map(([, tags]) => (tags as Record<string, string>).stage);
}

/** What left the process: the error copy and the tags, as one string to scan for user text. */
function everythingSent(): string {
  return JSON.stringify(reportHandledError.mock.calls.map(([error, tags, contexts]) => [String(error), tags, contexts]));
}

describe('a remote team file failure is reported', () => {
  let shellFolder: string;
  let hostText: string | null;
  let readError: Error | null;
  let writeError: Error | null;
  let manager: BoardConfigManager | null;

  beforeEach(() => {
    reportHandledError.mockReset();
    shellFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-remote-report-'));
    hostText = TEAM_TEXT;
    readError = null;
    writeError = null;
    manager = null;
    vi.mocked(applyBoardConfigToDb).mockReset().mockImplementation(() => ({ warnings: [], applied: true }));
    setRemoteProjectLookup((projectPath) => (
      projectPath === shellFolder ? { hostId: HOST_ID, path: HOST_PROJECT } : null
    ));
    setRemoteTeamFileHost({
      readFile: async () => {
        if (readError) throw readError;
        return hostText === null ? { exists: false, content: null } : { exists: true, content: hostText };
      },
      writeFiles: async (_hostId, files) => {
        if (writeError) throw writeError;
        const conflicts: string[] = [];
        for (const file of files) {
          if (file.expect !== undefined && hostText !== file.expect) {
            conflicts.push(file.path);
            continue;
          }
          hostText = file.content;
        }
        return conflicts.length > 0 ? { written: files.length - conflicts.length, conflicts } : { written: files.length };
      },
    });
  });

  afterEach(() => {
    manager?.detach();
    manager = null;
    vi.useRealTimers();
    setRemoteProjectLookup(null);
    setRemoteTeamFileHost(null);
    fs.rmSync(shellFolder, { recursive: true, force: true });
  });

  it('once, with stage host_read, when the host rejects the read', async () => {
    readError = new Error(`ssh refused ${HOST_TEAM_PATH} for Acme intake`);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();

    expect(manager.teamReconcileBlockedReason()).not.toBeNull();
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({
      source: 'board_config',
      stage: 'host_read',
      error_name: 'Error',
    });
  });

  it('with stage host_write, when the host rejects the write', async () => {
    writeError = new Error(`ssh refused ${HOST_TEAM_PATH} for Acme intake`);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, TEAM_TEXT);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await vi.waitFor(() => {
      expect(manager?.writeBackForProject('proj-1', shellFolder)).toContain(englishText(HOST_TEAM_WRITE_FAILED_REASON));
    });

    expect(reportedStages()).toEqual(['host_write']);
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({
      source: 'board_config',
      stage: 'host_write',
      error_name: 'Error',
    });
  });

  it('with stage host_read, when the re-read after a write conflict rejects', async () => {
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, TEAM_TEXT);
    // A teammate changed the file, so this write conflicts, and then the host stops answering reads.
    const teammateText = JSON.stringify({ version: 1, columns: [], actions: [], transitions: [] });
    hostText = teammateText;
    readError = new Error(`ssh refused ${HOST_TEAM_PATH} for Acme intake`);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();

    await vi.waitFor(() => {
      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });
    expect(reportHandledError.mock.calls[0][1]).toMatchObject({
      source: 'board_config',
      stage: 'host_read',
      error_name: 'Error',
    });
    // Nothing was written over the teammate's file.
    expect(hostText).toBe(teammateText);
  });

  it('with stage host_poll, when the delayed open apply throws', async () => {
    vi.useFakeTimers();
    // The host is down at open, so the apply waits for a poll that finds it back.
    readError = new Error(`ssh refused ${HOST_TEAM_PATH} for Acme intake`);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(reportedStages()).toEqual(['host_read']);

    readError = null;
    vi.mocked(applyBoardConfigToDb).mockImplementation(() => {
      throw new TypeError(`Cannot read properties of undefined (reading 'Acme intake') in ${HOST_TEAM_PATH}`);
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
        expect(reportedStages()).toContain('host_poll');
      });
    } finally {
      warnSpy.mockRestore();
    }

    expect(reportedStages()).toEqual(['host_read', 'host_poll']);
    expect(reportHandledError.mock.calls[1][1]).toMatchObject({
      source: 'board_config',
      stage: 'host_poll',
      error_name: 'TypeError',
    });
  });

  it('never with the host path or the error text', async () => {
    readError = new Error(`ssh refused ${HOST_TEAM_PATH} for Acme intake in ${shellFolder}`);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(reportHandledError).toHaveBeenCalledTimes(1);

    const sent = everythingSent();
    expect(sent).not.toMatch(/acme/i);
    expect(sent).not.toContain('ssh refused');
    expect(sent).not.toContain(HOST_PROJECT);
    expect(sent).not.toContain(HOST_TEAM_PATH);
    expect(sent).not.toContain(shellFolder);
  });

  it('never when no host is set, since that result carries no error', async () => {
    setRemoteTeamFileHost(null);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.teamReconcileBlockedReason()).not.toBeNull();

    manager.rememberHostTeamFile(shellFolder, TEAM_TEXT);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    // The push ran and failed, so the board says so, and there was no error to report.
    await vi.waitFor(() => {
      expect(manager?.writeBackForProject('proj-1', shellFolder)).toContain(englishText(HOST_TEAM_WRITE_FAILED_REASON));
    });
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
