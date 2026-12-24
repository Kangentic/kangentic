import { useState, useRef, useMemo, useEffect, useCallback, useId, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import { useCopyDisplayId } from './useCopyDisplayId';
import type { BrowserCrashKind } from '../../../../shared/browser/browser-crash';
import { X, Trash2, Pencil, LoaderCircle, ArrowDown, FolderGit2, FolderGit, GitPullRequest, GitCompare, ArrowRightLeft, ChevronRight, ChevronLeft, CirclePause, CirclePlay, CircleStop, Clock, SquareChevronRight, Archive, Inbox, Copy, Check, Globe, RefreshCw, PictureInPicture2, MessageSquare, AlignLeft, Search, Terminal, Wallpaper, Workflow as WorkflowIcon, Feather } from 'lucide-react';
import { usePopoverPosition } from '../../../hooks/usePopoverPosition';
import { ShortcutGlyph, SwimlaneIcon, shortcutIcon } from '../../../utils/swimlane-icons';
import { ActivityMark } from '../../ActivityMark';
import { HeaderActionButton } from '../../HeaderActionButton';
import { ArtifactsHeaderButton } from './ArtifactsHeaderButton';
import { useDesignerState } from '../../artifacts/artifact-agent-state';
import { Tooltip } from '../../Tooltip';
import { IconSlot } from '../../IconSlot';
import { IsolatedBadge } from '../../IsolatedBadge';
import { KebabMenu, KebabMenuItem, KebabMenuDivider } from '../../KebabMenu';
import { CommandSearchList } from './CommandSearchList';
import { useHeaderPillOverflow, type HeaderPillSpec } from './useHeaderPillOverflow';
import { MaximizeToggleButton } from '../dialog-maximize';
import { OS_DRAWS_WINDOW_CONTROLS, PopOutWindowControls } from '../../../pop-out/PopOutWindowControls';
import { useToastStore } from '../../../stores/toast-store';
import { useTaskDetailHost } from './task-detail-host';
import { shortRefLabel, useBaseRefKind } from '../../../hooks/useBaseRefKind';
import { useSessionStore } from '../../../stores/session-store';
import { useTerminalFindControl } from '../../../utils/terminal-find-registry';
import { openTaskConversation } from './open-task-conversation';
import { isLiveSessionStatus } from '../../../../shared/sessions/session-liveness';
import { prStatePresentation } from '../../../lib/pr-state';
import { usePrChecks, prFixCount } from '../../../hooks/usePrChecks';
import { useLinkOpener } from '../../../hooks/useLinkOpener';
import { IssueChip } from '../../issue-links/IssueChip';
import { IssueKebabItems } from '../../issue-links/IssueKebabItems';
import { requestIssueLinksFocus } from '../../issue-links/issue-links-focus';
import { IconBadge } from '../../IconBadge';
import { browserBadgeKind } from '../../browser/browser-badge-kind';
import { changesBadgeKind, useChangesFacts } from '../git/git-badge';
import { GitMenuItems } from '../git/GitMenuItems';
import { useGitActions, type GitActions, type GitCheckout } from '../git/useGitActions';
import { taskGitBase } from '../../../../shared/git/git-work-state';
import { asSentence, ipcFailureToastFields } from '../../../lib/ipc-error';
import { PromptsFlyout, PromptsPopover } from '../../board/PromptsMenu';
import { usePromptSender } from '../../../hooks/usePromptSender';
import type { Task, AgentCommand, ShortcutConfig, Swimlane } from '../../../../shared/types';

/**
 * The pause/resume button glyph. The pause stays centered and visible for a
 * running session; activity is encoded by the surrounding ring (the button
 * itself never changes its icon on hover). Branches in evaluation order:
 *   - toggling: a muted grey spinner (brief, sub-5s).
 *   - quiet: a still, muted ring. The agent it pauses has ended its turn and the
 *     task's Designer is busy, so nothing here needs the user yet (#1526).
 *   - active (thinking): a spinning active ring around the pause.
 *   - idle/permission:   a static attention ring around the pause.
 *   - queued: the clock.
 *   - launching (preparing/initializing): a muted grey spinner (matching the
 *     board card) - the agent has not started yet, so it is NOT active-green; it flips
 *     to the active ring once the session is running.
 *   - suspended: the resume control.
 */
export function PauseButtonIcon({
  toggling,
  isQueued,
  isThinking,
  isIdle,
  isSessionActive,
  isQuiet = false,
}: {
  toggling: boolean;
  isQueued: boolean;
  isThinking: boolean;
  isIdle: boolean;
  isSessionActive: boolean;
  /** Only the task's Designer is busy. */
  isQuiet?: boolean;
}): ReactNode {
  // One IconSlot wraps whatever the branching produces: these branches return different
  // element types, so a state change mid-press would otherwise destroy the node the press
  // landed on and Chromium would drop the click (see IconSlot). Clicking here also flips
  // `toggling`, so this button swaps its own icon by design.
  return <IconSlot size={20}>{pauseGlyph({ toggling, isThinking, isQueued, isIdle, isSessionActive, isQuiet })}</IconSlot>;
}

function pauseGlyph({
  toggling,
  isThinking,
  isQueued,
  isIdle,
  isSessionActive,
  isQuiet,
}: {
  toggling: boolean;
  isThinking: boolean;
  isQueued: boolean;
  isIdle: boolean;
  isSessionActive: boolean;
  isQuiet: boolean;
}): ReactNode {
  if (toggling) return <LoaderCircle size={18} className="animate-spin" />;

  // Active and idle/permission share one packaged mark, differing only by color and motion
  // (a rotating dashed arc vs a static ring), so the two states read as one visual language.
  //
  // Rendered at 20 in a 20px box, which is a pixel-for-pixel match for the lucide Circle +
  // hand-drawn bars this replaced: the packaged control ring is r=10 on a 20-unit ink box, so
  // 20 * (2*10+2)/24 draws the same 18.33px outer diameter, and its bars come out 2.0 x 8.0
  // with a 2.0 gap against the old fixed 2 x 8 / 2. No size compensation is needed - and none
  // should be reintroduced, since ring and bars are now one SVG that scales together.
  if (isThinking || isIdle) {
    return (
      <ActivityMark
        mark={isThinking ? 'control-pause-working' : 'control-pause-idle'}
        size={20}
        className={isThinking ? 'text-active' : isQuiet ? 'text-fg-muted' : 'text-attention'}
      />
    );
  }

  if (isQueued) return <Clock size={18} />;
  // Launching (preparing/initializing): a muted grey spinner matching the board
  // card's loading indicator. The agent has not started yet, so it is NOT active-green;
  // once the session is running the engine seeds 'thinking' and this flips to the
  // active ring. Suspended -> the resume control.
  if (isSessionActive) {
    return <LoaderCircle size={18} className="animate-spin text-fg-muted" />;
  }
  return <CirclePlay size={18} />;
}

interface TaskDetailHeaderProps {
  task: Task;
  onClose: () => void;
  setIsEditing: (editing: boolean) => void;
  canToggle: boolean;
  isSessionActive: boolean;
  isQueued: boolean;
  /** Running and the agent is working on its own - active spinner rest face. */
  isThinking: boolean;
  /** Running and the agent needs the user - attention envelope rest face. */
  isIdle: boolean;
  /** Its own turn ended, rather than stopping to ask something. */
  turnEnded: boolean;
  isArchived: boolean;
  isIsolated: boolean;
  toggling: boolean;
  onToggle: () => void;
  onCommandSelect: (command: AgentCommand) => void;
  onArchive: () => void;
  onSendToBacklog: () => void;
  onDelete: () => void;
  onMoveTo: (targetSwimlaneId: string) => void;
  moveTargets: Swimlane[];
  /** Every runnable shortcut, shown as a header pill and as a ... menu row (#1403). */
  headerShortcuts: ShortcutConfig[];
  executeShortcut: (action: ShortcutConfig) => void;
  projectPath: string | null;
  canShowChanges: boolean;
  /** The window is on screen: not parked, and not held for another project. */
  windowShowing: boolean;
  changesOpen: boolean;
  onToggleChanges: () => void;
  /** The task can have a shell beside its agent (#1302): not Done, not archived. */
  canShowShell: boolean;
  /** The shell pane is showing, which needs its shell to be live. */
  shellOpen: boolean;
  onToggleShell: () => void;
  canShowBrowser: boolean;
  browserOpen: boolean;
  onToggleBrowser: () => void;
  /** The Artifacts view covers the window body (#1370). */
  artifactsOpen: boolean;
  onToggleArtifacts: () => void;
  /** The project the task's artifacts and its Designer belong to, which a retained window keeps. */
  artifactsProjectId: string | null;
  /** A page is on for the task (showing, hidden, parked, or offscreen). */
  browserAlive: boolean;
  /** That page stopped, and why: the badge turns red and the tip says so. */
  browserCrash?: BrowserCrashKind;
  /** An agent is driving that page: the run, held across the gaps between its calls. */
  browserDriving: boolean;
  /** The user's Close: discard the guest and free its memory (never the pill's hide). */
  onCloseBrowser: () => void;
  canShowDescription?: boolean;
  descriptionPeekOpen?: boolean;
  onToggleDescription?: () => void;
  /** The task is in a workflow: the Workflow panel can open. */
  canShowWorkflow?: boolean;
  workflowPanelOpen?: boolean;
  onToggleWorkflow?: () => void;
  isMaximized: boolean;
  onToggleMaximized: () => void;
  /** When provided (the window is tiled), render a "pop out" control that floats
   *  this pane out of the tiling - the only reliable undock in a full layout. */
  onUndock?: () => void;
  /** The task window's own "Open in new window" button, the same one its edit form's bar draws. */
  popOutButton?: ReactNode;
  /** The window is an OS window of its own, so the header ends in that window's controls. */
  ownsOsWindow?: boolean;
}

export function TaskDetailHeader({
  task,
  onClose,
  setIsEditing,
  canToggle,
  isSessionActive,
  isQueued,
  isThinking,
  isIdle,
  turnEnded,
  isArchived,
  isIsolated,
  toggling,
  onToggle,
  onCommandSelect,
  onArchive,
  onSendToBacklog,
  onDelete,
  onMoveTo,
  moveTargets,
  headerShortcuts,
  executeShortcut,
  projectPath,
  canShowChanges,
  windowShowing,
  changesOpen,
  onToggleChanges,
  canShowShell,
  shellOpen,
  onToggleShell,
  canShowBrowser,
  browserOpen,
  onToggleBrowser,
  artifactsOpen,
  onToggleArtifacts,
  artifactsProjectId,
  browserAlive,
  browserCrash,
  browserDriving,
  onCloseBrowser,
  canShowDescription = false,
  descriptionPeekOpen = false,
  onToggleDescription,
  canShowWorkflow = false,
  workflowPanelOpen = false,
  onToggleWorkflow,
  isMaximized,
  onToggleMaximized,
  onUndock,
  popOutButton,
  ownsOsWindow = false,
}: TaskDetailHeaderProps) {
  const { t } = useLingui();
  const headerRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const trailingRef = useRef<HTMLDivElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  const titleSpanRef = useRef<HTMLSpanElement>(null);
  const { projectId: hostProjectId, canOpenConversation, config: { defaultBaseBranch } } = useTaskDetailHost();
  const { copied: displayIdCopied, copy: copyDisplayId } = useCopyDisplayId(task.display_id);
  // What an agent could fix on the PR, for the Changes button's badge and tip. Shares
  // one read with the Changes panel's Pull request section (usePrChecks' cache).
  const { checks: prChecks } = usePrChecks(task, hostProjectId ?? null);
  const prFixes = prFixCount(task, prChecks);

  // Conversation availability, for disabling the pill/kebab item rather than
  // letting a click resolve to nothing. A running or queued session means
  // history is already known synchronously. A paused or ended row proves
  // nothing: after a restart a paused task's row is a placeholder with no
  // session record behind it (GitHub #822), so the list decides, checked once
  // per task. The row's id is read in any state: the find bar follows it, and
  // a row replaced by another (a placeholder by a real start) re-checks.
  const taskSessionId = useSessionStore((state) => state._sessionByTaskId.get(task.id)?.id ?? null);
  const liveSessionRunning = useSessionStore((state) => {
    const session = state._sessionByTaskId.get(task.id);
    return session ? isLiveSessionStatus(session.status) : false;
  });
  // The answer is stored with the key it was checked for and derived from it,
  // so a change of task or host reads as "unknown" (false) at once, with no
  // effect having to clear the previous answer first.
  const historyKey = JSON.stringify([task.id, hostProjectId || null]);
  const [historicalConversation, setHistoricalConversation] = useState<{ key: string; available: boolean } | null>(null);
  const historicalConversationAvailable = historicalConversation?.key === historyKey && historicalConversation.available;
  // A running session writes its record as it starts, so it stands as the
  // answer until the list replaces it. Without this, the pill went disabled
  // for one list round trip every time a running session paused or exited.
  if (liveSessionRunning && !historicalConversationAvailable) {
    setHistoricalConversation({ key: historyKey, available: true });
  }
  useEffect(() => {
    if (liveSessionRunning) return;
    let cancelled = false;
    window.electronAPI.transcripts
      .listSessions(task.id, hostProjectId || null)
      .then((list) => { if (!cancelled) setHistoricalConversation({ key: historyKey, available: list.length > 0 }); })
      // report-ok: main's IPC wrap reports a handler's rejection, and the Conversation pill
      // reads as unavailable.
      .catch(() => { if (!cancelled) setHistoricalConversation({ key: historyKey, available: false }); });
    return () => { cancelled = true; };
  }, [task.id, taskSessionId, liveSessionRunning, hostProjectId, historyKey]);
  const conversationAvailable = liveSessionRunning || historicalConversationAvailable;
  const terminalFind = useTerminalFindControl(taskSessionId);

  // The checkout's git state and the actions on it. One read is shared with the
  // Changes panel's line, and this window's menu opens the same dialogs.
  const checkout = useMemo<GitCheckout | null>(() => (projectPath ? {
    target: { kind: 'task', taskId: task.id },
    projectId: hostProjectId || null,
    projectPath,
    worktreePath: task.worktree_path,
    baseBranch: taskGitBase(task, defaultBaseBranch || 'main'),
    task,
    sessionId: taskSessionId,
  } : null), [projectPath, hostProjectId, task, defaultBaseBranch, taskSessionId]);
  const git = useGitActions(canShowChanges ? checkout : null, windowShowing);
  // A green check only for an open pull request ready to merge: the one success state worth a badge.
  const prReady = task.pr_state === 'open' && task.pr_merge_readiness === 'ready';
  const changesBadge = changesBadgeKind(prFixes, prReady, git.state);
  const changesFacts = useChangesFacts(prFixes, prReady, git.state);

  // Artifacts view toggle (#1370): the task's local pages and canvases, and its
  // linked artifacts, over the whole window body. Its badge is the task's Designer.
  const designerState = useDesignerState(artifactsProjectId, task.id);
  const designerRuns = designerState !== null;
  const artifactsButton = <ArtifactsHeaderButton open={artifactsOpen} onToggle={onToggleArtifacts} designerState={designerState} />;
  // Quick-access pills, highest priority collapses LAST. The title is reserved only
  // up to a ~50ch floor (useHeaderPillOverflow); these compete for whatever is left
  // above the floor. Among the built-in defaults the order is Conversation ->
  // Browser -> Changes -> Folder (Conversation drops first), with Artifacts after
  // Folder while a Designer runs and before Browser otherwise. Custom header
  // shortcuts rank LOWEST (priority 10), so they fold BEFORE any built-in default -
  // an unbounded number of shortcuts can never bury the defaults. A folded pill /
  // header shortcut that is not already a menu item folds into the kebab (Commands,
  // Open folder, and View conversation all have kebab entries). Commands is
  // kebab-only (no header pill) - it is a menu, not a one-tap toggle.
  // A saved prompt goes to the task's agent, or is held for its next one. Main
  // refuses a Done or archived task, which is exactly when there is no shell either.
  const canSendPrompt = canShowShell && projectPath !== null;
  const promptSender = usePromptSender();
  const sendPrompt = (promptId: string): void => promptSender.toTask(task.id, promptId, hostProjectId || null);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const promptsAnchorRef = useRef<HTMLDivElement>(null);
  const promptsMenuId = useId();
  const closePrompts = useCallback((refocusTrigger: boolean) => {
    setPromptsOpen(false);
    // Escape or Tab hands the keyboard back to the button that opened the menu.
    if (refocusTrigger) promptsAnchorRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, []);
  const hasIssues = (task.issue_links?.length ?? 0) > 0;
  const pillSpecs = useMemo<HeaderPillSpec[]>(() => {
    const specs: HeaderPillSpec[] = [];
    // The Artifacts view (#1370), on every task: it is where an agent's pages
    // and canvases show, where a person starts one, and where the task's links
    // are listed. It replaced the header's link menu. It folds after Conversation
    // and before Browser: on every task, a higher rank takes the room of a button
    // the task already had. While a Designer runs it folds last, because with the
    // view closed its badge is the task window's only sign of what the Designer is
    // doing (#1509). With the view open too, so opening it never moves the header.
    specs.push({ id: 'artifacts-view', priority: designerRuns ? 45 : 19 });
    if (terminalFind.available) specs.push({ id: 'find', priority: 22 });
    if (task.worktree_path || projectPath) specs.push({ id: 'folder', priority: 40 });
    // A workflow task's route and blockers, kept above Changes: it is the one
    // view a blocked task in To Do has to offer.
    if (canShowWorkflow && onToggleWorkflow) specs.push({ id: 'workflow', priority: 35 });
    if (canShowChanges) specs.push({ id: 'changes', priority: 30 });
    if (canShowShell) specs.push({ id: 'shell', priority: 25 });
    if (canShowBrowser) specs.push({ id: 'browser', priority: 20 });
    // The task's issues (#1317): folds after Conversation, into the menu's own issue items.
    if (hasIssues) specs.push({ id: 'issues', priority: 19 });
    if (canOpenConversation) specs.push({ id: 'conversation', priority: 18 });
    if (canSendPrompt) specs.push({ id: 'prompts', priority: 17 });
    for (const action of headerShortcuts) {
      specs.push({ id: `shortcut:${action.id ?? action.label}`, priority: 10 });
    }
    return specs;
  }, [designerRuns, terminalFind.available, task.worktree_path, projectPath, canShowWorkflow, onToggleWorkflow, canShowChanges, canShowShell, canShowBrowser, hasIssues, canOpenConversation, canSendPrompt, headerShortcuts]);

  const hiddenPillIds = useHeaderPillOverflow(headerRef, leadingRef, trailingRef, titleSpanRef, pillsRef, pillSpecs);
  const showPill = (id: string) => !hiddenPillIds.has(id);


  return (
    <div ref={headerRef} className="flex items-center gap-3 px-4 h-[54px] min-w-0">
      {/* Leading cluster: pause / id. flex-shrink-0 so it never compresses, and
          so it measures as one unit for the overflow calc. Priority is not here:
          it shows in the description's pill row, ahead of the labels. A card draws
          it in its title row instead (#1146). */}
      <div ref={leadingRef} className="flex items-center gap-3 flex-shrink-0">
      {/* Pause / Resume toggle */}
      {canToggle && (
        <Tooltip label={toggling ? t`Working...` : isQueued ? t`Queued (click to pause)` : isSessionActive ? t`Pause session` : t`Resume session`}>
          <button
            onClick={onToggle}
            disabled={toggling}
            data-testid="header-toggle-session-btn"
            data-session-state={toggling ? 'toggling' : isQueued ? 'queued' : isSessionActive ? 'active' : 'suspended'}
            className={`inline-flex items-center justify-center p-1 rounded-full transition-colors flex-shrink-0 disabled:cursor-not-allowed ${
              toggling
                ? 'text-fg-muted'
                : isQueued
                  ? 'text-fg-muted hover:bg-surface-hover'
                  : isSessionActive
                    ? 'text-active hover:bg-surface-hover'
                    : 'text-fg-faint hover:bg-surface-hover hover:text-fg-tertiary'
            }`}
            aria-label={isSessionActive || isQueued ? t`Pause session` : t`Resume session`}
          >
            <PauseButtonIcon
              toggling={toggling}
              isQueued={isQueued}
              isThinking={isThinking}
              isIdle={isIdle}
              isSessionActive={isSessionActive}
              isQuiet={turnEnded && (designerState === 'working' || designerState === 'asking')}
            />
          </button>
        </Tooltip>
      )}

      {/* Display ID - clickable to copy */}
      <Tooltip label={t`Copy task ID`}>
        <button
          type="button"
          className="group/copyid flex items-center gap-1 text-sm font-mono text-fg-muted hover:text-fg-secondary transition-colors flex-shrink-0"
          data-testid="task-display-id"
          onClick={copyDisplayId}
        >
          {displayIdCopied
            ? <Check size={12} className="text-green-400" />
            : <Copy size={12} className="text-fg-disabled group-hover/copyid:text-fg-secondary transition-colors" />
          }
          #{task.display_id}
        </button>
      </Tooltip>
      </div>

      {/* Title - the overflow calc reserves only a ~50ch floor (not the full
          width), so quick-action pills reclaim the space above the floor. Because
          this h2 is flex-1, on a wide window the title shows in FULL and only
          truncates toward the floor once the pills need the room. The hard
          min-w-[64px] keeps it from fully vanishing in a tiny tiled pane. The
          inner span is content-sized, so its scrollWidth is the title's natural
          width (read by useHeaderPillOverflow). The tip carries the full title;
          the heading already reads it, so the tip is not read a second time. */}
      <Tooltip label={task.title} describe={false}>
        <h2 className="text-base font-semibold text-fg truncate flex-1 min-w-[64px] flex items-center gap-2">
          <span ref={titleSpanRef} className="truncate" data-testid="task-title-text">{task.title}</span>
          {isArchived && (
            <Tooltip label={t`This task is archived. It does not appear on the board.`}>
              <span data-no-drag className="flex-shrink-0 inline-flex items-center gap-1 text-[11px] text-fg-disabled bg-surface-hover/60 border border-edge/40 rounded px-1.5 py-0.5">
                {t({ message: 'Archived', context: 'task status' })}
              </span>
            </Tooltip>
          )}
          {isIsolated && <IsolatedBadge data-no-drag data-testid="task-detail-isolated-badge" />}
        </h2>
      </Tooltip>

      {/* Quick-access pills - progressively fold into the kebab as the window
          narrows (useHeaderPillOverflow). Hidden for archived tasks; the title then
          fills the row. Each pill is wrapped so the overflow calc can measure it via
          `data-pill-id`. */}
      {/* A completed task's strip opens the view, which then covers it: the way back. */}
      {isArchived && artifactsOpen && artifactsButton}
      {!isArchived && (
        <div ref={pillsRef} className="flex items-center gap-3 flex-shrink-0">
          {showPill('artifacts-view') && (
            <div data-pill-id="artifacts-view" className="flex-shrink-0">{artifactsButton}</div>
          )}

          {/* Find in terminal: opens the find bar on this task's terminal. Absent
              while the task has no terminal in this window. */}
          {showPill('find') && terminalFind.available && (
            <div data-pill-id="find" className="flex-shrink-0">
              <HeaderActionButton
                icon={Search}
                onClick={terminalFind.toggle}
                active={terminalFind.open}
                tip={t`Find in terminal`}
                keys="terminal.find"
                testId="terminal-find-toggle"
              />
            </div>
          )}

          {/* Open folder pill - icon-only. The FolderGit2 (worktree) vs FolderGit
              (no worktree) glyph signals worktree-vs-project at a glance; the
              tooltip names the action, not the branch it's based on (that's a
              Changes-panel concern). (Commands is kebab-only - it is a menu,
              not a one-tap toggle, so it does not earn a header slot.) */}
          {showPill('folder') && (task.worktree_path || projectPath) && (
            <div data-pill-id="folder" className="flex-shrink-0">
              <HeaderActionButton
                icon={task.worktree_path ? FolderGit2 : FolderGit}
                onClick={() => window.electronAPI.shell.openPath(task.worktree_path ?? projectPath!)}
                tip={task.worktree_path ? t`Open Worktree` : t`Open Folder`}
                ariaLabel={task.worktree_path ? t`Open worktree folder` : t`Open project folder`}
                testId="branch-pill"
              />
            </div>
          )}

          {/* Changes toggle pill */}
          {showPill('changes') && canShowChanges && (
            <div data-pill-id="changes" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={GitCompare}
                onClick={onToggleChanges}
                active={changesOpen}
                tip={changesOpen ? t`Hide changes` : t`Show changes`}
                keys="taskDetail.toggleChanges"
                // The badge is decorative; the tip says each fact in words.
                facts={changesFacts}
                ariaLabel={t`Toggle changes`}
                testId="changes-toggle"
              />
              {/* One badge, the most important fact: problems on the PR, then files
                  not committed, then commits on no remote. With the panel open too:
                  the ring stands it clear of the button's accent fill. */}
              {changesBadge && <IconBadge kind={changesBadge} testId="changes-toggle-badge" />}
            </div>
          )}

          {/* Shell toggle pill (#1302). No badge: the shell is always attached. */}
          {showPill('shell') && canShowShell && (
            <div data-pill-id="shell" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={Terminal}
                onClick={onToggleShell}
                active={shellOpen}
                tip={shellOpen ? t`Hide shell` : t`Show shell`}
                keys="taskDetail.toggleShell"
                ariaLabel={t`Toggle shell`}
                testId="shell-toggle"
              />
            </div>
          )}

          {/* Browser toggle pill */}
          {showPill('browser') && canShowBrowser && (
            <div data-pill-id="browser" className="relative flex-shrink-0">
              <HeaderActionButton
                icon={Globe}
                onClick={onToggleBrowser}
                active={browserOpen}
                tip={browserOpen ? t`Hide browser` : t`Show browser`}
                keys="taskDetail.toggleBrowser"
                // Hiding is not closing: the page stays loaded, which the name does not say.
                // A stopped page says why, ahead of either (task #1226, browser decision 48). The badge is
                // `aria-hidden`, so a drive is said here too.
                detail={browserCrash === 'out-of-memory'
                  ? t`Page ran out of memory`
                  : browserCrash === 'crashed'
                    ? t`Page crashed`
                    : browserDriving
                      ? t`Agent is driving`
                      : browserAlive ? t`Page kept` : undefined}
                ariaLabel={t`Toggle browser`}
                testId="browser-toggle"
              />
              {/* A page is on for this task, in ANY state (showing, hidden, parked, or
                  offscreen), costing memory until Close browser or the idle sweep ends
                  it. A pulsing green Play while an agent drives it and a still green
                  clock while none does, the Artifacts badge's own rule (#1518). Red and
                  still while the page has stopped, which a hidden or parked pane's cover
                  cannot show. */}
              {browserAlive && (
                <IconBadge
                  kind={browserBadgeKind(browserCrash, browserDriving)}
                  testId="browser-toggle-alive"
                />
              )}
            </div>
          )}

          {/* Issues: the task's linked tracker issues (#1317), before Artifacts,
              with the first tracker's mark. One opens on a click; several open
              a menu. Absent for a task with none. */}
          {showPill('issues') && hasIssues && (
            <div data-pill-id="issues" className="flex-shrink-0">
              <IssueChip
                task={task}
                variant="header"
                onEdit={() => { requestIssueLinksFocus(task.id); setIsEditing(true); }}
                testId="issues-button"
              />
            </div>
          )}

          {/* Conversation pill - opens the read-only transcript viewer for this
              task's newest session (also in the kebab as "View conversation").
              Disabled (muted) when the task has no session, live or historical,
              and absent where the host cannot show the viewer. */}
          {showPill('conversation') && canOpenConversation && (
            <div data-pill-id="conversation" className="flex-shrink-0">
              <HeaderActionButton
                icon={MessageSquare}
                onClick={() => void openTaskConversation(task.id, hostProjectId || null)}
                disabled={!conversationAvailable}
                tip={t`View conversation`}
                disabledReason={t`No conversation history for this task yet`}
                testId="conversation-pill"
              />
            </div>
          )}

          {/* Prompts: a saved prompt sent to this task's agent, or held for its
              next one. Folds into the kebab's Prompts flyout. */}
          {showPill('prompts') && canSendPrompt && (
            <div ref={promptsAnchorRef} data-pill-id="prompts" className="flex-shrink-0">
              <HeaderActionButton
                icon={Feather}
                onClick={() => setPromptsOpen(!promptsOpen)}
                expanded={promptsOpen}
                tipEnabled={!promptsOpen}
                tip={t`Send a saved prompt`}
                ariaLabel={t`Prompts`}
                testId="task-prompts-button"
              />
              <PromptsPopover
                open={promptsOpen}
                onClose={closePrompts}
                triggerRef={promptsAnchorRef}
                menuId={promptsMenuId}
                projectPath={projectPath}
                onPick={(promptId) => { setPromptsOpen(false); sendPrompt(promptId); }}
                testId="task-prompts-menu"
                optionTestIdPrefix="task-prompt-option"
              />
            </div>
          )}

          {/* Workflow panel toggle pill, last of the built-in pills (board 9),
              beside the window's own controls. Its fold priority stays above
              Changes (pillSpecs), whatever its place in the row. */}
          {showPill('workflow') && canShowWorkflow && onToggleWorkflow && (
            <div data-pill-id="workflow" className="flex-shrink-0">
              <HeaderActionButton
                icon={WorkflowIcon}
                onClick={onToggleWorkflow}
                active={workflowPanelOpen}
                tip={workflowPanelOpen ? t`Hide workflow` : t`Show workflow`}
                ariaLabel={t`Toggle workflow`}
                testId="workflow-toggle"
              />
            </div>
          )}

          {/* Shortcut header pills */}
          {headerShortcuts.map((action) => {
            if (!showPill(`shortcut:${action.id ?? action.label}`)) return null;
            const ActionIcon = shortcutIcon(action.icon);
            return (
              <div
                key={action.id ?? action.label}
                data-pill-id={`shortcut:${action.id ?? action.label}`}
                className="flex-shrink-0"
              >
                <HeaderActionButton
                  icon={ActionIcon}
                  onClick={() => executeShortcut(action)}
                  tip={action.command}
                  label={action.label}
                  testId={`shortcut-pill-${action.label.toLowerCase().replace(/\s+/g, '-')}`}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Trailing controls: overflow menu + divider + undock (tiled) + pop-out + maximize +
          close. flex-shrink-0 and measured as one unit so it is always reserved. */}
      <div ref={trailingRef} className="flex items-center gap-3 flex-shrink-0">
        {/* Actions */}
        <KebabMenu>
          {(close) => (
            <TaskDetailKebabItems
              task={task}
              close={close}
              setIsEditing={setIsEditing}
              canToggle={canToggle}
              isSessionActive={isSessionActive}
              isArchived={isArchived}
              toggling={toggling}
              onToggle={onToggle}
              onCommandSelect={onCommandSelect}
              onArchive={onArchive}
              onSendToBacklog={onSendToBacklog}
              onDelete={onDelete}
              onMoveTo={onMoveTo}
              moveTargets={moveTargets}
              menuShortcuts={headerShortcuts}
              executeShortcut={executeShortcut}
              projectPath={projectPath}
              onSendPrompt={canSendPrompt ? sendPrompt : undefined}
              canShowChanges={canShowChanges}
              changesOpen={changesOpen}
              onToggleChanges={onToggleChanges}
              canShowShell={canShowShell}
              shellOpen={shellOpen}
              onToggleShell={onToggleShell}
              canShowBrowser={canShowBrowser}
              browserOpen={browserOpen}
              onToggleBrowser={onToggleBrowser}
              artifactsOpen={artifactsOpen}
              onToggleArtifacts={onToggleArtifacts}
              browserAlive={browserAlive}
              onCloseBrowser={onCloseBrowser}
              git={git}
              pullBase={task.base_branch || defaultBaseBranch || 'main'}
              canShowDescription={canShowDescription}
              descriptionPeekOpen={descriptionPeekOpen}
              onToggleDescription={onToggleDescription}
              canShowWorkflow={canShowWorkflow}
              workflowPanelOpen={workflowPanelOpen}
              onToggleWorkflow={onToggleWorkflow}
              conversationAvailable={conversationAvailable}
              terminalFindAvailable={terminalFind.available}
              terminalFindOpen={terminalFind.open}
              onToggleTerminalFind={terminalFind.toggle}
            />
          )}
        </KebabMenu>

        {/* Divider + Pop out of tiling (tiled only) + Open in new window + Maximize + Close */}
        {!(ownsOsWindow && OS_DRAWS_WINDOW_CONTROLS) && <div className="w-px h-5 bg-surface-hover flex-shrink-0" data-testid="task-detail-controls-divider" />}
        {onUndock && (
          <Tooltip label={t`Pop out of tiling`}>
            <button
              onClick={onUndock}
              data-testid="task-detail-undock"
              aria-label={t`Pop out of tiling`}
              className="p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors flex-shrink-0"
            >
              <PictureInPicture2 size={16} />
            </button>
          </Tooltip>
        )}
        {ownsOsWindow ? <PopOutWindowControls onClose={onClose} /> : (
          <>
            {popOutButton}
            <MaximizeToggleButton
              isMaximized={isMaximized}
              onToggle={onToggleMaximized}
              testId="task-detail-maximize"
            />
            <Tooltip label={t({ message: 'Close', context: 'button' })} keys="panel.close">
              <button
                onClick={onClose}
                data-testid="task-detail-close"
                aria-label={t({ message: 'Close', context: 'button' })}
                className="p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors flex-shrink-0"
              >
                <X size={16} />
              </button>
            </Tooltip>
          </>
        )}
      </div>
      {git.dialogs}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kebab menu items (extracted to keep header component clean)
// ---------------------------------------------------------------------------

interface TaskDetailKebabItemsProps {
  task: Task;
  close: () => void;
  setIsEditing: (editing: boolean) => void;
  canToggle: boolean;
  isSessionActive: boolean;
  isArchived: boolean;
  toggling: boolean;
  onToggle: () => void;
  onCommandSelect: (command: AgentCommand) => void;
  onArchive: () => void;
  onSendToBacklog: () => void;
  onDelete: () => void;
  onMoveTo: (targetSwimlaneId: string) => void;
  moveTargets: Swimlane[];
  menuShortcuts: ShortcutConfig[];
  executeShortcut: (action: ShortcutConfig) => void;
  projectPath: string | null;
  /** Sends a saved prompt to the task's agent; absent where none can be sent (Done, archived). */
  onSendPrompt?: (promptId: string) => void;
  canShowChanges: boolean;
  changesOpen: boolean;
  onToggleChanges: () => void;
  canShowShell: boolean;
  shellOpen: boolean;
  onToggleShell: () => void;
  canShowBrowser: boolean;
  browserOpen: boolean;
  onToggleBrowser: () => void;
  /** The Artifacts view covers the window body (#1370). */
  artifactsOpen: boolean;
  onToggleArtifacts: () => void;
  browserAlive: boolean;
  onCloseBrowser: () => void;
  git: GitActions;
  /** What "Pull from" pulls: the base main's own pull uses (`resolveEffectiveBaseBranch`). */
  pullBase: string;
  canShowDescription?: boolean;
  descriptionPeekOpen?: boolean;
  onToggleDescription?: () => void;
  canShowWorkflow?: boolean;
  workflowPanelOpen?: boolean;
  onToggleWorkflow?: () => void;
  /** Whether this task has any session (live or historical) to view. Disables
   *  the "View conversation" item rather than letting it resolve to nothing. */
  conversationAvailable: boolean;
  /** This task's terminal is in this window, so the find bar can open. */
  terminalFindAvailable: boolean;
  terminalFindOpen: boolean;
  onToggleTerminalFind: () => void;
}

function TaskDetailKebabItems({
  task,
  close,
  setIsEditing,
  canToggle,
  isSessionActive,
  isArchived,
  toggling,
  onToggle,
  onCommandSelect,
  onArchive,
  onSendToBacklog,
  onDelete,
  onMoveTo,
  moveTargets,
  menuShortcuts,
  executeShortcut,
  projectPath,
  onSendPrompt,
  canShowChanges,
  changesOpen,
  onToggleChanges,
  canShowShell,
  shellOpen,
  onToggleShell,
  conversationAvailable,
  terminalFindAvailable,
  terminalFindOpen,
  onToggleTerminalFind,
  canShowBrowser,
  browserOpen,
  onToggleBrowser,
  artifactsOpen,
  onToggleArtifacts,
  browserAlive,
  onCloseBrowser,
  git,
  pullBase,
  canShowDescription = false,
  descriptionPeekOpen = false,
  onToggleDescription,
  canShowWorkflow = false,
  workflowPanelOpen = false,
  onToggleWorkflow,
}: TaskDetailKebabItemsProps) {
  const { t } = useLingui();
  const [showMoveSubmenu, setShowMoveSubmenu] = useState(false);
  const [showCommandsSubmenu, setShowCommandsSubmenu] = useState(false);
  // Open pull request opens the way the PR pill does: the chosen browser, or the other on Ctrl or Cmd.
  const linkOpener = useLinkOpener(task.id);
  const [linkingPr, setLinkingPr] = useState(false);
  const [updatingFromBase, setUpdatingFromBase] = useState(false);
  const { projectId: hostProjectId, canOpenConversation } = useTaskDetailHost();
  // A tag or a commit base does not move, so there is nothing to update from.
  const taskBase = task.base_branch ?? '';
  const baseRef = useBaseRefKind(taskBase, hostProjectId || null, Boolean(task.worktree_path) && taskBase.trim() !== '');
  const shortBase = shortRefLabel(taskBase, baseRef?.kind);
  const pullBaseLabel = shortRefLabel(pullBase, baseRef?.kind);
  const canPull = Boolean(task.worktree_path) && !isArchived;
  const hasGitGroup = canPull || Boolean(task.pr_url) || task.pr_number != null || git.available.commit || git.available.push !== null
    || git.available.pullPullRequest || git.available.createPullRequest;
  const fixedBaseReason = baseRef?.kind === 'tag'
    ? t`The base is the tag ${shortBase}, which does not move`
    : baseRef?.kind === 'commit'
      ? t`The base is the commit ${shortBase}, which does not move`
      : null;

  const handleUpdateFromBase = async () => {
    if (updatingFromBase) return;
    setUpdatingFromBase(true);
    try {
      const result = await window.electronAPI.tasks.updateFromBase({ taskId: task.id }, hostProjectId || null);
      const toast = useToastStore.getState();
      switch (result.status) {
        case 'fixed-base': {
          // The menu item is disabled for a fixed base, so this is a base that
          // turned into one after the menu opened (an MCP update).
          const baseLabel = shortRefLabel(result.baseBranch, result.baseKind);
          toast.addToast({
            title: t`Nothing to pull`,
            message: result.baseKind === 'tag'
              ? t`The base is the tag ${baseLabel}, which does not move.`
              : t`The base is the commit ${baseLabel}, which does not move.`,
            variant: 'info',
          });
          break;
        }
        case 'updated': {
          const baseBranch = result.baseBranch;
          const commitCount = result.commitCount;
          toast.addToast({
            title: t`Pulled from ${baseBranch}`,
            message: t`Fast-forwarded ${plural(commitCount, { one: '# commit', other: '# commits' })}.`,
            variant: 'success',
          });
          break;
        }
        case 'already-up-to-date': {
          const baseBranch = result.baseBranch;
          toast.addToast({ title: t`Already up to date`, message: t`Nothing new on ${baseBranch}.`, variant: 'info' });
          break;
        }
        case 'cannot-ff':
          toast.addToast({
            title: t`Can't fast-forward`,
            message: t`Rebase or merge it in the session instead.`,
            variant: 'warning',
          });
          break;
        case 'dirty-tree': {
          const baseBranch = result.baseBranch;
          toast.addToast({
            title: t`Can't pull from ${baseBranch}`,
            message: t`The worktree has uncommitted changes.`,
            variant: 'warning',
          });
          break;
        }
        case 'fetch-failed': {
          const baseBranch = result.baseBranch;
          // A git line, shown as main wrote it.
          const fetchReason = (result.reason.split('\n')[0] ?? '').trim();
          toast.addToast({
            title: t`Couldn't fetch ${baseBranch}`,
            message: fetchReason ? asSentence(fetchReason) : t`Git could not reach origin.`,
            variant: 'warning',
          });
          break;
        }
        case 'no-remote': {
          const baseBranch = result.baseBranch;
          toast.addToast({
            title: t`No origin remote`,
            message: t`There is no remote to fetch ${baseBranch} from.`,
            variant: 'info',
          });
          break;
        }
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: t`Couldn't pull`,
        ...ipcFailureToastFields(error),
        variant: 'warning',
      });
    } finally {
      setUpdatingFromBase(false);
    }
  };

  const handleRefreshPr = async () => {
    if (linkingPr) return;
    setLinkingPr(true);
    try {
      const result = await window.electronAPI.tasks.resolvePr(task.id, hostProjectId || null);
      if (result.reason === 'resolver-unavailable') {
        // Prefer the resolver's own message: it names the actual reason (which
        // CLI, which host, or that no connector owns this remote at all). The
        // hardcoded gh wording told an Azure DevOps user to run `gh auth login`
        // when gh was installed and working. Mirrors task-commands.ts.
        useToastStore.getState().addToast({
          title: t`Couldn't refresh pull request`,
          // result.message is the resolver's own text, shown as main wrote it.
          message: result.message ? asSentence(result.message) : t`None is available for this repository.`,
          variant: 'error',
        });
      } else if (result.reason === 'transient-error') {
        useToastStore.getState().addToast({
          title: t`PR host unreachable`,
          message: result.message ? asSentence(result.message) : t`Try again in a moment.`,
          variant: 'error',
        });
      } else if (result.linked && result.task?.pr_number != null) {
        // The same word the card's chip shows, so a refresh that changed only
        // the merge verdict still reports a visible result ("blocked", not a
        // second "open"). A null state falls back to "open" as before.
        const chipWord = prStatePresentation(result.task.pr_state, result.task.pr_merge_readiness).label
          || t({ message: 'open', context: 'pull request state' });
        useToastStore.getState().addToast({
          title: t`PR linked`,
          message: `#${result.task.pr_number} (${chipWord.charAt(0).toUpperCase()}${chipWord.slice(1)})`,
          variant: 'success',
        });
      } else {
        const searchedBranch = task.branch_name ?? task.pushed_branch;
        useToastStore.getState().addToast({
          title: t`No PR found`,
          message: searchedBranch ? t`Nothing matches branch "${searchedBranch}".` : t`Nothing matches this task.`,
          variant: 'info',
        });
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: t`Couldn't resolve PR`,
        ...ipcFailureToastFields(error, t`The PR host returned an error.`),
        variant: 'error',
      });
    } finally {
      setLinkingPr(false);
    }
  };

  const commandsFlyoutTriggerRef = useRef<HTMLDivElement>(null);
  const commandsFlyoutRef = useRef<HTMLDivElement>(null);
  const moveFlyoutTriggerRef = useRef<HTMLDivElement>(null);
  const moveFlyoutRef = useRef<HTMLDivElement>(null);

  const { placement: commandsFlyoutPlacement } = usePopoverPosition(commandsFlyoutTriggerRef, commandsFlyoutRef, showCommandsSubmenu, { mode: 'flyout' });
  const { placement: moveFlyoutPlacement } = usePopoverPosition(moveFlyoutTriggerRef, moveFlyoutRef, showMoveSubmenu, { mode: 'flyout' });

  const closeAll = () => {
    setShowMoveSubmenu(false);
    setShowCommandsSubmenu(false);
    close();
  };

  return (
    <>
      {/* Groups, divided: the task, what this window shows, its git, the shortcuts, and removal. */}
      {/* Edit */}
      <KebabMenuItem
        icon={<Pencil size={14} />}
        label={t({ message: 'Edit', context: 'task action' })}
        onClick={() => { closeAll(); setIsEditing(true); }}
      />

      {/* Pause / Resume */}
      {canToggle && (
        <KebabMenuItem
          icon={isSessionActive ? <CirclePause size={14} /> : <CirclePlay size={14} />}
          label={isSessionActive ? t`Pause session` : t`Resume session`}
          onClick={() => { closeAll(); onToggle(); }}
          disabled={toggling}
          data-testid="toggle-session-btn"
        />
      )}

      {/* Commands - searchable flyout (shares CommandSearchList with the header
          pill). Hover to open / leave to close, like Move to: the flyout is a DOM
          child of this container, so moving the pointer INTO it (to type in the
          search) stays within the container and keeps it open; the search input
          auto-focuses on open so you can type immediately. */}
      {isSessionActive && (
        <div
          ref={commandsFlyoutTriggerRef}
          className="relative"
          onMouseEnter={() => setShowCommandsSubmenu(true)}
          onMouseLeave={() => setShowCommandsSubmenu(false)}
        >
          <button
            onClick={() => setShowCommandsSubmenu(!showCommandsSubmenu)}
            className={`w-full text-left px-3 py-1.5 [@media(max-height:720px)]:py-1 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2 ${showCommandsSubmenu ? 'bg-surface-hover text-fg' : ''}`}
            data-testid="kebab-commands-button"
          >
            <SquareChevronRight size={14} />
            <span className="flex-1">{t`Commands`}</span>
            {commandsFlyoutPlacement.horizontal === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
          </button>
          {showCommandsSubmenu && (
            <div
              ref={commandsFlyoutRef}
              style={{ transformOrigin: commandsFlyoutPlacement.horizontal === 'left' ? 'right center' : 'left center' }}
              className="absolute w-[280px] max-h-[300px] flex flex-col bg-surface-raised border border-edge-input rounded-md shadow-xl z-50 overflow-hidden overlay-popover-in"
            >
              <CommandSearchList
                cwd={task.worktree_path ?? projectPath ?? undefined}
                onSelect={(command) => { closeAll(); onCommandSelect(command); }}
                onClose={() => setShowCommandsSubmenu(false)}
              />
            </div>
          )}
        </div>
      )}

      {/* Prompts - a saved prompt for this task's agent, in a flyout like Move to. */}
      {onSendPrompt && (
        <PromptsFlyout
          projectPath={projectPath}
          onPick={(promptId) => { closeAll(); onSendPrompt(promptId); }}
          onClose={closeAll}
          testIdPrefix="kebab"
        />
      )}

      {/* Move to - flyout submenu */}
      {moveTargets.length > 0 && (
        <div
          ref={moveFlyoutTriggerRef}
          className="relative"
          onMouseEnter={() => setShowMoveSubmenu(true)}
          onMouseLeave={() => setShowMoveSubmenu(false)}
        >
          <button
            onClick={() => setShowMoveSubmenu(!showMoveSubmenu)}
            className={`w-full text-left px-3 py-1.5 [@media(max-height:720px)]:py-1 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2 ${showMoveSubmenu ? 'bg-surface-hover text-fg' : ''}`}
          >
            <ArrowRightLeft size={14} />
            <span className="flex-1">{t`Move to`}</span>
            {moveFlyoutPlacement.horizontal === 'left' ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
          </button>
          {showMoveSubmenu && (
            <div ref={moveFlyoutRef} style={{ transformOrigin: moveFlyoutPlacement.horizontal === 'left' ? 'right center' : 'left center' }} className="absolute min-w-[150px] bg-surface-raised border border-edge-input rounded-md shadow-xl z-50 py-1 overlay-popover-in">
              {moveTargets.map((swimlane) => (
                <button
                  key={swimlane.id}
                  onClick={() => { closeAll(); onMoveTo(swimlane.id); }}
                  className="w-full text-left px-3 py-1.5 text-xs text-fg-tertiary hover:bg-surface-hover hover:text-fg transition-colors flex items-center gap-2"
                >
                  <span className="flex-shrink-0" style={{ color: swimlane.color }}>
                    <SwimlaneIcon swimlane={swimlane} size={14} dotClassName="w-2 h-2 rounded-full" />
                  </span>
                  {swimlane.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <KebabMenuDivider />

      {/* Find in terminal (parity with the header pill when it folds) */}
      {terminalFindAvailable && (
        <KebabMenuItem
          icon={<Search size={14} />}
          label={terminalFindOpen ? t`Close find` : t`Find in terminal`}
          onClick={() => { closeAll(); onToggleTerminalFind(); }}
          data-testid="terminal-find-menu-item"
        />
      )}

      {/* View conversation - opens the structured transcript viewer. Disabled
          (muted) when the task has no session, live or historical, and absent
          where the host cannot show the viewer. */}
      {canOpenConversation && (
        <KebabMenuItem
          icon={<MessageSquare size={14} />}
          label={t`View conversation`}
          onClick={() => { closeAll(); void openTaskConversation(task.id, hostProjectId || null); }}
          disabled={!conversationAvailable}
          data-testid="view-conversation-btn"
        />
      )}

      {/* Open folder */}
      {(task.worktree_path || projectPath) && (
        <KebabMenuItem
          icon={task.worktree_path ? <FolderGit2 size={14} /> : <FolderGit size={14} />}
          label={task.worktree_path ? t`Open worktree` : t`Open project folder`}
          onClick={() => { closeAll(); window.electronAPI.shell.openPath(task.worktree_path ?? projectPath!); }}
        />
      )}

      {/* Artifacts view (parity with the header pill) */}
      <KebabMenuItem
        icon={<Wallpaper size={14} />}
        label={artifactsOpen ? t`Hide artifacts` : t`Show artifacts`}
        onClick={() => { closeAll(); onToggleArtifacts(); }}
        data-testid="kebab-toggle-artifacts"
      />

      {/* Changes */}
      {canShowChanges && (
        <KebabMenuItem
          icon={<GitCompare size={14} />}
          label={changesOpen ? t`Hide changes` : t`Show changes`}
          onClick={() => { closeAll(); onToggleChanges(); }}
        />
      )}

      {/* Workflow panel (parity with the header pill; an archived task shows no pills) */}
      {canShowWorkflow && onToggleWorkflow && (
        <KebabMenuItem
          icon={<WorkflowIcon size={14} />}
          label={workflowPanelOpen ? t`Hide workflow` : t`Show workflow`}
          onClick={() => { closeAll(); onToggleWorkflow(); }}
          data-testid="kebab-toggle-workflow"
        />
      )}

      {/* Description peek */}
      {canShowDescription && onToggleDescription && (
        <KebabMenuItem
          icon={<AlignLeft size={14} />}
          label={descriptionPeekOpen ? t`Hide description` : t`Show description`}
          onClick={() => { closeAll(); onToggleDescription(); }}
        />
      )}

      {/* Browser (parity with the header Browser pill, so the overflow holds the
          full action set when the header hides quick-access pills on resize) */}
      {canShowBrowser && (
        <KebabMenuItem
          icon={<Globe size={14} />}
          label={browserOpen ? t`Hide browser` : t`Show browser`}
          onClick={() => { closeAll(); onToggleBrowser(); }}
        />
      )}

      {/* Close browser: discard the guest and free its memory. Present whenever
          a guest exists, which is the only reach while the pane is hidden (the
          pane's own toolbar control cannot be clicked then). Verb pair with the
          Hide / Show item above: hide keeps the page for the agent, close ends
          it. The object is named because the pane has three plausible things to
          "stop" - the agent, the page load, the browser - and only this one is
          meant. */}
      {browserAlive && (
        <KebabMenuItem
          icon={<CircleStop size={14} />}
          label={t`Close browser`}
          onClick={() => { closeAll(); onCloseBrowser(); }}
          data-testid="kebab-close-browser"
        />
      )}

      {/* Shell (parity with the header Shell pill) */}
      {canShowShell && (
        <KebabMenuItem
          icon={<Terminal size={14} />}
          label={shellOpen ? t`Hide shell` : t`Show shell`}
          onClick={() => { closeAll(); onToggleShell(); }}
          data-testid="kebab-toggle-shell"
        />
      )}

      {/* Issues (#1317): Link issue..., then Open issue #n, so the overflow holds the header button when it folds. */}
      <IssueKebabItems
        task={task}
        close={closeAll}
        onLinkIssue={() => { requestIssueLinksFocus(task.id); setIsEditing(true); }}
      />

      {hasGitGroup && <KebabMenuDivider />}

      {/* Pull from the base: fetch it and fast-forward the worktree.
          Disabled while a session is active. isSessionActive is a SUPERSET of
          the handler's running/queued guard (it also covers initializing /
          preparing), so this conservatively over-disables and the click can
          never land on the handler's error path. */}
      {canPull && (
        <KebabMenuItem
          icon={updatingFromBase ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowDown size={14} />}
          label={t`Pull from ${pullBaseLabel}`}
          onClick={() => { closeAll(); void handleUpdateFromBase(); }}
          disabled={updatingFromBase || isSessionActive || fixedBaseReason !== null}
          disabledReason={fixedBaseReason}
          data-testid="update-from-base-btn"
        />
      )}

      {/* A fork pull request's newer head: fetched from the fork, fast-forward only. */}
      {git.available.pullPullRequest && (
        <KebabMenuItem
          icon={git.busy === 'pull' ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowDown size={14} />}
          label={t`Pull from pull request`}
          onClick={() => { closeAll(); git.pullPullRequest(); }}
          disabled={git.pullDisabledReason !== null}
          disabledReason={git.pullDisabledReason}
          tip={git.pullTip}
          data-testid="kebab-git-pull-pull-request"
        />
      )}

      {/* Commit, push and create pull request, each only when its step applies.
          Pull from pull request is the item above, kept beside the other pull. */}
      <GitMenuItems git={git} close={closeAll} />

      {/* Open pull request */}
      {task.pr_url && (
        <KebabMenuItem
          icon={<GitPullRequest size={14} />}
          label={t`Open pull request`}
          onClick={(event) => { closeAll(); linkOpener.open(task.pr_url!, event); }}
        />
      )}

      {/* Refresh the linked pull request: the one control that re-checks its state
          and merge readiness between background checks, and the only one with
          Auto-refresh PRs off. A task with none needs no control: the linker finds
          its branch's pull request by itself, and Create pull request links one
          that is already open. */}
      {(task.pr_url || task.pr_number != null) && (
        <KebabMenuItem
          icon={linkingPr ? <LoaderCircle size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          label={t`Refresh pull request`}
          onClick={() => { closeAll(); void handleRefreshPr(); }}
          disabled={linkingPr}
        />
      )}

      {/* Shortcuts */}
      {menuShortcuts.length > 0 && (
        <>
          <KebabMenuDivider />
          {menuShortcuts.map((action) => (
            <KebabMenuItem
              key={action.id ?? action.label}
              icon={<ShortcutGlyph name={action.icon} size={14} />}
              label={action.label}
              onClick={() => { closeAll(); executeShortcut(action); }}
              data-testid={`shortcut-kebab-${action.label.toLowerCase().replace(/\s+/g, '-')}`}
            />
          ))}
        </>
      )}

      {/* Divider before destructive actions */}
      <KebabMenuDivider />

      {!isArchived && (
        <KebabMenuItem
          icon={<Inbox size={14} />}
          label={t`Send to Backlog`}
          onClick={() => { closeAll(); onSendToBacklog(); }}
          data-testid="send-to-backlog-btn"
        />
      )}

      {!isArchived && (
        <KebabMenuItem
          icon={<Archive size={14} />}
          label={t({ message: 'Archive', context: 'task action' })}
          onClick={() => { closeAll(); onArchive(); }}
        />
      )}

      {/* Delete - always available */}
      <KebabMenuItem
        icon={<Trash2 size={14} />}
        label={t({ message: 'Delete', context: 'task action' })}
        onClick={() => { closeAll(); onDelete(); }}
        destructive
      />
    </>
  );
}
