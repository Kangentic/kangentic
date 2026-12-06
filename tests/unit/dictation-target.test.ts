/**
 * Unit tests for dictation-target.ts: `resolveFocusedCommandSessionId`, the
 * `resolveDictationTarget` priority chain, and the shared
 * `resolveFocusedWindowTerminal` resolver the arrival-focus arbiter also consumes.
 *
 * Covers the fix for "Command Terminal voice dictation doesn't work": priority 1
 * of `resolveDictationTarget()` used to read `focusedWindow.sessionId` from the
 * command window-manager store, which is always null for Command Terminal
 * windows (their live PTY id is never written back to the window store). The
 * fix resolves the focused command window's session by its durable slot anchor
 * through the transientSessions map instead, gated on the command layer
 * actually being visible (hiding the layer keeps the window and its
 * focusedWindowId alive, so an unguarded resolve would let a hidden terminal
 * steal dictation from a visible board window).
 *
 * It also covers priority 0, the opted-in text input (the Browser pane's note
 * field). `resolveDictationTarget` reads `document.activeElement` for that tier,
 * and this project runs its unit tier without jsdom, so every block below stubs
 * a minimal `document` the way `terminal-arrival-focus.test.ts` does. A stub
 * with `activeElement: null` is exactly the "no input focused" state, which is
 * what the window-tier cases want anyway.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import {
  resolveFocusedCommandSessionId,
  resolveDictationTarget,
  resolveFocusedWindowTerminal,
} from '../../src/renderer/utils/dictation-target';
import { TEXT_TARGET_DENY_ATTRIBUTE } from '../../src/renderer/utils/text-target';
import { boardWindowManager, commandWindowManager, monitorWindowManager } from '../../src/renderer/window-manager';
import { markLayerMounted } from '../../src/renderer/window-manager/store/layer-mount-registry';
import { useSessionStore } from '../../src/renderer/stores/session-store';
import { useProjectStore } from '../../src/renderer/stores/project-store';
import { transientKey, type TransientSessionEntry } from '../../src/renderer/stores/session-store/transient-session-slice';
import type { Project, Session } from '../../src/shared/types';

function makeEntry(overrides: Partial<TransientSessionEntry> = {}): TransientSessionEntry {
  return {
    projectId: 'proj-1',
    slot: 'slot-1',
    sessionId: 'sess-transient-1',
    branch: 'main',
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-default',
    taskId: 'task-default',
    projectId: 'proj-default',
    pid: 1000,
    status: 'running',
    shell: 'bash',
    cwd: 'C:\\Users\\dev\\project',
    startedAt: new Date().toISOString(),
    exitCode: null,
    resuming: false,
    transient: false,
    agentSessionId: null,
    ...overrides,
  };
}

function makeProject(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: 'Test Project',
    path: 'C:\\Users\\dev\\project',
    github_url: null,
    default_agent: 'claude',
    default_model: null,
    default_effort: null,
    group_id: null,
    position: 0,
    last_opened: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Blank the four real stores `resolveDictationTarget()` reads from directly
 * (the command window-manager store, the board window-manager store, the
 * session store, and the project store), so each integration test below
 * starts from a clean slate and neither leaks into the other nor into the
 * pure-function tests above (which never touch these stores, so they are
 * unaffected either way).
 */
function resetIntegrationStores(): void {
  commandWindowManager.store.setState({
    windows: {},
    order: [],
    focusedWindowId: null,
    zCounter: 0,
    tileTree: null,
    tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
  });
  boardWindowManager.store.setState({
    windows: {},
    order: [],
    focusedWindowId: null,
    zCounter: 0,
    tileTree: null,
    tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
  });
  monitorWindowManager.store.setState({
    windows: {},
    order: [],
    focusedWindowId: null,
    zCounter: 0,
    tileTree: null,
    tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
  });
  useSessionStore.setState({
    sessions: [],
    commandBarVisible: false,
    transientSessions: {},
    activeSessionId: null,
  });
  useProjectStore.setState({ currentProject: null });
}

/**
 * Mark the window layers mounted, the way `WindowManagerLayer` does whenever its
 * surface is on screen. `resolveFocusedWindowTerminal` SKIPS an unmounted layer:
 * a layer's store deliberately outlives its React subtree, and a layer with no
 * subtree hosts no xterm, so a stale `focusedWindowId` there must not resolve.
 * Without this, the integration tests below would model a state that cannot occur
 * while a window is actually on screen.
 */
let unmountLayers: Array<() => void> = [];

function mountAllLayers(): void {
  unmountLayers = [boardWindowManager, commandWindowManager, monitorWindowManager].map(markLayerMounted);
}

function unmountAllLayers(): void {
  for (const unmount of unmountLayers) unmount();
  unmountLayers = [];
}

/**
 * Stub `document.activeElement` for priority 0. `null` means "no input focused",
 * which is the precondition every window-tier case below assumes; passing an
 * element models the user typing in one.
 */
function stubFocus(activeElement: unknown = null): void {
  vi.stubGlobal('document', { activeElement });
}

/** An ordinary focusable text input - which is all it takes to be a target. */
function makeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tagName: 'INPUT',
    type: 'text',
    disabled: false,
    readOnly: false,
    classList: { contains: () => false },
    closest: () => null,
    ...overrides,
  };
}

describe('resolveFocusedCommandSessionId', () => {
  it('resolves the focused command window session when the layer is visible', () => {
    const entry = makeEntry();
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: 'slot-1',
      currentProjectId: 'proj-1',
      transientSessions: { 'proj-1::slot-1': entry },
    });
    expect(result).toBe('sess-transient-1');
  });

  it('returns null when the command layer is hidden, even with a focused window', () => {
    // Regression guard: hiding the layer keeps the window and focusedWindowId
    // alive in the store, so an unguarded resolve would let a hidden terminal
    // steal dictation from a visible board window.
    const entry = makeEntry();
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: false,
      focusedCommandAnchor: 'slot-1',
      currentProjectId: 'proj-1',
      transientSessions: { 'proj-1::slot-1': entry },
    });
    expect(result).toBeNull();
  });

  it('returns null when no command window is focused', () => {
    const entry = makeEntry();
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: null,
      currentProjectId: 'proj-1',
      transientSessions: { 'proj-1::slot-1': entry },
    });
    expect(result).toBeNull();
  });

  it('returns null when there is no current project', () => {
    const entry = makeEntry();
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: 'slot-1',
      currentProjectId: null,
      transientSessions: { 'proj-1::slot-1': entry },
    });
    expect(result).toBeNull();
  });

  it('returns null when the anchor is keyed under a different project', () => {
    const entry = makeEntry({ projectId: 'proj-2' });
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: 'slot-1',
      currentProjectId: 'proj-1',
      transientSessions: { 'proj-2::slot-1': entry },
    });
    expect(result).toBeNull();
  });

  it('returns null when no transient entry exists yet for the slot (mid-spawn)', () => {
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: 'slot-1',
      currentProjectId: 'proj-1',
      transientSessions: {},
    });
    expect(result).toBeNull();
  });

  it('resolves the correct slot when multiple Command Terminal windows are open', () => {
    const result = resolveFocusedCommandSessionId({
      commandBarVisible: true,
      focusedCommandAnchor: 'slot-2',
      currentProjectId: 'proj-1',
      transientSessions: {
        'proj-1::slot-1': makeEntry({ slot: 'slot-1', sessionId: 'sess-a' }),
        'proj-1::slot-2': makeEntry({ slot: 'slot-2', sessionId: 'sess-b' }),
      },
    });
    expect(result).toBe('sess-b');
  });
});

/**
 * Integration coverage for `resolveDictationTarget()`'s priority-1 leg
 * (the shared `resolveFocusedWindowTerminal()` resolver), exercised against the
 * REAL Zustand stores rather than a hand-built input object. This is the part
 * `resolveFocusedCommandSessionId`'s unit tests above cannot reach: the
 * resolver's own store reads (`commandWindowManager.store.getState().windows[
 * focusedWindowId].anchor`, `useSessionStore.getState().commandBarVisible` /
 * `.transientSessions`, `useProjectStore.getState().currentProject?.id`) and
 * the fact that `resolveDictationTarget()` actually calls this wrapper FIRST
 * in its priority chain.
 *
 * Red condition (the bug this guards): revert priority 1 in
 * `resolveDictationTarget()` back to `focusedWindowSessionId(commandWindowManager)`
 * (reading `focusedWindow.sessionId`, which command windows never populate) and
 * the "visible" test below fails because `resolveDictationTarget()` returns
 * null instead of the seeded command session id.
 */
describe('resolveDictationTarget - Command Terminal priority (real stores)', () => {
  beforeEach(() => {
    resetIntegrationStores();
    mountAllLayers();
    // No text input focused, so priority 0 abstains and these cases exercise
    // the window tiers they were written for.
    stubFocus(null);
  });
  afterEach(() => {
    unmountAllLayers();
    vi.unstubAllGlobals();
  });
  afterAll(resetIntegrationStores);

  it('resolves the focused command-terminal window session when the command layer is visible', () => {
    const projectId = 'proj-cmd-1';
    const commandSessionId = 'sess-cmd-1';

    useProjectStore.setState({ currentProject: makeProject(projectId) });

    const windowId = commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });
    // openWindow focuses the window it just created, matching production:
    // opening a Command Terminal window makes it the focused one.
    expect(commandWindowManager.store.getState().focusedWindowId).toBe(windowId);

    useSessionStore.setState({
      commandBarVisible: true,
      transientSessions: {
        [transientKey(projectId, 'slot-1')]: {
          projectId,
          slot: 'slot-1',
          sessionId: commandSessionId,
          branch: 'main',
        },
      },
      sessions: [
        makeSession({ id: commandSessionId, projectId, transient: true, status: 'running' }),
      ],
    });

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: commandSessionId });
  });

  it('does not let a hidden command layer win priority 1, even with a focused window and a running session', () => {
    const projectId = 'proj-cmd-2';
    const commandSessionId = 'sess-cmd-2';

    useProjectStore.setState({ currentProject: makeProject(projectId) });

    commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });

    useSessionStore.setState({
      // Layer hidden: priority 1 must not win, even though the window is
      // focused and the transient session is running.
      commandBarVisible: false,
      transientSessions: {
        [transientKey(projectId, 'slot-1')]: {
          projectId,
          slot: 'slot-1',
          sessionId: commandSessionId,
          branch: 'main',
        },
      },
      sessions: [
        makeSession({ id: commandSessionId, projectId, transient: true, status: 'running' }),
      ],
    });

    const result = resolveDictationTarget();
    expect(result).not.toEqual({ kind: 'terminal', sessionId: commandSessionId });
    // No other priority has a candidate in this seeded state (no board window
    // focused, no last-focused terminal, and the only running session is
    // transient so it is excluded from the bottom-panel derivation), so the
    // chain falls all the way through to null.
    expect(result).toBeNull();
  });

  it('falls through to the focused board (task-detail) window when the command layer does not resolve', () => {
    // Priority 2's positive path was entirely untested: every prior case here
    // either had no board window open, or had the command layer win. This
    // proves the board leg still resolves correctly on its own so the "both
    // resolve" test below is meaningfully checking priority ORDER, not just
    // that priority 2 happens to work.
    const projectId = 'proj-board-1';
    const boardSessionId = 'sess-board-1';

    useProjectStore.setState({ currentProject: makeProject(projectId) });

    boardWindowManager.store.getState().openWindow({
      anchor: 'task-1',
      sessionId: boardSessionId,
      title: 'Task One',
    });

    // Command layer hidden: priority 1 must not resolve, so the chain falls
    // through to priority 2.
    useSessionStore.setState({
      commandBarVisible: false,
      sessions: [makeSession({ id: boardSessionId, projectId, taskId: 'task-1', status: 'running' })],
    });

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: boardSessionId });
  });

  it('lets a focused Command Terminal window win priority 1 over a focused board window with a running session', () => {
    // This is the exact regression scenario from the bug report: a task-detail
    // window was focused (so priority 2 fully resolves), but the visible,
    // focused Command Terminal is the one dictation should target. Before the
    // fix, priority 1 read `focusedWindow.sessionId` off the command manager,
    // which command windows never populate, so this case silently fell
    // through to the board window instead of the terminal the user was
    // actually dictating into.
    const projectId = 'proj-both-1';
    const commandSessionId = 'sess-cmd-both-1';
    const boardSessionId = 'sess-board-both-1';

    useProjectStore.setState({ currentProject: makeProject(projectId) });

    // Board window is open and focused with a resolvable, running session -
    // priority 2 alone would happily resolve to it.
    boardWindowManager.store.getState().openWindow({
      anchor: 'task-1',
      sessionId: boardSessionId,
      title: 'Task One',
    });

    // Each window layer tracks its own `focusedWindowId` independently, so
    // opening the Command Terminal window afterward does not touch the board
    // manager's focus - both managers report a focused window at once, which
    // is the real shape of "task-detail window focused, Command Terminal also
    // focused" that this scenario needs.
    commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });

    useSessionStore.setState({
      commandBarVisible: true,
      transientSessions: {
        [transientKey(projectId, 'slot-1')]: {
          projectId,
          slot: 'slot-1',
          sessionId: commandSessionId,
          branch: 'main',
        },
      },
      sessions: [
        makeSession({ id: commandSessionId, projectId, transient: true, status: 'running' }),
        makeSession({ id: boardSessionId, projectId, taskId: 'task-1', status: 'running' }),
      ],
    });

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: commandSessionId });
  });

  it('falls back to the bottom panel session in the main window, but never in a pop-out, which has none', () => {
    // A pop-out runs its own push-to-talk. With nothing focused there, the
    // bottom panel's session would be a terminal nobody in that window can see.
    const projectId = 'proj-panel-1';
    const panelSessionId = 'sess-panel-1';
    useProjectStore.setState({ currentProject: makeProject(projectId) });
    useSessionStore.setState({
      commandBarVisible: false,
      activeSessionId: panelSessionId,
      sessions: [makeSession({ id: panelSessionId, projectId, taskId: 'task-panel', status: 'running' })],
    });

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: panelSessionId });

    vi.stubGlobal('window', {
      electronAPI: { popOut: { getDescriptor: () => ({ kind: 'browser', params: { taskId: 'task-panel', projectId } }) } },
      location: { hash: '' },
    });
    expect(resolveDictationTarget()).toBeNull();
  });
});

/**
 * Priority 0: an opted-in text input holding DOM focus.
 *
 * The reported bug is that dictation ALWAYS went to a terminal, so the Browser
 * pane's note input - the natural place to describe what the agent should do
 * with a capture - could never win. This tier is the fix, and it sits above
 * every window tier because keyboard focus in a field is the most direct
 * statement of intent there is; the tiers below are all proxies for it.
 *
 * Red conditions this guards:
 *  - Remove tier 0 and the first case returns the command terminal, which is
 *    the original bug.
 *  - Drop the opt-in check (target any focused input) and the third case
 *    hijacks dictation from a terminal whenever an unrelated field has focus.
 */
describe('resolveDictationTarget - focused text input (priority 0)', () => {
  beforeEach(() => {
    resetIntegrationStores();
    mountAllLayers();
  });
  afterEach(() => {
    unmountAllLayers();
    vi.unstubAllGlobals();
  });
  afterAll(resetIntegrationStores);

  /** Seed a focused, visible Command Terminal with a running session - the
   *  STRONGEST window tier, so anything that beats it beats all of them. */
  function seedFocusedCommandTerminal(): string {
    const projectId = 'proj-tier0';
    const commandSessionId = 'sess-cmd-tier0';
    useProjectStore.setState({ currentProject: makeProject(projectId) });
    commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });
    useSessionStore.setState({
      commandBarVisible: true,
      transientSessions: {
        [transientKey(projectId, 'slot-1')]: {
          projectId,
          slot: 'slot-1',
          sessionId: commandSessionId,
          branch: 'main',
        },
      },
      sessions: [makeSession({ id: commandSessionId, projectId, transient: true, status: 'running' })],
    });
    return commandSessionId;
  }

  it('ANY focused text input WINS over a focused, visible Command Terminal', () => {
    // No marker: dictation works wherever the user can type, so an ordinary
    // field - a new-task title, a rename box - outranks every window tier.
    seedFocusedCommandTerminal();
    const field = makeInput();
    stubFocus(field);

    expect(resolveDictationTarget()).toEqual({ kind: 'input', element: field });
  });

  it('xterm\'s helper textarea falls through to the TERMINAL chain, not to itself', () => {
    // The regression allow-by-default creates. A focused terminal's
    // `document.activeElement` IS a textarea (xterm's hidden IME helper), so
    // without the class exclusion tier 0 would claim it and dictation would be
    // written into a hidden node the shell never reads - silently breaking the
    // one path that already worked.
    const commandSessionId = seedFocusedCommandTerminal();
    stubFocus(makeInput({
      tagName: 'TEXTAREA',
      type: undefined,
      classList: { contains: (token: string) => token === 'xterm-helper-textarea' },
    }));

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: commandSessionId });
  });

  it('a field carrying the opt-out falls through to the terminal chain', () => {
    const commandSessionId = seedFocusedCommandTerminal();
    stubFocus(makeInput({
      closest: (selector: string) => (selector === `[${TEXT_TARGET_DENY_ATTRIBUTE}]` ? {} : null),
    }));

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: commandSessionId });
  });

  it('a disabled input falls through rather than resolving to a dead field', () => {
    const commandSessionId = seedFocusedCommandTerminal();
    stubFocus(makeInput({ disabled: true }));

    expect(resolveDictationTarget()).toEqual({ kind: 'terminal', sessionId: commandSessionId });
  });

  it('a password field REFUSES rather than falling through to a terminal', () => {
    // The security case, and the reason `refused` is a variant rather than just
    // "not eligible". Merely failing tier 0 would carry the chain on to the
    // terminal tiers - so focusing a password box and dictating would type the
    // user's spoken password straight into a live shell. Seeded with a running,
    // focused Command Terminal precisely so a fall-through would be visible.
    seedFocusedCommandTerminal();
    stubFocus(makeInput({ type: 'password' }));

    expect(resolveDictationTarget()).toEqual({ kind: 'refused', reason: 'password' });
  });

  it('a password field refuses with nothing else focused either', () => {
    stubFocus(makeInput({ type: 'password' }));

    expect(resolveDictationTarget()).toEqual({ kind: 'refused', reason: 'password' });
  });

  it('resolves the input even when no terminal exists at all', () => {
    // The chip's "no target" state must not fire just because there is no
    // running session; an input target has none by construction.
    const field = makeInput();
    stubFocus(field);

    expect(resolveDictationTarget()).toEqual({ kind: 'input', element: field });
  });

  it('a focused CONTENTEDITABLE resolves as its own kind, not as an input', () => {
    // The distinction is load-bearing for the sink: a rich-text host has no
    // `.value`, so the native-setter write would silently do nothing. Resolving
    // it as `input` would look correct right up until no text appeared.
    const editor = makeInput({ tagName: 'DIV', type: undefined, isContentEditable: true });
    stubFocus(editor);

    expect(resolveDictationTarget()).toEqual({ kind: 'contenteditable', element: editor });
  });

  it('a focused textarea qualifies as well as an input', () => {
    const editor = makeInput({ tagName: 'TEXTAREA', type: undefined });
    stubFocus(editor);

    expect(resolveDictationTarget()).toEqual({ kind: 'input', element: editor });
  });
});

/**
 * `resolveFocusedWindowTerminal()` is the shared answer to "which terminal-hosting
 * window holds window-layer focus", used by BOTH `resolveDictationTarget()` (which
 * falls through when it names no running session) and the terminal arrival-focus
 * arbiter (which abstains instead). The two policies differ, so the resolver is
 * pinned here on its own rather than only through dictation's chain.
 *
 * Red conditions this guards:
 *  - Read `ManagedWindow.sessionId` instead of resolving by anchor, and the
 *    "no session at open" and "respawned" cases below both return null.
 *  - Walk only `boardWindowManager` (the pre-extraction behavior) and the monitor
 *    case below returns null, so a focused monitor detail window is invisible.
 *  - Drop the `isLayerMounted` gate and the unmounted-layer case below resolves a
 *    window with no xterm on screen.
 */
describe('resolveFocusedWindowTerminal (real stores)', () => {
  beforeEach(() => {
    resetIntegrationStores();
    mountAllLayers();
  });
  afterEach(unmountAllLayers);
  afterAll(resetIntegrationStores);

  it('resolves a board window by ANCHOR, not the stored sessionId', () => {
    // The window was opened before the task had a session, so its stored
    // `sessionId` is null forever - the store never writes it back on spawn.
    // Anchor resolution still finds the session that spawned afterwards.
    boardWindowManager.store.getState().openWindow({
      anchor: 'task-1',
      sessionId: null,
      title: 'Task One',
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'sess-spawned-later', taskId: 'task-1', status: 'running' })],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-spawned-later' });
  });

  it('resolves the live session when the stored sessionId went stale after a respawn', () => {
    boardWindowManager.store.getState().openWindow({
      anchor: 'task-1',
      sessionId: 'sess-old',
      title: 'Task One',
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'sess-respawned', taskId: 'task-1', status: 'running' })],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-respawned' });
  });

  it('resolves the live row over a stale suspended sibling, stale row listed first', () => {
    // Same registry shape main can produce: a stale suspended placeholder
    // listed ahead of the fresh running spawn that replaced it. A first-wins
    // `.find(...)` would resolve the stale row (and dictation would target a
    // dead session); findSessionForTask must resolve the live one.
    boardWindowManager.store.getState().openWindow({
      anchor: 'task-1',
      sessionId: null,
      title: 'Task One',
    });
    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'sess-stale-suspended', taskId: 'task-1', status: 'suspended', startedAt: '2026-09-04T14:25:26.000Z' }),
        makeSession({ id: 'sess-live', taskId: 'task-1', status: 'running', startedAt: '2026-09-04T14:25:33.000Z' }),
      ],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-live' });
  });

  it('reports a focused window whose task has no session as sessionId null, NOT as "no window"', () => {
    // The distinction is load-bearing for the arbiter: a window owning the
    // user's attention with no terminal yet must still deny other terminals,
    // which a null return would not do.
    boardWindowManager.store.getState().openWindow({
      anchor: 'task-unspawned',
      sessionId: null,
      title: 'Task Unspawned',
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: null });
  });

  it('resolves a focused monitor detail window', () => {
    monitorWindowManager.store.getState().openWindow({
      anchor: 'proj-1:task-mon',
      sessionId: null,
      title: 'Monitor Task',
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'sess-mon', taskId: 'task-mon', status: 'running' })],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-mon' });
  });

  it('returns null when no layer has a focused window', () => {
    expect(resolveFocusedWindowTerminal()).toBeNull();
  });

  it('skips an UNMOUNTED layer even though its store still names a focused window', () => {
    monitorWindowManager.store.getState().openWindow({
      anchor: 'proj-1:task-mon',
      sessionId: null,
      title: 'Monitor Task',
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'sess-mon', taskId: 'task-mon', status: 'running' })],
    });
    // Closing the Agent Monitor unmounts its layer but keeps its windows and
    // focus pointer. Without the mount gate that stale pointer would resolve
    // forever, and for the arbiter it would deny every other terminal focus.
    unmountAllLayers();
    unmountLayers = [boardWindowManager, commandWindowManager].map(markLayerMounted);

    expect(resolveFocusedWindowTerminal()).toBeNull();
  });

  it('skips a focused conversation window (read-only transcript, no input surface)', () => {
    boardWindowManager.store.getState().openWindow({
      kind: 'conversation',
      anchor: 'sess-conv',
      sessionId: 'sess-conv',
      title: 'Conversation',
    });
    useSessionStore.setState({
      sessions: [makeSession({ id: 'sess-conv', taskId: 'task-conv', status: 'running' })],
    });

    expect(resolveFocusedWindowTerminal()).toBeNull();
  });

  it('prefers the visible command layer over a focused monitor and board window', () => {
    const projectId = 'proj-priority';
    useProjectStore.setState({ currentProject: makeProject(projectId) });

    boardWindowManager.store.getState().openWindow({
      anchor: 'task-board',
      sessionId: null,
      title: 'Board Task',
    });
    monitorWindowManager.store.getState().openWindow({
      anchor: `${projectId}:task-mon`,
      sessionId: null,
      title: 'Monitor Task',
    });
    commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });

    useSessionStore.setState({
      commandBarVisible: true,
      transientSessions: {
        [transientKey(projectId, 'slot-1')]: {
          projectId,
          slot: 'slot-1',
          sessionId: 'sess-cmd',
          branch: 'main',
        },
      },
      sessions: [
        makeSession({ id: 'sess-cmd', projectId, transient: true, status: 'running' }),
        makeSession({ id: 'sess-mon', projectId, taskId: 'task-mon', status: 'running' }),
        makeSession({ id: 'sess-board', projectId, taskId: 'task-board', status: 'running' }),
      ],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-cmd' });
  });

  it('falls past a HIDDEN command layer to the monitor, rather than resolving it to null', () => {
    // Resolving a hidden command layer to `{ sessionId: null }` would wrongly
    // claim the user's attention for a terminal nobody can see, and would starve
    // every layer beneath it.
    const projectId = 'proj-hidden-cmd';
    useProjectStore.setState({ currentProject: makeProject(projectId) });

    monitorWindowManager.store.getState().openWindow({
      anchor: `${projectId}:task-mon`,
      sessionId: null,
      title: 'Monitor Task',
    });
    commandWindowManager.store.getState().openWindow({
      anchor: 'slot-1',
      sessionId: null,
      title: 'Command Terminal',
    });

    useSessionStore.setState({
      commandBarVisible: false,
      sessions: [makeSession({ id: 'sess-mon', projectId, taskId: 'task-mon', status: 'running' })],
    });

    expect(resolveFocusedWindowTerminal()).toEqual({ sessionId: 'sess-mon' });
  });
});
