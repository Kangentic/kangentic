import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import { useSessionStore } from '../../../stores/session-store';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useToastStore } from '../../../stores/toast-store';
import { useTaskDetailHost } from './task-detail-host';
import { sendToBacklogAsksFirst } from '../../../utils/send-to-backlog-confirm';
import type { Task, Session, AgentCommand, Swimlane, PermissionMode, TaskArtifactChanges, TaskIssueLinkChanges, TaskRunMode } from '../../../../shared/types';
import { hasArtifactChanges } from '../../../../shared/artifacts/task-artifacts';
import { draftAddIssueLink, hasIssueLinkChanges } from '../../issue-links/issue-link-draft';
import { pendingIssueLookup } from '../../issue-links/pending-issue-lookups';
import type { useBranchConfig } from './useBranchConfig';
import { hasSessionLifecycle } from '../../../utils/task-progress';
import { prNumberFromUrl } from '../../../../shared/git/pr-url';
import { NO_PR_HEAD } from '../../../../shared/git/git-work-state';
import type { useTaskProgress } from '../../../utils/task-progress';
import { describeIpcError, asSentence, ipcErrorWasReported, ipcFailureToastFields } from '../../../lib/ipc-error';
import { sessionFailureBody, sessionToggleFailureToast, toastIfReconnectedResume } from '../../../utils/session-toggle';
import { openTaskFromNotification } from '../../../utils/open-task-from-notification';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import { WORKTREE_REFUSAL_MESSAGES, worktreeRefusalReasonOf } from '../../../../shared/git/worktree-refusals';
import { translateText } from '../../../i18n/translate';
import { translatedWorkflowRefusal } from '../../../utils/board-workflow';
import type { MoveTaskResult } from '../../../stores/board-store/task-slice';
import { movedToBoardMessage } from '../../../utils/move-targets';
import { columnsOnSameBoard } from '../../../../shared/board/columns-on-board';

// agent-focus-ok: this file takes no main-process push. The scan reads the
// window's own `onClose()` callback as one. The task a toast card opens here is
// the user clicking that toast, so the detail it opens should take focus.

/** A toast card that opens the task, when the task's project is known. */
function opensTask(projectId: string | null, taskId: string): { onOpen?: () => void } {
  return projectId ? { onOpen: () => openTaskFromNotification(projectId, taskId) } : {};
}

const TASK_ACTION_FAILURE_TITLES = {
  archive: msg`Couldn't archive task`,
  send_to_backlog: msg`Couldn't send to backlog`,
  move: msg`Couldn't move task`,
};

/**
 * Surface a send-to-backlog, archive or move that failed. The first two write
 * straight to the host or the IPC, and so does a move from a window that is not
 * the board (a task in its own window, the Agent Monitor, the Workflows page), so
 * no store rolls back and toasts for them. Without this the rejection reached only
 * the global `unhandledrejection` listener, and the user got no word that nothing
 * happened: a move a running workflow refuses looked like a dead key. The task is
 * still on the board, so the card opens it. Main refuses in English, so a
 * workflow's refusal is matched and shown in the session language.
 *
 * It reports before it toasts. `operation` is a fixed word and the task's title
 * goes to the toast alone. A rejection main's handler wrap saw is dropped by the
 * reporter, so what this sends is a failure only the renderer saw. Exported for
 * the unit test that drives it.
 */
export function reportTaskActionFailure(
  operation: 'archive' | 'send_to_backlog' | 'move',
  task: { id: string; displayId: number; title: string; projectId: string | null },
  error: unknown,
): void {
  reportRendererFailure('task_detail', operation, error);
  const reason = describeIpcError(error, '');
  useToastStore.getState().addToast({
    title: translateText(TASK_ACTION_FAILURE_TITLES[operation]),
    message: `"${task.title}": ${translatedWorkflowRefusal(reason, task.displayId) ?? asSentence(reason)}`,
    reported: ipcErrorWasReported(error),
    variant: 'warning',
    ...opensTask(task.projectId, task.id),
  });
}

interface SaveOptions {
  /**
   * Close the window after a successful save even when a session would keep it
   * open. The unsaved-edits prompt's Save sets it. The user asked to close, so
   * saving must not leave them on the terminal instead. The Save button and
   * Ctrl+S leave it unset.
   */
  closeAfterSave?: boolean;
  /**
   * Runs after a successful save, in place of closing or leaving the form. The prompt's Save sets
   * it when the user asked for the task's own window: that window's claim closes this one.
   */
  afterSave?: () => void;
}

/**
 * Orchestration hook for the task-detail surface (TaskDetailWindow). Owns:
 *
 *   - Action handlers: toggle/suspend/resume, command injection, move
 *     to column, save, cancel, send to backlog, archive, delete.
 *   - Transient UI state: pendingAction (pausing/resuming), resume
 *     failure + message, three confirmation flags, the worktree-
 *     enablement pending save ref.
 *   - The pendingAction auto-clear effect that watches for the session
 *     store to reach the target state (with a 5s safety timeout).
 *
 * Returns everything the dialog needs to wire into the header, body,
 * footer, and the three confirmation dialogs.
 *
 * This hook keeps the dialog component focused on layout + JSX.
 * Everything here is pure imperative logic that would otherwise bloat
 * the render function.
 */
export function useTaskActions(input: {
  task: Task;
  onClose: () => void;
  /**
   * The task is in an OS window of its own, so `onClose` ends this page. An action that
   * closes the window over the app before it awaits its write waits here instead, and
   * closes once the write lands. Closing first would lose a failure's toast, and a call
   * made after another await (a delete, after the session ends) might never be sent.
   */
  ownsOsWindow: boolean;
  initialEdit: boolean | undefined;

  // Form state (read + some writers for cancel to reset)
  title: string;
  description: string;
  prUrl: string;
  labels: string[];
  /** The form's unsaved artifact edits, sent with a save and cleared by it and by Cancel. */
  artifactChanges: TaskArtifactChanges;
  setArtifactChanges: Dispatch<SetStateAction<TaskArtifactChanges>>;
  issueLinkChanges: TaskIssueLinkChanges;
  setIssueLinkChanges: Dispatch<SetStateAction<TaskIssueLinkChanges>>;
  priority: number;
  agentOverride: string;
  modelOverride: string;
  effortOverride: string;
  permissionOverride: string;
  /** Board Profile the task rides, or null for Default. */
  profileId: string | null;
  /** Which run-mode branch the edit form has selected (see `Task.run_mode`). */
  runMode: TaskRunMode;
  setTitle: Dispatch<SetStateAction<string>>;
  setDescription: Dispatch<SetStateAction<string>>;
  setPrUrl: Dispatch<SetStateAction<string>>;
  setLabels: Dispatch<SetStateAction<string[]>>;
  setPriority: Dispatch<SetStateAction<number>>;
  setAgentOverride: Dispatch<SetStateAction<string>>;
  setModelOverride: Dispatch<SetStateAction<string>>;
  setEffortOverride: Dispatch<SetStateAction<string>>;
  setPermissionOverride: Dispatch<SetStateAction<string>>;
  setProfileId: Dispatch<SetStateAction<string | null>>;
  setRunMode: Dispatch<SetStateAction<TaskRunMode>>;
  setIsEditing: Dispatch<SetStateAction<boolean>>;

  // Branch config hook
  branchConfig: ReturnType<typeof useBranchConfig>;

  // Session state
  session: Session | null;
  isSessionActive: boolean;
  hasSessionContext: boolean;
  isSuspended: boolean;
  canToggle: boolean;
  displayState: ReturnType<typeof useTaskProgress>;

  // Column context
  isArchived: boolean;
  isInTodo: boolean;
  swimlanes: Swimlane[];

  // Store bindings (passed in so the hook doesn't re-subscribe redundantly).
  // The task-scoped mutations are NOT here: they come from the host context, so
  // they resolve against the hosted task's project rather than the open board's.
  killSession: ReturnType<typeof useSessionStore.getState>['killSession'];
  suspendSession: ReturnType<typeof useSessionStore.getState>['suspendSession'];
  resumeSession: ReturnType<typeof useSessionStore.getState>['resumeSession'];
  skipDeleteConfirm: boolean;
  updateConfig: (partial: { skipDeleteConfirm?: boolean }) => void;
}) {
  // Every project-scoped read and write goes through the host, so this hook works
  // unchanged whether its task belongs to the open board or to another project.
  const host = useTaskDetailHost();
  // The task's own project, stamped on every session write below: for a
  // monitor-hosted detail of another project's task, the open board's project
  // would send main looking for the task in the wrong database. The board host
  // reports '' with no project open, which falls back to the open project.
  const taskProjectId = host.projectId || null;
  const [pendingAction, setPendingAction] = useState<null | 'pausing' | 'resuming'>(null);
  const toggling = pendingAction !== null;
  const [saving, setSaving] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [resumeError, setResumeError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmSendToBacklog, setConfirmSendToBacklog] = useState(false);
  const [showEnableWorktreeConfirm, setShowEnableWorktreeConfirm] = useState(false);
  const pendingSaveRef = useRef<(() => Promise<void>) | null>(null);

  const handleToggle = async () => {
    if (!input.canToggle || toggling) return;
    const action: 'pausing' | 'resuming' = input.isSessionActive ? 'pausing' : 'resuming';
    setPendingAction(action);
    try {
      if (action === 'pausing') {
        // Pausing means "I am done with this task for now", so the window leaves
        // immediately instead of sitting on a Resume prompt. It deliberately does
        // NOT wait for the suspend to resolve: main tears the PTY down inside
        // that call (gracefulPtyShutdown gives the agent up to 1500ms to exit,
        // then force-kills and waits up to 1500ms more for propagation), and
        // there is nothing for the user to watch meanwhile. Nor is there much to
        // guard against - with a project open and the task on the board, suspend
        // has no realistic reject path, and a rejection is still surfaced by the
        // catch below. Starting the suspend BEFORE closing matters: the store's
        // optimistic write lands synchronously, so the bottom panel already reads
        // the session as suspended by the time the window goes.
        //
        // This hangs off the GESTURE, never the suspended state: a board move,
        // the Code Review column, and a restart with auto-resume off all reach
        // 'suspended' without ever entering this branch, and handleCommandSelect
        // suspends through the same store action without entering handleToggle at
        // all. `onClose` bypasses the unsaved-edit discard guard (`closeWithGuard`)
        // rather than being unwrapped - it is the window's `requestCloseFrozen`,
        // which snapshots the body's branch selector before starting the exit.
        // Skipping the discard guard is safe because the edit-mode title bar
        // carries no pause control, so this gesture cannot fire while editing.
        const suspending = input.suspendSession(input.task.id, taskProjectId);
        input.onClose();
        await suspending;
      } else {
        // Snapshot the displayed session id BEFORE the call. If main returns
        // the same id we already had on display, the renderer's view was
        // stale (it thought 'suspended' but main had a live PTY all along) -
        // resume self-healed instead of spawning. Show an info toast so the
        // user understands no new agent was started.
        //
        // Note: priorSessionId is null only when displayState is 'preparing'
        // or 'none', neither of which can drift to a self-heal path - the
        // Resume button isn't shown for 'none', and 'preparing' implies main
        // is mid-spawn and reconcileTaskSessionRef finds no live session.
        // So a null priorSessionId always means a real spawn happened.
        const priorSessionId = input.session?.id ?? null;
        const returned = await input.resumeSession(input.task.id, undefined, taskProjectId);
        setResumeFailed(false);
        setResumeError('');
        toastIfReconnectedResume(priorSessionId, returned);
      }
      await host.refresh();
      // pendingAction is cleared by the effect below once the session store
      // actually reflects the target state.
    } catch (err) {
      // A pause closes the window before it settles, so a failure here reaches the user as a
      // toast over a closed window. The host's refresh runs in this try beside the IPC call.
      reportRendererFailure('task_detail', 'toggle_session', err);
      console.error('Toggle session failed:', err);
      const direction = action === 'pausing' ? 'pause' : 'resume';
      if (action === 'resuming') {
        setResumeFailed(true);
        setResumeError(describeIpcError(err, ''));
      }
      useToastStore.getState().addToast({
        ...sessionToggleFailureToast(direction, err),
        variant: 'warning',
      });
      setPendingAction(null);
    }
  };

  // Clear pendingAction once the session store reflects the target state.
  // Done during render (React's "adjusting state when a prop changes"
  // pattern) rather than in an effect, so the button never paints a frame of
  // the pending state after the store has moved on.
  //
  // "No session lifecycle left" is the ended bucket of SESSION_LIFECYCLE_PHASE
  // ('none' / 'exited'), read through the compile-enforced table rather than
  // re-listed here, so a kind added later cannot leave a pause hanging on the
  // 5s timeout below.
  const pendingActionReached = pendingAction === 'pausing'
    ? (input.isSuspended || !hasSessionLifecycle(input.displayState.kind))
    : input.isSessionActive;
  if (pendingAction && pendingActionReached) setPendingAction(null);

  // A 5s safety timeout, from the moment the action was taken, in case the
  // transition never arrives.
  useEffect(() => {
    if (!pendingAction) return;
    const timer = setTimeout(() => setPendingAction(null), 5000);
    return () => clearTimeout(timer);
  }, [pendingAction]);

  const handleResetSession = async () => {
    try {
      await useSessionStore.getState().resetSession(input.task.id, taskProjectId);
      setResumeFailed(false);
      setResumeError('');
      await host.refresh();
    } catch (err) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      console.error('Reset session failed:', err);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't reset session`),
        ...ipcFailureToastFields(err, ''),
        variant: 'warning',
      });
    }
  };

  const handleCommandSelect = async (command: AgentCommand) => {
    if (!input.task.id || toggling) return;
    setPendingAction('resuming');
    const commandName = command.displayName;
    try {
      useSessionStore.getState().setPendingCommandLabel(input.task.id, command.displayName);
      await input.suspendSession(input.task.id, taskProjectId);
      await input.resumeSession(input.task.id, command.displayName, taskProjectId);
      await host.refresh();
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      console.error('Command invocation failed:', error);
      useSessionStore.getState().clearPendingCommandLabel(input.task.id);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't run ${{ commandName }}`),
        // The command resumes the session, so a Resume refusal can be the reason.
        message: sessionFailureBody(error),
        reported: ipcErrorWasReported(error),
        variant: 'warning',
      });
      // report-ok: both hosts' refresh (loadBoard, the monitor's bundle read) report their own
      // failure through reportRendererFailure and do not reject. The catch only guards a host
      // whose refresh one day does.
      await host.refresh().catch(() => {});
      setPendingAction(null);
    }
  };

  const handleMoveTo = async (targetSwimlaneId: string, options: { keepOpen?: boolean } = {}) => {
    const columnName = input.swimlanes.find((candidate) => candidate.id === targetSwimlaneId)?.name ?? i18n._(msg({ message: 'column', context: 'unnamed column fallback' }));
    const taskTitle = input.task.title;
    const otherBoardMessage = movedToBoardMessage({
      taskTitle, fromLaneId: input.task.swimlane_id, toLaneId: targetSwimlaneId, lanes: input.swimlanes, boards: host.boards,
    });
    // The board toasts its own failed move or restore and does not reject. Every other host rejects.
    let result: MoveTaskResult;
    try {
      if (input.isArchived) {
        if (!input.ownsOsWindow) input.onClose();
        result = await host.unarchiveTask({ id: input.task.id, targetSwimlaneId });
      } else {
        result = await host.moveTask({ taskId: input.task.id, targetSwimlaneId }, false);
      }
    } catch (error) {
      reportTaskActionFailure('move', { id: input.task.id, displayId: input.task.display_id, title: taskTitle, projectId: taskProjectId }, error);
      return;
    }
    if (input.isArchived) {
      if (!result.ok) return;
      if (input.ownsOsWindow) input.onClose();
    } else {
      // If a confirmation dialog was triggered, moveTask returns early without
      // moving. Don't close the detail dialog or show a toast in that case.
      if (host.isMoveConfirmPending()) return;
      // The taskDetail.moveColumnLeft/Right hotkeys keep the window open. The
      // kebab's "Move to" closes it even when the board refused the move, so the
      // links the refusal lights up on the card are in view.
      if (!options.keepOpen) input.onClose();
      // The board has already toasted the failure and rolled back.
      if (!result.ok) return;
    }
    useToastStore.getState().addToast({
      title: i18n._(msg`Task moved`),
      message: otherBoardMessage ?? i18n._(msg`"${{ taskTitle }}" is now in ${{ columnName }}.`),
      variant: 'success',
      ...opensTask(taskProjectId, input.task.id),
    });
  };

  const handleCancel = () => {
    if (input.initialEdit && !input.session) {
      input.onClose();
      return;
    }
    input.setTitle(input.task.title);
    input.setDescription(input.task.description);
    input.setPrUrl(input.task.pr_url ?? '');
    input.setLabels(input.task.labels ?? []);
    input.setArtifactChanges({});
    input.setIssueLinkChanges({});
    input.setPriority(input.task.priority ?? 0);
    input.setAgentOverride(input.task.agent_override ?? '');
    input.setModelOverride(input.task.model_override ?? '');
    input.setEffortOverride(input.task.effort_override ?? '');
    input.setPermissionOverride(input.task.permission_mode ?? '');
    // The run-mode branch and the profile pick live in the same host state as
    // the four pins above and outlive the edit form's unmount, so cancel has to
    // revert them too - otherwise re-entering edit shows the branch (or the
    // profile) the user just abandoned.
    input.setProfileId(input.task.profile_id ?? null);
    input.setRunMode(input.task.run_mode);
    input.branchConfig.resetToTask();
    input.setIsEditing(false);
  };

  /**
   * Build the pr_url/pr_number/pr_state/pr_merge_readiness fields if the PR URL
   * changed. All four move together, exactly as the linker writes them: leaving
   * a stale `pr_state` behind produces the inconsistent row the linker forbids,
   * a terminal `merged`/`closed` value short-circuits every non-force resolve,
   * freezing the task on a PR it no longer points at, and a stale verdict would
   * describe the PR the task no longer points at. Both are nulled on both
   * branches (cleared and re-pointed) and refilled by the next resolve.
   */
  const buildPrFields = (): Pick<
    Parameters<typeof host.updateTask>[0],
    'pr_url' | 'pr_number' | 'pr_state' | 'pr_merge_readiness' | keyof typeof NO_PR_HEAD
  > => {
    const trimmedPrUrl = input.prUrl.trim();
    if (trimmedPrUrl === (input.task.pr_url ?? '')) return {};
    if (trimmedPrUrl) {
      return {
        pr_url: trimmedPrUrl,
        // Shared with the agent-command path so the two cannot drift: they used
        // to carry separate `/pull/(\d+)` regexes, which left every pasted Azure
        // DevOps `/pullrequest/<id>` URL with a null number, and a null number
        // is an anchor Tier 1 of the resolver ladder can never use.
        pr_number: prNumberFromUrl(trimmedPrUrl),
        pr_state: null,
        pr_merge_readiness: null,
        // The head moves with the PR it was read for.
        ...NO_PR_HEAD,
      };
    }
    return { pr_url: null, pr_number: null, pr_state: null, pr_merge_readiness: null, ...NO_PR_HEAD };
  };

  const executeSave = async (
    branchChanged: boolean,
    worktreeChanged: boolean,
    enablingWorktree: boolean,
    trimmedBranch: string,
    options: SaveOptions,
  ) => {
    // In-flight guard: a double-click or rapid keyboard activation must not fire
    // a second updateTask/switchBranch before the first resolves. The Save button
    // also disables on `saving`; this early return backstops any programmatic
    // re-entry (including the deferred pendingSaveRef path).
    if (saving) return;
    setSaving(true);
    try {
      const needsSwitchBranch = (input.task.worktree_path && branchChanged) || enablingWorktree;
      const prFields = buildPrFields();
      // Sent as changes, never the list: an artifact an agent added while the
      // form was open stays.
      const artifactFields = hasArtifactChanges(input.artifactChanges) ? { artifactChanges: input.artifactChanges } : {};
      // Issue links travel the same way (#1317): changes, never the list. The
      // click that got here blurred the Issues field, which may have started a
      // lookup this render's draft does not hold yet: wait for it and add its link.
      const issueLookup = pendingIssueLookup(input.task.id);
      const lookedUpLink = issueLookup ? await issueLookup : null;
      const issueLinkChanges = lookedUpLink
        ? draftAddIssueLink(input.issueLinkChanges, lookedUpLink, input.task.issue_links ?? [])
        : input.issueLinkChanges;
      const issueLinkFields = hasIssueLinkChanges(issueLinkChanges) ? { issueLinkChanges } : {};

      // Per-task overrides: empty string in the form maps to null in the DB.
      // Always include them in the payload (even when unchanged) so a user
      // clearing a previously-set override is persisted. Skipped when the
      // session is active because the user picks model/effort via the live
      // ContextBar popover in that flow; agent is never changed while running.
      const overrideFields = !input.isSessionActive && !input.isArchived
        ? {
          agent_override: input.agentOverride || null,
          model_override: input.modelOverride || null,
          effort_override: input.effortOverride || null,
          permission_mode: (input.permissionOverride || null) as PermissionMode | null,
          // Sent alongside the pins because they are mutually exclusive: the
          // repository clears whichever side this write did not set, so both
          // must travel together or one silently wins.
          profile_id: input.profileId ?? null,
          // Inside this object, not beside it: the whole block is skipped for an
          // active session, which is the same condition that hides the run-mode
          // control (TaskDetailEditForm). Sending it unconditionally would write
          // a mode from a control the user was never shown.
          run_mode: input.runMode,
        }
        : {};

      if (needsSwitchBranch) {
        try {
          await window.electronAPI.tasks.switchBranch({
            taskId: input.task.id,
            newBaseBranch: trimmedBranch,
            enableWorktree: enablingWorktree || undefined,
          }, host.projectId || null);
          if (input.title !== input.task.title
            || input.description !== input.task.description
            || prFields.pr_url !== undefined
            || artifactFields.artifactChanges !== undefined
            || issueLinkFields.issueLinkChanges !== undefined
            || JSON.stringify(input.labels) !== JSON.stringify(input.task.labels ?? [])
            || input.priority !== (input.task.priority ?? 0)
            || (input.agentOverride || null) !== input.task.agent_override
            || (input.modelOverride || null) !== input.task.model_override
            || (input.effortOverride || null) !== input.task.effort_override
            || (input.permissionOverride || null) !== input.task.permission_mode
            || (input.profileId ?? null) !== input.task.profile_id
            || input.runMode !== input.task.run_mode) {
            await host.updateTask({
              id: input.task.id,
              title: input.title,
              description: input.description,
              labels: input.labels,
              priority: input.priority,
              ...prFields,
              ...artifactFields,
              ...issueLinkFields,
              ...overrideFields,
            });
          }
          await host.refresh();
        } catch (error) {
          // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the
          // reason while the form stays open.
          console.error('switchBranch failed:', error);
          // Main refuses in English when the project cannot have a worktree, so
          // the reason is matched and shown in the session language.
          const worktreeRefusal = worktreeRefusalReasonOf(describeIpcError(error, ''));
          useToastStore.getState().addToast(worktreeRefusal
            ? {
              title: i18n._(msg`Couldn't enable worktree`),
              message: translateText(WORKTREE_REFUSAL_MESSAGES[worktreeRefusal]),
              reported: ipcErrorWasReported(error),
              variant: 'warning',
            }
            : {
              title: i18n._(msg`Couldn't switch branch`),
              ...ipcFailureToastFields(error, ''),
              variant: 'warning',
            });
          return;
        }
      } else {
        const payload: Parameters<typeof host.updateTask>[0] = {
          id: input.task.id,
          title: input.title,
          description: input.description,
          labels: input.labels,
          priority: input.priority,
          ...prFields,
          ...artifactFields,
          ...issueLinkFields,
          ...overrideFields,
        };

        if (!input.isSessionActive && !input.isArchived) {
          if (branchChanged) {
            payload.base_branch = trimmedBranch || null;
          }
          if (worktreeChanged) {
            payload.use_worktree = input.branchConfig.useWorktree != null
              ? (input.branchConfig.useWorktree ? 1 : 0)
              : null;
          }
          if (input.isInTodo) {
            const trimmedCustomBranch = input.branchConfig.customBranchName.trim();
            payload.branch_name = trimmedCustomBranch || null;
          }
        }
        try {
          await host.updateTask(payload);
        } catch (error) {
          // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows
          // the reason. The form stays open with the edits intact. Without the toast the
          // rejection reached only the global `unhandledrejection` listener,
          // and a Save from the unsaved-edits prompt left no trace at all.
          console.error('updateTask failed:', error);
          useToastStore.getState().addToast({
            title: i18n._(msg`Couldn't save task`),
            ...ipcFailureToastFields(error, ''),
            variant: 'warning',
          });
          return;
        }
      }

      // Saved: the artifact and issue edits are the task's now, and must not be sent twice.
      input.setArtifactChanges({});
      input.setIssueLinkChanges({});
      if (options.afterSave) {
        options.afterSave();
      } else if (!input.session || options.closeAfterSave) {
        input.onClose();
      } else {
        input.setIsEditing(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (options: SaveOptions = {}) => {
    const trimmedBranch = input.branchConfig.baseBranch.trim();
    const originalBranch = input.task.base_branch || '';
    const branchChanged = trimmedBranch !== originalBranch;
    const originalWorktree = input.task.use_worktree != null ? Boolean(input.task.use_worktree) : null;
    const worktreeChanged = input.branchConfig.useWorktree !== originalWorktree;
    const enablingWorktree = !input.task.worktree_path
      && input.branchConfig.useWorktree === true
      && (originalWorktree !== true);

    if (enablingWorktree && input.hasSessionContext) {
      pendingSaveRef.current = async () => {
        await executeSave(branchChanged, worktreeChanged, enablingWorktree, trimmedBranch, options);
      };
      setShowEnableWorktreeConfirm(true);
      return;
    }

    await executeSave(branchChanged, worktreeChanged, enablingWorktree, trimmedBranch, options);
  };

  const executeSendToBacklog = async () => {
    setConfirmSendToBacklog(false);
    const taskTitle = input.task.title;
    if (!input.ownsOsWindow) input.onClose();
    // Through the host: the task's own project, which for a monitor-hosted
    // detail is not necessarily the open board's.
    try {
      await host.sendToBacklog(input.task.id);
    } catch (error) {
      reportTaskActionFailure('send_to_backlog', { id: input.task.id, displayId: input.task.display_id, title: taskTitle, projectId: taskProjectId }, error);
      return;
    }
    if (input.ownsOsWindow) input.onClose();
    useToastStore.getState().addToast({
      title: i18n._(msg`Sent to backlog`),
      message: `"${taskTitle}"`,
      variant: 'info',
    });
  };

  const handleSendToBacklog = () => {
    if (sendToBacklogAsksFirst(input.task, input.skipDeleteConfirm)) {
      setConfirmSendToBacklog(true);
    } else {
      executeSendToBacklog();
    }
  };

  const handleArchive = async () => {
    const doneLane = columnsOnSameBoard(input.swimlanes, input.task.swimlane_id).find((candidate) => candidate.role === 'done');
    if (!doneLane) return;
    const taskTitle = input.task.title;
    const taskId = input.task.id;
    if (!input.ownsOsWindow) {
      flushSync(() => {
        input.onClose();
      });
    }
    host.archiveTask(taskId);
    try {
      await window.electronAPI.tasks.move({ taskId, targetSwimlaneId: doneLane.id }, host.projectId || null);
    } catch (error) {
      reportTaskActionFailure('archive', { id: taskId, displayId: input.task.display_id, title: taskTitle, projectId: taskProjectId }, error);
      return;
    } finally {
      // The board host archived optimistically, and this reconciles it either
      // way the move settles. The monitor host has no list to echo into, so
      // this is where the board under it learns of the archive.
      // report-ok: both hosts' refresh (loadBoard, the monitor's bundle read) report their own
      // failure through reportRendererFailure and do not reject. The catch only guards a host
      // whose refresh one day does.
      void host.refresh().catch(() => {});
    }
    if (input.ownsOsWindow) input.onClose();
    useToastStore.getState().addToast({
      title: i18n._(msg`Task archived`),
      message: `"${taskTitle}"`,
      variant: 'info',
    });
  };

  const handleDelete = async (dontAskAgain: boolean) => {
    if (dontAskAgain) input.updateConfig({ skipDeleteConfirm: true });
    setConfirmDelete(false);
    const taskTitle = input.task.title;
    if (!input.ownsOsWindow) input.onClose();
    if (input.session) {
      await input.killSession(input.session.id);
    }
    // Each host toasts its own failed delete and rejects, which skips the success toast.
    await host.deleteTask(input.task.id);
    if (input.ownsOsWindow) input.onClose();
    useToastStore.getState().addToast({
      title: i18n._(msg`Task deleted`),
      message: `"${taskTitle}"`,
      variant: 'info',
    });
  };

  return {
    // state
    pendingAction,
    toggling,
    saving,
    resumeFailed,
    resumeError,
    confirmDelete,
    setConfirmDelete,
    confirmSendToBacklog,
    setConfirmSendToBacklog,
    showEnableWorktreeConfirm,
    setShowEnableWorktreeConfirm,
    pendingSaveRef,

    // handlers
    handleToggle,
    handleResetSession,
    handleCommandSelect,
    handleMoveTo,
    handleCancel,
    handleSave,
    handleSendToBacklog,
    handleArchive,
    handleDelete,
    executeSendToBacklog,
  };
}
