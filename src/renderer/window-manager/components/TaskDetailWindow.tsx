/**
 * The task-detail surface, hosted inside a managed window (the replacement for
 * the old centered `TaskDetailDialog` modal). It owns the same logic the modal
 * did - the session-state, attachment, branch, action, and copy-id hooks; the
 * edit form; the four confirm dialogs - but renders into the window frame
 * instead of a `BaseDialog`:
 *
 *  - The header (view) or an edit-mode bar IS the window title bar: a drag
 *    handle (pointer-down forwarded from `WindowFrame`) plus maximize / close
 *    wired to the window store. Double-clicking it toggles maximize.
 *  - Close routes through the unsaved-changes guard, then the frame's animated
 *    `requestClose`. Escape (pointer outside the PTY) and `panel.close` do the
 *    same; keybindings are gated on `isFocused` so only the focused window reacts.
 *  - The confirms and image preview render as fixed overlays (above the window),
 *    never as an early return, so the window never collapses to just a confirm.
 *
 * Maximize state is the window's own state (not the session store's
 * `maximizedTasks`); the frame sizes itself from geometry, so all of the modal's
 * sizing math is gone.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Check, Copy, Pencil, Trash2, Workflow as WorkflowIcon, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { HeaderActionButton } from '../../components/HeaderActionButton';
import { Tooltip } from '../../components/Tooltip';
import { TaskWorkflowPanel } from '../../components/workflows/TaskWorkflowPanel';
import { ArtifactsView, type ArtifactsViewMotion } from '../../components/artifacts/view/ArtifactsView';
import { useDrawerMayHoldTaskSession } from '../../components/artifacts/view/ArtifactAgentDrawer';
import { TaskArtifactsButton } from '../../components/dialogs/task-detail/ArtifactsHeaderButton';
import { openTaskPopOut } from '../../components/dialogs/task-detail/open-task-pop-out';
import { PopOutButton } from '../../pop-out/PopOutButton';
import { scheduleWindowTerminalResize } from '../terminal/resize-coalescer';
import { runTerminalLayoutChange, terminalLayoutScopeOf } from '../../utils/terminal-layout-transition';
import { useSessionStore } from '../../stores/session-store';
import { selectShellPaneOpen } from '../../stores/session-store/shell-pane-slice';
import { usePopOutStore } from '../../stores/pop-out-store';
import { popOutInstanceKey } from '../../../shared/pop-out/pop-out';
import type { TerminalLinkBrowser } from '../../utils/terminal-links/link-targets';
import { registerTaskLinkBrowser } from '../../utils/task-link-browser';
import { popOutLinkBrowser } from '../../utils/pop-out-link-browser';
import { useAgentDriveVeil } from '../../hooks/useAgentDriveVeil';
import { closeBrowserForTask } from '../../components/browser/close-browser';
import { useConfigStore } from '../../stores/config-store';
import { resolveShortcutCommand } from '../../utils/template-vars';
import { runnableShortcuts } from '../../components/command-bar/command-terminal-shortcuts';
import { taskDescriptionOverage } from '../../../shared/board/task-description-limit';
import { useKeybinding } from '../../hooks/useKeybinding';
import { ConfirmDialog } from '../../components/dialogs/ConfirmDialog';
import { SendToBacklogDialog } from '../../components/board/SendToBacklogDialog';
import { MaximizeToggleButton } from '../../components/dialogs/dialog-maximize';
import { DialogFooterActions } from '../../components/dialogs/DialogFooterActions';
import {
  TaskDetailHeader,
  TaskDetailEditForm,
  TaskDetailBody,
  ImagePreviewOverlay,
  useAttachments,
  useBranchConfig,
  useCopyDisplayId,
  useTaskSessionState,
  useTaskActions,
  taskHasDescriptionContent,
  useTaskDetailHost,
  adjacentSwimlane,
} from '../../components/dialogs/task-detail';
import type { ColumnStepDirection } from '../../components/dialogs/task-detail';
import { useLayerStore, useWindowManager } from '../context';
import { OS_DRAWS_WINDOW_CONTROLS, OS_TITLE_BAR_CLASS, PopOutWindowControls } from '../../pop-out/PopOutWindowControls';
import { opensOnEditForm, taskDetailSurfaceFor, useTaskDisplayKind } from '../../utils/task-progress';
import { isAnyOverlayOpen } from '../../utils/overlay-gate';
import { registerWindowCloser, unregisterWindowCloser } from '../store/window-close-registry';
import { isWindowDormant } from '../store/types';
import { classifySnapZone, nextSnap } from '../dnd/snap-zones';
import type { SnapDirection } from '../dnd/snap-zones';
import type { Task, ShortcutConfig, TaskArtifactChanges, TaskIssueLinkChanges, TaskRunMode, SessionDisplayState } from '../../../shared/types';
import { hasArtifactChanges } from '../../../shared/artifacts/task-artifacts';
import { hasIssueLinkChanges } from '../../components/issue-links/issue-link-draft';
import { focusIsInTypingSurface } from '../../utils/terminal-arrival-focus';
import { boardIdOfLane, moveTargetsOf } from '../../utils/move-targets';
import { columnsOnSameBoard } from '../../../shared/board/columns-on-board';

/** Ends a slide of the Artifacts view whose `animationend` never fired: well past its 180ms. */
const ARTIFACTS_MOTION_FALLBACK_MS = 400;

/** The task agent's own terminal in the body, never the shell's or a drawer's. */
const AGENT_TERMINAL_INPUT_SELECTOR = '[data-testid="task-detail-terminal-dim"] .xterm-helper-textarea';

/** No unsaved artifact edits. One object, so resetting to it never reads as a change. */
const NO_ARTIFACT_CHANGES: TaskArtifactChanges = {};
const NO_ISSUE_LINK_CHANGES: TaskIssueLinkChanges = {};

interface TaskDetailWindowProps {
  task: Task;
  windowId: string;
  /** This window is the focused one (keybindings/Escape only fire here). */
  isFocused: boolean;
  /** Window is maximized (drives the header maximize icon). */
  isMaximized: boolean;
  /** Open directly in edit mode (context-menu Edit, To Do task with no session). */
  initialEdit?: boolean;
  /** Pointer-down on the title bar starts the window drag (owned by WindowFrame). */
  titleBarPointerDown: (event: React.PointerEvent) => void;
  /** Animated, guard-aware window close (overlay-phase exit -> closeWindow). */
  requestClose: () => void;
  /** The OWNING project's id while that project is backgrounded. The window stays
   *  mounted only to keep its Browser pane's `<webview>` guest alive, so it renders
   *  from a frozen task row and drops its terminal.
   *
   *  It is the id, not a boolean, because the host context supplies the OPEN
   *  board's project to every window in the layer. A retained window's pane must
   *  keep resolving against its own project or its task URL lookup misses, the
   *  pane falls back to the empty state, and the unmount destroys the guest. */
  retainedProjectId?: string;
  /** The user CLOSED this window but it stays mounted, hidden, so its Browser
   *  pane's guest survives for the task's live agent (see `ManagedWindow.parked`).
   *  Like a retained window it drops its terminal and releases its terminal
   *  claim; unlike one, it belongs to the OPEN project and resolves live. */
  parked?: boolean;
}

/**
 * Everything TaskDetailBody branches on to pick which face it shows: the
 * active terminal, the queued / preparing placeholders, or the resume prompt.
 * Named as one shape because it is snapshotted and restored as one - a field
 * added here without being frozen reintroduces the split-state bug the freeze
 * exists to prevent (see `sessionViewRef` below).
 */
interface BodySessionView {
  sessionId: string | null;
  displayKind: SessionDisplayState['kind'];
  isSuspended: boolean;
  toggling: boolean;
}

// Controls whose own click/double-click must win over a window drag or maximize
// toggle. Mirrors MaximizeOnDoubleClick's selector so buttons, pills (rendered as
// <button>), inputs, and the kebab never start a drag.
const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, [role="button"], [role="menuitem"], [contenteditable="true"], [data-no-drag]';

function isInteractiveTarget(event: React.PointerEvent | React.MouseEvent): boolean {
  const interactive = (event.target as HTMLElement).closest(INTERACTIVE_SELECTOR);
  return !!interactive && (event.currentTarget as HTMLElement).contains(interactive);
}

// `taskDetail.moveColumnLeft/Right`'s `when` guard: a text field must keep the
// key (on macOS Option+Shift+Arrow is word selection in the Browser URL bar,
// the Changes search box, the note input, ...), so this is checked BEFORE the
// match rather than inside the handler - `useKeybinding` skips
// preventDefault/stopPropagation whenever `when` returns false, letting the
// keystroke reach the field. xterm's helper textarea is a real <textarea> but
// is deliberately exempt: it is the one text field this hotkey is FOR.
// Not `utils/text-target.ts`'s `isTextTarget`: that answers "may this field
// receive dictated text" and so excludes password, read-only, and non-prose
// inputs, all of which still select text on Option+Shift+Arrow and must keep it.
function isTextFieldTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.classList.contains('xterm-helper-textarea')) return false;
  if (target.isContentEditable) return true;
  const tagName = target.tagName;
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

export function TaskDetailWindow({
  task,
  windowId,
  isFocused,
  isMaximized,
  initialEdit,
  titleBarPointerDown,
  requestClose,
  retainedProjectId,
  parked,
}: TaskDetailWindowProps) {
  const { t } = useLingui();
  // Hidden-but-mounted, for either reason. What the two share is everything
  // this window does about it: no terminal, no terminal claim, no registered
  // closer. What they do not share (which project the pane resolves against)
  // stays on `retainedProjectId` alone.
  const dormant = isWindowDormant({ parked, retainedProjectId });
  // Everything project-scoped comes from the HOST, so this window renders the
  // same whether the board mounted it for the open project or the Agent Monitor
  // mounted it for a task in another one.
  const {
    projectId: hostProjectId,
    projectPath,
    swimlanes,
    boards,
    shortcuts,
    updateTask,
    updateAttachmentCount,
    config: { browserEnabled },
    shortcutsSuppressed,
  } = useTaskDetailHost();
  const killSession = useSessionStore((s) => s.killSession);
  const suspendSession = useSessionStore((s) => s.suspendSession);
  const resumeSession = useSessionStore((s) => s.resumeSession);
  const pendingCommandLabel = useSessionStore((s) => s.pendingCommandLabel[task.id] ?? null);
  const skipDeleteConfirm = useConfigStore((s) => s.config.skipDeleteConfirm);
  const updateConfig = useConfigStore((s) => s.updateConfig);

  const layerStore = useLayerStore();
  // This window is the whole OS window (the task popped out), so its title bar, its maximize and its close are that window's.
  const ownsOsWindow = useWindowManager().layer.ownsOsWindow === true;
  const toggleMaximizeWindow = layerStore((s) => s.toggleMaximizeWindow);
  const dockWindow = layerStore((s) => s.dockWindow);
  const maximizeWindow = layerStore((s) => s.maximizeWindow);
  const restoreWindow = layerStore((s) => s.restoreWindow);
  const setGeometry = layerStore((s) => s.setGeometry);
  const snapWindow = layerStore((s) => s.snapWindow);
  const untileWindow = layerStore((s) => s.untileWindow);
  const isTiled = layerStore((s) => s.windows[windowId]?.state === 'tiled');

  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [prUrl, setPrUrl] = useState(task.pr_url ?? '');
  const [labels, setLabels] = useState<string[]>(task.labels ?? []);
  // The edit form's unsaved artifact edits: changes, not a copy of the list,
  // since an agent can add one while the form is open (`artifact-draft.ts`).
  const [artifactChanges, setArtifactChanges] = useState<TaskArtifactChanges>(NO_ARTIFACT_CHANGES);
  const [issueLinkChanges, setIssueLinkChanges] = useState<TaskIssueLinkChanges>(NO_ISSUE_LINK_CHANGES);
  const [priority, setPriority] = useState(task.priority ?? 0);
  const [agentOverride, setAgentOverride] = useState(task.agent_override ?? '');
  const [modelOverride, setModelOverride] = useState(task.model_override ?? '');
  const [effortOverride, setEffortOverride] = useState(task.effort_override ?? '');
  const [permissionOverride, setPermissionOverride] = useState(task.permission_mode ?? '');
  const [profileId, setProfileId] = useState<string | null>(task.profile_id ?? null);
  const [runMode, setRunMode] = useState<TaskRunMode>(task.run_mode);
  const currentSwimlane = swimlanes.find((swimlane) => swimlane.id === task.swimlane_id);
  const isInTodo = currentSwimlane?.role === 'todo';
  // For the lane-aware surface classifier (task-progress.ts). An unknown lane
  // (the host's list not loaded yet) reads as a custom column, which holds
  // sessions: the conservative answer.
  const laneRole = currentSwimlane?.role ?? null;
  const mountDisplayKind = useTaskDisplayKind(task.id);
  // A To Do task opens on its edit form however it is opened: the card asks
  // with `initialEdit`, and search, the Agent Monitor, a notification and a
  // restored window do not, so the window asks the card's own classifier as it
  // mounts, which still lets a live session through. Only in To Do: in another
  // column a restored window can mount before its session syncs and read as
  // sessionless, and those columns keep the face the opener asked for. Read
  // once: a later lane or session change never pulls the user out of, or
  // into, the form.
  const [openedOnForm] = useState(() => !!initialEdit || (isInTodo && opensOnEditForm(mountDisplayKind, laneRole, task.archived_at !== null)));
  const [isEditing, setIsEditing] = useState(openedOnForm);
  // An Edit asked for while this window is already mounted: a board card's menu
  // or the Monitor's row menu, on a task whose window is open, or was closed
  // with its Browser pane live and so is only parked. `initialEdit` is read
  // once, at mount, and those requests focus or un-park this window instead of
  // making one, so they arrive through the store. A subscription, not a
  // selector, because a request is an event: only one raised while this window
  // is mounted counts. The one that created this window is `initialEdit`, and
  // an older one for the same task was for a window that is gone.
  //
  // A retained window never takes one. Its project is in the background, where
  // no card menu reaches it, so a request that names its task came from the
  // Agent Monitor and is for the Monitor's own detail of that task. Taking it
  // here left this window on its edit form when its project came back.
  const retained = retainedProjectId !== undefined;
  // An open Artifacts view gives way to the form an Edit asks for, and comes
  // back once the form closes. A To Do task's window starts with the form in
  // front, because the view's open flag cannot say who set it: the card's chip,
  // a view left open in another column, or a first save an older build sent. So
  // only the user's own navigation shows its view: the chip, whose open says so
  // (`artifactsViewRequest`), or the Artifacts button.
  const [formOverArtifacts, setFormOverArtifacts] = useState(() => {
    const viewRequest = useSessionStore.getState().artifactsViewRequest;
    return isInTodo && viewRequest?.taskId !== task.id;
  });
  useEffect(() => {
    // Taken, so a later open of this task that does not ask for the view never reads it.
    useSessionStore.getState().takeArtifactsViewRequest(task.id);
  }, [task.id]);
  useEffect(() => useSessionStore.subscribe((state, previousState) => {
    if (retained) return;
    const request = state.taskEditRequest;
    if (request !== previousState.taskEditRequest && request?.taskId === task.id) {
      setIsEditing(true);
      // The form may be up already, under the Artifacts view: an Edit shows it.
      setFormOverArtifacts(true);
    }
    const viewRequest = state.artifactsViewRequest;
    if (viewRequest !== previousState.artifactsViewRequest && viewRequest?.taskId === task.id) {
      // The chip, on a task whose window is open or parked: the view comes in front.
      setFormOverArtifacts(false);
      state.takeArtifactsViewRequest(task.id);
    }
  }), [task.id, retained]);
  const wasEditingRef = useRef(isEditing);
  useLayoutEffect(() => {
    if (isEditing && !wasEditingRef.current) setFormOverArtifacts(true);
    wasEditingRef.current = isEditing;
  }, [isEditing]);
  const [descriptionPeekOpen, setDescriptionPeekOpen] = useState(false);
  // The workflow panel (#732 board 9), for a task in a workflow. It sits beside
  // the whole body, so it is there in the edit form too (a To Do task opens in
  // edit), and opening it never moves the split row's children.
  const [workflowPanelOpen, setWorkflowPanelOpen] = useState(false);
  const canShowWorkflow = !!task.workflow_id;
  // What the unsaved-edits prompt is asking about, and so what its Save and Discard go on to do.
  const [confirmDiscard, setConfirmDiscard] = useState<'close' | 'pop-out' | null>(null);
  const changesOpen = useSessionStore((s) => s.changesOpenTasks.has(task.id));
  const toggleChangesOpen = useSessionStore((s) => s.toggleChangesOpen);
  const browserOpen = useSessionStore((s) => s.browserOpenTasks.has(task.id));
  const toggleBrowserOpen = useSessionStore((s) => s.toggleBrowserOpen);
  const artifactsOpen = useSessionStore((state) => state.artifactsOpenTasks.has(task.id));
  const toggleArtifactsOpen = useSessionStore((state) => state.toggleArtifactsOpen);
  // A browser exists for this task (showing, hidden, parked, or offscreen), and
  // whether an agent is driving it (the run, not one call): the pill's badge and the
  // kebab's "Close browser" read these. Close is the user's discard, distinct
  // from the pill's hide; see components/browser/close-browser.ts.
  const browserAlive = useSessionStore(
    (s) => s.browserGuestTasks.has(task.id) || s.browserOffscreenTasks.has(task.id),
  );
  // That browser's page stopped: the pill's badge turns red (task #1226).
  const browserCrash = useSessionStore((state) => state.browserCrashedTasks.get(task.id));
  // The edit form used to replace the body outright, which unmounted a live
  // Browser pane and destroyed its guest: the page's `sessionStorage` and
  // in-memory state went, and an agent driving it lost its place, once on
  // entering the form and again on leaving it. That is the loss parking a
  // closed window exists to prevent (retained-pane-never-remounts.md). So
  // while a guest is registered for this task, the body stays mounted under
  // the form instead: hidden the retained way, its terminal down as it always
  // was while editing. With no guest there is nothing to keep, and the body
  // unmounts as before.
  const paneGuestLive = useSessionStore((state) => state.browserGuestTasks.has(task.id));
  const bodyConcealed = isEditing && paneGuestLive;
  const browserSessionId = useSessionStore((s) => s._sessionByTaskId.get(task.id)?.id ?? null);
  const offscreenDriving = useSessionStore((state) => state.browserOffscreenDrivenTasks.has(task.id));
  const browserDriving = useAgentDriveVeil(browserSessionId, offscreenDriving).visible;
  // The TASK's project, not the open board's, for the same reason
  // `TaskDetailBody` derives `paneProjectId` that way: a retained window's
  // project is backgrounded while the host context reports whatever board is
  // now open, and closing this task's browser must not be resolved against a
  // different project. Forwarded explicitly per
  // `.claude/rules/project-scoped-ipc.md`.
  const browserProjectId = retainedProjectId ?? hostProjectId;
  // The task's own project, for every artifacts call, for the reason above.
  const artifactsProjectId = browserProjectId ?? null;
  // The Artifacts view covers the body, or the edit form: a To Do task opens on
  // its form, and its artifacts are a click away there too.
  // With no project the view cannot render, so the body is not made inert under nothing.
  // The form, or a To Do task's body once it leaves the form, stays in front of a
  // view whose flag is set until the user's own navigation shows the view. So the
  // view shows when its flag is set and nothing covers it: no form in front, and
  // outside To Do no edit either.
  const formCoversArtifacts = formOverArtifacts && (isEditing || isInTodo);
  const artifactsShown = artifactsOpen && !formCoversArtifacts && artifactsProjectId !== null;
  // The person's slide of the view, in or away (#1489 F1). Null for every other open and close.
  const [artifactsMotion, setArtifactsMotion] = useState<ArtifactsViewMotion | null>(null);
  // The terminal stays mounted under the view, so it is ready the moment the view slides away:
  // a remount waits on main's 150-400ms scrollback replay, and a terminal mount measured
  // 238-267ms (terminal-arrival-focus.md), both longer than the 180ms slide. It comes down only
  // when the view's own drawer can hold the same session, since one session has one xterm. With
  // the view away it asks nothing, so a window without it scans no sessions on a store write.
  const drawerMayHoldTaskSession = useDrawerMayHoldTaskSession(artifactsShown ? artifactsProjectId : null, task.id);
  const terminalDownUnderView = artifactsShown && drawerMayHoldTaskSession;
  const focusTerminalAfterViewRef = useRef(false);
  const bodySlotRef = useRef<HTMLDivElement>(null);
  const handleCloseBrowser = useCallback(() => {
    void closeBrowserForTask(task.id, browserProjectId);
  }, [task.id, browserProjectId]);
  // The shell pane (#1302). It counts as open only while its shell is live, so
  // the pill goes inactive the moment `exit` ends it, and the next press starts
  // a fresh one.
  const shellOwner = useMemo(() => ({ kind: 'task' as const, taskId: task.id }), [task.id]);
  const shellOpen = useSessionStore((state) => selectShellPaneOpen(state, browserProjectId, shellOwner));
  const setShellOpen = useSessionStore((state) => state.setShellOpen);
  const showShell = useSessionStore((state) => state.showShell);

  const isArchived = task.archived_at !== null;
  const attachments = useAttachments(task.id, updateAttachmentCount);
  const branchConfig = useBranchConfig(task, title, isInTodo, isEditing);

  const sessionState = useTaskSessionState({
    task,
    isEditing,
    isArchived,
    isInTodo: isInTodo ?? false,
    currentSwimlaneRole: currentSwimlane?.role,
    dormant,
  });

  // A close request only STARTS the frame's exit; the window stays mounted for
  // the fade. Session state can move underneath it in that window - pausing
  // sets pendingAction and flips the session to 'suspended' in the very same
  // tick - and TaskDetailBody would then swap the terminal for the big Resume
  // prompt, so what the user watches fade out is a button that only appeared
  // because they clicked. Freeze everything that picks the body's branch at the
  // instant close is requested, so a window on its way out keeps the face it had.
  //
  // `displayKind` is the field that actually does the work here, not the two
  // flags the Resume prompt reads. TaskDetailBody picks its branch in order, and
  // the active-terminal branch is gated FIRST, on
  // `sessionId && taskDetailSurfaceFor(displayKind, laneRole) === 'terminal'`.
  // `displayKind` is derived from `session.status` (task-progress.ts, which also
  // lets an in-flight spawn label outrank a suspended session), so the
  // optimistic write flips it
  // to 'suspended' on the same render that starts the fade. Freezing only
  // `isSuspended` / `toggling` therefore fails BOTH gates at once - the terminal
  // branch because displayKind is live-suspended, the resume branch because the
  // frozen flags are pre-gesture false - and the body falls through to its
  // description / empty-state branch, blanking the panel for the whole fade.
  // That is the same flash with different content, so the snapshot has to cover
  // the branch selector itself.
  //
  // `sessionId` is frozen alongside it because the two are read by that same
  // gate, and a HALF-frozen gate is precisely the bug above. Measured honestly:
  // reverting `sessionId` alone to live still passes, because a suspended
  // session keeps its row and its id (only `status` moves), so it is defensive
  // rather than load-bearing for this flow. Snapshot the gate as one value
  // anyway - splitting it is what cost a render pass here already.
  //
  // Only the RENDER is frozen. Terminal ownership is claimed and released by
  // `useTaskSessionState` off the live `session?.id`, not off these props, so a
  // frozen `sessionId` cannot hold or leak the one-xterm-per-PTY claim.
  //
  // The snapshot comes from a ref rather than the live values for two reasons:
  // this callback is handed to `useTaskActions` below as its `onClose`, so
  // reading `actions.toggling` here would be circular; and the ref still holds
  // the PRE-gesture values at this point, because a click handler runs to
  // completion before React commits and re-runs the effect that refreshes it.
  // It captures the real state rather than a hardcoded default so that closing
  // an already suspended window keeps its Resume prompt instead of flashing a
  // terminal.
  const sessionViewRef = useRef<BodySessionView>({
    sessionId: null,
    displayKind: 'none',
    isSuspended: false,
    toggling: false,
  });
  const [closingView, setClosingView] = useState<BodySessionView | null>(null);
  const requestCloseFrozen = useCallback(() => {
    setClosingView(sessionViewRef.current);
    requestClose();
  }, [requestClose]);
  // A window that was PARKED rather than removed keeps its frozen view through
  // the park (nothing unmounts). Release the freeze on the way back so the
  // un-parked body renders live state, not the face it wore when closed. A
  // render-time adjustment on the dormant transition (React's "adjusting state
  // when a prop changes" pattern), so the body never paints the frozen face
  // for a frame after un-parking.
  const [wasDormant, setWasDormant] = useState(dormant);
  if (dormant !== wasDormant) {
    setWasDormant(dormant);
    if (!dormant) setClosingView(null);
  }

  const actions = useTaskActions({
    task,
    onClose: requestCloseFrozen,
    ownsOsWindow,
    // A window that opened on its form closes on Cancel, however it was opened.
    initialEdit: openedOnForm,
    title,
    description,
    prUrl,
    labels,
    artifactChanges,
    setArtifactChanges,
    issueLinkChanges,
    setIssueLinkChanges,
    priority,
    agentOverride,
    modelOverride,
    effortOverride,
    permissionOverride,
    profileId,
    runMode,
    setTitle,
    setDescription,
    setPrUrl,
    setLabels,
    setPriority,
    setAgentOverride,
    setModelOverride,
    setEffortOverride,
    setPermissionOverride,
    setProfileId,
    setRunMode,
    setIsEditing,
    branchConfig,
    session: sessionState.session,
    isSessionActive: sessionState.isSessionActive,
    hasSessionContext: sessionState.hasSessionContext,
    isSuspended: sessionState.isSuspended,
    canToggle: sessionState.canToggle,
    displayState: sessionState.displayState,
    isArchived,
    isInTodo: isInTodo ?? false,
    swimlanes,
    killSession,
    suspendSession,
    resumeSession,
    skipDeleteConfirm,
    updateConfig,
  });
  // A window closed from its edit form while its pane's guest was live is
  // parked, not removed, so this component and its `isEditing` outlive the
  // close. Leave the form as the park lands, or the next plain open would
  // un-park the window still editing. Keyed on the transition INTO parked, so
  // an Edit asked for while it is parked (the subscription above) is not
  // undone, and so it happens after the exit fade and the closing window keeps
  // the face it had. Unsaved edits were already saved or discarded by the close
  // prompt, and Cancel's revert drops whatever a Discard left in the fields.
  const [wasParked, setWasParked] = useState(parked === true);
  if ((parked === true) !== wasParked) {
    setWasParked(parked === true);
    if (parked === true && isEditing) {
      if (sessionState.session) actions.handleCancel();
      else setIsEditing(false);
    }
  }
  // `pendingSaveRef` is pulled out by name so the compiler rules can see it is a
  // ref (the `Ref` suffix) rather than a field of the hook's return value, which
  // they would treat as immutable when the worktree confirm below writes to it.
  // `handleSave` comes out beside it for the unsaved-edits prompt's memoized Save.
  const { pendingSaveRef, handleSave } = actions;

  // Track the body's branch selector until a close is requested, then hold it.
  // An effect (not a render-time write) is what makes the snapshot pre-gesture:
  // it lands on commit, so it cannot run in the middle of the click handler that
  // sets pendingAction, suspends, and closes.
  const liveSessionId = sessionState.session?.id ?? null;
  const liveDisplayKind = sessionState.displayState.kind;
  useEffect(() => {
    if (closingView) return;
    sessionViewRef.current = {
      sessionId: liveSessionId,
      displayKind: liveDisplayKind,
      isSuspended: sessionState.isSuspended,
      toggling: actions.toggling,
    };
  }, [closingView, liveSessionId, liveDisplayKind, sessionState.isSuspended, actions.toggling]);

  const bodySessionView: BodySessionView = closingView ?? {
    sessionId: liveSessionId,
    displayKind: liveDisplayKind,
    isSuspended: sessionState.isSuspended,
    toggling: actions.toggling,
  };

  const hasSessionContext = sessionState.hasSessionContext || actions.toggling;
  // Who paused it, for the line under the body's Resume button.
  const pausedDisplayState = sessionState.displayState.kind === 'suspended' ? sessionState.displayState : null;

  const hasDescriptionContent = taskHasDescriptionContent(task, attachments.savedAttachments.length);
  // Gate the peek affordance (kebab item + hotkey) on exactly the states whose
  // body branch renders the description panel, so the toggle is never dead AND
  // the panel can never get stuck open after the affordance disappears:
  //   - Exclude 'none' (no session context; the body shows the in-body
  //     descriptionBar, which is not driven by descriptionPeekOpen). Read
  //     displayState.kind directly rather than the toggling-boosted
  //     `hasSessionContext` above, since an in-flight pause / resume can leave
  //     `toggling` true while kind is 'none' (no session), a state whose body
  //     branch also ignores the flag.
  //   - Exclude 'queued' and 'suspended' (their body branches render a
  //     placeholder / resume prompt and also ignore the flag).
  //   - INCLUDE 'exited': the active-terminal body branch still renders once the
  //     agent finishes (the session record and its id persist), so the peek stays
  //     meaningful beside the finished terminal. This mirrors canShowBrowser,
  //     which likewise stays available on exit; excluding 'exited' here would
  //     strand an open peek with no in-dialog control to close it.
  // Unlike canShowBrowser we do NOT require a live session?.id, because the
  // pre-session 'preparing' branch renders the peek too (the description is
  // meaningful before the PTY exists), and preparing has no session yet.
  // The two surfaces that actually render the peek are the terminal branch and
  // the launch overlay, so ask the classifier for those rather than re-listing
  // the kinds that are not them.
  const descriptionSurface = taskDetailSurfaceFor(sessionState.displayState.kind, laneRole);
  const canShowDescription = !isArchived
    && hasDescriptionContent
    && (descriptionSurface === 'terminal' || descriptionSurface === 'launch-overlay');

  // Unsaved-changes detection for edit mode: any editable field differing from
  // the persisted task counts as dirty (mirrors handleCancel's reverts).
  const isEditDirty = useMemo(() => (
    title !== task.title
    || description !== task.description
    || prUrl !== (task.pr_url ?? '')
    || priority !== (task.priority ?? 0)
    || agentOverride !== (task.agent_override ?? '')
    || modelOverride !== (task.model_override ?? '')
    || effortOverride !== (task.effort_override ?? '')
    || permissionOverride !== (task.permission_mode ?? '')
    || profileId !== (task.profile_id ?? null)
    || runMode !== task.run_mode
    || JSON.stringify(labels) !== JSON.stringify(task.labels ?? [])
    || hasArtifactChanges(artifactChanges)
    || hasIssueLinkChanges(issueLinkChanges)
    || branchConfig.baseBranch !== (task.base_branch || '')
    || branchConfig.customBranchName !== (task.branch_name || '')
    || branchConfig.useWorktree !== (task.use_worktree != null ? Boolean(task.use_worktree) : null)
  ), [title, description, prUrl, priority, agentOverride, modelOverride, effortOverride, permissionOverride, profileId, runMode, labels, artifactChanges, issueLinkChanges, branchConfig.baseBranch, branchConfig.customBranchName, branchConfig.useWorktree, task]);

  // The single guarded close used by every close affordance. Guards close
  // gestures (header X, Escape, panel.close) while editing with unsaved
  // changes by asking before discarding; otherwise proceeds through the
  // frame's animated exit.
  const closeWithGuard = useCallback(() => {
    if (confirmDiscard) return;
    if (isEditing && isEditDirty) {
      setConfirmDiscard('close');
      return;
    }
    requestCloseFrozen();
  }, [confirmDiscard, isEditing, isEditDirty, requestCloseFrozen]);
  // Open in new window. The new window claims the task and main closes this one without asking,
  // so unsaved edits are asked about first, as for a close.
  const popOutTask = (savedTitle = task.title) => {
    if (artifactsProjectId !== null) void openTaskPopOut({ ...task, title: savedTitle }, artifactsProjectId, artifactsShown);
  };
  const popOutWithGuard = () => {
    if (confirmDiscard) return;
    if (isEditing && isEditDirty) setConfirmDiscard('pop-out');
    else popOutTask();
  };
  // Named rather than inline in the confirm's JSX: an inline arrow that calls
  // the same setter `closeWithGuard` calls makes the compiler rules read the
  // setter as a reactive dependency of `closeWithGuard` and reject its memo.
  const cancelDiscard = useCallback(() => setConfirmDiscard(null), []);
  const confirmDiscardAndLeave = () => {
    setConfirmDiscard(null);
    if (confirmDiscard === 'pop-out') popOutTask();
    else requestCloseFrozen();
  };
  // The unsaved-edits prompt's Save. The user asked to close, so it closes even
  // when a running session would keep the window open after a plain Save. A
  // failed save leaves the form open with the edits intact, and opens no window.
  // While an earlier save is in flight the prompt stays up, because executeSave
  // would drop this one and the close with it. Once that save lands, Save works again.
  const saveAndLeave = () => {
    if (actions.saving) return;
    setConfirmDiscard(null);
    void handleSave(confirmDiscard === 'pop-out' ? { afterSave: () => popOutTask(title) } : { closeAfterSave: true });
  };
  // The Save button is disabled on a branch-name error or a description over the
  // limit, so neither Ctrl+S nor the prompt may save then.
  const descriptionOverage = taskDescriptionOverage(description, task.description);
  const canSaveEdits = !branchConfig.branchNameError && descriptionOverage === 0;

  // The user's own layout changes resize this window's terminal: each lands at
  // once, and the terminal holds its last frame at the new size until the
  // agent has repainted (`terminal-layout-transition.ts`).
  const changeLayout = useCallback((change: () => void) => {
    runTerminalLayoutChange(terminalLayoutScopeOf(document.querySelector(`[data-testid="window-frame-${windowId}"]`)), change);
  }, [windowId]);

  const handleToggleMaximized = useCallback(
    () => {
      if (ownsOsWindow) window.electronAPI.window.maximize();
      else changeLayout(() => toggleMaximizeWindow(windowId));
    },
    [changeLayout, ownsOsWindow, toggleMaximizeWindow, windowId],
  );
  const handleUndock = useCallback(() => untileWindow(windowId), [untileWindow, windowId]);
  // Pop the window back to floating from whatever docked state it is in
  // (maximized / snapped / tiled) - the "down" restore step.
  const popToFloat = useCallback(() => {
    const target = layerStore.getState().windows[windowId];
    if (!target) return;
    if (target.state === 'maximized') restoreWindow(windowId);
    else if (target.state === 'snapped') setGeometry(windowId, target.restoreGeometry ?? target.geometry);
    else if (target.state === 'tiled') untileWindow(windowId);
  }, [windowId, restoreWindow, setGeometry, untileWindow, layerStore]);

  // Win11-style stateful snap: the result depends on the window's current zone,
  // read from its RENDERED rect (a tiled pane's stored geometry is its pre-tile
  // float, not where it renders). Halves dock (pair); corners are lone snaps; a
  // tiled pane cannot slide within its pair horizontally. See snap-zones.ts.
  const handleSnapDirection = useCallback((direction: SnapDirection) => {
    const target = layerStore.getState().windows[windowId];
    if (!target) return;
    const frameElement = document.querySelector(`[data-testid="window-frame-${windowId}"]`);
    const overlayElement = document.querySelector('[data-testid="window-overlay"]');
    if (!(frameElement instanceof HTMLElement) || !(overlayElement instanceof HTMLElement)) return;
    const frameRect = frameElement.getBoundingClientRect();
    const overlayRect = overlayElement.getBoundingClientRect();
    if (overlayRect.width === 0 || overlayRect.height === 0) return;
    const zone = classifySnapZone({
      x: (frameRect.left - overlayRect.left) / overlayRect.width,
      y: (frameRect.top - overlayRect.top) / overlayRect.height,
      w: frameRect.width / overlayRect.width,
      h: frameRect.height / overlayRect.height,
    });
    // A tiled (paired) pane cannot slide within its pair horizontally.
    if (target.state === 'tiled' && (direction === 'left' || direction === 'right')) return;
    const action = nextSnap(zone, direction);
    // Both writes of an untile-then-dock run inside the one change.
    changeLayout(() => {
      if (action.kind === 'maximize') maximizeWindow(windowId);
      else if (action.kind === 'restore') popToFloat();
      else if (action.kind === 'dock') {
        if (target.state === 'tiled') untileWindow(windowId);
        dockWindow(windowId, action.edge);
      } else if (action.kind === 'snap') {
        if (target.state === 'tiled') untileWindow(windowId);
        snapWindow(windowId, action.geometry);
      }
    });
  }, [windowId, changeLayout, maximizeWindow, dockWindow, snapWindow, untileWindow, popToFloat, layerStore]);

  // The three right-panel views (Browser / Changes / Description peek) are
  // mutually exclusive and share the terminal split: opening one closes the
  // other two. The close is computed before the open (never inside a setState
  // updater, which React can double-invoke in StrictMode). The commit graph is
  // NOT a fourth view here - it lives inside the Changes panel's commit-history
  // browser region, above the file-tree + diff detail pane.
  const handleToggleDescription = useCallback(() => changeLayout(() => {
    const opening = !descriptionPeekOpen;
    if (opening) {
      if (browserOpen) toggleBrowserOpen(task.id);
      if (changesOpen) toggleChangesOpen(task.id);
      if (shellOpen) setShellOpen(task.id, false);
      if (artifactsOpen) toggleArtifactsOpen(task.id);
      setWorkflowPanelOpen(false);
    }
    setDescriptionPeekOpen(opening);
  }), [changeLayout, descriptionPeekOpen, browserOpen, changesOpen, shellOpen, artifactsOpen, toggleBrowserOpen, toggleChangesOpen, setShellOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  const handleToggleBrowser = useCallback(() => changeLayout(() => {
    if (!browserOpen) {
      if (changesOpen) toggleChangesOpen(task.id);
      if (descriptionPeekOpen) setDescriptionPeekOpen(false);
      if (shellOpen) setShellOpen(task.id, false);
      if (artifactsOpen) toggleArtifactsOpen(task.id);
      setWorkflowPanelOpen(false);
    }
    toggleBrowserOpen(task.id);
  }), [changeLayout, browserOpen, changesOpen, descriptionPeekOpen, shellOpen, artifactsOpen, toggleBrowserOpen, toggleChangesOpen, setShellOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  const handleToggleChanges = useCallback(() => changeLayout(() => {
    if (!changesOpen) {
      if (browserOpen) toggleBrowserOpen(task.id);
      if (descriptionPeekOpen) setDescriptionPeekOpen(false);
      if (shellOpen) setShellOpen(task.id, false);
      if (artifactsOpen) toggleArtifactsOpen(task.id);
      setWorkflowPanelOpen(false);
    }
    toggleChangesOpen(task.id);
  }), [changeLayout, browserOpen, changesOpen, descriptionPeekOpen, shellOpen, artifactsOpen, toggleBrowserOpen, toggleChangesOpen, setShellOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  // The shell is the fifth right-hand view. Showing it puts the others away;
  // hiding it leaves the shell running, and a press after `exit` starts a new one.
  const handleToggleShell = useCallback(() => changeLayout(() => {
    if (shellOpen) {
      setShellOpen(task.id, false);
      return;
    }
    if (browserProjectId == null) return;
    if (browserOpen) toggleBrowserOpen(task.id);
    if (changesOpen) toggleChangesOpen(task.id);
    if (descriptionPeekOpen) setDescriptionPeekOpen(false);
    if (artifactsOpen) toggleArtifactsOpen(task.id);
    setWorkflowPanelOpen(false);
    void showShell(browserProjectId, shellOwner);
  }), [changeLayout, shellOpen, browserProjectId, browserOpen, changesOpen, descriptionPeekOpen, artifactsOpen, setShellOpen, showShell, shellOwner, toggleBrowserOpen, toggleChangesOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  // The Artifacts view (#1370) covers the window body rather than sharing the
  // split, so opening it puts every other view away. A showing Browser pane is
  // HELD through the toggle, never discarded, so its page and any drive survive.
  // A person's toggle slides the view (#1489 F1): away over 180ms to show the
  // agent, and up again on the way in. Only this handler sets the motion, so a
  // restore, a project switch and an agent's first save show the view flat.
  const handleToggleArtifacts = useCallback(() => {
    // A press while the view slides away keeps it: the view snaps back in place, rather than
    // sliding back up from where the slide had reached.
    if (artifactsMotion === 'exit') {
      setArtifactsMotion(null);
      return;
    }
    if (artifactsShown && artifactsOpen) {
      setArtifactsMotion('exit');
      return;
    }
    changeLayout(() => {
      // Open, but under the form: the button shows it.
      if (formCoversArtifacts) {
        setFormOverArtifacts(false);
        if (artifactsOpen) {
          setArtifactsMotion('enter');
          return;
        }
      }
      if (!artifactsOpen) {
        if (browserOpen) toggleBrowserOpen(task.id);
        if (changesOpen) toggleChangesOpen(task.id);
        if (descriptionPeekOpen) setDescriptionPeekOpen(false);
        if (shellOpen) setShellOpen(task.id, false);
        setWorkflowPanelOpen(false);
        setArtifactsMotion('enter');
      }
      toggleArtifactsOpen(task.id);
    });
  }, [artifactsMotion, artifactsShown, formCoversArtifacts, changeLayout, artifactsOpen, browserOpen, changesOpen, descriptionPeekOpen, shellOpen, toggleBrowserOpen, toggleChangesOpen, setShellOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  // A slide ends on the view's `animationend`, or on this timer when Chromium drops it. An exit
  // closes the view only then, so the terminal under it is uncovered as the view leaves.
  const finishArtifactsMotion = useCallback(() => {
    if (artifactsMotion === 'exit' && artifactsOpen) {
      // The terminal stayed mounted under the view, so it takes the keyboard back at once. Only
      // while the view still shows and this window is focused: then the close below is the edge
      // the focus waits on, and a view a form already covered never leaves the ask behind.
      focusTerminalAfterViewRef.current = artifactsShown && isFocused && !drawerMayHoldTaskSession;
      changeLayout(() => toggleArtifactsOpen(task.id));
    }
    setArtifactsMotion(null);
  }, [artifactsMotion, artifactsOpen, artifactsShown, isFocused, drawerMayHoldTaskSession, changeLayout, toggleArtifactsOpen, task.id]);
  useEffect(() => {
    if (artifactsMotion === null) return;
    const timer = window.setTimeout(finishArtifactsMotion, ARTIFACTS_MOTION_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [artifactsMotion, finishArtifactsMotion]);
  // The person put the view away, so the terminal it covered takes the keys: a user gesture, not an arrival.
  useEffect(() => {
    if (artifactsShown || !focusTerminalAfterViewRef.current) return;
    focusTerminalAfterViewRef.current = false;
    // The view is gone, so a text field or a terminal with focus now is one the person moved to
    // during the slide, as is an overlay they opened. Either keeps the keys.
    if (focusIsInTypingSurface() || isAnyOverlayOpen()) return;
    // arrival-focus-ok: the person's own close of the view, which covered this mounted terminal
    bodySlotRef.current?.querySelector<HTMLTextAreaElement>(AGENT_TERMINAL_INPUT_SELECTOR)?.focus({ preventScroll: true });
  }, [artifactsShown]);

  // It also opens by itself, on an agent's first save outside To Do, so the views this window alone holds go here.
  const [artifactsWereOpen, setArtifactsWereOpen] = useState(artifactsOpen);
  if (artifactsOpen !== artifactsWereOpen) {
    setArtifactsWereOpen(artifactsOpen);
    if (artifactsOpen) {
      setDescriptionPeekOpen(false);
      setWorkflowPanelOpen(false);
    }
  }

  // The workflow panel is the fourth right-hand view, and as exclusive as the
  // rest: opening it puts the others away, the shell included.
  const handleToggleWorkflow = useCallback(() => changeLayout(() => {
    const opening = !workflowPanelOpen;
    if (opening) {
      if (browserOpen) toggleBrowserOpen(task.id);
      if (changesOpen) toggleChangesOpen(task.id);
      if (descriptionPeekOpen) setDescriptionPeekOpen(false);
      if (shellOpen) setShellOpen(task.id, false);
      if (artifactsOpen) toggleArtifactsOpen(task.id);
    }
    setWorkflowPanelOpen(opening);
  }), [changeLayout, workflowPanelOpen, browserOpen, changesOpen, descriptionPeekOpen, shellOpen, artifactsOpen, toggleBrowserOpen, toggleChangesOpen, setShellOpen, toggleArtifactsOpen, setWorkflowPanelOpen, task.id]);

  // Opening or closing the panel moves the terminal's right edge: refit before
  // paint, as the body does for its own panels.
  useLayoutEffect(() => {
    scheduleWindowTerminalResize();
  }, [workflowPanelOpen]);

  // The Browser pane binds to a session id, so it must not be offered while one
  // is being REPLACED: during a restore the outgoing session's id is still on
  // the row (that is why the id check below passes), and opening a pane against
  // it would re-register the guest the moment the new session lands.
  //
  // Gated on the SAME classifier answer as the body's terminal branch, which is
  // the only place BrowserPane actually mounts. A mixed predicate here (one
  // classifier check AND a leftover `!== 'queued' && !== 'suspended'` chain) let
  // the two disagree: the toggle offered a pane the body would never render.
  // One table, one answer, so a future kind cannot split them again.
  const canShowBrowser = browserEnabled
    && !!sessionState.session?.id
    && taskDetailSurfaceFor(sessionState.displayState.kind, laneRole) === 'terminal';

  // A Done task's shell is ended with its worktree, and an archived one has no
  // folder to work in, so neither offers one.
  const canShowShell = !isArchived && !sessionState.isInDone && browserProjectId != null;

  // The Kangentic browser this window's terminal opens a link in, on the click
  // the "Click opens links in" setting gives it (`utils/link-open.ts`): shown the way the Browser pill
  // shows it, with the other right-side views put away, then loaded. Null while
  // the pane cannot show. A pane in a window of its own is that window, whose
  // renderer keeps its own store: main relays the link to it and raises it
  // (`utils/pop-out-link-browser.ts`), and nothing here changes.
  const browserPoppedOut = usePopOutStore((state) =>
    browserProjectId != null && state.openInstanceKeys[popOutInstanceKey('browser', { projectId: browserProjectId, taskId: task.id })] === true);
  const linkBrowser = useMemo<TerminalLinkBrowser | null>(() => {
    if (!canShowBrowser) return null;
    // On screen whatever this window is doing, parked and retained included.
    if (browserPoppedOut && browserProjectId != null) return popOutLinkBrowser(browserProjectId, task.id);
    // A parked or retained window is out of sight: a link loaded into its pane
    // would open nowhere the user can see. With no browser offered, the link
    // opens the task first (`task-link-browser.ts`), which brings this window
    // back, and takes the link once it is showing.
    if (dormant) return null;
    return {
      open: (url) => {
        const session = useSessionStore.getState();
        // Closed (or held): the pill's own open, which puts the other views away.
        if (!session.browserOpenTasks.has(task.id)) handleToggleBrowser();
        // Optional call: a dev store pinned across a Fast Refresh from before this
        // action existed lacks it until a reload, and the click must not throw there.
        session.requestBrowserNavigate?.(task.id, url);
      },
    };
  }, [canShowBrowser, browserPoppedOut, browserProjectId, dormant, handleToggleBrowser, task.id]);
  // The task's other links (its PR pill, its artifacts) open in the same browser:
  // they ask for it by task id, since nothing hands it to them (task-link-browser.ts).
  useEffect(
    () => (linkBrowser ? registerTaskLinkBrowser(task.id, linkBrowser) : undefined),
    [linkBrowser, task.id],
  );
  const { copied: displayIdCopied, copy: copyDisplayId } = useCopyDisplayId(task.display_id);

  const moveTargets = useMemo(() => moveTargetsOf({
    // A finished task is restored on the board it finished on.
    lanes: isArchived ? columnsOnSameBoard(swimlanes, task.swimlane_id) : swimlanes,
    boards,
    boardId: boardIdOfLane(swimlanes, task.swimlane_id),
    accepts: (lane) => lane.id !== task.swimlane_id && !lane.is_ghost && !(isArchived && lane.role === 'done'),
  }), [swimlanes, boards, task.swimlane_id, isArchived]);

  const headerShortcuts = useMemo(() => runnableShortcuts(shortcuts), [shortcuts]);

  const executeShortcut = useCallback((action: ShortcutConfig) => {
    const cwd = task.worktree_path ?? projectPath ?? '';
    const resolved = resolveShortcutCommand(action.command, {
      cwd,
      branchName: task.branch_name ?? '',
      taskTitle: task.title,
      projectPath: projectPath ?? '',
    });
    window.electronAPI.shell.exec(resolved, cwd);
  }, [task, projectPath]);

  // This window's title bar, used to scope the middle-click close binding to a
  // pointer event that lands on this window (not another open window's header).
  const titleBarRef = useRef<HTMLDivElement>(null);

  // Auto-save and exit edit mode when a session appears. The form values are
  // mirrored into refs so the effect keys on `hasSessionContext` alone; the
  // mirrors are written on commit (a layout effect, ahead of the passive effect
  // below that reads them), never during render, which the compiler rules
  // forbid.
  const hadSessionContext = useRef(hasSessionContext);
  const editingRef = useRef(isEditing);
  const titleRef = useRef(title);
  const descriptionRef = useRef(description);
  const labelsRef = useRef(labels);
  const priorityRef = useRef(priority);
  const descriptionOverageRef = useRef(descriptionOverage);
  // The save Ctrl+S runs, read after its blur flush has committed (see the
  // taskDetail.save binding below), so it sees the form the blur just wrote.
  const latestHandleSaveRef = useRef(handleSave);
  useLayoutEffect(() => {
    editingRef.current = isEditing;
    titleRef.current = title;
    descriptionRef.current = description;
    labelsRef.current = labels;
    priorityRef.current = priority;
    descriptionOverageRef.current = descriptionOverage;
    latestHandleSaveRef.current = handleSave;
  });
  useEffect(() => {
    // A draft past the limit stays in the form, where its note says why: main
    // would refuse it, and this save has no one to report that to.
    if (!hadSessionContext.current && hasSessionContext && editingRef.current && descriptionOverageRef.current === 0) {
      updateTask({
        id: task.id,
        title: titleRef.current,
        description: descriptionRef.current,
        labels: labelsRef.current,
        priority: priorityRef.current,
      });
      setIsEditing(false);
    }
    hadSessionContext.current = hasSessionContext;
  }, [hasSessionContext, task.id, updateTask]);

  // Move the open task one column left/right, keeping the window (and its
  // terminal) open. Runs the SAME move `handleMoveTo` runs for the kebab's
  // "Move to" (keepOpen: true), so a target column's automation and the
  // existing move confirmations (the To Do "Reset task?" dialog, the Done
  // confirm) fire exactly as they do for a drag or the kebab - see the
  // registry comment on taskDetail.moveColumnLeft/Right in keybindings.ts for
  // the policy. A second press while a step is in flight is dropped, not
  // queued.
  const columnStepInFlightRef = useRef(false);
  const stepColumn = async (event: KeyboardEvent | PointerEvent, direction: ColumnStepDirection) => {
    // Checked in the HANDLER, not `when`: useKeybinding has already
    // preventDefault/stopPropagation'd the match by the time this runs, so a
    // held key's repeats are swallowed here rather than leaking through to
    // the focused xterm as Alt+Shift+Arrow escape sequences.
    if ('repeat' in event && event.repeat) return;
    if (columnStepInFlightRef.current) return;
    const target = adjacentSwimlane(swimlanes, task.swimlane_id, direction);
    if (!target) return; // at an edge: no wraparound, no feedback
    columnStepInFlightRef.current = true;
    try {
      await actions.handleMoveTo(target.id, { keepOpen: true });
    } finally {
      columnStepInFlightRef.current = false;
    }
  };

  // Task-detail hotkeys (capture phase so they intercept before the embedded
  // xterm consumes the Ctrl-letter control chars). Gated on `isFocused` so only
  // the focused window reacts when several are open, and on `!shortcutsSuppressed`
  // so none reacts while a surface over the window owns the keyboard: the edit
  // form's Advanced section can open the Board Manager (profile pencil) or
  // Settings (agent pencil) over it, and the Command Terminal panel can open over
  // any window. Each binds some of the same combos itself (the Board Manager and
  // the panel both maximize on Mod+Shift+M), and capture listeners on one target
  // all run, so one press used to act on both. WHICH surfaces those are is the
  // host's knowledge, so it answers the question. Gates the bubble-phase Escape
  // listener below too.
  const windowOwnsKeys = isFocused && !shortcutsSuppressed;
  useKeybinding('panel.maximize', handleToggleMaximized, { capture: true, enabled: windowOwnsKeys });
  useKeybinding('panel.close', closeWithGuard, { capture: true, enabled: windowOwnsKeys });
  // Close on a header click with the bound mouse button (default middle). Routed
  // through `closeWithGuard` so an unsaved edit still prompts to discard. The
  // `when` scopes the mouse path to THIS window's title bar; a keyboard rebind
  // (no `button`) fires for the focused window regardless of pointer position.
  useKeybinding('panel.closeViaHeaderClick', closeWithGuard, {
    capture: true,
    enabled: windowOwnsKeys,
    when: (event) =>
      !('button' in event) || (titleBarRef.current?.contains(event.target as Node) ?? false),
  });
  // Ctrl+S is the edit form's Save button (#655), with the same outcome: a To Do
  // task's window closes, a running task returns to its terminal. Inert outside
  // edit mode, so view mode's terminal keeps the key, and while one of this
  // window's own overlays is up. In-flight and branch-name-error saves are
  // refused in the handler rather than through `enabled`, so edit mode always
  // consumes the key. A key that fell through would open the web build's Save
  // Page dialog.
  //
  // This listener is capture phase on `window`, ahead of every dialog's on
  // `document`, so it also yields while any overlay is open (`when`, read live):
  // New Task opened with Mod+N over the form, or a confirm, takes the key.
  const saveShortcutEnabled = windowOwnsKeys
    && isEditing
    && !artifactsShown
    && !confirmDiscard
    && !actions.confirmDelete
    && !actions.confirmSendToBacklog
    && !actions.showEnableWorktreeConfirm
    && !attachments.previewAttachment;
  useKeybinding('taskDetail.save', (event) => {
    if ('repeat' in event && event.repeat) return;
    if (actions.saving || !canSaveEdits) return;
    // A click on Save blurs the focused field before it saves; a key press does
    // not, and LabelInput commits a typed label only on blur. Blur and flush so
    // that commit lands before the save reads the form.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) flushSync(() => focused.blur());
    void latestHandleSaveRef.current();
  }, { capture: true, enabled: saveShortcutEnabled, when: () => !isAnyOverlayOpen() });
  // The panel-toggle hotkeys stay inert while editing: edit mode swaps in the
  // edit form (not TaskDetailBody) and a kebab-less title bar, so firing one
  // would silently flip hidden state and, being capture-phase, swallow the
  // keystroke with no visible effect until edit is left. The Artifacts view is
  // the exception: it opens over the form.
  useKeybinding('taskDetail.toggleBrowser', handleToggleBrowser, { capture: true, enabled: windowOwnsKeys && canShowBrowser && !isEditing });
  useKeybinding('taskDetail.toggleArtifacts', handleToggleArtifacts, { capture: true, enabled: windowOwnsKeys });
  useKeybinding('taskDetail.toggleChanges', handleToggleChanges, { capture: true, enabled: windowOwnsKeys && sessionState.canShowChanges && !isEditing });
  useKeybinding('taskDetail.toggleShell', handleToggleShell, { capture: true, enabled: windowOwnsKeys && canShowShell && !isEditing });
  useKeybinding('taskDetail.toggleDescription', handleToggleDescription, { capture: true, enabled: windowOwnsKeys && canShowDescription && !isEditing });
  // Gated on `!isArchived`: `handleMoveTo`'s archived branch closes the window
  // whatever `keepOpen` asks, and an archived task is off the board anyway.
  // `when` refuses a text field OTHER than xterm's helper textarea, so the
  // field keeps the key (macOS Option+Shift+Arrow is word selection in the
  // Browser URL bar / Changes search / note input).
  const columnStepEnabled = windowOwnsKeys && !isEditing && !isArchived;
  const columnStepAllowed = (event: KeyboardEvent | PointerEvent) => !isTextFieldTarget(event.target);
  useKeybinding('taskDetail.moveColumnLeft', (event) => void stepColumn(event, 'left'), { capture: true, enabled: columnStepEnabled, when: columnStepAllowed });
  useKeybinding('taskDetail.moveColumnRight', (event) => void stepColumn(event, 'right'), { capture: true, enabled: columnStepEnabled, when: columnStepAllowed });
  const snapEnabled = windowOwnsKeys && !ownsOsWindow;
  useKeybinding('window.snapLeft', () => handleSnapDirection('left'), { capture: true, enabled: snapEnabled });
  useKeybinding('window.snapRight', () => handleSnapDirection('right'), { capture: true, enabled: snapEnabled });
  useKeybinding('window.snapUp', () => handleSnapDirection('up'), { capture: true, enabled: snapEnabled });
  useKeybinding('window.snapDown', () => handleSnapDirection('down'), { capture: true, enabled: snapEnabled });

  // Escape closes the focused window through the discard guard. Structural
  // dialog Escape (keybindings-registry exception, like BaseDialog): a
  // bubble-phase listener so the embedded terminal, when the pointer is over the
  // PTY, consumes Escape itself (reaching the agent's TUI) and this never sees
  // it; with the pointer elsewhere Escape bubbles here and closes.
  useEffect(() => {
    // An OS window has one Escape handler, its frame's (PopOutWindowFrame), which closes through this same guard.
    if (!isFocused || shortcutsSuppressed || ownsOsWindow) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // A dialog over this window takes the key alone.
      if (isAnyOverlayOpen()) return;
      // Esc never closes the Artifacts view (#1370 [27]). There it undoes one thing (a mark, the
      // lit tool, a live board), and one press too many must not close the window.
      if (artifactsShown) return;
      closeWithGuard();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isFocused, shortcutsSuppressed, ownsOsWindow, closeWithGuard, artifactsShown]);

  // Expose this window's guarded close to the central click-outside dismiss hook
  // (`useClickOutsideToClose`), so a board-background click routes through the
  // same unsaved-edits guard as Escape and the X. Keyed on `closeWithGuard` so a
  // re-memo re-registers the fresh closure; mirrors the Escape effect lifecycle.
  useEffect(() => {
    // A dormant window is hidden and inert; no dismiss path may reach its
    // guarded close, which would unmount it and destroy the guest it is kept
    // alive for.
    if (dormant) return;
    registerWindowCloser(windowId, closeWithGuard);
    return () => unregisterWindowCloser(windowId);
  }, [windowId, closeWithGuard, dormant]);

  // Restore keyboard focus to this window's terminal after a maximize/restore
  // toggle, so the next keystroke lands in the terminal instead of the maximize
  // button (the button takes DOM focus when clicked; the panel.maximize keybinding
  // and the header double-click also flip `isMaximized`). The task-detail surface
  // does not own the xterm's focus(), so focus the frame's textarea directly - the
  // same idiom WindowFrame and useWindowFocusReconcile use. Skips the initial mount
  // (acts only on an actual toggle) so it never pulls focus from the edit form or a
  // freshly opened window; a no-op when there is no terminal (edit mode / To Do).
  const wasMaximizedRef = useRef(isMaximized);
  useEffect(() => {
    if (wasMaximizedRef.current === isMaximized) return;
    wasMaximizedRef.current = isMaximized;
    const frame = document.querySelector(`[data-testid="window-frame-${windowId}"]`);
    const textarea = frame?.querySelector('.xterm-helper-textarea');
    // arrival-focus-ok: follows the user's own maximize/restore toggle, and the ref
    // above skips the initial mount, so this is never an arrival.
    if (textarea instanceof HTMLElement) textarea.focus();
  }, [isMaximized, windowId]);

  const onTitleBarPointerDown = useCallback((event: React.PointerEvent) => {
    // Only the primary button starts a window drag. Non-primary buttons (e.g. the
    // middle-click close, bound via `panel.closeViaHeaderClick`) are handled by
    // their keybinding's capture-phase listener, not here.
    if (ownsOsWindow || event.button !== 0 || isInteractiveTarget(event)) return;
    titleBarPointerDown(event);
  }, [ownsOsWindow, titleBarPointerDown]);

  const onTitleBarDoubleClick = useCallback((event: React.MouseEvent) => {
    if (ownsOsWindow || isInteractiveTarget(event)) return;
    handleToggleMaximized();
  }, [ownsOsWindow, handleToggleMaximized]);

  // Title bar (view header, or the edit-mode bar)

  // One button for both bars. A task in a window of its own has nothing left to pop out.
  const popOutButton = ownsOsWindow || artifactsProjectId === null ? null : (
    <PopOutButton
      kind="task-detail"
      params={{ taskId: task.id, projectId: artifactsProjectId, taskDisplayId: task.display_id, taskTitle: task.title }}
      subtle
      onOpen={popOutWithGuard}
    />
  );

  const viewTitleBar = (
    <TaskDetailHeader
      task={task}
      onClose={closeWithGuard}
      setIsEditing={setIsEditing}
      windowShowing={!dormant}
      canToggle={sessionState.canToggle}
      isSessionActive={sessionState.isSessionActive}
      isQueued={sessionState.isQueued}
      isThinking={sessionState.isThinking}
      isIdle={sessionState.isIdle}
      turnEnded={sessionState.turnEnded}
      isArchived={isArchived}
      isIsolated={currentSwimlane?.session_target === 'isolated'}
      toggling={actions.toggling}
      onToggle={actions.handleToggle}
      onCommandSelect={actions.handleCommandSelect}
      onArchive={actions.handleArchive}
      onSendToBacklog={actions.handleSendToBacklog}
      onDelete={() => skipDeleteConfirm ? actions.handleDelete(false) : actions.setConfirmDelete(true)}
      onMoveTo={actions.handleMoveTo}
      moveTargets={moveTargets}
      headerShortcuts={headerShortcuts}
      executeShortcut={executeShortcut}
      projectPath={projectPath}
      canShowChanges={sessionState.canShowChanges}
      changesOpen={changesOpen}
      onToggleChanges={handleToggleChanges}
      canShowShell={canShowShell}
      shellOpen={shellOpen}
      onToggleShell={handleToggleShell}
      canShowBrowser={canShowBrowser}
      browserOpen={browserOpen}
      onToggleBrowser={handleToggleBrowser}
      artifactsOpen={artifactsOpen && !formCoversArtifacts}
      onToggleArtifacts={handleToggleArtifacts}
      artifactsProjectId={artifactsProjectId}
      browserAlive={browserAlive}
      browserCrash={browserCrash}
      browserDriving={browserDriving}
      onCloseBrowser={handleCloseBrowser}
      canShowDescription={canShowDescription}
      descriptionPeekOpen={descriptionPeekOpen}
      onToggleDescription={handleToggleDescription}
      canShowWorkflow={canShowWorkflow}
      workflowPanelOpen={workflowPanelOpen}
      onToggleWorkflow={handleToggleWorkflow}
      isMaximized={isMaximized}
      onToggleMaximized={handleToggleMaximized}
      onUndock={isTiled ? handleUndock : undefined}
      popOutButton={popOutButton}
      ownsOsWindow={ownsOsWindow}
    />
  );

  const editTitleBar = (
    <div className="flex items-center gap-3 px-4 py-3 min-w-0">
      <Pencil size={14} className="text-fg-muted flex-shrink-0" />
      <h3 className="text-sm font-semibold text-fg flex items-center gap-2 min-w-0">
        <span className="flex-shrink-0"><Trans>Edit Task</Trans></span>
        <Tooltip label={t`Copy task ID`}>
          <button
            type="button"
            className="flex items-center gap-1 text-sm font-mono text-fg-muted hover:text-fg-secondary transition-colors font-normal"
            data-testid="task-display-id"
            onClick={copyDisplayId}
          >
            {displayIdCopied
              ? <Check size={12} className="text-green-400" />
              : <Copy size={12} className="text-fg-disabled" />
            }
            #{task.display_id}
          </button>
        </Tooltip>
      </h3>
      <div className="flex-1" />
      {/* A To Do task opens here, in the form, and that is when its workflow
          (what it waits for, its route) matters most. Its artifacts are here
          too, as on every task. The divider after them is the one the session
          header draws before its window controls. */}
      {artifactsProjectId !== null && <TaskArtifactsButton projectId={artifactsProjectId} taskId={task.id} open={artifactsShown} onToggle={handleToggleArtifacts} />}
      {canShowWorkflow && (
        <HeaderActionButton
          icon={WorkflowIcon}
          onClick={handleToggleWorkflow}
          active={workflowPanelOpen}
          tip={workflowPanelOpen ? t`Hide workflow` : t`Show workflow`}
          ariaLabel={t`Toggle workflow`}
          testId="workflow-toggle"
        />
      )}
      {!(ownsOsWindow && OS_DRAWS_WINDOW_CONTROLS) && <div className="w-px h-5 bg-surface-hover flex-shrink-0" data-testid="edit-titlebar-divider" />}
      {ownsOsWindow ? <PopOutWindowControls onClose={closeWithGuard} /> : (
        <>
          {popOutButton}
          <MaximizeToggleButton
            isMaximized={isMaximized}
            onToggle={handleToggleMaximized}
            testId="task-detail-maximize"
          />
          <Tooltip label={t`Close window`} keys="panel.close">
            <button
              type="button"
              onClick={closeWithGuard}
              data-testid="task-detail-close"
              aria-label={t`Close window`}
              className="p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors flex-shrink-0"
            >
              <X size={16} />
            </button>
          </Tooltip>
        </>
      )}
    </div>
  );

  return (
    <>
      <div className="flex h-full w-full flex-col overflow-hidden" data-testid="task-detail-dialog" data-detail-task-id={task.id}>
        <div
          ref={titleBarRef}
          className={`border-b border-edge flex-shrink-0 select-none ${ownsOsWindow ? OS_TITLE_BAR_CLASS : ''}`}
          data-testid="task-detail-titlebar"
          onPointerDown={onTitleBarPointerDown}
          onDoubleClick={onTitleBarDoubleClick}
        >
          {isEditing ? editTitleBar : viewTitleBar}
        </div>

        {/* The row is always here, so opening the workflow panel only adds a
            sibling AFTER the body: nothing above a retained Browser pane changes
            shape (retained-pane-never-remounts.md). */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className={`flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden${bodyConcealed || artifactsShown ? ' relative' : ''}`}>
          {/* The body, then the edit form: two fixed children, so the body keeps
              its place whether or not the form is up and a live pane inside it
              never remounts. Its wrapper is `contents` while the body shows, so
              the body lays out as a direct child, exactly as it did unwrapped.
              Under the form it is hidden the way a held pane is: `opacity: 0`
              and inert at full size, never `visibility: hidden` or a zero size,
              which stop the guest compositing. */}
          {(!isEditing || bodyConcealed) && (
            <div
              ref={bodySlotRef}
              className={bodyConcealed ? 'absolute inset-0 flex flex-col opacity-0 pointer-events-none' : 'contents'}
              aria-hidden={bodyConcealed ? true : undefined}
              inert={bodyConcealed ? true : undefined}
              data-testid="task-detail-body-slot"
              // Under the Artifacts view the body keeps its place, inert, so the
              // terminal it took down cannot take a keystroke meant for the view.
              {...(artifactsShown && !bodyConcealed ? { inert: true, 'aria-hidden': true } : {})}
            >
              <TaskDetailBody
                task={task}
                // Not focused while concealed, so the body's own shortcuts
                // (change navigation, terminal find) leave the form's keys alone.
                isFocused={isFocused && !bodyConcealed}
                isArchived={isArchived}
                isInTodo={isInTodo}
                isInDone={sessionState.isInDone}
                laneRole={laneRole}
                hasSessionContext={hasSessionContext}
                sessionId={bodySessionView.sessionId}
                displayKind={bodySessionView.displayKind}
                isSuspended={bodySessionView.isSuspended}
                suspendedBy={pausedDisplayState?.suspendedBy}
                startBlockedReason={pausedDisplayState?.startBlockedReason}
                toggling={bodySessionView.toggling}
                pendingAction={actions.pendingAction}
                pendingCommandLabel={pendingCommandLabel}
                savedAttachments={attachments.savedAttachments}
                handlePreview={attachments.handlePreview}
                handleOpenExternal={attachments.handleOpenExternal}
                handleToggle={actions.handleToggle}
                changesOpen={changesOpen}
                projectPath={projectPath ?? ''}
                resumeFailed={actions.resumeFailed}
                resumeError={actions.resumeError}
                onResetSession={actions.handleResetSession}
                browserOpen={browserOpen}
                descriptionPeekOpen={descriptionPeekOpen}
                retainedProjectId={retainedProjectId}
                // The terminal comes down under the form, as it does in a dormant
                // window: nobody can see it. Under the Artifacts view it stays up,
                // inert, so it is ready when the view goes (#1489 F1).
                dormant={dormant || bodyConcealed || terminalDownUnderView}
                parked={parked === true}
                concealed={bodyConcealed}
                linkBrowser={linkBrowser}
              />
            </div>
          )}
          {isEditing && (
            <>
              <div
                className="px-4 py-4 flex-1 flex flex-col min-h-0 overflow-y-auto"
                data-testid="task-detail-edit-scroll"
                // Under the Artifacts view the form keeps what was typed, inert.
                inert={artifactsShown || undefined}
              >
                <TaskDetailEditForm
                  task={task}
                  title={title}
                  setTitle={setTitle}
                  description={description}
                  setDescription={setDescription}
                  prUrl={prUrl}
                  setPrUrl={setPrUrl}
                  labels={labels}
                  setLabels={setLabels}
                  artifactChanges={artifactChanges}
                  setArtifactChanges={setArtifactChanges}
                  issueLinkChanges={issueLinkChanges}
                  setIssueLinkChanges={setIssueLinkChanges}
                  priority={priority}
                  setPriority={setPriority}
                  agentOverride={agentOverride}
                  setAgentOverride={setAgentOverride}
                  modelOverride={modelOverride}
                  setModelOverride={setModelOverride}
                  effortOverride={effortOverride}
                  setEffortOverride={setEffortOverride}
                  permissionOverride={permissionOverride}
                  profileId={profileId}
                  setProfileId={setProfileId}
                  runMode={runMode}
                  setRunMode={setRunMode}
                  setPermissionOverride={setPermissionOverride}
                  attachments={attachments}
                  branchConfig={branchConfig}
                  isSessionActive={sessionState.isSessionActive}
                  isArchived={isArchived}
                  isInTodo={isInTodo}
                />
              </div>
              <div className="px-4 py-3 border-t border-edge flex-shrink-0" inert={artifactsShown || undefined}>
                <DialogFooterActions
                  onCancel={actions.handleCancel}
                  // A wrapper rather than handleSave itself, so the click event
                  // never arrives as its options argument.
                  onSubmit={() => void handleSave()}
                  submitLabel={t`Save`}
                  busy={actions.saving}
                  disabled={!canSaveEdits}
                  disabledReason={descriptionOverage > 0 ? t`The description is too long to start an agent with.` : null}
                  leading={isInTodo ? (
                    <button
                      type="button"
                      onClick={() => skipDeleteConfirm ? actions.handleDelete(false) : actions.setConfirmDelete(true)}
                      className="flex items-center gap-1.5 rounded px-3 py-1.5 text-xs text-fg-faint transition-colors hover:bg-danger/10 hover:text-danger"
                    >
                      <Trash2 size={14} />
                      <Trans>Delete</Trans>
                    </button>
                  ) : undefined}
                />
              </div>
            </>
          )}
          {/* The Artifacts view (#1370), the body column's third fixed child,
              AFTER the body and the form: it covers them rather than replacing
              them, so nothing above a retained Browser pane changes shape. */}
          {artifactsShown && artifactsProjectId && (
            <ArtifactsView
              task={task}
              projectId={artifactsProjectId}
              showing={!dormant}
              ownsKeys={windowOwnsKeys}
              onShowAgent={handleToggleArtifacts}
              onCloseWindow={ownsOsWindow ? closeWithGuard : undefined}
              motion={artifactsMotion}
              onMotionEnd={finishArtifactsMotion}
            />
          )}
        </div>
        {workflowPanelOpen && canShowWorkflow && !dormant && (
          <TaskWorkflowPanel
            task={task}
            taskProjectId={retainedProjectId ?? hostProjectId ?? null}
            onClose={() => setWorkflowPanelOpen(false)}
          />
        )}
        </div>
      </div>

      {/* Overlays (fixed, above the window). Rendered as siblings, never as an
          early return, so the window body never collapses to just a confirm. */}
      {actions.confirmSendToBacklog && (
        <SendToBacklogDialog
          title={task.title}
          onConfirm={(dontAskAgain) => {
            if (dontAskAgain) updateConfig({ skipDeleteConfirm: true });
            actions.executeSendToBacklog();
          }}
          onCancel={() => actions.setConfirmSendToBacklog(false)}
        />
      )}

      {actions.confirmDelete && (
        <ConfirmDialog
          title={t`Delete task`}
          message={<>
            <p><Trans>This will permanently delete the task, its session history, and any associated worktree.</Trans></p>
            <p className="text-red-400 font-medium"><Trans>This action cannot be undone.</Trans></p>
          </>}
          confirmLabel={t`Delete`}
          variant="danger"
          showDontAskAgain
          onConfirm={actions.handleDelete}
          onCancel={() => actions.setConfirmDelete(false)}
        />
      )}

      {/* Unsaved-edits confirm, for a close and for Open in new window. When the
          form can save it offers Save (save, then go on) beside Discard, the
          way an editor asks before closing a file with unsaved changes. With a
          branch-name error it cannot save, so it offers Discard alone. */}
      {confirmDiscard && (canSaveEdits ? (
        <ConfirmDialog
          title={confirmDiscard === 'pop-out' ? t`Save changes first?` : t`Save changes before closing?`}
          confirmLabel={t`Save`}
          cancelLabel={t`Keep editing`}
          message={t`Your edits to this task are not saved.`}
          secondaryAction={{ label: t`Discard`, onClick: confirmDiscardAndLeave, testId: 'task-detail-unsaved-discard' }}
          testId="task-detail-unsaved-confirm"
          onConfirm={saveAndLeave}
          onCancel={cancelDiscard}
        />
      ) : (
        <ConfirmDialog
          title={t`Discard unsaved changes?`}
          variant="warning"
          confirmLabel={t`Discard`}
          cancelLabel={t`Keep editing`}
          message={confirmDiscard === 'pop-out'
            ? t`A new window opens without your unsaved edits to this task.`
            : t`Closing now will discard your unsaved edits to this task.`}
          testId="task-detail-unsaved-confirm"
          onConfirm={confirmDiscardAndLeave}
          onCancel={cancelDiscard}
        />
      ))}

      {/* Enable worktree confirmation. */}
      {actions.showEnableWorktreeConfirm && (
        <ConfirmDialog
          title={t`Enable worktree?`}
          message={t`This will create an isolated worktree for this task. Your session history will be preserved and the agent will continue from where it left off in the new worktree.`}
          confirmLabel={t`Enable`}
          variant="default"
          onConfirm={async () => {
            actions.setShowEnableWorktreeConfirm(false);
            if (pendingSaveRef.current) {
              await pendingSaveRef.current();
              pendingSaveRef.current = null;
            }
          }}
          onCancel={() => {
            actions.setShowEnableWorktreeConfirm(false);
            pendingSaveRef.current = null;
          }}
        />
      )}

      {/* Full-size image preview overlay. */}
      {attachments.previewAttachment && (
        <ImagePreviewOverlay
          url={attachments.previewAttachment.url}
          filename={attachments.previewAttachment.filename}
          onClose={attachments.closePreview}
        />
      )}
    </>
  );
}
