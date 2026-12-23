/**
 * A single Command Terminal hosted inside a window-manager frame, one tile of
 * the Command Terminal panel (`CommandTerminalPanel`). The panel tiles its
 * terminals and owns moving, resizing and maximizing, so this component only
 * renders the CONTENT - a header (Stop + title + branch picker + command, changes
 * and Browser pills + kebab), the xterm body, one side panel beside it (Changes,
 * or the empty slot `CommandTerminalBrowserHost` lays the Browser pane over),
 * and the ContextBar footer. Hiding the panel keeps the PTY alive; only Stop
 * destroys the session.
 *
 * Lifecycle: an ephemeral transient session is spawned on mount (or reattached if
 * one is already alive for the project), scoped to the active project. Stop kills
 * the PTY and hides the layer; hiding the layer (Ctrl+Shift+P toggle, the panel-
 * close combo, or a backdrop click) keeps the PTY alive so reopening reattaches.
 * The xterm is never remounted during a frame drag/resize: the engine moves the
 * frame by transform and commits once, firing `terminal-panel-resize`, which
 * refits the terminal in place.
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderGit, GitCompare, Globe, LoaderCircle, Maximize2, Minimize2, Pencil, Search, Terminal } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { BranchPicker } from '../dialogs/BranchPicker';
import { LaunchOverlay } from '../LaunchOverlay';
import { IconBadge } from '../IconBadge';
import { browserBadgeKind } from '../browser/browser-badge-kind';
import { changesBadgeKind, useChangesFacts } from '../dialogs/git/git-badge';
import { useGitActions, type GitCheckout } from '../dialogs/git/useGitActions';
import { HeaderActionButton } from '../HeaderActionButton';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { KebabMenu } from '../KebabMenu';
import { CommandPalettePopover } from '../dialogs/task-detail/CommandPalettePopover';
import { useHeaderPillOverflow, type HeaderPillSpec } from '../dialogs/task-detail/useHeaderPillOverflow';
import { resolveTerminalBackground } from '../../hooks/useTerminal';
import { ContextBar } from '../terminal/ContextBar';
import { CommandTerminalPane, type TerminalGridGetter } from './CommandTerminalPane';
import { useTerminalFindControl } from '../../utils/terminal-find-registry';
import { useSessionStore } from '../../stores/session-store';
import { transientKey } from '../../stores/session-store/transient-session-slice';
import { findAdoptableTransientSession } from '../../stores/session-store/transient-recovery';
import { commandTerminalChangesEntityId } from '../../stores/session-store/task-changes-panel-slice';
import { selectShellPaneOpen, selectShellPaneSession, shellPaneEntityId } from '../../stores/session-store/shell-pane-slice';
import { ShellPane } from '../shell-pane/ShellPane';
import { shellPopOutParams } from '../../../shared/pop-out/pop-out';
import { useBoardStore } from '../../stores/board-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useToastStore } from '../../stores/toast-store';
import { shortcutIcon } from '../../utils/swimlane-icons';
import { resolveProjectRoot } from '../../../shared/git/git-utils';
import { isActive, requiresUserInteraction } from '../../../shared/activity-engine/activity-state';
import { translateText } from '../../i18n/translate';
import { COMMAND_TERMINAL_SLOT_TAKEN_ERROR_NAME, commandTerminalTitle } from '../../../shared/command-terminal/command-terminal-name';
import { isLiveSessionStatus } from '../../../shared/sessions/session-liveness';
import { useLayerStore, windowIdsInReadingOrder } from '../../window-manager';
import type { ManagedWindow } from '../../window-manager';
import { runTerminalLayoutChange, terminalLayoutScopeOf } from '../../utils/terminal-layout-transition';
import type { AgentCommand, Session } from '../../../shared/types';
import { useCommandTerminalLayer } from './command-terminal-context';
import { CommandTerminalMenuItems } from './CommandTerminalMenuItems';
import { runCommandTerminalShortcut, runnableShortcuts } from './command-terminal-shortcuts';
import { CommandTerminalNameField } from './CommandTerminalNameField';
import { useCommandTerminalRename } from './useCommandTerminalRename';
import { StopButtonIcon } from './StopButtonIcon';
import { killCommandTerminalInSlot } from './stop-command-terminal';
import { startCommandTerminalSwapDrag } from './swap-drag';
import { PanelErrorBoundary } from '../PanelErrorBoundary';
import { ipcErrorClassName, ipcFailureToastFields } from '../../lib/ipc-error';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { startBoardPromptInBackground, toastBoardPromptFailed, toastBoardPromptStartWarnings } from '../../utils/board-prompt-start';
import { useTaskSplitResize } from '../../hooks/useTaskSplitResize';
import { useAgentDriveVeil } from '../../hooks/useAgentDriveVeil';
import { useKeybinding } from '../../hooks/useKeybinding';
import { usePopOut } from '../../pop-out/usePopOut';
import { closeBrowserForTask } from '../browser/close-browser';
import { commandTerminalBrowserOwner } from '../../../shared/browser/browser-owner';
import {
  COMMAND_TERMINAL_BROWSER_SLOT_ATTRIBUTE,
  announceCommandTerminalBrowserSlot,
  dropBrowserOfFailedStart,
  hydrateCommandTerminalBrowser,
  showCommandTerminalBrowser,
  toggleCommandTerminalBrowser,
  toggleCommandTerminalChanges,
  toggleCommandTerminalShell,
  useCommandTerminalBrowserAlive,
  useCommandTerminalBrowserCrash,
} from './command-terminal-browser';
import type { TerminalLinkBrowser } from '../../utils/terminal-links/link-targets';
import { popOutLinkBrowser } from '../../utils/pop-out-link-browser';

const ChangesPanel = lazy(() => import('../dialogs/task-detail/changes/ChangesPanel').then((module) => ({ default: module.ChangesPanel })));

/**
 * How long a window main ended to start again in its slot (a move to another account) waits for
 * that terminal. Main waits up to 10 s for the old agent's exit, then runs a whole start.
 */
const RESPAWN_ADOPT_TIMEOUT_MS = 60_000;

/** What a window attaches to at mount; see `resolveMountAttach`. */
type MountAttach =
  | { kind: 'reattach'; sessionId: string; session: Session }
  | { kind: 'adopt'; sessionId: string; session: Session }
  | null;

/**
 * An attach whose agent is not on screen yet: a terminal a restart brought back
 * moments ago, or one still queued with no PTY. It keeps the launch overlay,
 * since all it could show is the shell's prompt, the typed command, or nothing.
 * A session that resumed long ago has `sessionFirstOutput` set, which a reload's
 * `syncSessions` hydrates, so a reattach never flashes the overlay over a
 * running conversation.
 */
function isAttachStillBooting(session: Session): boolean {
  if (session.status === 'queued') return true;
  return session.resuming === true && !useSessionStore.getState().sessionFirstOutput[session.id];
}

/**
 * Decide, from the store as it stands at the first render, whether the slot's
 * window reattaches to its own live PTY, adopts a reload survivor, or spawns.
 *
 * A stale map entry (the session died while the layer was hidden and the exit
 * is not yet applied) is not a reattach: it falls through to the adopt check
 * and then to a spawn, with the launch shimmer. Being adoptable is a strictly
 * stronger condition than "this is an HMR remount": it means main is running a
 * live PTY for this exact slot, which is reason enough to attach shimmer-free
 * however the renderer got here, including a cold page reload, where the map
 * is gone and the HMR flag reads false.
 */
function resolveMountAttach(slot: string): MountAttach {
  const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
  if (!currentProjectId) return null;
  const state = useSessionStore.getState();
  const existing = state.transientSessions[transientKey(currentProjectId, slot)];
  const existingSession = existing ? state.sessions.find((session) => session.id === existing.sessionId) : undefined;
  if (existing && existingSession && isLiveSessionStatus(existingSession.status)) {
    return { kind: 'reattach', sessionId: existing.sessionId, session: existingSession };
  }
  const adoptable = findAdoptableTransientSession(state.sessions, state.transientSessions, currentProjectId, slot);
  if (adoptable) return { kind: 'adopt', sessionId: adoptable.id, session: adoptable };
  return null;
}

interface CommandTerminalWindowProps {
  managedWindow: ManagedWindow;
  /** True while the frame is maximized (driven by the window store). */
  isMaximized: boolean;
}

export function CommandTerminalWindow({ managedWindow, isMaximized }: CommandTerminalWindowProps) {
  const { t } = useLingui();
  const windowId = managedWindow.id;
  // The window's durable anchor IS its Command Terminal slot id (`slot-1`,
  // `slot-2`, ...). It pairs the persistent window to its ephemeral PTY across
  // hide/reopen and project switches; the transient session is keyed by it.
  const slot = managedWindow.anchor;
  const layerStore = useLayerStore();
  const closeWindow = layerStore((state) => state.closeWindow);
  const setExpandedWindow = layerStore((state) => state.setExpandedWindow);
  const canExpand = layerStore((state) => Object.keys(state.windows).length > 1);
  const isExpanded = layerStore((state) => state.expandedWindowId === windowId);
  // Expand and Restore resize terminals: the new layout shows at once, and each
  // terminal holds its frame until it has repainted.
  const changeLayout = useCallback((change: () => void) => {
    runTerminalLayoutChange(terminalLayoutScopeOf(document.querySelector(`[data-testid="window-frame-${windowId}"]`)), change);
  }, [windowId]);
  const handleToggleExpanded = useCallback(
    () => changeLayout(() => setExpandedWindow(isExpanded ? null : windowId)),
    [changeLayout, setExpandedWindow, isExpanded, windowId],
  );
  // The other terminals in the order they tile, for the swap drag. None while
  // one is expanded: only one tile is on screen then.
  const swapTargetIds = layerStore(useShallow((state) =>
    (state.expandedWindowId === null ? windowIdsInReadingOrder(state.tileTree).filter((id) => id !== windowId) : [])));
  const swapWindows = layerStore((state) => state.swapWindows);
  // A press on the header's empty space starts a swap drag; its controls keep their clicks.
  const handleHeaderPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (swapTargetIds.length === 0) return;
    if ((event.target as HTMLElement).closest('button, a, input, [role="button"], [role="menu"], [role="menuitem"]')) return;
    startCommandTerminalSwapDrag(event, {
      windowId,
      windowIds: [windowId, ...swapTargetIds],
      swap: swapWindows,
      terminalBackground: resolveTerminalBackground(useConfigStore.getState().config.terminal.colors),
    });
  }, [swapTargetIds, windowId, swapWindows]);
  const { hideLayer, resumeBeside, startInNextSlot, showLandedStart } = useCommandTerminalLayer();

  // What this window attaches to at mount, decided ONCE, before the first
  // paint, so the mount effect below only performs side effects and the two
  // states seeded from it never need a synchronous set inside that effect.
  // `reattach`: the slot's map entry names a live PTY (the layer was hidden
  // and reopened, or an HMR remount). `adopt`: no map entry, but main still
  // runs a PTY stamped with this slot (a renderer reload destroys the map while
  // every transient PTY survives; `syncSessions` normally re-pairs first, so
  // this covers a window that mounts ahead of it - strip it and
  // `command-terminal.spec.ts`'s "adopts the live PTY for its slot" test spawns
  // a second PTY and strands the first). `null`: spawn.
  const [mountAttach] = useState<MountAttach>(() => resolveMountAttach(slot));
  const [sessionId, setSessionId] = useState<string | null>(mountAttach?.sessionId ?? null);
  // The same id, for async completions and the store subscription below, which
  // must see a respawn's null at once rather than after the next render.
  const liveSessionIdRef = useRef<string | null>(mountAttach?.sessionId ?? null);
  // `takePendingResume`, for completions that run before it is declared.
  const takePendingResumeRef = useRef<() => void>(() => undefined);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  // Stop is async (kill IPC, then close). Without a pending state the button looks
  // inert for the duration, which is exactly how a DROPPED click presented, so the
  // two were indistinguishable to the user.
  const [stopping, setStopping] = useState(false);
  // Set inside an effect, not at ref init: StrictMode remounts synthetically in dev
  // and a ref-init value alone stays false after the synthetic cleanup.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const config = useConfigStore((s) => s.config);
  const rawProjectPath = useProjectStore((s) => s.currentProject?.path ?? null);
  // Also the source for CommandTerminalPane's own pasteImageCapability lookup
  // (SESSION_INJECT_SETTINGS uses the same signal) - kept here too since
  // ContextBar's agentFallback below needs it regardless of the pane.
  const projectAgent = useProjectStore((s) => s.currentProject?.default_agent ?? null);
  // Resolve to the main repo root if the current project is a worktree.
  const projectPath = useMemo(() => (rawProjectPath ? resolveProjectRoot(rawProjectPath) : null), [rawProjectPath]);
  const shortcuts = useBoardStore((s) => s.shortcuts);
  // The project this window's slot belongs to. The panel shows the current
  // project's terminals only, and the detached window seeds its own store with
  // its project, so this is the slot's project in both hosts.
  const browserProjectId = useProjectStore((s) => s.currentProject?.id ?? null);
  // This window's own Changes-panel entity id, by project and slot, so the open
  // flag and per-entity panel state (selected file, scope, viewed marks, ...)
  // never leak to another window, or to the same slot of another project.
  const commandTerminalEntityId = browserProjectId ? commandTerminalChangesEntityId(browserProjectId, slot) : null;
  const changesOpen = useSessionStore((s) => commandTerminalEntityId !== null && s.changesOpenTasks.has(commandTerminalEntityId));
  // This terminal's Browser pane: the task window's pane, keyed by the slot's
  // owner key in the same store sets. It renders in `CommandTerminalBrowserHost`,
  // over the slot this window draws below, so a hide or a project switch never
  // unmounts its page (see command-terminal-browser.ts).
  const browserOwnerKey = browserProjectId ? commandTerminalBrowserOwner(browserProjectId, slot) : null;
  const browserOpen = useSessionStore((s) => browserOwnerKey !== null && s.browserOpenTasks.has(browserOwnerKey));
  const browserAlive = useCommandTerminalBrowserAlive(browserProjectId, slot);
  const browserCrash = useCommandTerminalBrowserCrash(browserProjectId, slot);
  const browserPopOut = usePopOut('browser', { taskId: browserOwnerKey ?? '', projectId: browserProjectId ?? '' });
  const showBrowser = browserOpen && !browserPopOut.isOpen;
  // Whether this terminal's agent is driving its page: the run the pane's veil
  // reads, held across the gaps between calls. The pill's badge shows it wherever
  // the page is, an offscreen one included, and the slot's accent edge only
  // beside a showing pane.
  const offscreenDriving = useSessionStore((state) => browserOwnerKey !== null && state.browserOffscreenDrivenTasks.has(browserOwnerKey));
  const browserDriving = useAgentDriveVeil(sessionId, offscreenDriving).visible;
  const agentDrivingBrowser = browserDriving && showBrowser;
  // Browser and Changes share the terminal's side, as in a task window: the
  // toggles put the other away, and Changes never shows beside a showing pane.
  const showChanges = changesOpen && !showBrowser;
  const handleToggleChanges = useCallback(
    () => changeLayout(() => { if (browserProjectId) toggleCommandTerminalChanges(browserProjectId, slot); }),
    [changeLayout, browserProjectId, slot],
  );
  const handleToggleBrowser = useCallback(
    () => changeLayout(() => { if (browserProjectId) toggleCommandTerminalBrowser(browserProjectId, slot); }),
    [changeLayout, browserProjectId, slot],
  );
  const handleCloseBrowser = useCallback(() => {
    if (browserOwnerKey) void closeBrowserForTask(browserOwnerKey, browserProjectId);
  }, [browserOwnerKey, browserProjectId]);
  // The terminal's shell pane (#1302): the third view on the terminal's side, in
  // the project folder. It shows while wanted and live, so `exit` closes it.
  const shellOwner = useMemo(() => ({ kind: 'command-terminal' as const, slot }), [slot]);
  const shellOpen = useSessionStore((state) => selectShellPaneOpen(state, browserProjectId, shellOwner));
  const shellSessionId = useSessionStore((state) => selectShellPaneSession(state.sessions, browserProjectId, shellOwner)?.id ?? null);
  const shellPopOutTarget = useMemo(() => shellPopOutParams(browserProjectId ?? '', shellOwner), [browserProjectId, shellOwner]);
  const shellPopOut = usePopOut('shell', shellPopOutTarget);
  const showShell = shellOpen && shellSessionId !== null && !showBrowser && !showChanges && !shellPopOut.isOpen;
  // Expand gives the shell the whole tile, as in a task window. The agent's
  // terminal unmounts meanwhile and keeps running; Collapse brings it back.
  const shellEntityId = browserProjectId ? shellPaneEntityId(browserProjectId, shellOwner) : null;
  const shellViewMode = useSessionStore((state) => (shellEntityId ? state.shellViewMode[shellEntityId] : undefined) ?? 'split');
  const setShellViewMode = useSessionStore((state) => state.setShellViewMode);
  const shellExpanded = showShell && shellViewMode === 'expanded';
  const handleShellExpand = useCallback(
    () => changeLayout(() => { if (shellEntityId) setShellViewMode(shellEntityId, 'expanded'); }),
    [changeLayout, setShellViewMode, shellEntityId],
  );
  const handleShellCollapse = useCallback(
    () => changeLayout(() => { if (shellEntityId) setShellViewMode(shellEntityId, 'split'); }),
    [changeLayout, setShellViewMode, shellEntityId],
  );
  const handleToggleShell = useCallback(
    () => changeLayout(() => { if (browserProjectId) toggleCommandTerminalShell(browserProjectId, slot); }),
    [changeLayout, browserProjectId, slot],
  );
  // The Kangentic browser this terminal opens a link in: this slot's pane,
  // shown as the Globe pill shows it, then loaded. Null with the project's
  // Browser pane off. A pane in a window of its own is that window, whose
  // renderer keeps its own store: main relays the link to it and raises it
  // (`utils/pop-out-link-browser.ts`), and the slot here stays as it is.
  const browserEnabled = config.browser?.enabled !== false;
  const linkBrowser = useMemo<TerminalLinkBrowser | null>(() => {
    if (!browserEnabled || browserProjectId === null || browserOwnerKey === null) return null;
    if (browserPopOut.isOpen) return popOutLinkBrowser(browserProjectId, browserOwnerKey);
    return {
      open: (url) => {
        changeLayout(() => showCommandTerminalBrowser(browserProjectId, slot));
        // Optional call: a dev store pinned across a Fast Refresh from before this
        // action existed lacks it until a reload, and the click must not throw there.
        useSessionStore.getState().requestBrowserNavigate?.(browserOwnerKey, url);
      },
    };
  }, [browserEnabled, browserProjectId, browserOwnerKey, browserPopOut.isOpen, changeLayout, slot]);
  // The slot's saved layout, read once per renderer: the pane open again after
  // a restart, and in the detached window, whose store starts empty.
  useEffect(() => {
    if (browserProjectId) void hydrateCommandTerminalBrowser(browserProjectId, slot);
  }, [browserProjectId, slot]);
  // The terminal / side-panel split, one ratio per slot, dragged on the seam as
  // in a task window: 50/50 until moved, held between a quarter and three
  // quarters (`useTaskSplitResize`). The Changes panel's id is the same key. With
  // no current project no side panel can show, so the empty key is never dragged.
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const { ratio: splitRatio, isResizing: isSplitResizing, onResizeStart: onSplitResizeStart } =
    useTaskSplitResize(browserOwnerKey ?? '', splitContainerRef);
  const sidePanelPresent = showBrowser || (showChanges && projectPath !== null) || showShell;
  // The slot tells the host when it comes and goes, so the pane lands on it or
  // hides at once, minimized window or not (CommandTerminalBrowserHost).
  const announceSlotMount = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    announceCommandTerminalBrowserSlot();
    return () => announceCommandTerminalBrowserSlot();
  }, []);

  const spawnedRef = useRef(false);
  // The branch picker can fold into the kebab; this drives the kebab-anchored
  // fallback dropdown ("Switch branch").
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  // Refs for the measured "priority-plus" header overflow (the title keeps a ~50ch
  // floor; pills reclaim the space above it and fold into the kebab as the window
  // narrows). Mirrors the task-detail header.
  const headerRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  const titleSpanRef = useRef<HTMLSpanElement>(null);
  // The rename pencil sits right after the title and never folds, so the
  // overflow calc reserves it with the title.
  const renamePencilRef = useRef<HTMLButtonElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  // The terminal's name, and its name field. Main derives a name from the first
  // prompt or takes the user's, and stamps it on the session row, so it is read
  // from the replica, never held here. `commandTerminalDisplayName` (inside the
  // hook) is shared with the Agent Monitor, a phone's snapshot and the push
  // alert, so all four print the same name; until there is one, the slot number
  // tells the terminals apart, since every other fact in this header (agent,
  // model, branch, cwd) is the same for all of a project's terminals.
  const rename = useCommandTerminalRename(sessionId, slot);
  const renameDisabledReason = rename.disabledReason;
  // The Commands palette anchors to its pill when visible, else to the kebab (so
  // it still opens after the pill has folded into the overflow menu).
  const kebabWrapRef = useRef<HTMLDivElement>(null);

  // Every runnable shortcut is a header pill and a menu row both.
  const headerShortcuts = useMemo(() => runnableShortcuts(shortcuts), [shortcuts]);

  // Quick-access pills fold into the kebab in DESCENDING priority as the window
  // narrows, so the title always wins the space fight (useHeaderPillOverflow).
  const terminalFind = useTerminalFindControl(sessionId);
  const pillSpecs = useMemo<HeaderPillSpec[]>(() => {
    // Commands is kebab-only (a menu, not a one-tap toggle), matching the task-detail header.
    const specs: HeaderPillSpec[] = [];
    if (terminalFind.available) specs.push({ id: 'find', priority: 26 });
    if (projectPath) specs.push({ id: 'folder', priority: 40 });
    if (projectPath) specs.push({ id: 'changes', priority: 30 });
    if (projectPath) specs.push({ id: 'shell', priority: 29 });
    specs.push({ id: 'browser', priority: 28 });
    specs.push({ id: 'branch', priority: 25 });
    for (const action of headerShortcuts) specs.push({ id: `shortcut:${action.id ?? action.label}`, priority: 10 });
    return specs;
  }, [terminalFind.available, projectPath, headerShortcuts]);

  // Frozen while the name field is open: it replaces the title the calc
  // measures, and nothing in the header may shift while the user types.
  const hiddenPillIds = useHeaderPillOverflow(headerRef, leadingRef, trailingRef, titleSpanRef, pillsRef, pillSpecs, {
    titleSuffixRef: renamePencilRef,
    frozen: rename.editing,
  });
  const showPill = (id: string) => !hiddenPillIds.has(id);


  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const windowTitle = rename.displayName;
  // The branch is read from the pairing map, never held here: every path that
  // used to set it locally (spawn, adopt, a picker switch) already writes the
  // map entry, and the layer's HEAD tracker (`useTrackHeadBranch`) corrects
  // that entry on reattach and on every watcher fire. A per-window copy would
  // be a second, stale answer to a per-project question. The ref bridges the
  // one gap: a picker switch scrubs the entry before the respawn writes the new
  // one, and the pill should not flash the default branch in between. It is
  // state set during render (React's "information from previous renders"
  // pattern) rather than a ref, which render may neither read nor write.
  const mapBranch = useSessionStore((state) =>
    projectId ? state.transientSessions[transientKey(projectId, slot)]?.branch ?? null : null,
  );
  const [lastKnownBranch, setLastKnownBranch] = useState<string | null>(null);
  if (mapBranch && mapBranch !== lastKnownBranch) setLastKnownBranch(mapBranch);
  const branch = mapBranch ?? lastKnownBranch;

  // Spawn this slot's transient session on mount, or reattach to an existing one
  // (the PTY survives a layer hide, so reopening reattaches instead of
  // respawning). Each window owns its (project, slot) session.
  useEffect(() => {
    if (spawnedRef.current) return;
    spawnedRef.current = true;

    const state = useSessionStore.getState();
    const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!currentProjectId) {
      hideLayer();
      return;
    }

    // Reattach only. No fetch, no checkout: the PTY may be running an agent,
    // and moving HEAD under it is the class of thing #558 refused. The branch
    // pill is corrected from live HEAD by the layer's tracker instead. The
    // session id was seeded from `mountAttach` at the first render.
    if (mountAttach?.kind === 'reattach') return;

    if (mountAttach?.kind === 'adopt') {
      state.adoptTransientSession(currentProjectId, slot, mountAttach.session);
      return;
    }

    // A prompt picked in the toolbar's menu opened this window to run in. An Earlier
    // row clicked since waits on the slot, and opens beside the prompt once it runs.
    const boardPromptId = state.takeCommandTerminalPrompt(currentProjectId, slot) ?? undefined;
    // An Earlier row that opened this window asked it to resume a conversation.
    const resumeAgentSessionId = boardPromptId
      ? undefined
      : state.takeCommandTerminalResume(currentProjectId, slot) ?? undefined;

    // A prompt that has to be typed in (line breaks or quotes on Windows) answers
    // this call only once it is delivered, long after its terminal is running. So
    // the window takes the terminal as main announces it. Otherwise the cover would
    // hide a working agent, and the terminal would fit late. It runs until the start
    // settles, not until this window unmounts: a panel hidden meanwhile still pairs.
    let earlyPairedSessionId: string | null = null;
    type SessionState = ReturnType<typeof useSessionStore.getState>;
    const pairWithStartedTerminal = (sessionState: SessionState, previousState: SessionState): void => {
      if (earlyPairedSessionId !== null) return;
      // Every store write lands here, a working agent's activity and usage included.
      if (sessionState.sessions === previousState.sessions
        && sessionState.transientSessions === previousState.transientSessions) return;
      const started = findAdoptableTransientSession(sessionState.sessions, sessionState.transientSessions, currentProjectId, slot);
      if (!started) return;
      earlyPairedSessionId = started.id;
      liveSessionIdRef.current = started.id;
      sessionState.adoptTransientSession(currentProjectId, slot, started);
      setSessionId(started.id);
    };
    // The terminal this window paired with is no longer the slot's: it ended (a Stop, its
    // agent exiting), or a branch switch runs another one here. Every end drops or replaces
    // the slot's entry, and a hidden panel leaves it alone.
    const hasMovedOn = (): boolean => earlyPairedSessionId !== null
      && useSessionStore.getState().transientSessions[transientKey(currentProjectId, slot)]?.sessionId !== earlyPairedSessionId;
    const stopPairing = boardPromptId ? useSessionStore.subscribe(pairWithStartedTerminal) : null;

    state.spawnTransientSession(slot, { resumeAgentSessionId, boardPromptId, hasMovedOn })
      .then((result) => {
        if (hasMovedOn()) return;
        liveSessionIdRef.current = result.session.id;
        setSessionId(result.session.id);
        // The panel may have been hidden and reopened meanwhile, which closed this window.
        showLandedStart(currentProjectId, slot);
        // A row clicked while this terminal was still starting.
        takePendingResumeRef.current();
        if (boardPromptId) {
          toastBoardPromptStartWarnings(currentProjectId, result);
        } else if (result.checkoutError) {
          useToastStore.getState().addToast({ title: i18n._(msg`Couldn't check out branch`), message: result.checkoutError, variant: 'warning' });
        }
      })
      .catch((error) => {
        // Another terminal took this slot first. The user asked for a terminal, not for a
        // slot, so the start moves to the next free one and there is nothing to report.
        if (ipcErrorClassName(error) === COMMAND_TERMINAL_SLOT_TAKEN_ERROR_NAME) {
          const outcome = startInNextSlot({ windowId, slot, resumeAgentSessionId, boardPromptId });
          if (outcome === 'moved') return;
          // A picked prompt runs even when the panel it was to show in is gone. The next
          // open reconciles this window away.
          if (outcome === 'panel-gone' && boardPromptId) {
            void startBoardPromptInBackground(currentProjectId, boardPromptId);
            return;
          }
        }
        if (boardPromptId) {
          reportRendererFailure('command_terminal', 'launch_board_prompt', error);
          // Its terminal was on screen and has ended, which is no more news than any other
          // terminal's end. The window closed with it, or runs another terminal now.
          if (hasMovedOn()) return;
          toastBoardPromptFailed(currentProjectId, error);
          changeLayout(() => closeWindow(windowId));
          return;
        }
        // The window closes below and the user has no terminal. The reporter drops a refusal
        // main's wrap saw, so what it sends is a failure in this window's own start.
        reportRendererFailure('command_terminal', 'spawn', error);
        // Main's refusals (the cap, a shell that did not start) are sentences written for
        // the user; drop Electron's IPC decoration.
        useToastStore.getState().addToast({
          title: resumeAgentSessionId ? i18n._(msg`Couldn't resume conversation`) : i18n._(msg`Couldn't start Command Terminal`),
          ...ipcFailureToastFields(error, String(error)),
          variant: 'error',
        });
        // A pill pressed while this was starting goes with the window.
        dropBrowserOfFailedStart(currentProjectId, slot);
        // Drop just this window; the layer's count bridge hides the layer if it
        // was the last one. The count changes, so the panel moves to its place.
        changeLayout(() => closeWindow(windowId));
      })
      .finally(() => stopPairing?.());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The agent is on screen: main's markAgentReady saw its first text after the
  // shell ran the spawn command, its first alt-screen entry, or its SessionStart
  // hook. Never the adapter's first-output detector or the usage seed: the shell's
  // startup frame trips the first, and the spawn seeds the second with the
  // model name, so either one showed the shell's prompt for seconds.
  const hasAgentOnScreen = useSessionStore((state) => (sessionId ? !!state.sessionFirstOutput[sessionId] : false));
  // The launch shimmer lifts when the agent is on screen, or when something
  // else says the terminal is ready: an exit before that, or a mount that
  // attached to a PTY already running (a reattach after the layer was hidden,
  // an HMR remount, or an adopted reload survivor), which must not flash the
  // launch overlay over a conversation that is already running. Derived, not
  // synced: `terminalReady` used to be state that an effect set, which is the
  // cascading-render shape React's compiler rules forbid. The latch holds the
  // two non-derivable answers.
  const [readyLatch, setReadyLatch] = useState(() => mountAttach !== null && !isAttachStillBooting(mountAttach.session));
  const terminalReady = readyLatch || hasAgentOnScreen;
  // Whether the start in flight resumes a conversation, so the shimmer says so:
  // an Earlier row that opened this window left its request for the mount to
  // take, and a resume in place or a branch switch sets it as it respawns.
  const [startingResume, setStartingResume] = useState(() => {
    if (mountAttach?.session.resuming) return true;
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    if (projectId === null) return false;
    const { pendingCommandTerminalPrompts, pendingCommandTerminalResumes } = useSessionStore.getState();
    const key = transientKey(projectId, slot);
    return !pendingCommandTerminalPrompts[key] && !!pendingCommandTerminalResumes[key];
  });
  // The launch overlay's label, before the spawn returns and after it, so the
  // hand-off from the window's overlay to the pane's reads as one surface.
  const launchLabel = startingResume ? t`Resuming conversation...` : t`Starting Command Terminal...`;

  // Lift the shimmer if the session exits before its agent is on screen.
  useEffect(() => {
    if (!sessionId || terminalReady) return;
    const cleanup = window.electronAPI.sessions.onExit((exitSessionId) => {
      if (exitSessionId === sessionId) setReadyLatch(true);
    });
    return cleanup;
  }, [sessionId, terminalReady]);

  // The transient session's activity, surfaced as the Stop button's ring (the
  // command-terminal counterpart to the task-detail pause button). Classified via
  // the shared idle-vs-active helpers, never inline literals. Gated on the session
  // having started so the ring only shows for a live session.
  const activity = useSessionStore((state) => (sessionId ? state.sessionActivity[sessionId] : undefined));
  const sessionRunning = terminalReady && !!sessionId;
  const isThinking = sessionRunning && isActive(activity);
  const isIdle = sessionRunning && requiresUserInteraction(activity);
  const showActivityRing = isThinking || isIdle;

  // Published by the mounted CommandTerminalPane; read by handleBranchChange
  // before killing the old session so the respawn can seed the new PTY at the
  // grid the user is already looking at (see spawnTransientSession's cols/rows).
  const gridGetterRef = useRef<TerminalGridGetter | null>(null);

  const defaultBranch = config.git.defaultBaseBranch || 'main';

  // The project checkout's git state, shared by every terminal of the project, and
  // the actions on it. A failure goes to this terminal's own agent.
  const gitTarget = useMemo(() => ({
    target: { kind: 'terminal' as const, slot }, projectId, sessionId,
  }), [slot, projectId, sessionId]);
  const gitCheckout = useMemo<GitCheckout | null>(() => (projectPath
    ? { ...gitTarget, projectPath, baseBranch: defaultBranch, task: null }
    : null), [gitTarget, projectPath, defaultBranch]);
  const git = useGitActions(gitCheckout, true);
  const changesBadge = changesBadgeKind(0, false, git.state);
  const changesFacts = useChangesFacts(0, false, git.state);

  // A branch switch and a resume in place both end this slot's terminal and
  // start another in it, so the window, its slot and its grid stay. Each caller
  // reads the grid BEFORE the kill (the pane unmounts, and clears its getter,
  // once sessionId flips to null, and the awaited spawn IPC is not guaranteed
  // to happen after that unmount commits) and clears liveSessionIdRef before
  // its first await, so a resume asked for mid-respawn waits for the new
  // terminal rather than starting a second respawn of this slot.
  const stopForRespawn = useCallback(async (projectId: string): Promise<void> => {
    // Act on the outcome here too, not just in handleTerminate: this path scrubs the
    // slot and immediately spawns a replacement on it, so a kill that failed may leave
    // the old PTY running and unreachable. Warn, then still try the respawn: if the old
    // row is gone it succeeds, and if it lives main refuses its slot (`slot-taken`) and
    // the caller's catch says so. The kill handler's only refusal (a task's session)
    // cannot reach this path, so 'failed' means the invoke itself failed.
    // A respawn: main keeps the slot's Browser pane, which belongs to the slot.
    const killOutcome = await useSessionStore.getState().killTransientSessionBySlot(projectId, slot, { respawn: true });
    if (killOutcome === 'failed') {
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't stop the old terminal`),
        message: i18n._(msg`Its process may still be running.`),
        variant: 'warning',
      });
    }
    setSessionId(null);
    setReadyLatch(false);
  }, [slot]);

  const spawnInSlot = useCallback(async (
    grid: { cols: number; rows: number } | undefined,
    branch?: string,
    resumeAgentSessionId?: string,
  ) => {
    const result = await useSessionStore.getState().spawnTransientSession(slot, { branch, grid, resumeAgentSessionId });
    liveSessionIdRef.current = result.session.id;
    setSessionId(result.session.id);
    // A row clicked while this terminal started opens beside it.
    takePendingResumeRef.current();
    return result;
  }, [slot]);

  // Kill this slot's session, checkout the new branch, and respawn it.
  const handleBranchChange = useCallback(async (newBranch: string) => {
    const resolvedBranch = newBranch || defaultBranch;
    const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!currentProjectId) return;
    const grid = gridGetterRef.current?.() ?? undefined;
    liveSessionIdRef.current = null;
    try {
      await stopForRespawn(currentProjectId);
      setStartingResume(false);
      const result = await spawnInSlot(grid, resolvedBranch);
      if (result.checkoutError) {
        useToastStore.getState().addToast({ title: i18n._(msg`Couldn't check out branch`), message: result.checkoutError, variant: 'warning' });
      }
    } catch (error) {
      // The old terminal is already stopped, so a failed respawn leaves the slot with none.
      // Main's refusals (the cap, a taken slot) are dropped by the reporter and shown below.
      reportRendererFailure('command_terminal', 'branch_switch', error);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't switch branch`),
        ...ipcFailureToastFields(error, String(error)),
        variant: 'error',
      });
    }
  }, [defaultBranch, stopForRespawn, spawnInSlot]);

  // Resume an earlier conversation IN PLACE of this terminal, which the panel's
  // Earlier list asks for only while nothing has reached the terminal yet
  // (`Session.hasUserInput`).
  const resumeInPlace = useCallback(async (agentSessionId: string) => {
    const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!currentProjectId) return;
    const grid = gridGetterRef.current?.() ?? undefined;
    // The branch the ended terminal showed, for a fresh one if main refuses the resume.
    const branch = useSessionStore.getState().transientSessions[transientKey(currentProjectId, slot)]?.branch ?? undefined;
    liveSessionIdRef.current = null;
    try {
      await stopForRespawn(currentProjectId);
      setStartingResume(true);
      await spawnInSlot(grid, undefined, agentSessionId);
    } catch (error) {
      // The conversation did not resume. A conversation main refuses is dropped by the
      // reporter and shown below, so what it sends is a failure in this window's own resume.
      reportRendererFailure('command_terminal', 'resume_in_place', error);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't resume conversation`),
        ...ipcFailureToastFields(error, String(error)),
        variant: 'error',
      });
      // Main refuses a conversation another terminal holds or one it can no
      // longer find only after this slot's unused terminal has ended, so a fresh
      // one takes its place and the refusal costs nothing. The window goes only
      // when that start fails too.
      setStartingResume(false);
      try {
        await spawnInSlot(grid, branch);
      } catch (startError) {
        // The fresh start failed too, so the window goes with only the resume's toast above
        // to explain it.
        reportRendererFailure('command_terminal', 'start_after_refused_resume', startError);
        changeLayout(() => closeWindow(windowId));
      }
    }
  }, [slot, stopForRespawn, spawnInSlot, changeLayout, closeWindow, windowId]);

  // Take a resume the Earlier list asked of this slot, once the slot has a live
  // terminal. The list judged that terminal unused when it asked; if something
  // reached it since (or it is itself a resumed one), the conversation opens
  // beside it instead, because a used terminal is never replaced.
  const takePendingResume = useCallback(() => {
    const liveSessionId = liveSessionIdRef.current;
    const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!liveSessionId || !currentProjectId) return;
    const state = useSessionStore.getState();
    if (!state.pendingCommandTerminalResumes[transientKey(currentProjectId, slot)]) return;
    const agentSessionId = state.takeCommandTerminalResume(currentProjectId, slot);
    if (!agentSessionId) return;
    const used = state.sessions.find((session) => session.id === liveSessionId)?.hasUserInput === true;
    if (used) resumeBeside(agentSessionId);
    else void resumeInPlace(agentSessionId);
  }, [slot, resumeInPlace, resumeBeside]);
  useEffect(() => {
    takePendingResumeRef.current = takePendingResume;
  }, [takePendingResume]);
  useEffect(() => useSessionStore.subscribe((state, previous) => {
    if (state.pendingCommandTerminalResumes !== previous.pendingCommandTerminalResumes) takePendingResume();
  }), [takePendingResume]);

  // Main moved this terminal to another account (task #1200): it ended the session only to start
  // it again in this slot on the same conversation, and the removal left this window open. When the
  // slot's next terminal arrives, the window takes it, as a reload survivor is adopted. One that
  // never arrives (its start was refused) closes the window as an end would, after
  // `RESPAWN_ADOPT_TIMEOUT_MS`. A respawn the window runs itself (a branch switch, a resume in
  // place) clears `liveSessionIdRef` first, so it never reaches this.
  const respawnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const clearRespawnTimer = (): void => {
      if (respawnTimerRef.current) clearTimeout(respawnTimerRef.current);
      respawnTimerRef.current = null;
    };
    const follow = (state: ReturnType<typeof useSessionStore.getState>): void => {
      const liveSessionId = liveSessionIdRef.current;
      const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
      if (!liveSessionId || !currentProjectId) return;
      if (state.sessions.some((session) => session.id === liveSessionId)) {
        clearRespawnTimer();
        return;
      }
      const next = findAdoptableTransientSession(state.sessions, state.transientSessions, currentProjectId, slot);
      if (!next) {
        respawnTimerRef.current ??= setTimeout(() => {
          respawnTimerRef.current = null;
          const stillGone = liveSessionIdRef.current === liveSessionId
            && !useSessionStore.getState().sessions.some((session) => session.id === liveSessionId);
          if (stillGone) changeLayout(() => closeWindow(windowId));
        }, RESPAWN_ADOPT_TIMEOUT_MS);
        return;
      }
      clearRespawnTimer();
      liveSessionIdRef.current = next.id;
      state.adoptTransientSession(currentProjectId, slot, next);
      setSessionId(next.id);
      setReadyLatch(false);
      setStartingResume(true);
    };
    const unsubscribe = useSessionStore.subscribe((state, previous) => {
      if (state.sessions !== previous.sessions) follow(state);
    });
    // Once now: an effect that re-ran (a Fast Refresh, new deps) while a move was in flight
    // cleared the close timer, and no session change may come to arm it again.
    follow(useSessionStore.getState());
    return () => {
      unsubscribe();
      clearRespawnTimer();
    };
  }, [slot, changeLayout, closeWindow, windowId]);

  // Stop = destroy THIS terminal's PTY and close its window. The layer's count
  // bridge hides the whole layer when the last window closes. Hiding the layer
  // (the X / Ctrl+Shift+P / backdrop) is separate and keeps every PTY alive.
  //
  // The window closes on EVERY path, including a kill that found nothing to kill:
  // the user asked for this terminal to go away. All three outcomes used to be
  // silent, so a kill that quietly did nothing looked exactly like the dropped
  // click this button was also suffering from.
  //
  // Only 'failed' is surfaced. 'no-session' is deliberately quiet even though it
  // carries the same "a PTY may still be running" risk, because in the case that
  // actually reaches it the window is genuinely all there is to close. The one
  // known gap: Stop clicked while the initial spawn IPC is still in flight finds
  // no map entry yet (spawnTransientSession inserts it only after the await), so
  // the spawn completes unattended and the next layer-open reconciles a window
  // back for it. Closing the spawn race needs cancellation plumbed through the
  // mount effect; until then this path cannot tell that case apart from a slot
  // that never had a PTY, which is why it stays silent rather than crying wolf.
  const handleTerminate = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    await killCommandTerminalInSlot(slot);
    // The rest re-tile into its space, holding their frames until they repaint.
    changeLayout(() => closeWindow(windowId));
    // This runs on essentially every Stop, not just the rare path, right after the
    // close. Usually it is a harmless setState just ahead of that unmount. It is load-bearing only when
    // the close is a no-op (an id the store no longer holds, which closeWindow
    // returns early on), where no unmount ever follows and the button would
    // otherwise be stranded disabled with a spinner and no way back.
    if (mountedRef.current) setStopping(false);
  }, [changeLayout, closeWindow, windowId, slot, stopping]);

  // Enter or Escape in the name field hands the keyboard back to this terminal.
  const focusThisTerminal = useCallback(() => {
    // arrival-focus-ok: the user's own Enter or Escape in this terminal's name
    // field, which they opened from its header; never an arriving terminal.
    document.querySelector<HTMLElement>(`[data-testid="window-frame-${windowId}"] .xterm-helper-textarea`)?.focus();
  }, [windowId]);

  // What a rail row's menu (or a collapsed-rail chip's) asked of this terminal:
  // the rail expanded it and left the request, and the window opens the thing
  // where the user can see it. One frame later, so the expand that made this
  // window the visible one has committed (it is `inert` until then).
  const startRename = rename.startEditing;
  const takeWindowAction = useCallback(() => {
    const currentProjectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!currentProjectId) return;
    const action = useSessionStore.getState().takeCommandTerminalWindowAction(currentProjectId, slot);
    if (!action) return;
    requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      if (action === 'commands') setShowCommandPalette(true);
      else if (action === 'switch-branch') setBranchMenuOpen(true);
      else if (action === 'toggle-changes') handleToggleChanges();
      else if (action === 'toggle-browser') handleToggleBrowser();
      else if (action === 'toggle-shell') handleToggleShell();
      else startRename();
    });
  }, [slot, handleToggleChanges, handleToggleBrowser, handleToggleShell, startRename]);

  // Mod+Shift+B, as in a task window: the focused terminal's own pane. Capture
  // phase, so it beats the xterm's key handling.
  const isFocusedWindow = layerStore((state) => state.focusedWindowId === windowId);
  useKeybinding('commandTerminal.toggleBrowser', handleToggleBrowser, { capture: true, enabled: isFocusedWindow && browserProjectId !== null });
  useKeybinding('commandTerminal.toggleShell', handleToggleShell, { capture: true, enabled: isFocusedWindow && browserProjectId !== null && projectPath !== null });
  useEffect(() => useSessionStore.subscribe((state, previous) => {
    if (state.pendingCommandTerminalWindowActions !== previous.pendingCommandTerminalWindowActions) takeWindowAction();
  }), [takeWindowAction]);

  const handleCommandSelect = useCallback((command: AgentCommand) => {
    setShowCommandPalette(false);
    if (!sessionId) return;
    window.electronAPI.sessions.write(sessionId, command.displayName + '\n');
  }, [sessionId]);

  const handleShortcutExecute = useCallback((action: { command: string }) => {
    runCommandTerminalShortcut(action, projectPath, branch);
  }, [projectPath, branch]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden" data-testid="command-terminal-window" data-command-slot={slot}>
      {/* Header. Priority-plus layout: the title keeps a ~50ch floor; the pills
          reclaim the space above it and fold into the kebab as the window narrows
          (useHeaderPillOverflow). */}
      <div
        ref={headerRef}
        className={`flex items-center gap-3 px-4 h-[54px] border-b border-edge flex-shrink-0 select-none min-w-0 ${
          swapTargetIds.length > 0 ? 'cursor-grab active:cursor-grabbing' : ''
        }`}
        onPointerDown={handleHeaderPointerDown}
        data-testid="command-bar-header"
      >
        {/* Leading cluster: Stop (protected, measured as one unit). */}
        <div ref={leadingRef} className="flex items-center flex-shrink-0">
          {/* StopButtonIcon's branches all render through IconSlot, so the node under the
              pointer survives an activity change mid-press (see IconSlot). */}
          <Tooltip label={stopping ? t`Stopping terminal` : t`Stop terminal`}>
            <button
              onClick={handleTerminate}
              disabled={stopping}
              className={`inline-flex items-center justify-center p-1 rounded-full transition-colors flex-shrink-0 disabled:cursor-not-allowed ${
                stopping ? 'text-fg-muted' : showActivityRing ? 'hover:bg-surface-hover' : 'text-red-400 hover:bg-red-400/10'
              }`}
              // Tracks `stopping` like the tip and the kebab item's label: an explicit
              // aria-label wins the accessible-name computation, so leaving it static would
              // hide the pending state from exactly the users who cannot see the spinner.
              aria-label={stopping ? t`Stopping terminal` : t`Stop terminal`}
              data-testid="command-bar-terminate-button"
            >
              <StopButtonIcon isThinking={isThinking} isIdle={isIdle} stopping={stopping} />
            </button>
          </Tooltip>
        </div>

        {/* Title and its rename pencil - the overflow calc reserves only a ~50ch
            floor of the title (not the full width) plus the pencil, so pills
            reclaim the space above it. The panel moves as a whole by its own
            header, so a terminal's title drags nothing. While the user renames,
            the name field takes the place of both. */}
        <div className="flex flex-1 min-w-[64px] items-center gap-1.5">
          {rename.editing ? (
            <CommandTerminalNameField
              initialName={windowTitle}
              placeholder={commandTerminalTitle(slot, translateText)}
              onCommit={(value, byKey) => {
                rename.commit(value, byKey);
                if (byKey) focusThisTerminal();
              }}
              onCancel={() => {
                rename.cancel();
                focusThisTerminal();
              }}
              className="text-base font-semibold leading-6"
              data-testid="command-bar-name-field"
            />
          ) : (
            <>
              {/* Content-sized span so its scrollWidth measures the TEXT width;
                  useHeaderPillOverflow reserves up to a ~50ch floor of it. A long
                  name is cut short before the pencil, which never moves out. */}
              <Tooltip label={windowTitle}>
                <span
                  ref={titleSpanRef}
                  className="min-w-0 text-base font-semibold text-fg truncate"
                  data-testid="command-bar-label"
                >
                  {windowTitle}
                </span>
              </Tooltip>
              {/* The board column header's pattern: a small pencil right after the
                  name it changes, faint at rest. */}
              <Tooltip label={tipLabel({ disabled: sessionId === null, disabledReason: renameDisabledReason, tip: t`Rename terminal` })}>
                <button
                  ref={renamePencilRef}
                  type="button"
                  onClick={rename.startEditing}
                  disabled={sessionId === null}
                  className="inline-flex h-[22px] w-[22px] flex-shrink-0 items-center justify-center rounded text-fg-faint transition-colors hover:bg-surface-hover hover:text-fg-secondary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint"
                  aria-label={t`Rename terminal`}
                  data-testid="command-bar-rename"
                >
                  <Pencil size={14} />
                </button>
              </Tooltip>
            </>
          )}
        </div>

        {/* Quick-access pills - each wrapped with `data-pill-id` so the overflow
            calc can measure it; only the ones that fit are rendered. */}
        <div ref={pillsRef} className="flex items-center gap-3 flex-shrink-0">
          {showPill('find') && terminalFind.available && (
            <div data-pill-id="find" className="flex-shrink-0">
              <HeaderActionButton
                icon={Search}
                onClick={terminalFind.toggle}
                active={terminalFind.open}
                tip={t`Find in terminal`}
                keys="terminal.find"
                testId="command-bar-find-toggle"
              />
            </div>
          )}

          {/* Open folder pill - icon-only. The command terminal always runs in the
              project git dir (never a worktree), so the FolderGit glyph matches the
              task-detail no-worktree case; the path shows once the folder opens. */}
          {projectPath && showPill('folder') && (
            <div data-pill-id="folder" className="flex-shrink-0">
              <HeaderActionButton
                icon={FolderGit}
                onClick={() => window.electronAPI.shell.openPath(projectPath)}
                tip={t`Open project folder`}
                testId="command-bar-folder-button"
              />
            </div>
          )}

          {projectPath && showPill('changes') && (
            <div data-pill-id="changes" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={GitCompare}
                onClick={handleToggleChanges}
                active={changesOpen}
                tip={changesOpen ? t`Hide changes` : t`Show changes`}
                facts={changesFacts}
                ariaLabel={t`Toggle changes`}
                testId="command-bar-changes-toggle"
              />
              {changesBadge && <IconBadge kind={changesBadge} testId="command-bar-changes-badge" />}
            </div>
          )}

          {/* The task window's shell pill (#1302). No badge: the shell is always attached. */}
          {projectPath && showPill('shell') && (
            <div data-pill-id="shell" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={Terminal}
                onClick={handleToggleShell}
                active={shellOpen}
                tip={shellOpen ? t`Hide shell` : t`Show shell`}
                keys="commandTerminal.toggleShell"
                ariaLabel={t`Toggle shell`}
                testId="command-bar-shell-toggle"
              />
            </div>
          )}

          {/* The task window's Browser pill: the same control, tip, shortcut and
              badge, for this terminal's own pane. */}
          {showPill('browser') && (
            <div data-pill-id="browser" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={Globe}
                onClick={handleToggleBrowser}
                active={browserOpen}
                tip={browserOpen ? t`Hide browser` : t`Show browser`}
                keys="commandTerminal.toggleBrowser"
                // Hiding is not closing: the page stays loaded, which the name does not say.
                // A stopped page says why, ahead of either (task #1226). The badge is
                // `aria-hidden`, so a drive is said here too.
                detail={browserCrash === 'out-of-memory'
                  ? t`Page ran out of memory`
                  : browserCrash === 'crashed'
                    ? t`Page crashed`
                    : browserDriving
                      ? t`Agent is driving`
                      : browserAlive ? t`Page kept` : undefined}
                ariaLabel={t`Toggle browser`}
                testId="command-bar-browser-toggle"
              />
              {browserAlive && (
                <IconBadge
                  kind={browserBadgeKind(browserCrash, browserDriving)}
                  testId="command-bar-browser-toggle-alive"
                />
              )}
            </div>
          )}

          {showPill('branch') && (
            <div data-pill-id="branch" className="flex-shrink-0">
              <BranchPicker
                value={branch || ''}
                defaultBranch={defaultBranch}
                onChange={handleBranchChange}
              />
            </div>
          )}

          {headerShortcuts.map((action) => {
            const pillId = `shortcut:${action.id ?? action.label}`;
            if (!showPill(pillId)) return null;
            const ActionIcon = shortcutIcon(action.icon);
            return (
              <div key={pillId} data-pill-id={pillId} className="flex-shrink-0">
                <HeaderActionButton
                  icon={ActionIcon}
                  onClick={() => handleShortcutExecute(action)}
                  tip={action.command}
                  label={action.label}
                  testId={`command-bar-shortcut-${action.label.toLowerCase().replace(/\s+/g, '-')}`}
                />
              </div>
            );
          })}
        </div>

        {/* Trailing controls (always protected, so they never get clipped): the
            kebab. There is no per-window hide/X - Stop destroys this terminal; the
            panel's X, the backdrop, Ctrl+Shift+W and Ctrl+Shift+P hide the whole
            layer. */}
        <div ref={trailingRef} className="flex items-center gap-3 flex-shrink-0">
          <div ref={kebabWrapRef} className="flex-shrink-0">
            <KebabMenu>
              {(close) => (
                // The same list a Running row's right-click shows.
                <CommandTerminalMenuItems
                  close={close}
                  testIdPrefix="command-bar-kebab"
                  onRename={rename.startEditing}
                  renameDisabledReason={renameDisabledReason}
                  projectPath={projectPath}
                  onOpenFolder={() => { if (projectPath) window.electronAPI.shell.openPath(projectPath); }}
                  onCommands={() => setShowCommandPalette(true)}
                  promptSessionId={sessionRunning ? sessionId : null}
                  promptsProjectPath={rawProjectPath}
                  onSwitchBranch={() => setBranchMenuOpen(true)}
                  changesOpen={changesOpen}
                  onToggleChanges={handleToggleChanges}
                  shellOpen={shellOpen}
                  onToggleShell={handleToggleShell}
                  browserOpen={browserOpen}
                  onToggleBrowser={handleToggleBrowser}
                  browserAlive={browserAlive}
                  onCloseBrowser={handleCloseBrowser}
                  terminalFind={terminalFind.available ? { open: terminalFind.open, onToggle: terminalFind.toggle } : undefined}
                  git={git}
                  shortcuts={headerShortcuts}
                  onShortcut={handleShortcutExecute}
                  stopping={stopping}
                  onStop={() => { void handleTerminate(); }}
                />
              )}
            </KebabMenu>
          </div>

          {/* Kebab-anchored branch dropdown, shown when the inline branch pill has
              folded into the overflow menu ("Switch branch"). Renders nothing until
              opened. */}
          <BranchPicker
            value={branch || ''}
            defaultBranch={defaultBranch}
            onChange={handleBranchChange}
            hideTrigger
            open={branchMenuOpen}
            onOpenChange={setBranchMenuOpen}
            anchorRef={kebabWrapRef}
          />

          {/* Expand fills the panel with this terminal; the others keep running
              behind it and list in the rail. Only beside another terminal: a
              lone one already fills the panel. Restore is never off: the panel
              grows to fit the grid again. */}
          {canExpand && (
            <Tooltip label={isExpanded ? t`Restore the grid` : t`Expand terminal`}>
              <button
                type="button"
                onClick={handleToggleExpanded}
                className={`p-1.5 rounded transition-colors flex-shrink-0 ${
                  isExpanded ? 'bg-surface-hover text-fg' : 'text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover'
                }`}
                aria-label={isExpanded ? t`Restore the grid` : t`Expand terminal`}
                data-testid="command-bar-expand"
              >
                {isExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
            </Tooltip>
          )}
        </div>

        {/* Commands palette: rendered once at the header root. Commands is kebab-only
            now (no header pill), so it always anchors to the kebab. */}
        {showCommandPalette && (
          <CommandPalettePopover
            triggerRef={kebabWrapRef}
            cwd={projectPath ?? undefined}
            onSelect={handleCommandSelect}
            onClose={() => setShowCommandPalette(false)}
          />
        )}
      </div>

      {/* Body: the task window's split row. The terminal, then the seam, then
          the Browser slot or the Changes panel, never both: they share the
          terminal's side. The terminal's share is the split ratio while a side
          panel shows, and the seam drags it, 50/50 until moved. */}
      <div ref={splitContainerRef} className="relative flex flex-1 min-h-0">
        {/* Terminal. min-w-0 lets this flex item shrink below the xterm's content
            width when the window narrows; without it `min-width: auto` pins the pane
            to the terminal's column width, so it overflows the window and fit() reads
            the stale (too-wide) size and never reduces columns. overflow-hidden clips
            the brief pre-fit overflow. An expanded shell takes the tile, so the
            terminal unmounts meanwhile; its session keeps running. */}
        {!shellExpanded && (
        <div
          className={`${sidePanelPresent ? 'flex-shrink-0 flex-grow-0' : 'flex-1'} relative min-w-0 overflow-hidden`}
          style={{
            backgroundColor: resolveTerminalBackground(config.terminal.colors),
            ...(sidePanelPresent ? { flexBasis: `${splitRatio * 100}%` } : {}),
          }}
          data-testid="command-bar-terminal-slot"
        >
          {/* Covers the spawn in flight, before there is a pane. From then on
              the pane draws the overlay inside its own `data-terminal-host`
              until the agent is on screen (see CommandTerminalPane). */}
          {!sessionId && <LaunchOverlay label={launchLabel} />}
          {/* Keyed (and gated, not just keyed) by session id: useTerminal is
              unmount-only teardown, so a session swap on a live instance would
              leave onData/onResize/clipboard/WebGL bound to the dead session.
              Gating on sessionId (rather than keying an always-mounted subtree)
              matters because sessionId goes null mid-switch (see
              handleBranchChange) - a null key would mount a throwaway Terminal
              with no onData/onResize, then tear it down. The pane mounts while
              the agent is still starting so its fit sizes the PTY before the
              agent's first frame. See CommandTerminalPane.tsx. */}
          {sessionId && (
            <CommandTerminalPane
              key={sessionId}
              sessionId={sessionId}
              isMaximized={isMaximized}
              ready={terminalReady}
              launchLabel={launchLabel}
              gridGetterRef={gridGetterRef}
              linkBrowser={linkBrowser}
            />
          )}
        </div>
        )}

        {/* The seam between the terminal and the side panel: the task window's,
            drag to resize, its highlight held through the drag. */}
        {sidePanelPresent && !shellExpanded && (
          <Tooltip label={t`Drag to resize`}>
            <div
              onMouseDown={onSplitResizeStart}
              data-testid="command-bar-split-divider"
              role="separator"
              aria-orientation="vertical"
              className="group relative z-10 w-1 -mx-0.5 flex-shrink-0 cursor-col-resize"
            >
              <span className="absolute inset-y-0 -inset-x-1" />
              <span
                className={`absolute inset-0 transition-colors ${
                  isSplitResizing ? 'bg-accent/60' : 'group-hover:bg-accent/40'
                }`}
              />
            </div>
          </Tooltip>
        )}

        {/* The Browser pane's slot. The pane itself is never in this tree: it
            lives in `CommandTerminalBrowserHost`, which lays it over the inner
            element by its attribute, so hiding the panel or switching projects
            never unmounts the page. The accent edge marks an agent driving it. */}
        {showBrowser && browserOwnerKey && (
          <div
            className={`flex-1 min-h-0 min-w-0 overflow-hidden transition-colors border-l ${
              agentDrivingBrowser ? 'border-accent' : 'border-edge'
            }`}
            data-testid="command-bar-browser-slot"
          >
            <div className="h-full w-full" ref={announceSlotMount} {...{ [COMMAND_TERMINAL_BROWSER_SLOT_ATTRIBUTE]: browserOwnerKey }} />
          </div>
        )}

        {/* Changes panel */}
        {showChanges && projectPath && commandTerminalEntityId && (
          <div className="flex-1 min-h-0 min-w-0 overflow-hidden border-l border-edge">
            <PanelErrorBoundary panel="Changes panel" message={t`Failed to load the Changes panel`}>
              <Suspense
                fallback={
                  <div className="flex items-center justify-center h-full">
                    <LoaderCircle size={20} className="animate-spin text-fg-muted" />
                  </div>
                }
              >
                {/* The effective base (board-overlaid), not "HEAD": the Working and
                    Staged scopes never read baseBranch, and the Branch scope, the
                    ahead/behind, and the base badge all measure against it. A literal
                    "HEAD" resolved origin/HEAD, the remote's default branch, which is
                    not the project's base when the two differ. */}
                <ChangesPanel
                  entityId={commandTerminalEntityId}
                  projectPath={projectPath}
                  baseBranch={defaultBranch}
                  gitTarget={gitTarget}
                />
              </Suspense>
            </PanelErrorBoundary>
          </div>
        )}
        {/* The shell pane, the third view on the terminal's side. */}
        {showShell && shellSessionId && (
          <div
            className={`flex-1 min-h-0 min-w-0 overflow-hidden ${shellExpanded ? '' : 'border-l border-edge'}`}
            data-testid="command-bar-shell-slot"
          >
            <ShellPane
              sessionId={shellSessionId}
              panelMode={shellExpanded ? 'expanded' : 'split'}
              onExpand={handleShellExpand}
              onCollapse={handleShellCollapse}
              popOutParams={browserProjectId ? shellPopOutTarget : undefined}
            />
          </div>
        )}
        {/* While the seam drags, this keeps the pointer's events flowing over
            the page and the terminal's canvas, as in a task window. */}
        {isSplitResizing && <div className="fixed inset-0 z-50 cursor-col-resize" />}
      </div>

      {sessionId && <ContextBar sessionId={sessionId} agentFallback={projectAgent} />}
      {git.dialogs}
    </div>
  );
}
