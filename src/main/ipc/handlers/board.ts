import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { getProjectRepos, openAttachmentFile } from '../helpers';
import { runAutomationAgain } from '../helpers/automation-run-again';
import { announceTaskBoardChange, announceToMainWindow } from '../helpers/task-write-announce';
import { pruneDeletedColumnFromProfiles } from '../../config/board-config/prune-profile-references';
import { propagateStrategyToLiveSessions, propagateBoardProfileChange, buildColumnStrategyChanges } from './strategy-propagation';
import { runWithProjectLogContext } from '../../diagnostics/project-log-context';
import { refreshPlanApprovals } from '../../plan-approval/plan-approval-writer';
import type { AutomationRunAgainResult, BoardProfile, ShortcutConfig } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { isBoardPromptChange, type BoardPromptFiles } from '../../../shared/board/board-prompts';
import { applyProjectBoardPromptChange, readProjectPromptFiles } from '../../board-prompts/prompt-store';
import { translateText } from '../../i18n/main-i18n';

/** Schedule the write-back to kangentic.json, which creates the file when the project has none. */
function triggerWriteBack(context: IpcContext): void {
  try {
    context.boardConfigManager.writeBack();
  } catch {
    // report-ok: writeBack only arms a debounce timer, so nothing fails here. The write it
    // schedules catches its own failure in doWriteBack, which reports it (`board_config`).
  }
}

/**
 * Refuse a column write meant for a board that is no longer the open one. Column
 * writes act on the open project, and the Column Manager's Save awaits several in
 * a row, long enough for a project switch to put the rest on the wrong board.
 */
function refuseUnlessOpen(context: IpcContext, projectId?: string | null): void {
  if (projectId && projectId !== context.currentProjectId) {
    throw new RefusalError('Another project was opened before this column change was saved');
  }
}

export function registerBoardHandlers(context: IpcContext): void {
  // === Attachments ===
  ipcMain.handle(IPC.ATTACHMENT_LIST, (_, taskId: string) => {
    const { attachments } = getProjectRepos(context);
    return attachments.list(taskId);
  });

  ipcMain.handle(IPC.ATTACHMENT_ADD, (event, input: { task_id: string; filename: string; data: string; media_type: string }) => {
    if (!context.currentProjectPath) throw new RefusalError('No project open');
    const maxSize = 10 * 1024 * 1024; // 10MB
    const dataSize = Buffer.byteLength(input.data, 'base64');
    if (dataSize > maxSize) throw new RefusalError(`Attachment exceeds 10MB limit (${(dataSize / 1024 / 1024).toFixed(1)}MB)`);
    const { attachments } = getProjectRepos(context);
    const added = attachments.add(context.currentProjectPath, input.task_id, input.filename, input.data, input.media_type);
    // A paired phone reads the card's attachment count off the board snapshot, and the main window's card
    // misses a count changed in the detached Agent Monitor's task details.
    announceTaskBoardChange(context, context.currentProjectId, { change: 'task-updated', ids: [input.task_id] });
    announceToMainWindow(context, event, context.currentProjectId);
    return added;
  });

  ipcMain.handle(IPC.ATTACHMENT_REMOVE, (event, id: string) => {
    const { attachments } = getProjectRepos(context);
    const taskId = attachments.getById(id)?.task_id;
    attachments.remove(id);
    if (taskId) {
      announceTaskBoardChange(context, context.currentProjectId, { change: 'task-updated', ids: [taskId] });
      announceToMainWindow(context, event, context.currentProjectId);
    }
  });

  ipcMain.handle(IPC.ATTACHMENT_GET_DATA_URL, (_, id: string) => {
    const { attachments } = getProjectRepos(context);
    return attachments.getDataUrl(id);
  });

  ipcMain.handle(IPC.ATTACHMENT_OPEN, async (_, id: string) => {
    const { attachments } = getProjectRepos(context);
    const attachment = attachments.getById(id);
    if (!attachment) throw new RefusalError(`Attachment ${id} not found`);
    return openAttachmentFile(attachment);
  });

  // === Swimlanes ===
  // A read, so the open project by default. `projectId` reads another
  // registered project's board, for a workflow's planned task on it: its To Do
  // column is where the task's inherited agent and model come from. Checked
  // against the registry first, since opening a database for an unknown id
  // would create one.
  ipcMain.handle(IPC.SWIMLANE_LIST, (_, projectId?: string | null) => {
    if (projectId && projectId !== context.currentProjectId && !context.projectRepo.getById(projectId)) return [];
    const { swimlanes } = getProjectRepos(context, projectId || null);
    return swimlanes.listAll();
  });

  ipcMain.handle(IPC.SWIMLANE_CREATE, (_, input, expectedProjectId?: string | null) => {
    // A column write acts on the open project only. The renderer's id says which
    // board the edit was for, and a mismatch is refused rather than routed. The
    // `if (projectId)` below narrows `string | null` for the event payload
    // rather than guarding a reachable no-project path: with no project open,
    // the getProjectRepos call throws first.
    refuseUnlessOpen(context, expectedProjectId);
    const projectId = context.currentProjectId;
    const { swimlanes } = getProjectRepos(context, projectId);
    const result = swimlanes.create(input);
    triggerWriteBack(context);
    // A paired phone's board snapshot is stale until it hears about a column
    // change; only agent/MCP column edits emitted this before. The event is
    // an invalidation signal only ({ change, ids }), so the phone re-fetches
    // read-board rather than reading the row by id.
    if (projectId) context.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids: [result.id] });
    return result;
  });

  ipcMain.handle(IPC.SWIMLANE_UPDATE, (_, input, expectedProjectId?: string | null) => {
    refuseUnlessOpen(context, expectedProjectId);
    // Captured once, up front, and threaded down: the propagation below now
    // SPAWNS and SUSPENDS as well as injecting, so it must not re-resolve the
    // project from ambient state part-way through.
    const projectId = context.currentProjectId;
    const { swimlanes } = getProjectRepos(context, projectId);
    const before = swimlanes.getById(input.id);
    const result = swimlanes.update(input);
    triggerWriteBack(context);

    // When a column's model/effort overrides change, propagate the new
    // settings to any tasks already living in that column with an active
    // PTY session. Suspended/queued sessions don't need a hand: the
    // prepare-spawn path reads `swimlane.model_override`/`effort_override`
    // directly when they resume, so they pick up the new flags
    // automatically. Without this propagation, in-flight sessions would
    // keep the prior model/effort until the user moved them out and back.
    //
    // The per-task restart decision is delegated to prepareInjectionPlan. The
    // delta source is what each session runs at (its reported effort, then its
    // recorded `applied_model`/`applied_effort`), so editing a column from e.g.
    // Default to xhigh restarts a session running at the default, but
    // re-saving a column at a value the session already has restarts nothing.
    //
    // The before/after are folded PER TASK so a task riding a Board Profile is
    // judged on its own rung: editing this column's model must not push that
    // model into a task whose profile pins a different one here. The shared
    // helper owns the gate and the restart decision, so a profile edit
    // (below) behaves identically.
    //
    // An auto_spawn flip is reconciled through the same call: tasks already in
    // the column spawn when it is switched on and suspend when it is switched
    // off, instead of waiting for the next project open.
    propagateStrategyToLiveSessions(
      context,
      'SWIMLANE_UPDATE',
      buildColumnStrategyChanges({ context, projectId, before, after: result }),
      projectId,
    );

    // A paired phone's board snapshot (including `spawns_session`) is stale
    // until it hears about this edit; only agent/MCP column edits emitted
    // this before. Invalidation signal only - the phone re-fetches read-board.
    if (projectId) context.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids: [result.id] });

    return result;
  });

  ipcMain.handle(IPC.SWIMLANE_DELETE, (_, id, expectedProjectId?: string | null) => {
    refuseUnlessOpen(context, expectedProjectId);
    const projectId = context.currentProjectId;
    const { swimlanes } = getProjectRepos(context, projectId);
    // Snapshot before the delete: pruning profiles needs the name and the board,
    // which are gone from the DB once the row is.
    const swimlaneToDelete = swimlanes.getById(id);
    const boardColumnIds = new Set(swimlanes.listForBoardOf(id).map((column) => column.id));
    swimlanes.delete(id);
    // A local-only column, or a personal override of this one, would otherwise
    // come back on the next open. Before the write-back, which reads that file.
    if (projectId && context.currentProjectPath) {
      context.boardConfigManager.removeLocalColumn(projectId, context.currentProjectPath, id);
    }
    // Board Profiles live in kangentic.json with no FK, so nothing else clears a
    // delta keyed to this column or a planExitTarget naming it. Must run BEFORE
    // the write-back, which carries `profiles` across from the on-disk file.
    if (swimlaneToDelete) {
      pruneDeletedColumnFromProfiles(
        {
          getBoardProfiles: () => context.boardConfigManager.getBoardProfiles(),
          setBoardProfiles: (profiles) => context.boardConfigManager.setBoardProfiles(profiles),
        },
        { columnId: swimlaneToDelete.id, columnName: swimlaneToDelete.name, boardColumnIds },
      );
    }
    triggerWriteBack(context);
    // Same invalidation signal as SWIMLANE_CREATE/UPDATE. There is no
    // 'swimlane-deleted' member on BoardChangedEvent's change union, so this
    // names the deleted row's id under 'swimlane-updated'; a paired phone
    // never reads that row by id, it re-fetches the whole snapshot, so the
    // id pointing at a row that no longer exists is harmless.
    if (projectId) context.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids: [id] });
  });

  ipcMain.handle(IPC.SWIMLANE_REORDER, (_, ids, expectedProjectId?: string | null) => {
    refuseUnlessOpen(context, expectedProjectId);
    const projectId = context.currentProjectId;
    const { swimlanes } = getProjectRepos(context, projectId);
    swimlanes.reorder(ids);
    triggerWriteBack(context);
    if (projectId) context.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids });
  });

  // === Automations ===
  //
  // Replaces the ACTION_* and TRANSITION_* channels, which had zero renderer
  // callers: named actions and `from -> to` transitions were never editable in
  // the app. An automation belongs to one column, so the write is
  // whole-column: the dialog edits a draft list and saves it, and applying a
  // reorder, a delete and an insert as separate statements would make the
  // unique name index reject an intermediate state the final one does not have.
  // An unregistered id reads as empty, as SWIMLANE_LIST does: opening a database
  // for one would create it.
  ipcMain.handle(IPC.AUTOMATION_LIST, (_, projectId?: string | null) => {
    if (projectId && projectId !== context.currentProjectId && !context.projectRepo.getById(projectId)) return [];
    const { automations } = getProjectRepos(context, projectId);
    return automations.listAll();
  });

  ipcMain.handle(IPC.AUTOMATION_REPLACE_FOR_COLUMN, async (_, swimlaneId: string, rows, projectId?: string | null) => {
    // The rows go to the board the edit was for, so its file does too. The plain
    // write-back knows only the open project, and a closed one's file may hold
    // more than its database until it is read.
    const otherProject = projectId && projectId !== context.currentProjectId ? context.projectRepo.getById(projectId) : undefined;
    if (otherProject) await context.boardConfigManager.catchUpWithFiles(otherProject.id, otherProject.path);
    const { automations } = getProjectRepos(context, projectId);
    const result = automations.replaceForColumn(swimlaneId, rows);
    if (otherProject) context.boardConfigManager.writeBackForProject(otherProject.id, otherProject.path);
    else triggerWriteBack(context);
    return result;
  });

  ipcMain.handle(IPC.AUTOMATION_RUNS_FOR_TASK, (_, taskId: string, projectId?: string | null) => {
    const { automationRuns } = getProjectRepos(context, projectId);
    return automationRuns.listForTask(taskId);
  });

  // Re-runs ONE automation against the task's CURRENT state. Resolving the
  // project explicitly rather than through `getProjectRepos`' fallback: the
  // shared helper opens its own repositories and takes the task lock, and a
  // null project there would act on whichever board happens to be focused.
  ipcMain.handle(
    IPC.AUTOMATION_RUN_AGAIN,
    async (_, automationId: string, taskId: string, projectId?: string | null): Promise<AutomationRunAgainResult> => {
      const resolvedProjectId = projectId ?? context.currentProjectId;
      if (!resolvedProjectId) return { ok: false, error: 'No project is open.' };
      return runAutomationAgain(context, resolvedProjectId, taskId, automationId);
    },
  );

  // === Board Config ===
  ipcMain.handle(IPC.BOARD_CONFIG_EXISTS, () => {
    return context.boardConfigManager.exists();
  });

  ipcMain.handle(IPC.BOARD_CONFIG_EXPORT, () => {
    context.boardConfigManager.exportFromDb();
  });

  ipcMain.handle(IPC.BOARD_CONFIG_APPLY, (_, projectId: string) => {
    const project = context.projectRepo.getById(projectId);
    if (!project) throw new RefusalError(`Project ${projectId} not found`);
    // Reconcile is keyed to an explicit projectId (the kangentic.json file
    // watcher fires it for whichever project changed, not necessarily the
    // focused one), so tag the [BOARD_CONFIG] reconcile warnings with that
    // project regardless of which board the user is looking at.
    return runWithProjectLogContext(project.name, () => {
      const result = context.boardConfigManager.applyFileChange(projectId, project.path);
      // A teammate's kangentic.json can turn a column's Plan approval on or off.
      refreshPlanApprovals(projectId);
      return result.warnings;
    });
  });

  ipcMain.handle(IPC.BOARD_CONFIG_GET_LAST_WARNINGS, (_, projectId: string) => {
    return context.boardConfigManager.getLastWarnings(projectId);
  });

  // The open board's profiles, or another registered project's for a
  // workflow's planned task on that board (an unknown one has none).
  ipcMain.handle(IPC.BOARD_CONFIG_GET_BOARD_PROFILES, (_, projectId?: string | null) => {
    if (!projectId || projectId === context.currentProjectId) return context.boardConfigManager.getBoardProfiles();
    const projectPath = context.projectRepo.getById(projectId)?.path;
    return projectPath ? context.boardConfigManager.getBoardProfiles(projectPath) : [];
  });

  ipcMain.handle(IPC.BOARD_CONFIG_SET_BOARD_PROFILES, (_, profiles: BoardProfile[], requestedProjectId?: string | null) => {
    // The list replaces the whole file entry, so it goes to the board it was
    // edited for. An id that is not registered is refused, because falling back
    // to the open board would overwrite that board's profiles with another's.
    if (requestedProjectId && requestedProjectId !== context.currentProjectId) {
      const projectPath = context.projectRepo.getById(requestedProjectId)?.path;
      if (!projectPath) throw new RefusalError(`Project ${requestedProjectId} not found`);
      context.boardConfigManager.setBoardProfiles(profiles, projectPath);
      // No propagation to live sessions: it can spawn or suspend an agent, and
      // the MCP profile write leaves a board that is not open alone too.
      refreshPlanApprovals(requestedProjectId);
      return;
    }
    const projectId = context.currentProjectId;
    // Snapshot BEFORE the write: retuning a profile has to reach the live
    // sessions of the tasks riding it, exactly as editing a column reaches the
    // sessions in that column. Without this a task on an edited profile kept its
    // old model until the user moved it out and back - the settings-edit path
    // silently applied to one authoring surface and not the other.
    const previousProfiles = context.boardConfigManager.getBoardProfiles();
    context.boardConfigManager.setBoardProfiles(profiles);
    propagateBoardProfileChange(context, previousProfiles, profiles, projectId);
    // A profile can re-point a column's mode, agent or plan exit target, each
    // of which decides who approves the next plan. The board bus carries none.
    refreshPlanApprovals(projectId);
  });

  ipcMain.handle(IPC.BOARD_CONFIG_GET_SHORTCUTS, () => {
    return context.boardConfigManager.getShortcuts();
  });

  ipcMain.handle(IPC.BOARD_CONFIG_SET_SHORTCUTS, (_, actions: ShortcutConfig[], target: 'team' | 'local') => {
    context.boardConfigManager.setShortcuts(actions, target);
  });

  // Prompts are read and written for the project a menu or Settings names,
  // which need not be the open one. Only a registered project's files.
  const knownProjectPath = (projectPath: unknown): string => {
    if (typeof projectPath !== 'string' || !context.projectRepo.list().some((project) => project.path === projectPath)) {
      throw new RefusalError('Unknown project path');
    }
    return projectPath;
  };

  ipcMain.handle(IPC.BOARD_CONFIG_GET_PROMPTS, (_, projectPath: unknown): BoardPromptFiles => {
    return readProjectPromptFiles(context, knownProjectPath(projectPath)).files;
  });

  ipcMain.handle(IPC.BOARD_CONFIG_APPLY_PROMPT_CHANGE, (_, projectPath: unknown, change: unknown) => {
    const path = knownProjectPath(projectPath);
    if (!isBoardPromptChange(change)) throw new RefusalError('Invalid prompt change');
    // The Settings editor shows a starter in the UI language, so its difference
    // from the shipped text is measured in that language too.
    return applyProjectBoardPromptChange(context, path, change, translateText);
  });

  ipcMain.handle(IPC.BOARD_CONFIG_SET_DEFAULT_BASE_BRANCH, (_, branch: string) => {
    context.boardConfigManager.setDefaultBaseBranch(branch);
  });

  ipcMain.handle(IPC.BOARD_CONFIG_SET_STOP_SCRIPT, (_, projectId: string, script: string | null) => {
    const project = context.projectRepo.getById(projectId);
    if (!project) throw new RefusalError('Unknown project');
    context.boardConfigManager.setStopScript(project.path, script);
  });
}
