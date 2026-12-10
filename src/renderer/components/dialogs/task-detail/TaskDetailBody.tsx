import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle, Play, RotateCcw } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { TerminalTab } from '../../terminal/TerminalTab';
import { ContextBar } from '../../terminal/ContextBar';
import { PreSpawnContextBar } from '../../terminal/PreSpawnContextBar';
import { QueuedContextBar } from '../../terminal/QueuedContextBar';
import { LaunchOverlay } from '../../LaunchOverlay';
import { CompletedTaskView } from './completed/CompletedTaskView';
import { BrowserPane } from '../../browser/BrowserPane';
import type { TerminalLinkBrowser } from '../../../utils/terminal-links/link-targets';
import { TaskPills } from '../../backlog/TaskPills';
import { useTaskDetailHost } from './task-detail-host';
import { taskDetailSurfaceFor } from '../../../utils/task-progress';
import { scheduleWindowTerminalResize } from '../../../window-manager/terminal/resize-coalescer';
import { QueuedPlaceholder } from './QueuedPlaceholder';
import { taskHasDescriptionContent } from './description-content';
import { AttachmentChipStrip } from '../AttachmentChipStrip';
import { isImageMediaType } from '../attachment-utils';
import type { AttachmentWithPreview } from './useAttachments';
import { MarkdownRenderer } from '../../MarkdownRenderer';
import type { Task, SessionDisplayState, StartBlockedReason, SuspendedBy, SwimlaneRole } from '../../../../shared/types';
import { useSessionStore } from '../../../stores/session-store';
import { useAgentDriveVeil } from '../../../hooks/useAgentDriveVeil';
import { useTaskSplitResize } from '../../../hooks/useTaskSplitResize';
import { PanelErrorBoundary } from '../../PanelErrorBoundary';
import { Tooltip } from '../../Tooltip';
import { usePopOut } from '../../../pop-out/usePopOut';
import { onIdle } from '../../../utils/on-idle';
import { ChangesPanelSkeleton } from './changes/ChangesPanelSkeleton';
import { ShellPane } from '../../shell-pane/ShellPane';
import { selectShellPaneOpen, selectShellPaneSession } from '../../../stores/session-store/shell-pane-slice';
import { shellPopOutParams } from '../../../../shared/pop-out/pop-out';

const ChangesPanel = lazy(() => import('./changes/ChangesPanel').then((module) => ({ default: module.ChangesPanel })));

// hmr-safe: reset-on-HMR just re-fires the already-resolved dynamic import below - resolves instantly from the module cache (a no-op unless ChangesPanel's own module graph also changed in the same HMR batch).
let hasWarmedChangesPanel = false;

/** Warm the Changes panel's lazy chunk (and its Monaco module graph) once per
 *  session, off the interaction path, so the first real Changes open never
 *  pays for the synchronous monaco-editor parse/eval on the click. Idle-time
 *  only: never competes with an in-flight task-detail interaction. */
function warmChangesPanelOnIdle(): void {
  if (hasWarmedChangesPanel) return;
  hasWarmedChangesPanel = true;
  onIdle(() => {
    void import('./changes/ChangesPanel');
  });
}


interface TaskDetailBodyProps {
  task: Task;
  /** Whether this task window is the focused one (gates Changes keyboard nav). */
  isFocused: boolean;
  isArchived: boolean;
  isInTodo: boolean;
  isInDone: boolean;
  /** The task's column role, for the lane-aware surface classifier: a todo-role
   *  lane paints nothing session-shaped whatever `displayKind` says. */
  laneRole: SwimlaneRole | null;
  hasSessionContext: boolean;
  sessionId: string | null;
  displayKind: SessionDisplayState['kind'];
  isSuspended: boolean;
  /** Who paused the task, for the line under the Resume button. */
  suspendedBy?: SuspendedBy | null;
  /** A paused row whose start never reached an agent, which takes no such line. */
  startBlockedReason?: StartBlockedReason | null;
  toggling: boolean;
  pendingAction: null | 'pausing' | 'resuming';
  pendingCommandLabel: string | null;
  savedAttachments: AttachmentWithPreview[];
  handlePreview: (attachment: AttachmentWithPreview) => void;
  handleOpenExternal: (attachment: AttachmentWithPreview) => Promise<void>;
  handleToggle: () => void;
  changesOpen: boolean;
  projectPath: string;
  resumeFailed?: boolean;
  resumeError?: string;
  onResetSession?: () => void;
  browserOpen: boolean;
  /** Whether the description peek is open (only relevant when hasSessionContext is true). */
  descriptionPeekOpen?: boolean;
  /** The OWNING project's id when this window is retained for a BACKGROUNDED
   *  project: mounted only so its Browser pane's `<webview>` guest survives.
   *  Drops the terminal (an xterm parsing PTY output for a project the user is
   *  not looking at is pure cost) while leaving every surrounding element in
   *  place, and keeps the pane resolving against its OWN project rather than the
   *  open board's, which the host context supplies. */
  retainedProjectId?: string;
  /** Hidden-but-mounted for EITHER reason (retained for a backgrounded project,
   *  or parked after the user closed it while its agent was live): drop the
   *  terminal. Defaults to "retained", so a host that never parks (the Agent
   *  Monitor's layer) needs no change. */
  dormant?: boolean;
  /** The window was closed by the user and kept for its pane (`ManagedWindow.parked`).
   *  Only used to tell the pane, and through it the agent, that it is `parked`
   *  rather than merely hidden. */
  parked?: boolean;
  /** The window's edit form is showing over this body, which stays mounted only
   *  so its Browser pane's guest survives the edit (see TaskDetailWindow). Only
   *  used to tell the pane, and through it the agent, that the page is hidden. */
  concealed?: boolean;
  /** The Kangentic browser the terminal opens a link in, or null where this
   *  window cannot show one. Absent from a host that has no pane to offer. */
  linkBrowser?: TerminalLinkBrowser | null;
}

export function TaskDetailBody({
  task,
  isFocused,
  isArchived,
  isInTodo,
  isInDone,
  laneRole,
  hasSessionContext,
  sessionId,
  displayKind,
  isSuspended,
  suspendedBy = null,
  startBlockedReason = null,
  toggling,
  pendingAction,
  pendingCommandLabel,
  savedAttachments,
  handlePreview,
  handleOpenExternal,
  handleToggle,
  changesOpen,
  projectPath,
  resumeFailed,
  resumeError,
  onResetSession,
  browserOpen,
  descriptionPeekOpen = false,
  retainedProjectId,
  dormant: dormantProp,
  parked = false,
  concealed = false,
  linkBrowser = null,
}: TaskDetailBodyProps) {
  const { t } = useLingui();
  const retained = retainedProjectId !== undefined;
  const dormant = dormantProp ?? retained;
  // Project-scoped values come from the HOST, never from the open board: this
  // surface can be hosted by the Agent Monitor for a task in another project.
  // Default-agent tasks leave `task.agent` null; falling back to the hosting
  // project's default agent lets the ContextBar picker resolve capabilities
  // (mirrors CommandBarOverlay). Non-null `task.agent` wins inside ContextBar.
  const {
    projectId,
    defaultAgent: projectDefaultAgent,
    config: { labelColors, defaultBaseBranch },
  } = useTaskDetailHost();
  // The pane's project is the TASK's, not the open board's. They differ only for
  // a retained window, whose project is backgrounded while the host context still
  // reports whatever board is now open. Getting this wrong points the task-URL
  // lookup at the wrong project's sidecar, which empties the pane and unmounts
  // the guest retention exists to preserve.
  const paneProjectId = retainedProjectId ?? projectId;
  const browserPopOut = usePopOut('browser', { taskId: task.id, projectId: paneProjectId });
  const changesPopOut = usePopOut('changes', { taskId: task.id, projectId });
  const changesViewMode = useSessionStore((state) => state.changesViewMode[task.id] ?? 'split');
  const setChangesViewMode = useSessionStore((state) => state.setChangesViewMode);
  // The shell pane (#1302): shown while the task wants it open and its shell is
  // live, so the shell's `exit` closes the pane through the removal push alone.
  const shellOwner = useMemo(() => ({ kind: 'task' as const, taskId: task.id }), [task.id]);
  const shellOpen = useSessionStore((state) => selectShellPaneOpen(state, paneProjectId, shellOwner));
  const shellSessionId = useSessionStore((state) => selectShellPaneSession(state.sessions, paneProjectId, shellOwner)?.id ?? null);
  const shellViewMode = useSessionStore((state) => state.shellViewMode[task.id] ?? 'split');
  const setShellViewMode = useSessionStore((state) => state.setShellViewMode);
  const shellPopOutTarget = useMemo(() => shellPopOutParams(paneProjectId ?? '', shellOwner), [paneProjectId, shellOwner]);
  const shellPopOut = usePopOut('shell', shellPopOutTarget);
  // Spawn-progress label ("Creating worktree...", etc.) for the pre-session
  // launch overlay. Present whenever displayKind is 'preparing'.
  const spawnLabel = useSessionStore((state) => state.spawnProgress[task.id] ?? null);
  // A popped-out Artifacts window's open drawer has this terminal: one PTY takes one xterm.
  const heldElsewhere = useSessionStore((state) => (sessionId ? state.terminalsElsewhere.includes(sessionId) : false));
  // Draggable terminal / right-panel split. One shared ratio per task across
  // both the Browser and Changes views, so switching tabs never moves it.
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const { ratio: splitRatio, isResizing: isSplitResizing, onResizeStart: onSplitResizeStart } =
    useTaskSplitResize(task.id, splitContainerRef);
  // Warm the Changes panel's chunk as soon as a task detail is open, so a later
  // click into Changes resolves the lazy import instantly.
  useEffect(() => {
    warmChangesPanelOnIdle();
  }, []);
  // The right panel (Changes diff / Browser / Shell) opens and closes instantly,
  // like a split pane in VS Code / JetBrains. Opening it reflows the split - the
  // terminal resizes and re-fits its canvas - and an entrance animation only
  // drew the eye to that unavoidable repaint (it read as a "flash"), so there is
  // none. The panels are mutually exclusive: this is just which one (if any)
  // is showing.
  // The right panel is one of four mutually-exclusive views (Browser / Changes
  // / Description peek / Shell); opening one closes the others (enforced in the
  // toggle handlers). All four share the same draggable terminal split.
  // Strict mutual exclusivity: while the Browser pane or the Changes view is
  // detached into its own window, the in-app split suppresses that panel (falling
  // back to the other panel or the plain terminal) rather than showing it in two
  // places at once.
  const showBrowser = browserOpen && !browserPopOut.isOpen;
  // The pane was put away from the UI while the task's agent may still be
  // driving it, so it stays MOUNTED and hidden (see `browserHeldTasks`). Only
  // while the split row renders at all, which is the live-session face; the
  // reaper ends the hold once the session stops. A popped-out pane is never
  // held in-app: the pop-out window owns the guest then.
  const browserHeld = useSessionStore((state) => state.browserHeldTasks.has(task.id));
  const browserKept = !browserOpen && browserHeld && !browserPopOut.isOpen;
  // Only meaningful while the pane is actually on screen: a drive against a
  // popped-out, held, or closed pane must not dim a terminal the user is
  // working in.
  // The same shaped envelope the pane's veil reads, so the border cannot flip
  // at the router's raw cadence underneath a veil that no longer does.
  const agentDrivingBrowser = useAgentDriveVeil(sessionId).visible && showBrowser;
  const showChanges = changesOpen && !showBrowser && !changesPopOut.isOpen;
  const showShell = shellOpen && shellSessionId !== null && !showBrowser && !showChanges && !shellPopOut.isOpen;
  const rightPanelPresent = showChanges || showBrowser || showShell || descriptionPeekOpen;
  const changesPresent = showChanges;
  const showDescriptionPanel = descriptionPeekOpen && !showBrowser && !showChanges && !showShell;
  const changesExpanded = changesPresent && changesViewMode === 'expanded';
  const shellExpanded = showShell && shellViewMode === 'expanded';
  // Changes and the shell share the side slot, and either can fill the row.
  const sidePanelPresent = changesPresent || showShell;
  const sidePanelExpanded = changesExpanded || shellExpanded;
  // The split row's shape just changed, so the terminal's box did too: a panel
  // appeared or went away (hiding the Browser pane, opening Changes over it,
  // the description peek), or Changes went expanded and took the row entirely.
  //
  // Without this the ONLY thing that noticed was the terminal's ResizeObserver,
  // which debounces at OBSERVER_REFIT_DEBOUNCE_MS (200ms); add React's commit
  // and the observer callback and the terminal sat at its old width for ~300ms
  // after the space was reclaimed, reflowing visibly late. The task-detail
  // TerminalTab is an `immediatePanelResize` host, so a `terminal-panel-resize`
  // dispatched from a LAYOUT effect via a microtask (what the coalescer does)
  // is handled with a synchronous fit before the browser paints - the terminal
  // fills the new width in the same frame the panel leaves.
  //
  // Keyed on the two booleans that actually move the terminal's edges, not on
  // which panel is showing: swapping Browser for Changes leaves its box alone.
  // The divider drag has its own dispatch (useTaskSplitResize).
  useLayoutEffect(() => {
    scheduleWindowTerminalResize();
  }, [rightPanelPresent, sidePanelExpanded]);
  // Transient expand/collapse animation for the ACTIVE-session split row: the
  // terminal wrapper's flexBasis transitions between the split ratio and 0
  // instead of snapping. Set ONLY by the two click handlers (never derived
  // from the persisted mode), so a hydrated-expanded restore paints flat with
  // no wrapper and no motion (restore-no-animation-replay). 'start' paints the
  // FROM basis for one frame; 'run' flips to the TO basis so the CSS
  // transition has an actual change to animate. A timer (not transitionend)
  // clears the state, so Animations off (or the web build's reduced motion) -
  // where the transition is disabled and no transitionend ever fires - still
  // settles.
  const [expandTransition, setExpandTransition] = useState<{ direction: 'expand' | 'collapse'; phase: 'start' | 'run' } | null>(null);
  useLayoutEffect(() => {
    if (expandTransition?.phase !== 'start') return;
    const raf = requestAnimationFrame(() => {
      setExpandTransition((current) => (current ? { ...current, phase: 'run' } : current));
    });
    return () => cancelAnimationFrame(raf);
  }, [expandTransition]);
  // Counts finished expand/collapse animations. The diff re-reads its width on each one,
  // because a click during the animation can leave it inline (see DiffViewer).
  const [paneSettleCount, setPaneSettleCount] = useState(0);
  useEffect(() => {
    if (expandTransition?.phase !== 'run') return;
    const timer = setTimeout(() => {
      setExpandTransition(null);
      setPaneSettleCount((count) => count + 1);
      // The collapse animation lands the terminal at its final basis AFTER the
      // mode-flip dispatch above already fired; refit once more at rest.
      scheduleWindowTerminalResize();
    }, 260);
    return () => clearTimeout(timer);
  }, [expandTransition]);
  const handleChangesExpand = () => {
    setExpandTransition({ direction: 'expand', phase: 'start' });
    setChangesViewMode(task.id, 'expanded');
  };
  const handleChangesCollapse = () => {
    setExpandTransition({ direction: 'collapse', phase: 'start' });
    setChangesViewMode(task.id, 'split');
  };
  const handleShellExpand = () => {
    setExpandTransition({ direction: 'expand', phase: 'start' });
    setShellViewMode(task.id, 'expanded');
  };
  const handleShellCollapse = () => {
    setExpandTransition({ direction: 'collapse', phase: 'start' });
    setShellViewMode(task.id, 'split');
  };
  const taskLabels = task.labels ?? [];
  const taskPriority = task.priority ?? 0;
  const hasLabelsOrPriority = taskPriority > 0 || taskLabels.length > 0;
  // Single source of truth shared with canShowDescription in TaskDetailWindow.
  const hasDescriptionContent = taskHasDescriptionContent(task, savedAttachments.length);

  // Priority first, then labels, on one row. A card draws the meter in its
  // title row instead (#1146), and the Task tab's Priority and Labels settings,
  // which hide them on cards, never reach this row.
  const labelsAndPriorityRow = hasLabelsOrPriority && (
    <TaskPills priority={taskPriority} labels={taskLabels} labelColors={labelColors} />
  );

  const attachmentStrip = (
    <AttachmentChipStrip
      attachments={savedAttachments}
      onOpen={(attachment) =>
        isImageMediaType(attachment.media_type) ? handlePreview(attachment) : handleOpenExternal(attachment)
      }
    />
  );

  // The renderable description body shared by the in-body strip, the side-panel
  // peek, and the archived view; only the wrapper chrome differs per site.
  const descriptionContent = (
    <>
      {task.description && (
        <MarkdownRenderer content={task.description} />
      )}
      {labelsAndPriorityRow}
      {attachmentStrip}
    </>
  );

  // Description view mode with the attachment chips - the non-session, in-body
  // view (no terminal to sit beside). During an active session the description
  // instead rides the right-panel split as descriptionPanelContent below.
  const descriptionBar = !isArchived && hasDescriptionContent && !hasSessionContext && (
    <div className="px-4 py-3 border-b border-edge flex-shrink-0 space-y-2">
      {descriptionContent}
    </div>
  );

  // The description peek as a right-panel view (parity with Browser / Changes):
  // a full-height, scrollable sibling of the terminal, resized by the shared
  // split divider. Same content as descriptionBar, without the top-strip chrome.
  const descriptionPanelContent = (
    <div className="h-full overflow-y-auto px-4 py-3 space-y-2" data-testid="task-detail-description-panel">
      {descriptionContent}
    </div>
  );

  // Completed task: what it took, then its summary, usage and description as tabs.
  if (isArchived) {
    return (
      <CompletedTaskView
        task={task}
        projectId={paneProjectId}
        description={hasDescriptionContent ? descriptionContent : null}
        isFocused={isFocused}
      />
    );
  }

  const changesContent = (
    <PanelErrorBoundary panel="Changes panel" message={t`Failed to load the Changes panel`}>
      <Suspense fallback={<ChangesPanelSkeleton />}>
        <ChangesPanel
          entityId={task.id}
          isFocused={isFocused}
          scrollKey={task.id}
          projectPath={projectPath}
          worktreePath={task.worktree_path ?? undefined}
          baseBranch={task.base_branch || defaultBaseBranch || 'main'}
          panelMode={changesViewMode}
          onExpand={handleChangesExpand}
          onCollapse={handleChangesCollapse}
          paneSettleCount={paneSettleCount}
          task={task}
          popOutParams={projectId ? { taskId: task.id, projectId } : undefined}
          filePopOutParams={projectId ? { taskId: task.id, projectId } : undefined}
          showing={!dormant}
        />
      </Suspense>
    </PanelErrorBoundary>
  );

  // The shell keeps running while the agent is paused or queued, so every layout
  // that offers Changes offers it too. A dormant window drops it, as it drops
  // the agent's terminal.
  const shellContent = showShell && shellSessionId && !dormant && (
    <ShellPane
      sessionId={shellSessionId}
      panelMode={shellViewMode}
      onExpand={handleShellExpand}
      onCollapse={handleShellCollapse}
      popOutParams={paneProjectId ? shellPopOutTarget : undefined}
    />
  );
  const sidePanelContent = changesPresent ? changesContent : shellContent;

  // The diff panel or the shell for the suspended / changes-only layouts (never
  // the Browser pane, which needs an active session). Shown instantly with no
  // reveal animation; the parent's overflow-hidden keeps it within the dialog edge.
  const sidePanelElement = sidePanelPresent && (
    <div
      className={`flex-1 min-h-0 min-w-0 overflow-hidden ${sidePanelExpanded ? '' : 'border-l border-edge'}`}
      data-testid="task-detail-side-panel"
    >
      <div className="h-full">
        {sidePanelContent}
      </div>
    </div>
  );

  // Draggable seam between the main pane (terminal / launch overlay) and the
  // right panel. Shared by the active-terminal and preparing branches.
  const splitDivider = (
    <Tooltip label={t`Drag to resize`}>
      <div
        onMouseDown={onSplitResizeStart}
        data-testid="task-detail-split-divider"
        role="separator"
        aria-orientation="vertical"
        className="group relative z-10 w-1 -mx-0.5 flex-shrink-0 cursor-col-resize"
      >
        {/* Widened invisible hit zone for easier grabbing. */}
        <span className="absolute inset-y-0 -inset-x-1" />
        {/* Resting seam is the panel's border-edge. Highlight on hover, and
            hold the highlight through the whole drag so the target split
            stays visible while the panes resize underneath. */}
        <span
          className={`absolute inset-0 transition-colors ${
            isSplitResizing ? 'bg-accent/60' : 'group-hover:bg-accent/40'
          }`}
        />
      </div>
    </Tooltip>
  );
  // While dragging, an overlay keeps mouse events flowing over the Electron
  // <webview> (Browser pane) and the xterm canvas.
  const resizeCaptureOverlay = isSplitResizing && <div className="fixed inset-0 z-50 cursor-col-resize" />;

  // Active terminal session.
  //
  // Gated on the classifier rather than a chain of `kind !== ...` exclusions: a
  // denylist adopts every kind added later, which is how a restore came to paint
  // the outgoing session's dead terminal once 'preparing' started winning. The
  // table in task-progress.ts is compile-enforced, so a new kind cannot land
  // here by default. The lane rides along so a To Do task, whose rows are only
  // ever stale, cannot reach this branch on a row the store failed to drop.
  if (sessionId && taskDetailSurfaceFor(displayKind, laneRole) === 'terminal') {
    // Browser, Changes, and the Description peek are mutually exclusive; when one
    // shares the row with the terminal, a draggable divider sets the per-task split.
    const showDivider = rightPanelPresent && !sidePanelExpanded;
    // The Browser pane's slot, mounted while the pane is showing OR held. It is
    // its own fixed child of the split row (never the slot Changes / the
    // Description peek render into) so that hiding the pane, or opening
    // Changes over it, only restyles this element: React matches the row's
    // children by index, and moving BrowserPane between slots would remount it
    // and destroy the guest (.claude/rules/retained-pane-never-remounts.md).
    // Held, it sits absolutely over the right side of the row at the width it
    // would show at, so the terminal takes the full row and an agent's
    // screenshot of the hidden page keeps its proportions. Hidden the retained
    // way: `opacity: 0` and inert, never `visibility: hidden`, `display: none`
    // or a zero size - each of those stops the guest compositing, which hangs
    // `Page.captureScreenshot` for good.
    const browserSlot = (showBrowser || browserKept) && (
      <div
        data-testid={showBrowser ? 'task-detail-right-panel' : 'task-detail-browser-held'}
        className={
          showBrowser
            ? `flex-1 min-h-0 min-w-0 overflow-hidden transition-colors border-l ${
                agentDrivingBrowser ? 'border-accent' : 'border-edge'
              }`
            : 'absolute inset-y-0 right-0 min-w-0 overflow-hidden opacity-0 pointer-events-none'
        }
        style={showBrowser ? undefined : { width: `${(1 - splitRatio) * 100}%` }}
        aria-hidden={showBrowser ? undefined : true}
        inert={showBrowser ? undefined : true}
      >
        <div className="h-full">
          <BrowserPane
            sessionId={sessionId}
            taskId={task.id}
            cwd={task.worktree_path ?? projectPath}
            projectId={paneProjectId}
            // What the agent is told about where its pane is. A retained window
            // keeps reporting showing / hidden: the user sees it again on return.
            // Under the window's edit form the page is hidden like a held one.
            visibility={parked ? 'parked' : showBrowser && !concealed ? 'showing' : 'hidden'}
          />
        </div>
      </div>
    );
    // The other right panel (Changes / Description) - shown instantly with no
    // reveal animation. Never alongside a SHOWING browser (the views are
    // mutually exclusive), but freely beside a held one.
    const otherPanelElement = !showBrowser && (sidePanelPresent || descriptionPeekOpen) && (
      <div
        data-testid="task-detail-right-panel"
        className={`flex-1 min-h-0 min-w-0 overflow-hidden transition-colors border-edge ${
          sidePanelExpanded ? '' : 'border-l'
        }`}
      >
        <div className="h-full">{sidePanelPresent ? sidePanelContent : descriptionPanelContent}</div>
      </div>
    );

    // The terminal wrapper stays mounted through the expand EXIT animation (its
    // flexBasis transitions to 0, then the timer unmounts it); on collapse it
    // mounts at basis 0 and transitions up to the split ratio. It is child 0 of
    // the split row in every state - the conditional occupies the same child
    // index whether it renders the wrapper or false - so the browserSlot's
    // index never shifts (retained-pane-never-remounts).
    const terminalWrapperMounted = !sidePanelExpanded || expandTransition?.direction === 'expand';
    // Both directions animate between the same two ends - the terminal at its
    // split share, and the terminal gone - so the direction only decides which
    // end each phase paints: `start` holds the FROM end for one frame, `run`
    // flips to the TO end and the flex-basis transition carries the move.
    const splitShareBasis = `${splitRatio * 100}%`;
    const transitionEnds = expandTransition?.direction === 'expand'
      ? { start: splitShareBasis, run: '0%' }
      : { start: '0%', run: splitShareBasis };
    const terminalBasis = expandTransition
      ? transitionEnds[expandTransition.phase]
      : rightPanelPresent
        ? splitShareBasis
        : undefined;
    return (
      <>
        <div ref={splitContainerRef} className="relative flex-1 min-h-0 flex">
          {terminalWrapperMounted && (
            <div
              className={`${rightPanelPresent || expandTransition ? 'flex-shrink-0 flex-grow-0' : 'flex-1'} min-h-0 relative overflow-hidden ${
                // Transition only during the click-driven toggle - never on the
                // divider drag (1:1 pointer tracking) and never on a restore.
                expandTransition ? 'transition-[flex-basis] duration-200 ease-out motion-reduce:transition-none [.no-motion_&]:transition-none' : ''
              }`}
              style={terminalBasis !== undefined ? { flexBasis: terminalBasis } : undefined}
            >
              {/* The terminal is NEVER dimmed by an agent drive, and the wrapper
                  is kept only because the tree shape below it is load-bearing.

                  It used to fade to 40% for the length of a drive, on the
                  reasoning that the focus move should be shown. That reasoning
                  was pointed at the wrong pane. A CDP click does steal the
                  guest's focus, but main then intercepts every keyDown at the
                  guest and writes it straight to this terminal, so this is the
                  surface that still accepts your typing and the page is the one
                  that cannot. Dimming it faded the live half of the split while
                  the inert half stayed bright, and it did so at the router's
                  400ms cadence, which read as a flicker.

                  The drive is marked on the pane instead: a veil, the accent
                  border on the split, and a label naming it, all on the shaped
                  envelope in `useAgentDriveVeil`. See
                  `.claude/rules/agent-driven-focus.md`. */}
              <div
                data-testid="task-detail-terminal-dim"
                className="absolute inset-0"
              >
                {/* A dormant window (retained while its project is backgrounded,
                    or parked after the user closed it) is mounted ONLY to keep
                    its Browser pane's <webview> guest alive, so the terminal
                    comes down: an xterm parsing PTY output for a surface nobody
                    can see is pure cost, and it remounts from scrollback on
                    return exactly as the ownership handoff already does.
                    Swapping the child here (rather than dropping the wrapping
                    divs) is deliberate: the sibling slots around `browserSlot`
                    must keep their positions, because React matches these fixed
                    children by index and a shifted index would remount
                    BrowserPane and destroy the guest. */}
                {dormant ? null : heldElsewhere ? (
                  <div className="flex h-full items-center justify-center text-sm text-fg-muted" data-testid="task-terminal-elsewhere">
                    <Trans>Open in the Artifacts window</Trans>
                  </div>
                ) : (
                  <TerminalTab
                    key={sessionId}
                    sessionId={sessionId}
                    taskId={task.id}
                    active={true}
                    releaseEscapeWhenPointerOutside={true}
                    // The task-detail surface is window-hosted: refit immediately on
                    // the window's resize/snap/maximize/divider dispatch (no 50ms lag).
                    immediatePanelResize={true}
                    linkBrowser={linkBrowser}
                  />
                )}
              </div>
            </div>
          )}
          {showDivider && splitDivider}
          {browserSlot}
          {otherPanelElement}
          {resizeCaptureOverlay}
        </div>
        <ContextBar sessionId={sessionId} agentFallback={projectDefaultAgent} />
      </>
    );
  }

  // Queued: the task's place in line, beside Changes when that is open, over a
  // read-only bar.
  if (taskDetailSurfaceFor(displayKind, laneRole) === 'queued-placeholder') {
    return (
      <>
        <div ref={splitContainerRef} className="flex-1 min-h-0 flex">
          {!sidePanelExpanded && (
            <div
              className={`${sidePanelPresent ? 'flex-shrink-0 flex-grow-0' : 'flex-1'} min-w-0 min-h-0 flex overflow-hidden`}
              style={sidePanelPresent ? { flexBasis: `${splitRatio * 100}%` } : undefined}
            >
              <QueuedPlaceholder sessionId={sessionId} />
            </div>
          )}
          {sidePanelPresent && !sidePanelExpanded && splitDivider}
          {sidePanelElement}
          {resizeCaptureOverlay}
        </div>
        <QueuedContextBar task={task} />
      </>
    );
  }

  // Launching (preparing): worktree creation / CLI boot before the session
  // exists. The terminal area is otherwise blank here, so show a centered
  // muted spinner + the spawn status label, and keep PreSpawnContextBar pinned
  // at the bottom. LaunchOverlay paints the terminal's own colors, so this pane,
  // TerminalTab's overlay and the terminal that replaces them share one
  // background.
  if (taskDetailSurfaceFor(displayKind, laneRole) === 'launch-overlay') {
    // No session/PTY yet, so the only right panel that applies is the Description
    // peek (Browser needs a live session; Changes is not offered here). It rides
    // the same split so it survives the transition into the running terminal.
    return (
      <>
        <div ref={splitContainerRef} className="flex-1 min-h-0 flex">
          <div
            className={`${showDescriptionPanel ? 'flex-shrink-0 flex-grow-0' : 'flex-1'} min-h-0 relative overflow-hidden`}
            style={showDescriptionPanel ? { flexBasis: `${splitRatio * 100}%` } : undefined}
          >
            <LaunchOverlay label={spawnLabel ?? t`Starting agent...`} />
          </div>
          {showDescriptionPanel && splitDivider}
          {showDescriptionPanel && (
            <div className="flex-1 min-h-0 min-w-0 overflow-hidden border-l border-edge">
              <div className="h-full">{descriptionPanelContent}</div>
            </div>
          )}
          {resizeCaptureOverlay}
        </div>
        <PreSpawnContextBar taskId={task.id} />
      </>
    );
  }

  // Suspended or toggling. The big centered Play button is a resume surface, so
  // it follows the same eligibility as the header toggle: main refuses an
  // in-place resume for To Do, Done, and archived tasks. Done is checked
  // alongside isArchived rather than folded into it, because a task placed
  // directly in a Done-role column was never archived.
  if ((isSuspended || toggling) && !isArchived && !isInTodo && !isInDone) {
    if (pendingCommandLabel) {
      return (
        <>
          <div className="flex-1 min-h-0 flex">
            {!sidePanelExpanded && (
              <div className={`${sidePanelPresent ? 'w-1/2' : 'flex-1'} min-h-0 relative`}>
                <LaunchOverlay label={pendingCommandLabel} />
              </div>
            )}
            {sidePanelElement}
          </div>
          <PreSpawnContextBar taskId={task.id} />
        </>
      );
    }
    // When not toggling, we're in this branch only because isSuspended is true,
    // so the resting state is always "Resume session" with a Play icon. While
    // toggling, the direction depends on the current session status.
    const toggleIcon = toggling
      ? <LoaderCircle size={16} className="animate-spin" />
      : <Play size={16} />;
    const toggleLabel = !toggling
      ? t`Resume session`
      : pendingAction === 'pausing'
        ? t`Pausing agent...`
        : t`Resuming agent...`;
    // Who paused it, at rest. A held pause says it waits for Resume, since
    // opening never lifts one. An idle pause says only what happened: this
    // screen shows one that opening did not resume (a restart restored its
    // window, or the resume was skipped), so it must not promise a resume. A
    // failed resume and a blocked start keep their own words.
    let pauseNote: string | null = null;
    if (!toggling && !resumeFailed && !startBlockedReason) {
      // A low-memory pause only an earlier version wrote is held like the user's.
      if (suspendedBy === 'user' || suspendedBy === 'low_memory') pauseNote = t`Stays paused until resumed.`;
      else if (suspendedBy === 'auto') pauseNote = t`Paused while idle.`;
    }
    return (
      <>
        <div className="flex-1 min-h-0 flex">
          {!sidePanelExpanded && (
            <div className={`${sidePanelPresent ? 'w-1/2' : 'flex-1'} flex flex-col items-center justify-center gap-3 bg-surface/50`}>
              <button
                onClick={handleToggle}
                disabled={toggling}
                className="flex items-center gap-2.5 px-6 py-3 rounded-lg bg-accent/20 border border-accent/40 text-base text-accent-fg hover:bg-accent/30 transition-colors disabled:opacity-50"
              >
                {toggleIcon}
                {toggleLabel}
              </button>
              {pauseNote && (
                <p className="text-xs text-fg-muted text-center max-w-sm" data-testid="task-detail-pause-note">
                  {pauseNote}
                </p>
              )}
              {resumeFailed && onResetSession && (
                <div className="flex flex-col items-center gap-2 mt-1">
                  <p className="text-xs text-fg-muted text-center max-w-sm">
                    {resumeError || t`Session could not be resumed.`}
                  </p>
                  <button
                    onClick={onResetSession}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs text-fg-muted hover:text-fg hover:bg-surface-hover border border-edge-input transition-colors"
                  >
                    <RotateCcw size={14} />
                    <Trans>Reset session</Trans>
                  </button>
                </div>
              )}
            </div>
          )}
          {sidePanelElement}
        </div>
        <PreSpawnContextBar taskId={task.id} />
      </>
    );
  }

  // Side-panel-only view (no session, but Changes or the shell open). Uses
  // sidePanelPresent (not changesOpen) for parity with the active-session
  // branches above; the panel shows and hides instantly, with no exit animation
  // (see top of render).
  if (sidePanelPresent) {
    return (
      <>
        <div className="flex-1 min-h-0 flex">
          {!sidePanelExpanded && (
            <div className="w-1/2 min-h-0 overflow-y-auto">
              {task.description ? (
                <div className="px-4 py-4 space-y-2">
                  <MarkdownRenderer content={task.description} />
                  {labelsAndPriorityRow}
                  {attachmentStrip}
                </div>
              ) : (
                <div className="flex items-center justify-center h-full text-fg-disabled text-sm p-8">
                  <Trans>No active session</Trans>
                </div>
              )}
            </div>
          )}
          {sidePanelElement}
        </div>
        <PreSpawnContextBar taskId={task.id} />
      </>
    );
  }

  // Empty state
  if (!task.description && savedAttachments.length === 0) {
    return (
      <>
        <div className="flex-1 flex items-center justify-center text-fg-disabled text-sm p-8">
          <Trans>No active session. Drag this task into a column that starts an agent.</Trans>
        </div>
        <PreSpawnContextBar taskId={task.id} />
      </>
    );
  }

  // Description-only view (no session) and the transient pre-spawn window
  // where hasSessionContext is true but session.id has not arrived yet.
  // The flex-1 spacer keeps PreSpawnContextBar pinned to the bottom in both
  // cases so it never flashes at the top of the dialog while spawning.
  return (
    <>
      {descriptionBar}
      <div className="flex-1" />
      <PreSpawnContextBar taskId={task.id} />
    </>
  );
}
