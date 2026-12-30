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
import { serializeBoardJson } from '../../src/main/config/board-config/atomic-write';
import { assembleBoardConfig } from '../../src/main/config/board-config/build-config';
import { BoardConfigUnreadableError, LOCAL_FILE, TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import { buildSplitBoardConfigFromDb } from '../../src/main/config/board-config/split-config';
import {
  HOST_TEAM_FILE_MAX_BYTES,
  HOST_TEAM_PENDING_REASON,
  HOST_TEAM_POLL_MS,
  HOST_TEAM_RESEND_MAX_MS,
  HOST_TEAM_TOO_LARGE_POLL_MS,
  HOST_TEAM_TOO_LARGE_REASON,
  HOST_TEAM_UNREACHABLE_REASON,
  HOST_TEAM_WRITE_FAILED_REASON,
  setRemoteTeamFileHost,
} from '../../src/main/remote/remote-board-config';
import type { HostFileWrite } from '../../src/main/remote/protocol/messages';
import type { BoardPromptEntry } from '../../src/shared/board/board-prompts';
import { IPC } from '../../src/shared/ipc-channels';
import { englishText } from '../../src/shared/i18n/english';

const TEAM_NOT_APPLIED = 'kangentic.json could not be applied, so the board loaded from the local database.';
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

/** A call the test releases by hand, to hold a host answer open while something else happens. */
interface Gate {
  reached: boolean;
  release: () => void;
  promise: Promise<void>;
}

function makeGate(): Gate {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { reached: false, release, promise };
}

/** The board the database builds, for a write-back. Each key past the base ones tells one build from another. */
function builtTeam(extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    defaultBaseBranch: 'main',
    columns: [{ id: 'lane-1', name: 'To Do', role: 'todo' }],
    actions: [],
    transitions: [],
    ...extra,
  };
}

function nextBuildIs(team: Record<string, unknown>): void {
  vi.mocked(buildSplitBoardConfigFromDb).mockReturnValueOnce({
    team,
    localColumns: null,
  } as unknown as ReturnType<typeof buildSplitBoardConfigFromDb>);
}

function changedEvents(window: ReturnType<typeof fakeWindow>): unknown[][] {
  return window.webContents.send.mock.calls.filter((call) => call[0] === IPC.BOARD_CONFIG_CHANGED);
}

function warningEvents(window: ReturnType<typeof fakeWindow>): unknown[][] {
  return window.webContents.send.mock.calls.filter((call) => call[0] === IPC.BOARD_CONFIG_WARNINGS);
}

/** Let the fake host's answers and the manager's promise chains finish, under fake timers. */
async function flush(): Promise<void> {
  for (let round = 0; round < 10; round += 1) await vi.advanceTimersByTimeAsync(0);
}

describe('BoardConfigManager remote team file', () => {
  let shellFolder: string;
  let hostFiles: Map<string, string>;
  let writes: HostFileWrite[];
  let readError: Error | null;
  let writeError: Error | null;
  let manager: BoardConfigManager | null;
  /** Gates for the next reads and writes, in order. A read answers with the text it saw before its gate opens. */
  let readGates: Gate[];
  let writeGates: Gate[];
  /** The host path of every read that reached the host. */
  let reads: string[];
  /** When each write was asked for, whether it then landed or failed. */
  let writeAttempts: number[];
  /** When set, every read answers with this text whatever the host file holds (a read that raced a write). */
  let readAnswerOverride: string | undefined;
  /** When true, the next held write fails once its gate opens, as a link that drops mid-push. */
  let failHeldWrite: boolean;

  /** Hold the next host read: it takes the host's text now and answers when released. */
  function holdNextRead(): Gate {
    const gate = makeGate();
    readGates.push(gate);
    return gate;
  }

  /** Hold the next host write before it lands, so the push stays in flight. */
  function holdNextWrite(): Gate {
    const gate = makeGate();
    writeGates.push(gate);
    return gate;
  }

  beforeEach(() => {
    shellFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-remote-'));
    hostFiles = new Map();
    writes = [];
    readError = null;
    writeError = null;
    manager = null;
    readGates = [];
    writeGates = [];
    reads = [];
    writeAttempts = [];
    readAnswerOverride = undefined;
    failHeldWrite = false;
    // Pending once-values from an earlier test must not leak into this one.
    vi.mocked(buildSplitBoardConfigFromDb).mockReset().mockImplementation(() => ({
      team: builtTeam(),
      localColumns: null,
    }) as unknown as ReturnType<typeof buildSplitBoardConfigFromDb>);
    vi.mocked(applyBoardConfigToDb).mockReset().mockImplementation(() => ({ warnings: [], applied: true }));
    setRemoteProjectLookup((projectPath) => (
      projectPath === shellFolder ? { hostId: HOST_ID, path: HOST_PROJECT } : null
    ));
    setRemoteTeamFileHost({
      readFile: async (_hostId, filePath) => {
        reads.push(filePath);
        if (readError) throw readError;
        const answer = readAnswerOverride !== undefined
          ? { exists: true, content: readAnswerOverride }
          : hostFiles.has(filePath)
            ? { exists: true, content: hostFiles.get(filePath) ?? null }
            : { exists: false, content: null };
        const gate = readGates.shift();
        if (gate) {
          gate.reached = true;
          await gate.promise;
        }
        return answer;
      },
      writeFiles: async (_hostId, files) => {
        writeAttempts.push(Date.now());
        if (writeError) throw writeError;
        const gate = writeGates.shift();
        if (gate) {
          gate.reached = true;
          await gate.promise;
          if (failHeldWrite) {
            failHeldWrite = false;
            throw new Error('link dropped mid-push');
          }
        }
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
    vi.useRealTimers();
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
    expect(skipped).toContain(englishText(HOST_TEAM_UNREACHABLE_REASON));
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
    expect(writes[0]?.content).toBe(serializeBoardJson(builtTeam()));
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
  });

  it('keeps an edit the host never got, and the next open sends it instead of applying the older host file', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    writeError = new Error('link is down');
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, previous);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await vi.waitFor(() => {
      expect(manager?.writeBackForProject('proj-1', shellFolder)).toContain(englishText(HOST_TEAM_WRITE_FAILED_REASON));
    });
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(previous);

    writeError = null;
    vi.mocked(applyBoardConfigToDb).mockClear();
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.teamReconcileBlockedReason()).toBeNull();
    expect(manager.exists()).toBe(true);
    manager.applyConfigOnOpen();
    // Applying the host's file here would put the database back to the text
    // the edit was made on, and the export below would then send nothing.
    expect(applyBoardConfigToDb).not.toHaveBeenCalled();
    manager.exportFromDb();
    await vi.waitFor(() => {
      expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(builtTeam()));
    });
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

  // What a user loses if this breaks: two quick board edits read as a teammate's conflict, so the second
  // edit never reaches the host and the board and the team's file drift apart without a word.
  it('sends a second board write behind the first, expecting the first one\'s text, with no false conflict', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, previous);
    const first = builtTeam({ defaultBaseBranch: 'first' });
    const second = builtTeam({ defaultBaseBranch: 'second' });

    const firstPush = holdNextWrite();
    nextBuildIs(first);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await vi.waitFor(() => { expect(firstPush.reached).toBe(true); });

    nextBuildIs(second);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    firstPush.release();

    await vi.waitFor(() => { expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(second)); });
    expect(writes.map((write) => write.expect)).toEqual([previous, serializeBoardJson(first)]);
  });

  // What a user loses if this breaks: a teammate's edit to the shared board is overwritten by this
  // computer's older text, or the open board never learns the teammate's change.
  it('keeps the teammate\'s text on a conflict, adopts it, tells the board once, and drops the push queued behind', async () => {
    const previous = JSON.stringify(TEAM);
    const teammate = JSON.stringify({ ...TEAM, stopScript: 'echo teammate' });
    hostFiles.set(HOST_TEAM_PATH, previous);
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    manager.applyConfigOnOpen();
    window.webContents.send.mockClear();

    const firstPush = holdNextWrite();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'first' }));
    manager.writeBackForProject('proj-1', shellFolder);
    await vi.waitFor(() => { expect(firstPush.reached).toBe(true); });
    nextBuildIs(builtTeam({ defaultBaseBranch: 'second' }));
    manager.writeBackForProject('proj-1', shellFolder);

    // The teammate's file lands while the first push is on its way.
    hostFiles.set(HOST_TEAM_PATH, teammate);
    firstPush.release();

    await vi.waitFor(() => { expect(changedEvents(window)).toHaveLength(1); });
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(teammate);
    expect(manager.getStopScriptForPath(shellFolder)).toBe('echo teammate');

    // A push that is not sent cannot be polled for, so a third write is the
    // sentinel: pushes run in order, so once it lands the second one has had
    // its turn. It expects the teammate's text, which it could not if the
    // second push had gone out first.
    const third = builtTeam({ defaultBaseBranch: 'third' });
    nextBuildIs(third);
    manager.writeBackForProject('proj-1', shellFolder);
    await vi.waitFor(() => { expect(writes).toHaveLength(2); });
    expect(writes[1]?.expect).toBe(teammate);
    expect(writes.map((write) => write.content)).not.toContain(
      serializeBoardJson(builtTeam({ defaultBaseBranch: 'second' })),
    );
    expect(changedEvents(window)).toEqual([[IPC.BOARD_CONFIG_CHANGED, 'proj-1']]);
  });

  // What a user loses if this breaks: a poll that began before an edit answers with the older host text
  // and puts the board back, so a saved edit vanishes from the screen.
  it('drops a pull that started before a write, and raises no change for it', async () => {
    vi.useFakeTimers();
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    manager.applyConfigOnOpen();
    window.webContents.send.mockClear();

    const slowRead = holdNextRead();
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    expect(slowRead.reached).toBe(true);

    const written = builtTeam({ stopScript: 'echo written' });
    nextBuildIs(written);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await flush();
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(written));

    // The read answers with the text the host held before the write.
    slowRead.release();
    await flush();
    expect(manager.getStopScriptForPath(shellFolder)).toBe('echo written');
    expect(changedEvents(window)).toEqual([]);
  });

  // What a user loses if this breaks: the poll raises a "file changed" prompt for a teammate's edit while
  // this computer's own push is still on its way, and confirming it drops the user's edit.
  it('sends no change event on a poll tick while a push is in flight', async () => {
    vi.useFakeTimers();
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    manager.applyConfigOnOpen();
    window.webContents.send.mockClear();

    const push = holdNextWrite();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'mine' }));
    manager.writeBackForProject('proj-1', shellFolder);
    await flush();
    expect(push.reached).toBe(true);
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify({ ...TEAM, defaultBaseBranch: 'theirs' }));
    const readsBefore = reads.length;

    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 2);

    expect(reads.length).toBe(readsBefore);
    expect(changedEvents(window)).toEqual([]);
  });

  // What a user loses if this breaks: an edit made while the host link was down is lost, or the next
  // open applies the host's older text over it. Here the poll after the reconnect sends it.
  it('resends an edit the host never got on the poll after it answers, applying nothing and telling the board nothing', async () => {
    vi.useFakeTimers();
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    manager.applyConfigOnOpen();
    vi.mocked(applyBoardConfigToDb).mockClear();
    window.webContents.send.mockClear();

    const edited = builtTeam({ defaultBaseBranch: 'edited' });
    nextBuildIs(edited);
    writeError = new Error('link is down');
    manager.exportFromDb();
    await flush();
    expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON);
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(JSON.stringify(TEAM));

    writeError = null;
    nextBuildIs(edited);
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();

    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(edited));
    expect(applyBoardConfigToDb).not.toHaveBeenCalled();
    expect(changedEvents(window)).toEqual([]);
  });

  // What a user loses if this breaks: after an outage, the user's older edit is pushed over a teammate's
  // newer file on the host, destroying the teammate's work.
  it('lets a teammate\'s change made during an outage win on the next poll, and does not push the edit over it', async () => {
    vi.useFakeTimers();
    const teammate = JSON.stringify({ ...TEAM, stopScript: 'echo teammate' });
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    manager.applyConfigOnOpen();
    window.webContents.send.mockClear();

    nextBuildIs(builtTeam({ defaultBaseBranch: 'edited' }));
    writeError = new Error('link is down');
    manager.exportFromDb();
    await flush();
    expect(writes).toEqual([]);

    writeError = null;
    hostFiles.set(HOST_TEAM_PATH, teammate);
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();

    expect(writes).toEqual([]);
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(teammate);
    expect(changedEvents(window)).toEqual([[IPC.BOARD_CONFIG_CHANGED, 'proj-1']]);
  });

  // What a user loses if this breaks: a project opened while its host was down never gets the team's
  // board applied once the host returns, or gets the banner again every two seconds.
  it('applies the team file once when the host comes back after a down open, and sends the warnings once', async () => {
    vi.useFakeTimers();
    readError = new Error('link is down');
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();
    expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_UNREACHABLE_REASON);

    readError = null;
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();

    expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
    expect(warningEvents(window)).toEqual([[IPC.BOARD_CONFIG_WARNINGS, 'proj-1', []]]);
    expect(manager.teamReconcileBlockedReason()).toBeNull();
    // The delayed open exports the board too, as an open that found the host up does.
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(builtTeam()));

    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 3);
    await flush();
    expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
    expect(warningEvents(window)).toHaveLength(1);
  });

  // What a user loses if this breaks: a failed delayed apply is silent, or raises its banner again at
  // every poll for as long as the project stays open.
  it('says the team file was not applied when the delayed apply throws, and does not say it again', async () => {
    vi.useFakeTimers();
    readError = new Error('link is down');
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();

    readError = null;
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    vi.mocked(applyBoardConfigToDb).mockImplementation(() => { throw new Error('apply defect'); });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 3);
      await flush();
    } finally {
      warnSpy.mockRestore();
    }

    const warnings = warningEvents(window);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.[1]).toBe('proj-1');
    const pushed = warnings[0]?.[2] as string[];
    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.startsWith(TEAM_NOT_APPLIED)).toBe(true);
    expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
  });

  // What a user loses if this breaks: a team file the helper cut short is applied or written back, and
  // the board's tail is lost on the host for everyone.
  it('treats a host file at the read cap as too large, and writes nothing to the host', async () => {
    hostFiles.set(HOST_TEAM_PATH, 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();

    expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_TOO_LARGE_REASON);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toContain(englishText(HOST_TEAM_TOO_LARGE_REASON));
    expect(writes).toEqual([]);
  });

  // What a user loses if this breaks: a settings save on a remote project writes a kangentic.json into
  // the empty shell folder on this computer, and the host's file never changes.
  it('sends a settings save on a remote project to the host, expecting the host text, and writes no file here', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();

    manager.setDefaultBaseBranch('develop');

    await vi.waitFor(() => { expect(writes).toHaveLength(1); });
    expect(writes[0]?.path).toBe(HOST_TEAM_PATH);
    expect(writes[0]?.expect).toBe(previous);
    expect(JSON.parse(writes[0]?.content ?? '{}').defaultBaseBranch).toBe('develop');
    expect(JSON.parse(hostFiles.get(HOST_TEAM_PATH) ?? '{}').defaultBaseBranch).toBe('develop');
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
  });

  // What a user loses if this breaks: a Board Profile or a shared shortcut saved on a remote project is
  // written into the empty shell folder here, and the team's file on the host never gets it.
  it('sends saved profiles and team shortcuts to the host, and keeps personal shortcuts here', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    const profile = { id: 'profile-1', name: 'Fast', columns: {} };
    const shared = { id: 'shared-1', label: 'Shared', command: 'echo shared' };
    const personal = { id: 'personal-1', label: 'Personal', command: 'echo personal' };

    manager.setBoardProfiles([profile]);
    manager.setShortcuts([shared], 'team');
    manager.setShortcuts([personal], 'local');

    await vi.waitFor(() => { expect(writes).toHaveLength(2); });
    expect(JSON.parse(hostFiles.get(HOST_TEAM_PATH) ?? '{}')).toMatchObject({ profiles: [profile], shortcuts: [shared] });
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(shellFolder, LOCAL_FILE), 'utf-8'))).toEqual({ shortcuts: [personal] });
  });

  // What a user loses if this breaks: a host file holding only whitespace is remembered as "absent", so
  // the next push expects no file, conflicts with the file that is there, and the edit never lands.
  it('keeps a blank host file as the host\'s bytes: no file to read, and a push that expects those bytes', async () => {
    hostFiles.set(HOST_TEAM_PATH, '\n');
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, '\n');

    expect(manager.existsForPath(shellFolder)).toBe(false);
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();

    await vi.waitFor(() => { expect(writes).toHaveLength(1); });
    expect(writes[0]?.expect).toBe('\n');
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(builtTeam()));
  });

  // What a user loses if this breaks: switching away from a remote project leaves a timer reading its
  // host forever, holding a connection and raising events for a project nobody has open.
  it('stops the host poll when the project is detached', async () => {
    vi.useFakeTimers();
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    const readsWhileAttached = reads.length;
    expect(readsWhileAttached).toBeGreaterThan(1);

    manager.detach();
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 5);
    await flush();

    expect(reads.length).toBe(readsWhileAttached);
  });

  // What a user loses if this breaks: an agent edits a remote project that was never opened here, and the
  // write goes out against no known host text, so it conflicts or is built on a stale board.
  it('reads the host first for a project never read, then pushes expecting what it read', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    manager = new BoardConfigManager({ ephemeral: false });

    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    expect(writes).toEqual([]);

    await vi.waitFor(() => { expect(writes).toHaveLength(1); });
    expect(reads).toContain(HOST_TEAM_PATH);
    expect(writes[0]?.expect).toBe(previous);
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(builtTeam()));
  });

  /** An attached remote project whose open has been applied, with the sends and apply calls cleared. */
  async function openAppliedRemoteProject(window: ReturnType<typeof fakeWindow>): Promise<BoardConfigManager> {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const opened = new BoardConfigManager({ ephemeral: false });
    manager = opened;
    opened.attach('proj-1', shellFolder, window as never);
    await opened.readyForReconcile();
    opened.applyConfigOnOpen();
    vi.mocked(applyBoardConfigToDb).mockClear();
    window.webContents.send.mockClear();
    return opened;
  }

  // What a user loses if this breaks: after a push fails, the edits queued behind it still go to the host
  // out of order, so the host file ends on an older board than the one the user last saved.
  it('drops the pushes queued behind a failed one, and resends the board once when the host answers again', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      const previous = JSON.stringify(TEAM);

      const firstPush = holdNextWrite();
      failHeldWrite = true;
      nextBuildIs(builtTeam({ defaultBaseBranch: 'first' }));
      expect(open.writeBackForProject('proj-1', shellFolder)).toBeNull();
      await flush();
      expect(firstPush.reached).toBe(true);
      nextBuildIs(builtTeam({ defaultBaseBranch: 'second' }));
      expect(open.writeBackForProject('proj-1', shellFolder)).toBeNull();

      firstPush.release();
      await flush();
      expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON);
      expect(writes).toEqual([]);
      expect(hostFiles.get(HOST_TEAM_PATH)).toBe(previous);

      const recovered = builtTeam({ defaultBaseBranch: 'recovered' });
      nextBuildIs(recovered);
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();
      expect(writes.map((write) => write.content)).toEqual([serializeBoardJson(recovered)]);
      expect(open.teamReconcileBlockedReason()).toBeNull();

      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 3);
      await flush();
      expect(writes).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a conflict whose re-read gets no answer leaves the old text as the
  // one a later push expects, so the next edit overwrites a teammate's file or reads as a false conflict.
  it('reads the board as not read yet when the host cannot be reached after a conflict, and recovers on the next poll', async () => {
    vi.useFakeTimers();
    const teammate = JSON.stringify({ ...TEAM, stopScript: 'echo teammate' });
    const window = fakeWindow();
    const open = await openAppliedRemoteProject(window);

    const push = holdNextWrite();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'mine' }));
    open.writeBackForProject('proj-1', shellFolder);
    await flush();
    expect(push.reached).toBe(true);
    hostFiles.set(HOST_TEAM_PATH, teammate);
    readError = new Error('link is down');
    push.release();
    await flush();

    expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_PENDING_REASON);
    expect(open.exists()).toBe(false);
    expect(writes).toHaveLength(1);
    open.exportFromDb();
    await flush();
    expect(writes).toHaveLength(1);

    readError = null;
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    expect(open.teamReconcileBlockedReason()).toBeNull();
    expect(open.getStopScriptForPath(shellFolder)).toBe('echo teammate');
    expect(changedEvents(window)).toEqual([[IPC.BOARD_CONFIG_CHANGED, 'proj-1']]);
    expect(writes).toHaveLength(1);
  });

  // What a user loses if this breaks: a teammate deleting the file raises a "file changed" prompt with
  // nothing to offer, and the next push does not expect the file to be absent.
  it('tells the board nothing when the teammate deleted the file, and expects no file on the next push', async () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const open = await openAppliedRemoteProject(window);

    const push = holdNextWrite();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'mine' }));
    open.writeBackForProject('proj-1', shellFolder);
    await flush();
    expect(push.reached).toBe(true);
    hostFiles.delete(HOST_TEAM_PATH);
    push.release();
    await flush();

    expect(changedEvents(window)).toEqual([]);
    expect(open.exists()).toBe(false);
    expect(open.teamReconcileBlockedReason()).toBeNull();

    nextBuildIs(builtTeam({ defaultBaseBranch: 'again' }));
    expect(open.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await flush();
    expect(writes).toHaveLength(2);
    expect(writes[1]?.expect).toBeNull();
    expect(changedEvents(window)).toEqual([]);
  });

  // What a user loses if this breaks: an edit that failed to reach the host is lost, because once the
  // board again equals the host's text the next open still reads the edit as pending and skips the apply.
  it('clears a stuck unsaved edit when the board again equals the host text', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      writeError = new Error('link is down');
      nextBuildIs(builtTeam({ defaultBaseBranch: 'lost' }));
      open.exportFromDb();
      await vi.waitFor(() => { expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON); });
      writeError = null;
      await vi.waitFor(async () => {
        await open.readyForReconcile();
        expect(open.teamReconcileBlockedReason()).toBeNull();
      });
      // The edit is still marked unsaved, so an open would skip the apply.
      open.applyConfigOnOpen();
      expect(applyBoardConfigToDb).not.toHaveBeenCalled();

      nextBuildIs(TEAM);
      open.exportFromDb();
      expect(writes).toEqual([]);
      open.applyConfigOnOpen();
      expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: an edit made while the host is down is forgotten, so the poll that
  // follows the reconnect has nothing to send and the shared board never gets it.
  it('marks an edit made while the host is down as unsaved, and the next poll after it answers sends it', async () => {
    vi.useFakeTimers();
    const open = await openAppliedRemoteProject(fakeWindow());
    readError = new Error('link is down');
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_UNREACHABLE_REASON);

    const skipped = open.writeBackForProject('proj-1', shellFolder);
    expect(skipped).toContain(englishText(HOST_TEAM_UNREACHABLE_REASON));
    expect(writes).toEqual([]);

    readError = null;
    const edited = builtTeam({ defaultBaseBranch: 'edited' });
    nextBuildIs(edited);
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    expect(writes.map((write) => write.content)).toEqual([serializeBoardJson(edited)]);
    expect(applyBoardConfigToDb).not.toHaveBeenCalled();
  });

  // What a user loses if this breaks: an edit made while the host was down, and so never sent, is pushed
  // over the file a teammate changed in the meantime.
  it('lets a teammate\'s change win over an edit made while the host was down and never sent', async () => {
    vi.useFakeTimers();
    const teammate = JSON.stringify({ ...TEAM, stopScript: 'echo teammate' });
    const window = fakeWindow();
    const open = await openAppliedRemoteProject(window);
    readError = new Error('link is down');
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'edited' }));
    expect(open.writeBackForProject('proj-1', shellFolder)).toContain(englishText(HOST_TEAM_UNREACHABLE_REASON));

    readError = null;
    hostFiles.set(HOST_TEAM_PATH, teammate);
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();

    expect(writeAttempts).toEqual([]);
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(teammate);
    expect(changedEvents(window)).toEqual([[IPC.BOARD_CONFIG_CHANGED, 'proj-1']]);
  });

  // What a user loses if this breaks: a retry loop with no bound keeps asking a host that is down for as
  // long as an MCP tool call's write-back stays pending.
  it('stops asking after the retry bound for a remote project that is not open and whose host is down', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      readError = new Error('link is down');
      manager = new BoardConfigManager({ ephemeral: false });
      expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
      await vi.waitFor(() => { expect(reads).toHaveLength(3); });
      // The retries chain on promises alone, so a turn of the event loop lets any further read happen.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(reads).toEqual([HOST_TEAM_PATH, HOST_TEAM_PATH, HOST_TEAM_PATH]);
      expect(writes).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a read that raced a push answers with the older host text and puts
  // the board back, so an edit already saved vanishes. The write generation alone is equal here, since
  // the read began after the write.
  it('drops a pull that began after a write while its push is still in flight', async () => {
    vi.useFakeTimers();
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    manager = new BoardConfigManager({ ephemeral: false });
    manager.rememberHostTeamFile(shellFolder, previous);
    const written = builtTeam({ stopScript: 'echo written' });
    vi.mocked(buildSplitBoardConfigFromDb).mockImplementation(() => ({
      team: written,
      localColumns: null,
    }) as unknown as ReturnType<typeof buildSplitBoardConfigFromDb>);

    const push = holdNextWrite();
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await flush();
    expect(push.reached).toBe(true);

    // The cached read is now stale, so this write-back reads the host again first.
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS + 1);
    readAnswerOverride = JSON.stringify({ ...TEAM, stopScript: 'echo other' });
    expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
    await flush();
    expect(reads.length).toBeGreaterThan(0);
    expect(manager.getStopScriptForPath(shellFolder)).toBe('echo written');

    readAnswerOverride = undefined;
    push.release();
    await flush();
    // Had the other text been adopted, the board would differ from it and send a second push.
    expect(writes).toHaveLength(1);
    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(written));
  });

  // What a user loses if this breaks: a later edit lands while an earlier push finishes, and the earlier
  // push clears the unsaved mark, so an open applies the host text over the edit that is still on its way.
  it('keeps the unsaved mark when a push lands behind a newer text, and clears it when the newest lands', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      writeError = new Error('link is down');
      nextBuildIs(builtTeam({ defaultBaseBranch: 'lost' }));
      open.exportFromDb();
      await vi.waitFor(() => { expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON); });
      writeError = null;
      await vi.waitFor(async () => {
        await open.readyForReconcile();
        expect(open.teamReconcileBlockedReason()).toBeNull();
      });

      const firstPush = holdNextWrite();
      const secondPush = holdNextWrite();
      const first = builtTeam({ defaultBaseBranch: 'first' });
      const second = builtTeam({ defaultBaseBranch: 'second' });
      nextBuildIs(first);
      open.writeBackForProject('proj-1', shellFolder);
      await vi.waitFor(() => { expect(firstPush.reached).toBe(true); });
      nextBuildIs(second);
      open.writeBackForProject('proj-1', shellFolder);

      firstPush.release();
      await vi.waitFor(() => { expect(secondPush.reached).toBe(true); });
      expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(first));
      open.applyConfigOnOpen();
      expect(applyBoardConfigToDb).not.toHaveBeenCalled();

      secondPush.release();
      await vi.waitFor(() => { expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(second)); });
      await vi.waitFor(() => {
        open.applyConfigOnOpen();
        expect(applyBoardConfigToDb).toHaveBeenCalled();
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: the Stop script of a remote project nobody opened this session
  // reads as none, so a pause skips the user's script.
  it('answers a Stop script lookup on a never-read remote project with none, then the host script once the read lands', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify({ ...TEAM, stopScript: 'echo host' }));
    manager = new BoardConfigManager({ ephemeral: false });
    const lookups = manager;

    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(reads).toEqual([HOST_TEAM_PATH]);
    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(reads).toHaveLength(1);

    await vi.waitFor(() => { expect(lookups.getStopScriptForPath(shellFolder)).toBe('echo host'); });
    expect(reads).toHaveLength(1);
  });

  // What a user loses if this breaks: a Stop script saved on a never-read remote project is written over a
  // host file this computer never saw, or the save fails for good because nothing ever reads the host.
  it('refuses a Stop script save on a never-read remote project, and saves it once the read lands', async () => {
    const hostText = JSON.stringify({ ...TEAM, defaultBaseBranch: 'develop' });
    hostFiles.set(HOST_TEAM_PATH, hostText);
    manager = new BoardConfigManager({ ephemeral: false });
    const saving = manager;
    const read = holdNextRead();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => saving.setStopScript(shellFolder, 'echo new')).toThrow(BoardConfigUnreadableError);
      expect(() => saving.setStopScript(shellFolder, 'echo new')).toThrow(englishText(HOST_TEAM_PENDING_REASON));
      expect(read.reached).toBe(true);
      expect(writes).toEqual([]);

      read.release();
      await vi.waitFor(() => { saving.setStopScript(shellFolder, 'echo new'); });
      await vi.waitFor(() => { expect(writes).toHaveLength(1); });
      expect(writes[0]?.expect).toBe(hostText);
      expect(JSON.parse(writes[0]?.content ?? '{}')).toMatchObject({ stopScript: 'echo new', defaultBaseBranch: 'develop' });
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a Stop script lookup on a project whose host is down starts a read on
  // every call, and a pause that checks it for each task holds a connection that is not there.
  it('starts one read for repeated Stop script lookups inside one poll interval when the host is down', async () => {
    vi.useFakeTimers();
    readError = new Error('link is down');
    manager = new BoardConfigManager({ ephemeral: false });
    const lookups = manager;

    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(reads).toHaveLength(1);
    await flush();
    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(reads).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    expect(lookups.getStopScriptForPath(shellFolder)).toBeNull();
    expect(reads).toHaveLength(2);
  });

  // What a user loses if this breaks: a project opened with its host down and no team file, whose local
  // file cannot be read, raises its open banner again on every poll for as long as it stays open.
  it('runs the delayed open once when its export is skipped, and not again on later polls', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      fs.writeFileSync(path.join(shellFolder, LOCAL_FILE), '{ not json');
      readError = new Error('link is down');
      const window = fakeWindow();
      manager = new BoardConfigManager({ ephemeral: false });
      manager.attach('proj-1', shellFolder, window as never);
      await manager.readyForReconcile();
      expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_UNREACHABLE_REASON);

      readError = null;
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();
      expect(warningEvents(window)).toEqual([[IPC.BOARD_CONFIG_WARNINGS, 'proj-1', []]]);

      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 3);
      await flush();
      // The local file's own watcher may add its unreadable-file line. The open's line is the empty one.
      const openLines = warningEvents(window).filter((call) => (call[2] as string[]).length === 0);
      expect(openLines).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: every settings save on a local project asks the projects table
  // whether it is remote, and a remote project attached next does not read from its host.
  it('looks a local project up once at attach, and reads the host of a remote project attached after it', async () => {
    const localFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-local-'));
    const lookup = vi.fn((projectPath: string) => (
      projectPath === shellFolder ? { hostId: HOST_ID, path: HOST_PROJECT } : null
    ));
    setRemoteProjectLookup(lookup);
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    try {
      manager = new BoardConfigManager({ ephemeral: false });
      manager.attach('local-1', localFolder, fakeWindow() as never);
      const lookupsAtAttach = lookup.mock.calls.length;
      expect(lookupsAtAttach).toBeGreaterThan(0);
      for (let write = 0; write < 3; write += 1) {
        expect(manager.writeBackForProject('local-1', localFolder)).toBeNull();
      }
      expect(lookup.mock.calls.length).toBe(lookupsAtAttach);
      expect(reads).toEqual([]);

      manager.detach();
      manager.attach('proj-1', shellFolder, fakeWindow() as never);
      await manager.readyForReconcile();
      expect(reads).toContain(HOST_TEAM_PATH);
      expect(manager.exists()).toBe(true);
    } finally {
      manager?.detach();
      fs.rmSync(localFolder, { recursive: true, force: true });
    }
  });

  // What a user loses if this breaks: a Team prompt saved on a remote project is written into the empty
  // shell folder here, so no teammate gets it and the host's file never changes.
  it('writes a Team prompt list to the host file, writes no file here, and reads it back', async () => {
    const previous = JSON.stringify(TEAM);
    hostFiles.set(HOST_TEAM_PATH, previous);
    const entries: BoardPromptEntry[] = [{ id: 'daily', name: 'Daily', message: 'Summarize today.' }];
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();

    manager.setPrompts(entries, 'team', shellFolder);

    await vi.waitFor(() => { expect(writes).toHaveLength(1); });
    expect(writes[0]).toMatchObject({ path: HOST_TEAM_PATH, expect: previous });
    expect(JSON.parse(hostFiles.get(HOST_TEAM_PATH) ?? '{}').prompts).toEqual(entries);
    expect(fs.existsSync(path.join(shellFolder, TEAM_FILE))).toBe(false);
    expect(manager.getPromptEntriesForPath(shellFolder).team).toEqual(entries);
  });

  // What a user loses if this breaks: an edit made while the app reads back a teammate's winning file is
  // pushed expecting their text, so it replaces their file with a board built on the text that lost.
  it('drops an edit made while the teammate\'s file is being read back after a conflict', async () => {
    vi.useFakeTimers();
    const teammate = JSON.stringify({ ...TEAM, stopScript: 'echo teammate' });
    const open = await openAppliedRemoteProject(fakeWindow());

    const push = holdNextWrite();
    nextBuildIs(builtTeam({ defaultBaseBranch: 'mine' }));
    open.writeBackForProject('proj-1', shellFolder);
    await flush();
    expect(push.reached).toBe(true);
    hostFiles.set(HOST_TEAM_PATH, teammate);

    const readBack = holdNextRead();
    push.release();
    await flush();
    expect(readBack.reached).toBe(true);
    nextBuildIs(builtTeam({ defaultBaseBranch: 'during' }));
    expect(open.writeBackForProject('proj-1', shellFolder)).toBeNull();
    readBack.release();
    await flush();

    expect(hostFiles.get(HOST_TEAM_PATH)).toBe(teammate);
    expect(writes).toHaveLength(1);
    expect(open.getStopScriptForPath(shellFolder)).toBe('echo teammate');
  });

  // What a user loses if this breaks: a Stop script or a shortcut saved while the host refuses writes is
  // gone for good. Only the file holds these, so no later export of the database can bring them back.
  it.each([
    {
      label: 'a Stop script',
      save: (saving: BoardConfigManager) => saving.setStopScript(shellFolder, 'echo saved'),
      saved: { stopScript: 'echo saved' },
      breakLocalFile: false,
    },
    {
      label: 'a team shortcut',
      save: (saving: BoardConfigManager) => saving.setShortcuts([{ id: 's1', label: 'Open', command: 'echo open' }], 'team'),
      saved: { shortcuts: [{ id: 's1', label: 'Open', command: 'echo open' }] },
      breakLocalFile: false,
    },
    {
      label: 'a Stop script, when the resend\'s export is refused by an unreadable local file',
      save: (saving: BoardConfigManager) => saving.setStopScript(shellFolder, 'echo saved'),
      saved: { stopScript: 'echo saved' },
      breakLocalFile: true,
    },
  ])('puts $label on the host once writes work again, after its push failed', async ({ save, saved, breakLocalFile }) => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The export keeps the keys only the file holds, as the real builder does.
    vi.mocked(buildSplitBoardConfigFromDb).mockImplementation((params) => ({
      team: assembleBoardConfig([...TEAM.columns], params.existingTeamConfig, params.fingerprint),
      localColumns: null,
    }));
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      writeError = new Error('the file is read only');
      save(open);
      await flush();
      expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON);
      expect(hostFiles.get(HOST_TEAM_PATH)).toBe(JSON.stringify(TEAM));
      if (breakLocalFile) fs.writeFileSync(path.join(shellFolder, LOCAL_FILE), '{ not json');

      writeError = null;
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();

      expect(JSON.parse(hostFiles.get(HOST_TEAM_PATH) ?? '{}')).toMatchObject(saved);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a host file that cannot be written (read only, a full disk) is
  // written to every two seconds for as long as the project is open, or is given up on for good.
  it('waits longer between resends of a write that keeps failing, up to the cap, and still sends it later', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const edited = builtTeam({ defaultBaseBranch: 'edited' });
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      vi.mocked(buildSplitBoardConfigFromDb).mockImplementation(() => ({
        team: edited,
        localColumns: null,
      }) as unknown as ReturnType<typeof buildSplitBoardConfigFromDb>);
      writeError = new Error('the file is read only');
      open.exportFromDb();
      await flush();
      expect(writeAttempts).toHaveLength(1);

      // The first resend goes on the next poll.
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();
      expect(writeAttempts).toHaveLength(2);
      // After a second failure, the next poll asks for nothing.
      await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
      await flush();
      expect(writeAttempts).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(HOST_TEAM_RESEND_MAX_MS * 6);
      await flush();
      const gaps = writeAttempts.slice(1).map((attemptedAt, index) => attemptedAt - writeAttempts[index]);
      expect(Math.max(...gaps)).toBe(HOST_TEAM_RESEND_MAX_MS);
      expect(gaps.at(-1)).toBe(HOST_TEAM_RESEND_MAX_MS);

      writeError = null;
      await vi.advanceTimersByTimeAsync(HOST_TEAM_RESEND_MAX_MS + HOST_TEAM_POLL_MS);
      await flush();
      expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(edited));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a project reopened while its host is slow or down never applies what
  // a teammate changed since the last open, and the board stays on the old text.
  it.each(['down', 'slow'] as const)('applies the host file again at a second open while the host is %s', async (hostState) => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const open = await openAppliedRemoteProject(window);
    open.detach();

    const slowRead = hostState === 'slow' ? holdNextRead() : null;
    if (hostState === 'down') readError = new Error('link is down');
    open.attach('proj-1', shellFolder, window as never);
    if (hostState === 'down') {
      await open.readyForReconcile();
      readError = null;
    }
    expect(applyBoardConfigToDb).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    slowRead?.release();
    await flush();

    expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
  });

  // What a user loses if this breaks: a remote open applies after the board has already loaded, and the
  // board keeps showing the columns from before the team file.
  it('tells the renderer to load the board again after an open-time apply on a remote project', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    const window = fakeWindow();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, window as never);
    await manager.readyForReconcile();

    manager.applyConfigOnOpen();

    expect(window.webContents.send).toHaveBeenCalledWith(IPC.BOARD_CONFIG_LOCAL_APPLIED, 'proj-1');
  });

  it('sends no board reload after an open-time apply on a local project', () => {
    const localFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-local-'));
    fs.writeFileSync(path.join(localFolder, TEAM_FILE), JSON.stringify(TEAM));
    const window = fakeWindow();
    try {
      manager = new BoardConfigManager({ ephemeral: false });
      manager.attach('local-1', localFolder, window as never);

      manager.applyConfigOnOpen();

      expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
      expect(window.webContents.send).not.toHaveBeenCalledWith(IPC.BOARD_CONFIG_LOCAL_APPLIED, 'local-1');
    } finally {
      manager?.detach();
      fs.rmSync(localFolder, { recursive: true, force: true });
    }
  });

  // What a user loses if this breaks: an agent editing a board that is not open is told the change was
  // saved to the team's file while the host is down and nothing reached it.
  it('tells a write-back for a project that is not open why, when the last ask of the host failed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
      readError = new Error('link is down');
      manager = new BoardConfigManager({ ephemeral: false });
      expect(manager.writeBackForProject('proj-1', shellFolder)).toBeNull();
      await vi.waitFor(() => { expect(reads).toHaveLength(3); });
      await new Promise<void>((resolve) => { setImmediate(resolve); });

      // The host is back, but the copy is stale and the last answer was a failure.
      readError = null;
      const skipped = manager.writeBackForProject('proj-1', shellFolder);

      expect(skipped).toBe(`${TEAM_FILE} could not be read. ${englishText(HOST_TEAM_UNREACHABLE_REASON)}`);
      // The read that write-back started still sends the edit.
      await vi.waitFor(() => { expect(hostFiles.get(HOST_TEAM_PATH)).toBe(serializeBoardJson(builtTeam())); });
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a host file with a syntax error gives a bare parser message, so
  // nobody knows which file to fix.
  it('names the file when the host copy does not parse', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      manager = new BoardConfigManager({ ephemeral: false });
      manager.rememberHostTeamFile(shellFolder, '[1,');

      const skipped = manager.writeBackForProject('proj-1', shellFolder);

      expect(skipped).toMatch(/^kangentic\.json could not be read\. /);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a failed write is reported as an unreadable file, which sends the
  // user (or an agent) looking for a syntax error in a kangentic.json that is fine.
  it('gives a failed host write as the reason on its own, not as an unreadable file', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const open = await openAppliedRemoteProject(fakeWindow());
      writeError = new Error('the file is read only');
      nextBuildIs(builtTeam({ defaultBaseBranch: 'edited' }));
      expect(open.writeBackForProject('proj-1', shellFolder)).toBeNull();
      await vi.waitFor(() => { expect(open.teamReconcileBlockedReason()).toBe(HOST_TEAM_WRITE_FAILED_REASON); });

      const skipped = open.writeBackForProject('proj-1', shellFolder);

      expect(skipped).toBe(englishText(HOST_TEAM_WRITE_FAILED_REASON));
    } finally {
      warnSpy.mockRestore();
    }
  });

  // What a user loses if this breaks: a host file past the read cap is downloaded up to the cap every two
  // seconds, or is never read again after it has been made small enough.
  it('asks for a too-large host file again only after the longer interval, and picks it up once it is small', async () => {
    vi.useFakeTimers();
    hostFiles.set(HOST_TEAM_PATH, 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES));
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    expect(manager.teamReconcileBlockedReason()).toBe(HOST_TEAM_TOO_LARGE_REASON);
    expect(reads).toHaveLength(1);

    hostFiles.set(HOST_TEAM_PATH, JSON.stringify(TEAM));
    await vi.advanceTimersByTimeAsync(HOST_TEAM_TOO_LARGE_POLL_MS - HOST_TEAM_POLL_MS);
    await flush();
    expect(reads).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    await flush();
    expect(reads).toHaveLength(2);
    expect(manager.teamReconcileBlockedReason()).toBeNull();
    expect(applyBoardConfigToDb).toHaveBeenCalledTimes(1);
  });

  // What a user loses if this breaks: a host answer that arrives after the project was closed raises a
  // "file changed" prompt for a project that is no longer open.
  it('applies and sends nothing when the project is detached while a poll read is in flight', async () => {
    vi.useFakeTimers();
    const window = fakeWindow();
    const open = await openAppliedRemoteProject(window);
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify({ ...TEAM, stopScript: 'echo teammate' }));

    const slowRead = holdNextRead();
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS);
    expect(slowRead.reached).toBe(true);
    open.detach();
    slowRead.release();
    await flush();

    expect(window.webContents.send).not.toHaveBeenCalled();
    expect(applyBoardConfigToDb).not.toHaveBeenCalled();
  });

  // What a user loses if this breaks: a throwaway instance (an E2E run, a preview) reads and writes the
  // team's real kangentic.json on the host.
  it('never reads or writes the host from an ephemeral manager', async () => {
    vi.useFakeTimers();
    const hostText = JSON.stringify({ ...TEAM, stopScript: 'echo host' });
    hostFiles.set(HOST_TEAM_PATH, hostText);
    manager = new BoardConfigManager({ ephemeral: true });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    await manager.readyForReconcile();
    manager.rememberHostTeamFile(shellFolder, hostText);

    expect(manager.getStopScriptForPath(shellFolder)).toBeNull();
    expect(manager.getDefaultBaseBranchForPath(shellFolder)).toBeUndefined();
    manager.setStopScript(shellFolder, 'echo mine');
    manager.writeBackForProject('proj-1', shellFolder);
    manager.exportFromDb();
    await vi.advanceTimersByTimeAsync(HOST_TEAM_POLL_MS * 3);
    await flush();

    expect(reads).toEqual([]);
    expect(writes).toEqual([]);
  });

  // What a user loses if this breaks: a base branch asked for before the host answered stays "none" for
  // the rest of the open, so new worktrees branch from the wrong branch.
  it('gives the host file\'s base branch after the first read, not the answer given before it', async () => {
    hostFiles.set(HOST_TEAM_PATH, JSON.stringify({ ...TEAM, defaultBaseBranch: 'develop' }));
    const firstRead = holdNextRead();
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach('proj-1', shellFolder, fakeWindow() as never);
    expect(manager.getDefaultBaseBranchForPath(shellFolder)).toBeUndefined();

    firstRead.release();
    await manager.readyForReconcile();

    expect(manager.getDefaultBaseBranchForPath(shellFolder)).toBe('develop');
  });
});
