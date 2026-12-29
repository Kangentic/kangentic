import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { WebContents } from 'electron';
import type { BrowserOffscreenSurface } from '../../src/shared/types';
import { browserPartitionForTask } from '../../src/shared/browser/browser-partition';
import {
  AGENT_INPUT_BURST_QUIET_MS,
  beginAgentInput,
  endAgentInput,
  resetAgentInputSignalForTests,
  setAgentInputSender,
} from '../../src/main/browser/agent-input-signal';
import {
  ARTIFACT_VIEWER_RENDERER_NAME,
  BROWSER_GUEST_RENDERER_NAME,
  rendererNameForReporting,
  resetRendererClassificationForTests,
} from '../../src/main/analytics/renderer-classification';

/**
 * Lane bookkeeping and lifetime.
 *
 * Electron is mocked, so this covers the parts that are ours: the per-task cap,
 * the cookie-jar choice, registration as `kind: 'lane'`, and - most importantly
 * - that every cleanup backstop actually destroys the window. The OSR mechanics
 * (does an offscreen window composite, does CDP capture resolve, does input
 * land) are not unit-testable at all; they were measured against a real
 * Electron 41.1.1 build and the results are recorded in the plan.
 */

interface FakeWindow {
  id: number;
  destroyed: boolean;
  webContents: {
    id: number;
    setFrameRate: (fps: number) => void;
    setAudioMuted: (muted: boolean) => void;
    setWindowOpenHandler: (handler: () => unknown) => void;
    session: {
      setPermissionRequestHandler: (
        handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void,
      ) => void;
      setPermissionCheckHandler: (handler: (contents: unknown, permission: string) => boolean) => void;
      registerPreloadScript: (script: { type: string; id?: string; filePath: string }) => string;
      on: (event: string, handler: (...args: unknown[]) => void) => void;
    };
    loadURL: (url: string) => Promise<void>;
    on: (event: string, handler: (...args: unknown[]) => void) => void;
    once: (event: string, handler: () => void) => void;
    isDestroyed: () => boolean;
  };
  isDestroyed: () => boolean;
  destroy: () => void;
  setContentSize: (width: number, height: number) => void;
}

let created: Array<{ options: Record<string, unknown>; window: FakeWindow }> = [];
let nextId = 100;
let loadShouldFail = false;
/** Set by a test to hold `loadURL` open, so a sweep can land mid-load. */
let loadGate: (() => Promise<void>) | null = null;
/** Window ids whose `destroy()` should throw, so a sweep can be tested against
 *  a lane that fails to tear down cleanly. */
let destroyShouldThrow: Set<number> = new Set();

vi.mock('electron', () => ({
  BrowserWindow: class {
    constructor(options: Record<string, unknown>) {
      const id = (nextId += 1);
      const win: FakeWindow = {
        id,
        destroyed: false,
        webContents: {
          id,
          setFrameRate: vi.fn(),
          setAudioMuted: vi.fn(),
          setWindowOpenHandler: vi.fn(),
          session: {
            setPermissionRequestHandler: vi.fn(),
            setPermissionCheckHandler: vi.fn(),
            registerPreloadScript: vi.fn(() => 'kangentic-guest-passkey'),
            on: vi.fn(),
          },
          loadURL: vi.fn(async () => {
            if (loadGate) await loadGate();
            if (loadShouldFail) throw new Error('ERR_CONNECTION_REFUSED');
          }),
          on: vi.fn(),
          once: vi.fn(),
          isDestroyed: () => win.destroyed,
        },
        isDestroyed: () => win.destroyed,
        setContentSize: vi.fn(),
        destroy: () => {
          if (destroyShouldThrow.has(id)) throw new Error('window destroy failed');
          win.destroyed = true;
        },
      };
      created.push({ options, window: win });
      // The fake stands in for a BrowserWindow. A constructor may return any
      // object assignable to its instance type, and this class declares none.
      return win;
    }
  },
  // Not 1, so a lane that ignored the display and took Electron 42+'s fixed
  // 1.0 offscreen default cannot pass the scale-factor test.
  screen: {
    getPrimaryDisplay: () => ({ scaleFactor: 1.5 }),
  },
  // openLane now syncs the task jar with the project identity jar before creating
  // the window; a minimal session stub lets that run without erroring.
  session: {
    fromPartition: () => ({
      cookies: { get: async () => [], set: async () => undefined, flushStore: async () => undefined, on: () => undefined },
    }),
  },
}));

const registered: Array<Record<string, unknown>> = [];
const unregistered: Array<{ sessionId: string; reason?: string }> = [];
const fakeUnregisterByWebContentsId = vi.fn();

vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    register: (input: Record<string, unknown>) => { registered.push(input); },
    unregister: (sessionId: string, reason?: string) => { unregistered.push({ sessionId, reason }); },
    unregisterByWebContentsId: fakeUnregisterByWebContentsId,
  },
}));

// openLane seeds the task jar from the project identity jar before creating
// the window, bounded by JAR_SEED_TIMEOUT_MS. Mocking the module directly
// (rather than the underlying session.cookies calls) lets tests control
// timing (a never-resolving sync) and assert call args/ordering precisely.
const fakeSyncJarFromIdentity = vi.fn();

vi.mock('../../src/main/browser/jar-seeder', () => ({
  syncJarFromIdentity: fakeSyncJarFromIdentity,
}));

// The passkey guard is mocked so a test can hold the arm open and see that the
// load waits for it. The guard itself runs for real in browser-passkey-guard.test.ts.
const fakeArmGuest = vi.fn(async () => true);
const fakeMarkAgentControl = vi.fn();
const fakeForgetAgentControl = vi.fn();

vi.mock('../../src/main/browser/passkey-guard', () => ({
  armGuest: fakeArmGuest,
  markAgentControl: fakeMarkAgentControl,
  forgetAgentControl: fakeForgetAgentControl,
}));

const {
  openLane,
  destroyLane,
  destroyLanesForSession,
  destroyLanesForTask,
  hasLaneForTask,
  destroyAllLanes,
  laneIdForTask,
  announceLaneDrive,
  offscreenSurfaces,
  setLaneChangeListener,
  setLaneClosedItselfListener,
  isLaneId,
  resetLanesForTests,
  LANE_FRAME_RATE,
  withSnapshotPage,
  withArtifactStillPage,
} = await import('../../src/main/browser/browser-lane-manager');

/** The owners the push lists, for a case that is not about the drive. */
const offscreenTaskIds = () => offscreenSurfaces().map((surface) => surface.taskId);

/** How many surfaces a task holds. One, always - see `laneIdForTask`. */
const laneCountForTask = (taskId: string) => (laneIdForTask(taskId) ? 1 : 0);

const input = (overrides: Record<string, unknown> = {}) => ({
  taskId: 'task-1',
  projectId: 'project-1',
  ownerSessionId: 'session-1',
  url: 'http://localhost:4200',
  ...overrides,
});

beforeEach(() => {
  created = [];
  registered.length = 0;
  unregistered.length = 0;
  loadShouldFail = false;
  loadGate = null;
  destroyShouldThrow = new Set();
  resetLanesForTests();
  fakeSyncJarFromIdentity.mockReset();
  fakeSyncJarFromIdentity.mockResolvedValue(undefined);
  fakeUnregisterByWebContentsId.mockReset();
  fakeForgetAgentControl.mockClear();
});

afterEach(() => {
  resetLanesForTests();
  resetRendererClassificationForTests();
});

describe('openLane', () => {
  it('registers the lane so existing tools can target it by sessionId', async () => {
    // The whole point of living in the shared registry: withGuest needed no
    // change to drive a lane, and no tool needed a new argument.
    const result = await openLane(input());
    expect(result.ok).toBe(true);
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      taskId: 'task-1',
      projectId: 'project-1',
      kind: 'lane',
      // The registry keys the lane by this pre-minted handle; the agent session
      // that asked for it is recorded as the owner, never as the key.
      ownerSessionId: 'session-1',
    });
    expect(isLaneId(registered[0].handle as string)).toBe(true);
  });

  /**
   * The windowless-zombie race behind Sentry DESKTOP-J.
   *
   * `openLane` awaits the jar seed BEFORE constructing its window, and a lane
   * only enters the bookkeeping map after that. So a `destroyAllLanes()` sweep
   * landing in the gap finds nothing, and the window it was supposed to remove
   * gets built immediately afterwards.
   *
   * The consequence is not a leaked object. An offscreen BrowserWindow holds
   * `getAllWindows()` above zero, so `window-all-closed` never fires, `app.quit()`
   * never runs on Windows, and the process lives on invisibly holding the
   * single-instance lock - which is the state a second launch then crashed into.
   */
  it('does not build a window when a sweep lands during the jar seed', async () => {
    let releaseJarSeed = (): void => undefined;
    fakeSyncJarFromIdentity.mockImplementation(
      () => new Promise<void>((resolve) => { releaseJarSeed = () => resolve(); }),
    );

    const pending = openLane(input());
    // The sweep runs while openLane is suspended, exactly as it does from the
    // main window's 'closed' handler during a hand-off.
    expect(created, 'the window must not exist yet - that is what makes it invisible to the sweep').toHaveLength(0);
    destroyAllLanes();
    releaseJarSeed();

    const result = await pending;
    expect(result.ok, 'a lane whose sweep already ran must not report success').toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(
      result.kind,
      'the failure kind reaches the agent verbatim through browser-pane-opener.ts (failure(lane.kind, lane.detail)), so a sweep landing mid jar-seed must report lane-swept specifically, not some other refusal kind',
    ).toBe('lane-swept');
    expect(
      created,
      'openLane must abandon after a sweep instead of constructing a BrowserWindow nothing will ever destroy: that window keeps getAllWindows() above zero, so window-all-closed never fires and the app survives with no visible window',
    ).toHaveLength(0);
    expect(registered, 'an abandoned lane must not be published to the registry').toHaveLength(0);
    expect(laneCountForTask('task-1')).toBe(0);
  });

  it('does not register a lane that a sweep destroyed during its load', async () => {
    // The SECOND await. By now the lane is in the map, so the sweep really does
    // destroy its window - but an unguarded openLane would still go on to
    // publish a registry handle pointing at that dead guest.
    let releaseLoad = (): void => undefined;
    loadGate = () => new Promise<void>((resolve) => { releaseLoad = () => resolve(); });

    const pending = openLane(input({ url: 'http://localhost:4300' }));
    await vi.waitFor(() => expect(created, 'the window exists by the load stage').toHaveLength(1));
    expect(laneCountForTask('task-1'), 'and the lane is tracked, so the sweep can see it').toBe(1);

    destroyAllLanes();
    expect(created[0].window.destroyed, 'the sweep destroys the window it can see').toBe(true);
    releaseLoad();

    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(
      result.kind,
      'the failure kind reaches the agent verbatim through browser-pane-opener.ts (failure(lane.kind, lane.detail)), so a sweep destroying the lane mid-load must report lane-swept specifically, not some other refusal kind',
    ).toBe('lane-swept');
    expect(
      registered,
      'a lane the sweep already destroyed must not be published: the handle would point at a dead guest for the registry to self-heal away later',
    ).toHaveLength(0);
  });

  it('lets a later lane open normally once the sweep is over', async () => {
    // The generation guard must not latch: after a sweep, the next open is a
    // legitimate new lane (the user reopened a project, an agent asked again).
    destroyAllLanes();
    const result = await openLane(input());
    expect(result.ok, 'the sweep counter must gate only the opens it interrupted, not every future one').toBe(true);
    expect(created).toHaveLength(1);
  });

  it('creates an OFFSCREEN, never-shown window', async () => {
    await openLane(input());
    const options = created[0].options as { show: boolean; webPreferences: Record<string, unknown> };
    expect(options.show).toBe(false);
    expect(options.webPreferences.offscreen).toBeTruthy();
  });

  it('renders at the primary display\'s scale factor, not the fixed 1.0 offscreen default', async () => {
    // Electron 42 made an offscreen window render at 1.0 unless told otherwise.
    // The visible pane renders at the display's factor, so without this a page
    // would see its devicePixelRatio change when its surface moved offscreen.
    await openLane(input());
    const options = created[0].options as { webPreferences: { offscreen: { deviceScaleFactor?: number } } };
    expect(options.webPreferences.offscreen.deviceScaleFactor).toBe(1.5);
  });

  it('tracks its page crashing, so a drive on a stopped lane says why', async () => {
    // A lane is not a <webview>, so the tracker in web-contents-created never sees it.
    await openLane(input());
    const guest = created[0].window.webContents;
    expect(vi.mocked(guest.on)).toHaveBeenCalledWith('render-process-gone', expect.any(Function));
  });

  it('throttles the frame rate so an unwatched animating page cannot burn CPU', async () => {
    // Offscreen rendering copies a FULL frame bitmap per paint, so the default
    // 60fps against a lane nobody is watching is the real cost risk.
    await openLane(input());
    expect(created[0].window.webContents.setFrameRate).toHaveBeenCalledWith(LANE_FRAME_RATE);
  });

  /**
   * The measured repro behind decision 47: a lane loaded a sign-in page that
   * asks for a passkey as it loads, and Windows drew "Choose a passkey" on the
   * user's screen 12s later with nobody to answer it. Arming after the load is
   * too late, because Chromium never moves a request it already handed to the
   * OS, so the load must WAIT for the arm.
   */
  it('routes passkeys to the virtual authenticator before its first load, and marks the task', async () => {
    let releaseArm = (): void => undefined;
    fakeArmGuest.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseArm = () => resolve(true); }),
    );
    const pending = openLane(input());
    await vi.waitFor(() => expect(fakeArmGuest).toHaveBeenCalledTimes(1));
    const guest = created[0].window.webContents;
    expect(fakeArmGuest).toHaveBeenCalledWith(guest, 'lane');
    expect(vi.mocked(guest.loadURL), 'the page must not load before the arm settles').not.toHaveBeenCalled();
    // Marked, so a pane that later reclaims this lane is armed at construction.
    expect(fakeMarkAgentControl).toHaveBeenCalledWith('project-1', 'task-1');

    releaseArm();
    expect((await pending).ok).toBe(true);
    expect(vi.mocked(guest.loadURL)).toHaveBeenCalledTimes(1);
  });

  // A user loses the lane: a guest that refuses the authenticator would fail every offscreen open
  // instead of only risking the OS passkey dialog.
  it('still loads its URL when the arm is refused', async () => {
    fakeArmGuest.mockResolvedValueOnce(false);
    const result = await openLane(input());
    expect(result.ok).toBe(true);
    expect(vi.mocked(created[0].window.webContents.loadURL)).toHaveBeenCalledTimes(1);
  });

  // A lane can open before any pane has used this task's partition in this run, and the pane's
  // policy is installed only from the <webview> branch of web-contents-created, which a lane
  // never reaches. With no handler, Electron GRANTS every permission request.
  it('denies device permissions on its own session before its first load', async () => {
    await openLane(input());
    const guest = created[0].window.webContents;
    const requestHandler = vi.mocked(guest.session.setPermissionRequestHandler).mock.calls[0]?.[0];
    const checkHandler = vi.mocked(guest.session.setPermissionCheckHandler).mock.calls[0]?.[0];
    expect(requestHandler, 'no permission request handler on the lane session').toBeTypeOf('function');
    expect(checkHandler, 'no permission check handler on the lane session').toBeTypeOf('function');

    for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read']) {
      const callback = vi.fn();
      requestHandler?.(guest, permission, callback);
      expect(callback, permission).toHaveBeenCalledWith(false);
      expect(checkHandler?.(guest, permission), permission).toBe(false);
    }
    // The pane's one grant holds on a lane too, so the same page behaves the same in either.
    expect(checkHandler?.(guest, 'clipboard-sanitized-write')).toBe(true);

    expect(
      vi.mocked(guest.session.setPermissionRequestHandler).mock.invocationCallOrder[0],
      'the policy must be in place before the page loads, or its first request meets the default',
    ).toBeLessThan(vi.mocked(guest.loadURL).mock.invocationCallOrder[0]);
  });

  // The guest preload silences a sign-in page's passkey autofill request, which asks as the page
  // loads (decision 51). A lane never reaches web-contents-created's webview branch either.
  it('registers the guest preload on its session before its first load', async () => {
    await openLane(input());
    const guest = created[0].window.webContents;
    const register = vi.mocked(guest.session.registerPreloadScript);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][0]).toMatchObject({ type: 'frame', id: 'kangentic-guest-passkey' });
    expect(register.mock.calls[0][0].filePath).toMatch(/guest-preload\.js$/);
    expect(register.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(guest.loadURL).mock.invocationCallOrder[0]);
    // In every frame, as in the pane: a same-origin iframe's request otherwise reaches Windows.
    expect(created[0].options.webPreferences).toMatchObject({ sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: true });
  });

  it('routes its downloads through the download policy instead of a native save dialog', async () => {
    await openLane(input());
    const guest = created[0].window.webContents;
    expect(vi.mocked(guest.session.on)).toHaveBeenCalledWith('will-download', expect.any(Function));
  });

  // A lane is a plain BrowserWindow, so Electron reports its page as a 'window' and only the mark
  // openLane makes names it a Browser pane page. The Sentry SDK asks for that name up to 5 s after
  // the crash, by which time the lane may be destroyed and getType() throws.
  describe('crash classification', () => {
    /** What the SDK hands getRendererName for a live lane: a plain 'window'. */
    const liveContentsOf = (webContentsId: number) => ({ id: webContentsId, getType: (): string => 'window' });

    /** The same lane once closed: Electron throws on getType() for a destroyed WebContents. */
    const destroyedContentsOf = (webContentsId: number) => ({
      id: webContentsId,
      getType: (): string => {
        throw new Error('Object has been destroyed');
      },
    });

    it('names the lane page a Browser pane page for crash reporting, and no other window', async () => {
      const lane = await openLane(input());
      if (!lane.ok) throw new Error(lane.detail);
      const laneWebContentsId = created[0].window.webContents.id;

      expect(
        rendererNameForReporting(liveContentsOf(laneWebContentsId)),
        "a lane renders the user's page, so its crash must be reduced like a pane's, not read as Kangentic's own UI",
      ).toBe(BROWSER_GUEST_RENDERER_NAME);
      expect(
        rendererNameForReporting(liveContentsOf(laneWebContentsId + 1000)),
        'only the lane the manager created is marked, not an unrelated window',
      ).toBeUndefined();
    });

    it('still names it after the lane is destroyed, even though getType() then throws', async () => {
      const lane = await openLane(input());
      if (!lane.ok) throw new Error(lane.detail);
      const laneWebContentsId = created[0].window.webContents.id;

      expect(destroyLane(lane.laneId)).toBe(true);
      expect(created[0].window.destroyed, 'the lane really is gone before the SDK asks').toBe(true);

      expect(
        rendererNameForReporting(liveContentsOf(laneWebContentsId)),
        'destroying a lane must not release its mark: the SDK names a crash up to 5 s late, and a lane closed in that window would ship its page',
      ).toBe(BROWSER_GUEST_RENDERER_NAME);
      expect(
        rendererNameForReporting(destroyedContentsOf(laneWebContentsId)),
        "a destroyed lane throws on getType(), and must still be named by its mark rather than read as Kangentic's own UI",
      ).toBe(BROWSER_GUEST_RENDERER_NAME);
    });

    it('names a lane whose page failed to load, since a crash can land while it loads', async () => {
      // The mark is made when the window is created, ahead of the load. A mark made only after a
      // successful load would leave a page that crashes mid-load, or one the failed load then
      // destroys, to be read as Kangentic's own UI.
      loadShouldFail = true;
      const result = await openLane(input());
      expect(result).toMatchObject({ ok: false, kind: 'lane-load-failed' });
      expect(created[0].window.destroyed).toBe(true);

      expect(rendererNameForReporting(destroyedContentsOf(created[0].window.webContents.id))).toBe(
        BROWSER_GUEST_RENDERER_NAME,
      );
    });
  });

  it('shares the task cookie jar (keyed by task identity) rather than minting a fresh one', async () => {
    // A private jar would land every worker on a sign-in wall for an app the
    // user is already authenticated into. The jar is keyed by project + task.
    await openLane(input());
    const options = created[0].options as { webPreferences: { partition: string } };
    expect(options.webPreferences.partition).toBe('persist:kng-project1-task1');
  });

  it('refuses a SECOND surface for the same task and names the one that exists', async () => {
    // One surface per task is the invariant the whole reclaim rests on: with
    // two offscreen surfaces there is no answer to which one the Browser pill
    // turns into a pane. Both callers check first, so this refusal is a
    // structural guarantee rather than a path anything reaches.
    const first = await openLane(input());
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected a lane');

    const second = await openLane(input());
    expect(second).toMatchObject({ ok: false, kind: 'surface-exists' });
    if (second.ok) throw new Error('expected a refusal');
    // Actionable rather than a bare "no": a retrying agent needs the handle it
    // already holds, by name.
    expect(second.detail).toContain(first.laneId);
    expect(laneCountForTask('task-1')).toBe(1);
  });

  it('counts lanes per task, not globally', async () => {
    await openLane(input());
    await openLane(input({ taskId: 'task-2' }));
    expect(laneCountForTask('task-1')).toBe(1);
    expect(laneCountForTask('task-2')).toBe(1);
  });

  it('destroys the window and registers nothing when the URL fails to load', async () => {
    loadShouldFail = true;
    const result = await openLane(input());
    expect(result).toMatchObject({ ok: false, kind: 'lane-load-failed' });
    expect(registered).toHaveLength(0);
    expect(created[0].window.destroyed).toBe(true);
    expect(laneCountForTask('task-1')).toBe(0);
  });
});

describe('one-shot snapshot and still pages', () => {
  const snapshotInput = { projectId: 'project-1', ownerKey: 'task-1', url: 'http://localhost:4200' };
  const stillInput = { url: 'http://127.0.0.1:5000/viewer', width: 800, height: 600 };

  it('a snapshot page loads only after the passkey arm, and is destroyed after its work', async () => {
    let releaseArm = (): void => undefined;
    fakeArmGuest.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseArm = () => resolve(true); }),
    );
    const work = vi.fn(async () => 'read');
    const pending = withSnapshotPage(snapshotInput, work);
    await vi.waitFor(() => expect(fakeArmGuest).toHaveBeenCalled());
    const window = created[0].window;
    expect(vi.mocked(window.webContents.loadURL), 'the page must not load before the arm settles').not.toHaveBeenCalled();
    releaseArm();
    await expect(pending).resolves.toBe('read');
    expect(work).toHaveBeenCalledWith(window.webContents);
    expect(window.destroyed).toBe(true);
    // Not a lane: nothing registered, and the partition is never marked agent-controlled.
    expect(registered).toHaveLength(0);
    expect(fakeMarkAgentControl).not.toHaveBeenCalled();
  });

  it('a snapshot page is destroyed when its work throws', async () => {
    await expect(withSnapshotPage(snapshotInput, async () => { throw new Error('read failed'); })).rejects.toThrow('read failed');
    expect(created[0].window.destroyed).toBe(true);
  });

  it('a snapshot whose page fails to load is destroyed and refused without running its work', async () => {
    loadShouldFail = true;
    const work = vi.fn(async () => 'never');
    await expect(withSnapshotPage(snapshotInput, work)).rejects.toThrow(/did not load/);
    expect(work).not.toHaveBeenCalled();
    expect(created[0].window.destroyed).toBe(true);
  });

  it('a sweep of the lanes destroys a snapshot in flight, and the call then fails cleanly', async () => {
    let releaseLoad = (): void => undefined;
    loadGate = () => new Promise<void>((resolve) => { releaseLoad = resolve; });
    const work = vi.fn(async () => 'never');
    const pending = withSnapshotPage(snapshotInput, work);
    const settled = pending.then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(created).toHaveLength(1));
    await vi.waitFor(() => expect(vi.mocked(created[0].window.webContents.loadURL)).toHaveBeenCalled());
    destroyAllLanes();
    expect(created[0].window.destroyed).toBe(true);
    releaseLoad();
    expect(await settled).toMatch(/closing its windows/);
    expect(work).not.toHaveBeenCalled();
  });

  it('a sweep during the cookie seed refuses a snapshot before it builds any window', async () => {
    let releaseSeed = (): void => undefined;
    fakeSyncJarFromIdentity.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSeed = resolve; }));
    const pending = withSnapshotPage(snapshotInput, async () => 'never');
    const settled = pending.then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(fakeSyncJarFromIdentity).toHaveBeenCalled());
    destroyAllLanes();
    releaseSeed();
    expect(await settled).toMatch(/closing its windows/);
    expect(created).toHaveLength(0);
  });

  it('names a still page the Artifacts viewer for crash reporting, not a Browser pane page', async () => {
    await withArtifactStillPage(stillInput, async () => 'picture');
    const webContentsId = created[0].window.webContents.id;
    expect(rendererNameForReporting({ id: webContentsId, getType: () => 'window' })).toBe(ARTIFACT_VIEWER_RENDERER_NAME);
  });

  it('a still page is destroyed after its work, also when the work throws', async () => {
    const work = vi.fn(async () => 'picture');
    await expect(withArtifactStillPage(stillInput, work)).resolves.toBe('picture');
    expect(created[0].window.destroyed).toBe(true);
    expect(created[0].options).toMatchObject({ width: 800, height: 600, enableLargerThanScreen: true });

    await expect(withArtifactStillPage(stillInput, async () => { throw new Error('capture failed'); })).rejects.toThrow('capture failed');
    expect(created[1].window.destroyed).toBe(true);
  });

  it('a still page hands its work a resize that stops once the window is gone', async () => {
    let resizeLater: ((width: number, height: number) => void) | null = null;
    await withArtifactStillPage(stillInput, async (_guest, resize) => {
      resize(900, 1200);
      resizeLater = resize;
    });
    const window = created[0].window;
    expect(window.setContentSize).toHaveBeenCalledWith(900, 1200);
    vi.mocked(window.setContentSize).mockClear();
    resizeLater!(100, 100);
    expect(window.setContentSize).not.toHaveBeenCalled();
  });

  it('a still page tells its work which frames on it did not load, each once, and never a replaced load', async () => {
    const failed = await withArtifactStillPage(stillInput, async (_guest, _resize, failedFrames) => {
      const listener = vi.mocked(created[0].window.webContents.on).mock.calls.find(([event]) => event === 'did-fail-load')?.[1] as (...values: unknown[]) => void;
      listener({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'http://127.0.0.1/frames/x.html', false);
      listener({}, -27, 'ERR_BLOCKED_BY_RESPONSE', 'http://127.0.0.1/frames/x.html', false);
      listener({}, -3, 'ERR_ABORTED', 'http://127.0.0.1/frames/moved.html', false);
      listener({}, -2, 'ERR_FAILED', 'http://127.0.0.1/viewer', true);
      return failedFrames();
    });
    expect(failed).toEqual(['http://127.0.0.1/frames/x.html']);
  });

  it('a sweep of the lanes destroys a still in flight, and the call then fails cleanly', async () => {
    let releaseLoad = (): void => undefined;
    loadGate = () => new Promise<void>((resolve) => { releaseLoad = resolve; });
    const work = vi.fn(async () => 'never');
    const settled = withArtifactStillPage(stillInput, work).then(() => 'resolved', (error: Error) => error.message);
    await vi.waitFor(() => expect(vi.mocked(created[0].window.webContents.loadURL)).toHaveBeenCalled());
    destroyAllLanes();
    expect(created[0].window.destroyed).toBe(true);
    releaseLoad();
    expect(await settled).toMatch(/closing its windows/);
    expect(work).not.toHaveBeenCalled();
  });
});

describe('lane cleanup backstops', () => {
  it('destroys the window and unregisters on an explicit close', async () => {
    const lane = await openLane(input());
    if (!lane.ok) throw new Error('expected a lane');
    expect(destroyLane(lane.laneId)).toBe(true);
    expect(created[0].window.destroyed).toBe(true);
    // Reported as a lane teardown, not a renderer unmount. A lane has no
    // renderer, and a wrong reason points an investigation at the wrong
    // process - which is precisely what the reason enum exists to prevent.
    expect(unregistered).toContainEqual({ sessionId: lane.laneId, reason: 'lane-destroyed' });
    // Idempotent: a second close is a no-op, not a throw.
    expect(destroyLane(lane.laneId)).toBe(false);
  });

  it('destroys only the owning session"s lanes', async () => {
    // Session end is the GUARANTEE, because only one of the ten supported agent
    // CLIs has a SubagentStop hook to fire a faster signal. Two SESSIONS, two
    // TASKS: one surface per task means two sessions cannot share one.
    await openLane(input({ ownerSessionId: 'session-a' }));
    await openLane(input({ taskId: 'task-2', ownerSessionId: 'session-b' }));
    expect(destroyLanesForSession('session-a')).toBe(1);
    expect(laneCountForTask('task-1')).toBe(0);
    expect(laneCountForTask('task-2')).toBe(1);
  });

  it("ends the agent's control of each page a session's end destroys, and no other's", async () => {
    fakeForgetAgentControl.mockClear();
    await openLane(input({ ownerSessionId: 'session-a' }));
    await openLane(input({ taskId: 'task-2', projectId: 'project-2', ownerSessionId: 'session-a' }));
    await openLane(input({ taskId: 'task-3', ownerSessionId: 'session-b' }));

    destroyLanesForSession('session-a');

    expect(fakeForgetAgentControl.mock.calls).toEqual([['project-1', 'task-1'], ['project-2', 'task-2']]);
  });

  it("keeps the agent's control through a reclaim, which hands the page to a pane it still drives", async () => {
    await openLane(input());
    fakeForgetAgentControl.mockClear();

    expect(destroyLanesForTask('task-1')).toBe(1);
    expect(fakeForgetAgentControl).not.toHaveBeenCalled();
  });

  it('reclaims the task"s offscreen surface when its visible pane comes back', async () => {
    // The RECLAIM. A task has one surface, so a pane registering for this task
    // means the offscreen form of it has stopped being the answer. Scoped to
    // the task: another task's surface is not the returning pane's business.
    const reclaimed = await openLane(input());
    const other = await openLane(input({ taskId: 'task-2' }));
    if (!reclaimed.ok || !other.ok) throw new Error('expected two lanes');

    expect(destroyLanesForTask('task-1')).toBe(1);
    expect(hasLaneForTask('task-1')).toBe(false);
    expect(laneIdForTask('task-2')).toBe(other.laneId);
  });

  it('announces every change to the offscreen set, so the renderer can light the card globe', async () => {
    // Without this push a lane is invisible: the card globe and the Browser
    // pill read `browserGuestTasks`, which only a real <webview> writes. An
    // agent ran a whole verification in one with nothing on screen saying so.
    const seen: string[][] = [];
    setLaneChangeListener(() => { seen.push(offscreenTaskIds()); });

    const lane = await openLane(input());
    if (!lane.ok) throw new Error('expected a lane');
    expect(seen.at(-1), 'the open announces the task').toEqual(['task-1']);

    destroyLane(lane.laneId);
    expect(seen.at(-1), 'and the close announces it going away').toEqual([]);
  });

  describe('an agent driving an offscreen page', () => {
    const guestOf = (index: number) => created[index].window.webContents as unknown as WebContents;

    beforeEach(() => {
      vi.useFakeTimers();
      // What `src/main/index.ts` wires: every edge asks the lanes whether it is theirs.
      setAgentInputSender((guest) => announceLaneDrive(guest.id));
    });

    afterEach(() => {
      resetAgentInputSignalForTests();
      vi.useRealTimers();
    });

    it('is announced at both edges, on that page alone', async () => {
      // No pane hosts the page, so the pane's own drive signal reaches nobody.
      // Without these two pushes the Browser button drew a clock while an agent clicked.
      await openLane(input());
      await openLane(input({ taskId: 'task-2' }));
      const seen: BrowserOffscreenSurface[][] = [];
      setLaneChangeListener(() => { seen.push(offscreenSurfaces()); });

      beginAgentInput(guestOf(0));
      expect(seen).toEqual([[{ taskId: 'task-1', driving: true }, { taskId: 'task-2', driving: false }]]);

      endAgentInput(guestOf(0));
      expect(seen, 'the burst is still open').toHaveLength(1);
      vi.advanceTimersByTime(AGENT_INPUT_BURST_QUIET_MS);
      expect(seen.at(-1)).toEqual([{ taskId: 'task-1', driving: false }, { taskId: 'task-2', driving: false }]);
      expect(seen).toHaveLength(2);
    });

    it('leaves the set with a page that closes mid-drive', async () => {
      const lane = await openLane(input());
      if (!lane.ok) throw new Error('expected a lane');
      beginAgentInput(guestOf(0));
      destroyLane(lane.laneId);
      expect(offscreenSurfaces()).toEqual([]);
    });

    it("announces nothing for a visible pane, or for a Design agent's page", async () => {
      await openLane(input({ taskId: 'design-agent::task-1' }));
      const announced = vi.fn();
      setLaneChangeListener(announced);
      beginAgentInput(guestOf(0));
      announceLaneDrive(999_999);
      expect(announced).not.toHaveBeenCalled();
    });

    it('skips a lane whose window is already gone, whose guest cannot be read', async () => {
      await openLane(input());
      created[0].window.destroyed = true;
      Object.defineProperty(created[0].window, 'webContents', { get: () => { throw new Error('Object has been destroyed'); } });
      expect(offscreenSurfaces()).toEqual([]);
      expect(() => announceLaneDrive(1)).not.toThrow();
    });
  });

  /**
   * A task's Design agent has a hidden page under a key of its own (#1517), so
   * the task's surface and the Designer's are two lanes that never stand in
   * for each other, and the Designer's lights nothing on the board.
   */
  describe("a Design agent's page beside the task's", () => {
    const DESIGNER = 'design-agent::task-1';

    it("opens beside the task's offscreen surface, since one surface per OWNER is the rule", async () => {
      const taskLane = await openLane(input());
      const designerLane = await openLane(input({ taskId: DESIGNER, ownerSessionId: 'session-design' }));

      expect(taskLane.ok && designerLane.ok).toBe(true);
      expect(laneIdForTask('task-1')).not.toBe(laneIdForTask(DESIGNER));
      // And the Designer still gets only one.
      expect(await openLane(input({ taskId: DESIGNER }))).toMatchObject({ ok: false, kind: 'surface-exists' });
    });

    it("leaves the Designer's page when the task's pane comes back, and the task's when the Designer's closes", async () => {
      await openLane(input());
      await openLane(input({ taskId: DESIGNER, ownerSessionId: 'session-design' }));

      // The reclaim, when the task's visible pane registers.
      expect(destroyLanesForTask('task-1')).toBe(1);
      expect(hasLaneForTask(DESIGNER)).toBe(true);

      await openLane(input());
      expect(destroyLanesForTask(DESIGNER)).toBe(1);
      expect(hasLaneForTask('task-1')).toBe(true);
    });

    it('is never in the offscreen set the card globe and the Browser button read', async () => {
      // Red before: the Designer's lane was pushed under the task's id, so the
      // globe and the button lit for a browser the task itself did not have.
      const seen: string[][] = [];
      setLaneChangeListener(() => { seen.push(offscreenTaskIds()); });

      const designerLane = await openLane(input({ taskId: DESIGNER, ownerSessionId: 'session-design' }));
      if (!designerLane.ok) throw new Error('expected a lane');
      expect(seen.at(-1)).toEqual([]);

      await openLane(input());
      expect(seen.at(-1), "the task's own surface is still announced").toEqual(['task-1']);

      destroyLane(designerLane.laneId);
      expect(seen.at(-1)).toEqual(['task-1']);
    });
  });

  it('retires a lane with the reason its closer gives, so the agent reads why it is gone', async () => {
    const lane = await openLane(input());
    if (!lane.ok) throw new Error('expected a lane');
    destroyLane(lane.laneId, 'idle-closed');
    expect(unregistered.at(-1)).toEqual({ sessionId: lane.laneId, reason: 'idle-closed' });
    expect(created[0].window.destroyed).toBe(true);
  });

  it("retires every lane of a task with the closer's reason, and as destroyed with none given", async () => {
    const idle = await openLane(input());
    const ended = await openLane(input({ taskId: 'task-2' }));
    if (!idle.ok || !ended.ok) throw new Error('expected two lanes');

    destroyLanesForTask('task-1', 'idle-closed');
    destroyLanesForTask('task-2');

    expect(unregistered).toEqual([
      { sessionId: idle.laneId, reason: 'idle-closed' },
      { sessionId: ended.laneId, reason: 'lane-destroyed' },
    ]);
  });

  it('destroys everything synchronously on shutdown', async () => {
    await openLane(input());
    await openLane(input({ taskId: 'task-2' }));
    destroyAllLanes();
    expect(created.every((entry) => entry.window.destroyed)).toBe(true);
    expect(laneCountForTask('task-1')).toBe(0);
    expect(laneCountForTask('task-2')).toBe(0);
  });

  it('completes the sweep and still abandons an in-flight openLane when an existing lane throws while being destroyed', async () => {
    // destroyAllLanes must run to completion, bump laneSweepGeneration, and
    // let an in-flight open see the bump even when destroying an unrelated,
    // already-registered lane throws (a real BrowserWindow.destroy() can
    // throw). A lane's own destroy failing must never be allowed to abort the
    // sweep and leave a suspended open free to build a window the sweep can
    // no longer catch.
    //
    // This is a property of destroyAllLanes as a whole (the per-lane
    // try/catch plus the generation bump together), not specifically of where
    // `laneSweepGeneration++` sits relative to the loop: with the try/catch in
    // place, no throw from a destroy can escape the loop, so the bump runs
    // regardless of whether the statement sits before or after it. What turns
    // this test red is deleting the increment entirely (the counter was added
    // by this change, not relocated), or removing the per-lane try/catch (then
    // this test's own destroyAllLanes() call throws uncaught, because the
    // sweep never finishes destroying the map).
    const existing = await openLane(input({ taskId: 'task-throws' }));
    if (!existing.ok) throw new Error('expected the existing lane to open');
    destroyShouldThrow.add(created[0].window.id);

    let releaseJarSeed = (): void => undefined;
    fakeSyncJarFromIdentity.mockImplementation(
      () => new Promise<void>((resolve) => { releaseJarSeed = () => resolve(); }),
    );

    const pending = openLane(input({ taskId: 'task-suspended' }));
    expect(created, 'the suspended open has not built its window yet').toHaveLength(1);

    destroyAllLanes();
    // Positive control: prove the throw actually fired, so this test cannot
    // silently stop covering the path it names (e.g. if a future change
    // reclaimed or otherwise removed task-throws' lane before the sweep
    // reached it). A window whose destroy() threw is never marked destroyed.
    expect(
      created[0].window.destroyed,
      'the sweep must actually have hit the throwing destroy: true here means the throw did not fire and this test is no longer covering the path it names',
    ).toBe(false);
    releaseJarSeed();

    const result = await pending;
    expect(result.ok, 'a sweep must abandon every in-flight open even when destroying an existing lane throws').toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.kind).toBe('lane-swept');
    expect(created, 'the suspended open must never build a window once a sweep has run').toHaveLength(1);
  });
});

/**
 * An owner can end while its open is still seeding the cookie jar (a Design
 * agent's turn, a task moved to Done). The open must then build no window.
 */
describe('closing or reopening an owner whose lane is still opening', () => {
  /** Hold every seed open; each open's release lands in call order. */
  const holdSeeds = (): Array<() => void> => {
    const releases: Array<() => void> = [];
    fakeSyncJarFromIdentity.mockImplementation(
      () => new Promise<void>((resolve) => { releases.push(resolve); }),
    );
    return releases;
  };

  it('builds no window for an owner closed during the seed', async () => {
    const releases = holdSeeds();
    const pending = openLane(input());

    expect(destroyLanesForTask('task-1'), 'no window existed to count').toBe(0);
    releases[0]();

    expect(await pending).toMatchObject({ ok: false, kind: 'lane-swept' });
    expect(created).toHaveLength(0);
    expect(hasLaneForTask('task-1')).toBe(false);
    // A reclaim cancels an open this way, and the pane that replaces it is the agent's.
    expect(fakeForgetAgentControl).not.toHaveBeenCalled();
  });

  it('keeps only the reopened surface when the first seed is still pending at the reopen', async () => {
    const releases = holdSeeds();
    const first = openLane(input());
    destroyLanesForTask('task-1');
    const second = openLane(input());

    // The first settles FIRST, while the second's reservation is in place.
    releases[0]();
    expect(await first).toMatchObject({ ok: false, kind: 'lane-swept' });
    expect(created, 'the cancelled open must not take the reopen\'s reservation').toHaveLength(0);

    releases[1]();
    expect((await second).ok).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('answers surface-opening to a second open, and holds the surface with no handle yet', async () => {
    const releases = holdSeeds();
    const first = openLane(input());
    const second = openLane(input());

    expect(hasLaneForTask('task-1')).toBe(true);
    expect(laneIdForTask('task-1')).toBeNull();
    for (const release of releases) release();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.ok).toBe(true);
    expect(secondResult).toMatchObject({ ok: false, kind: 'surface-opening' });
    expect(created).toHaveLength(1);
  });

  it("cancels the ending session's open and leaves another session's", async () => {
    const releases = holdSeeds();
    const ending = openLane(input({ ownerSessionId: 'session-a' }));
    const staying = openLane(input({ taskId: 'task-2', ownerSessionId: 'session-b' }));

    expect(destroyLanesForSession('session-a')).toBe(0);
    for (const release of releases) release();

    expect(await ending).toMatchObject({ ok: false, kind: 'lane-swept' });
    expect((await staying).ok).toBe(true);
    expect(created).toHaveLength(1);
    expect(hasLaneForTask('task-2')).toBe(true);
    // The ended agent's surface never existed, so no mark is left for the person's next pane.
    expect(fakeForgetAgentControl.mock.calls).toEqual([['project-1', 'task-1']]);
  });
});

describe('a lane whose first load is cut short or fails', () => {
  it('answers lane-swept, not lane-load-failed, when its owner closed it mid-load', async () => {
    let releaseLoad = (): void => undefined;
    loadGate = () => new Promise<void>((resolve) => { releaseLoad = resolve; });
    loadShouldFail = true;

    const pending = openLane(input());
    await vi.waitFor(() => expect(vi.mocked(created[0].window.webContents.loadURL)).toHaveBeenCalled());
    expect(destroyLanesForTask('task-1')).toBe(1);
    // The destroyed page's load rejects.
    releaseLoad();

    expect(await pending).toMatchObject({ ok: false, kind: 'lane-swept' });
    expect(registered).toHaveLength(0);
    expect(fakeForgetAgentControl).not.toHaveBeenCalled();
  });

  it('answers lane-load-failed for a plain failure, and the owner can open again', async () => {
    loadShouldFail = true;
    expect(await openLane(input())).toMatchObject({ ok: false, kind: 'lane-load-failed' });
    expect(hasLaneForTask('task-1')).toBe(false);
    expect(fakeForgetAgentControl).toHaveBeenCalledWith('project-1', 'task-1');

    loadShouldFail = false;
    expect((await openLane(input())).ok).toBe(true);
  });
});

describe('a lane page that closes itself', () => {
  const DESIGNER = 'design-agent::task-1';

  /** Fire every `destroyed` handler on the guest, as Electron's emit would. */
  const destroyGuest = (window: FakeWindow): void => {
    for (const [event, handler] of vi.mocked(window.webContents.once).mock.calls) {
      if (event === 'destroyed') handler();
    }
  };

  it('tells the listener its owner once, and unregisters it as page-closed', async () => {
    const listener = vi.fn();
    setLaneClosedItselfListener(listener);
    await openLane(input({ taskId: DESIGNER }));

    destroyGuest(created[0].window);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(DESIGNER);
    expect(fakeUnregisterByWebContentsId).toHaveBeenCalledWith(created[0].window.webContents.id, 'page-closed');
    expect(hasLaneForTask(DESIGNER)).toBe(false);
  });

  it('tells the listener when the page closes itself during its first load', async () => {
    // The opener keeps a remembered address on lane-swept, so this call is the
    // only thing that drops the address of a page that closed itself mid-load.
    let releaseLoad = (): void => undefined;
    loadGate = () => new Promise<void>((resolve) => { releaseLoad = resolve; });
    loadShouldFail = true;
    const listener = vi.fn();
    setLaneClosedItselfListener(listener);

    const pending = openLane(input({ taskId: DESIGNER }));
    await vi.waitFor(() => expect(vi.mocked(created[0].window.webContents.loadURL)).toHaveBeenCalled());
    destroyGuest(created[0].window);
    // The destroyed page's load rejects.
    releaseLoad();

    expect(await pending).toMatchObject({ ok: false, kind: 'lane-swept' });
    expect(listener.mock.calls).toEqual([[DESIGNER]]);
    expect(registered).toHaveLength(0);
  });

  it("drops the agent's control of a task's page that closed itself", async () => {
    await openLane(input());

    destroyGuest(created[0].window);

    expect(fakeForgetAgentControl).toHaveBeenCalledWith('project-1', 'task-1');
  });

  it('says nothing for a page destroyLane destroyed', async () => {
    const listener = vi.fn();
    setLaneClosedItselfListener(listener);
    const lane = await openLane(input({ taskId: DESIGNER }));
    if (!lane.ok) throw new Error('expected a lane');

    destroyLane(lane.laneId);
    destroyGuest(created[0].window);

    expect(listener).not.toHaveBeenCalled();
    expect(fakeUnregisterByWebContentsId).not.toHaveBeenCalledWith(expect.anything(), 'page-closed');
  });
});

// ---------------------------------------------------------------------------
// Jar seeding: openLane syncs the task's cookie jar from the project identity
// jar BEFORE the offscreen guest attaches, bounded by JAR_SEED_TIMEOUT_MS so a
// stalled sync degrades to an unseeded lane rather than hanging
// kangentic_browser_open_pane. Runs on fake timers; vi.useRealTimers() at the
// end restores real ones.
// ---------------------------------------------------------------------------

describe('openLane jar seeding', () => {
  it('syncs the task jar from the project identity BEFORE constructing the window', async () => {
    let windowCountDuringSync = -1;
    fakeSyncJarFromIdentity.mockImplementation(async () => {
      windowCountDuringSync = created.length;
    });

    const result = await openLane(input());

    expect(result.ok).toBe(true);
    // The sync ran while no BrowserWindow had been created yet.
    expect(windowCountDuringSync).toBe(0);
    expect(fakeSyncJarFromIdentity).toHaveBeenCalledWith(
      browserPartitionForTask('project-1', 'task-1'),
      'project-1',
    );
  });

  it('does not hang openLane when syncJarFromIdentity never resolves; the JAR_SEED_TIMEOUT_MS cap lets it proceed', async () => {
    fakeSyncJarFromIdentity.mockReturnValue(new Promise<void>(() => {}));
    vi.useFakeTimers();
    try {
      const resultPromise = openLane(input());

      // Just under the cap: openLane must still be blocked on the seed,
      // meaning the window has not been constructed yet.
      await vi.advanceTimersByTimeAsync(2_999);
      expect(created).toHaveLength(0);

      // The cap elapses: openLane proceeds to create the window even though
      // syncJarFromIdentity is still pending forever.
      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(result.ok).toBe(true);
      expect(created).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
