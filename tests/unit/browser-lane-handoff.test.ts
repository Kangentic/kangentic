import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { RegisterSurfaceInput } from '../../src/main/browser/browser-pane-registry';

/**
 * Keeping an agent's browser alive when the user closes the task window.
 *
 * The product rule: a browser an agent is using belongs to the AGENT, not to a
 * piece of UI, so the user must be free to close the task detail and move around
 * the board without disconnecting it. An Electron <webview> guest dies the
 * moment its DOM node unmounts, so the page is handed off to an offscreen lane
 * instead.
 *
 * A pane only the person has used is not the agent's, and nothing stands in for
 * it (decision 58). A lane there marked the page as an agent's, so the person's
 * own page came back from a pop-out or a dock with a debugger attached.
 */

// The registry touches Electron on its liveness and shutdown paths. `fromId`
// finds only the guests a test puts in `liveGuestIds`, so every other id takes
// `resolveLiveGuest`'s self-heal branch (one of the cases under test) and counts
// as a dead guest for the reclaim.
const { liveGuestIds } = vi.hoisted(() => ({ liveGuestIds: new Set<number>() }));
vi.mock('electron', () => ({
  webContents: {
    fromId: vi.fn((id: number) => (liveGuestIds.has(id) ? { isDestroyed: () => false } : undefined)),
  },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
}));
vi.mock('../../src/main/browser/cdp/cdp', () => ({
  detachDebugger: vi.fn(),
  isDebuggerAttached: vi.fn(() => false),
  removeVirtualAuthenticator: vi.fn(async () => undefined),
}));

const openLane = vi.fn(async () => ({ ok: true as const, laneId: 'lane_handoff1', webContents: {} }));
const destroyLane = vi.fn((_laneId: string) => true);
const destroyLanesForTask = vi.fn(() => 0);
let handoffLaneExists = false;

vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  openLane: (...args: unknown[]) => openLane(...(args as [])),
  destroyLane: (laneId: string) => destroyLane(laneId),
  destroyLanesForTask: (...args: unknown[]) => destroyLanesForTask(...(args as [])),
  hasLaneForTask: () => handoffLaneExists,
}));

let shuttingDown = false;
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shuttingDown,
  setShuttingDown: vi.fn(),
}));

const { installLaneHandoff, uninstallLaneHandoff } = await import(
  '../../src/main/browser/browser-lane-handoff'
);
const { browserPaneRegistry } = await import('../../src/main/browser/browser-pane-registry');
const { bindGuestOwner, isUnderAgentControl, markAgentControl, releaseAgentControl, resetPasskeyGuardForTests } = await import(
  '../../src/main/browser/passkey-guard'
);

const PANE_HANDLE = 'pane_00000001';

function pane(overrides: Partial<RegisterSurfaceInput> = {}): RegisterSurfaceInput {
  return {
    handle: PANE_HANDLE,
    ownerSessionId: 'session-1',
    taskId: 'task-1',
    projectId: 'project-1',
    webContentsId: 7,
    url: 'http://localhost:4200',
    kind: 'pane',
    ...overrides,
  };
}

let liveTasks = new Set<string>(['task-1']);

beforeEach(() => {
  openLane.mockClear();
  destroyLane.mockClear();
  destroyLanesForTask.mockClear();
  handoffLaneExists = false;
  shuttingDown = false;
  liveGuestIds.clear();
  liveTasks = new Set(['task-1']);
  // The agent has driven these panes; the cases about a person's page clear it.
  resetPasskeyGuardForTests();
  markAgentControl('project-1', 'task-1');
  markAgentControl('project-2', 'task-1');
  installLaneHandoff({
    hasLiveSession: (taskId) => liveTasks.has(taskId),
  });
});

afterEach(() => {
  uninstallLaneHandoff();
  browserPaneRegistry.detachAll();
});

/** Register then remove a pane, which is what closing the window does. */
function closePane(entry: RegisterSurfaceInput): void {
  browserPaneRegistry.register(entry);
  browserPaneRegistry.unregisterByWebContentsId(entry.webContentsId);
}

describe('pane hand-off', () => {
  it('opens a lane at the same URL when a live task"s pane closes', async () => {
    closePane(pane());
    await vi.waitFor(() => expect(openLane).toHaveBeenCalledTimes(1));
    expect(openLane.mock.calls[0][0]).toMatchObject({
      taskId: 'task-1',
      projectId: 'project-1',
      url: 'http://localhost:4200',
      // The lane is owned by the AGENT session the pane served, not by the
      // pane's handle, so it dies with that agent.
      ownerSessionId: 'session-1',
    });
  });

  // The task has a live agent, and that agent never touched the browser. Popping the pane out and
  // docking it again each close one guest and build another.
  it('does not hand off a pane no agent has used, live agent or not', async () => {
    resetPasskeyGuardForTests();
    closePane(pane());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
    expect(isUnderAgentControl('project-1', 'task-1'), 'the guest that comes back must not be armed').toBe(false);
  });

  it('does not hand off a pane the person took back with a press', async () => {
    const guest = { id: 7, isDestroyed: () => false } as never;
    bindGuestOwner(guest, { projectId: 'project-1', ownerKey: 'task-1' });
    releaseAgentControl(guest);
    closePane(pane());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
    expect(isUnderAgentControl('project-1', 'task-1')).toBe(false);
  });

  it('does not hand off a pane the agent itself put away with close_pane', async () => {
    // The agent asked for the pane to go; standing a lane up behind its back
    // would undo exactly what it requested. `closePanes` marks its targets.
    browserPaneRegistry.register(pane());
    browserPaneRegistry.markDeliberateClose([PANE_HANDLE]);
    browserPaneRegistry.unregisterByWebContentsId(7, 'renderer-unmount');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does not hand off a pane the USER closed with the Close control', async () => {
    // The user closed it to get the guest's memory back; a lane is another
    // renderer process at the same URL, so standing one up would spend it
    // again behind their back. The renderer sends this reason AHEAD of the
    // unmount, so the later `renderer-unmount` finds nothing to hand off.
    browserPaneRegistry.register(pane());
    browserPaneRegistry.unregisterByWebContentsId(7, 'user-closed');
    browserPaneRegistry.unregisterByWebContentsId(7, 'renderer-unmount');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  // A BACKGROUND project's pane can close (a retained pane survives a project
  // switch, per retained-pane-never-remounts.md, so the open project routinely
  // differs from the one the closing pane belongs to). The lane must be keyed to
  // the CLOSING PANE's OWN project so the handed-off browser shares that
  // project's cookie jar - the handoff threads entry.projectId through, and the
  // jar is keyed by (projectId, taskId).
  it('keys the lane to the CLOSING PANE\'s own project, not any other project', async () => {
    closePane(pane({ projectId: 'project-2' }));
    await vi.waitFor(() => expect(openLane).toHaveBeenCalledTimes(1));

    const laneArgs = openLane.mock.calls[0][0] as Record<string, unknown>;
    expect(laneArgs).toMatchObject({ taskId: 'task-1', projectId: 'project-2' });
    expect(laneArgs).not.toHaveProperty('cwd');
  });

  it('keeps the lane when its agent is still live once the lane has opened', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    closePane(pane());
    await vi.waitFor(() => expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('agent keeps its browser')));
    expect(destroyLane).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('destroys a lane that finished opening after its agent ended', async () => {
    // A Done move suspends the session while the lane is still seeding its
    // jar or loading its first page. The task's terminal close found no lane
    // in the map then, and a suspended session never destroys its lanes, so
    // the hand-off is the only place left to notice.
    openLane.mockImplementationOnce(async () => {
      liveTasks.delete('task-1');
      return { ok: true as const, laneId: 'lane_late1', webContents: {} };
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    closePane(pane());

    await vi.waitFor(() => expect(destroyLane).toHaveBeenCalledWith('lane_late1'));
    // No agent is left for it, so the person's next pane there is theirs.
    expect(isUnderAgentControl('project-1', 'task-1')).toBe(false);
    logSpy.mockRestore();
  });

  it('does nothing when the task has no live session', async () => {
    // Nothing to preserve for, and opening a browser for a finished agent would
    // be a resource nobody asked for.
    liveTasks.clear();
    closePane(pane());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does nothing for a pane that never loaded a page', async () => {
    closePane(pane({ url: null }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('never hands off a LANE closing', async () => {
    // A lane closing is the agent's own decision or a cleanup path. Re-opening
    // it would make lanes impossible to close.
    closePane(pane({ handle: 'lane_abc', kind: 'lane' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does not stack a second lane when one is already standing in', async () => {
    handoffLaneExists = true;
    closePane(pane());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  // Same failure class as the main-window 'closed' teardown pinned in
  // pop-out-surface-registry.test.ts, on the other side of the same wall:
  // openLane() builds its OS BrowserWindow synchronously, so a pane torn down
  // DURING shutdown would construct a fresh lane inside the teardown stack -
  // and a lane outliving the sweep holds getAllWindows() above zero, which is
  // what stops the app quitting at all.
  it('never hands off during shutdown, because openLane would build a fresh OS window inside the teardown stack', async () => {
    shuttingDown = true;
    closePane(pane());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does not hand off a page that closed itself', async () => {
    // A closed tab, not a pane going away. Reopening its URL offscreen rebuilt
    // a mail compose form that had already been sent (decision 49).
    browserPaneRegistry.register(pane({ url: 'http://localhost:4200/compose?to=someone' }));
    browserPaneRegistry.unregisterByWebContentsId(7, 'page-closed');
    // The guest's own `destroyed` follows in the same tick and finds nothing.
    browserPaneRegistry.unregisterByWebContentsId(7);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does not hand off a pane the idle sweep closed', async () => {
    // The sweep closed it to free its memory (#1518); a lane would bring the page straight back.
    browserPaneRegistry.register(pane());
    browserPaneRegistry.unregisterByWebContentsId(7, 'idle-closed');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });

  it('does not hand off a self-healed entry whose guest was already gone', async () => {
    // `self-heal-dead-guest` means the registry noticed a stale entry, not that
    // a live page just went away - there is nothing to carry over.
    browserPaneRegistry.register(pane());
    // Resolve against a guest id that does not exist, which triggers the
    // self-heal path rather than a close.
    browserPaneRegistry.resolveLiveGuest(browserPaneRegistry.get(PANE_HANDLE)!);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(openLane).not.toHaveBeenCalled();
  });
});

describe('reclaim', () => {
  it('destroys the task"s offscreen surface when its visible pane comes back', () => {
    liveGuestIds.add(9);
    browserPaneRegistry.register(pane({ webContentsId: 9 }));
    expect(destroyLanesForTask).toHaveBeenCalledWith('task-1');
  });

  it('leaves the offscreen surface alone when the registering pane guest is already gone', () => {
    // A renderer can re-send the id of a guest that closed itself. Reclaiming
    // for it destroyed the agent's only working surface in favour of a pane
    // nothing could drive (decision 49).
    browserPaneRegistry.register(pane({ webContentsId: 14 }));
    expect(destroyLanesForTask).not.toHaveBeenCalled();
  });

  it('does not reclaim when a LANE registers', () => {
    // The offscreen surface registering is the surface arriving, not a pane
    // replacing it. Reclaiming here would destroy the thing that just opened.
    destroyLanesForTask.mockClear();
    browserPaneRegistry.register(pane({ handle: 'lane_xyz', kind: 'lane', webContentsId: 11 }));
    expect(destroyLanesForTask).not.toHaveBeenCalled();
  });
});
