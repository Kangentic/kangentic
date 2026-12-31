/**
 * Builds a CommandContext for a given project ID. Captures all the IPC
 * broadcasts and side effects (auto-spawn, worktree cleanup, renderer
 * notifications) that the in-process MCP HTTP server fires when an
 * agent tool call mutates the board.
 */
import { findBoardsNamed } from '../project-boards/boards-by-name';
import { IPC } from '../../shared/ipc-channels';
import { agentSessionCap } from '../../shared/agent/agent-session-cap';
import { getProjectDb } from '../db/database';
import { autoSpawnForTask, reapTaskLeftovers } from '../ipc/helpers';
import { handleTaskMove } from '../ipc/handlers/task-move';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import { removeSessionFolders } from '../ipc/helpers/session-folders';
import { closeTaskWindows } from '../ipc/helpers/task-windows';
import { endDesignAgentFor } from '../artifacts/design-agent';
import { readTaskRunningWork } from '../ipc/helpers/task-running-work';
import { resolveOwnerApproval } from '../running-work-approval/owner-approval';
import { readRunGroups } from '../ipc/helpers/column-run-groups';
import { resolveEffectiveBaseBranch } from '../ipc/helpers/task-git';
import { deliverMessageAfterMove } from '../automations/turn-end/deliver-message';
import { isOwnersCall } from '../automations/turn-end/owners-call';
import { runAutomationAgain } from '../ipc/helpers/automation-run-again';
import { readTaskReport } from '../ipc/helpers/task-report';
import { readTaskChanges } from '../ipc/handlers/git-diff';
import { waitForChurnRead } from '../ipc/handlers/git-stats-capture';
import { applyTaskSettingsToLiveSession } from '../ipc/handlers/task-runtime-override';
import { withTaskLock } from '../ipc/task-lifecycle-lock';
import { deliverTaskEditNote, taskAgentState } from '../held-messages/task-edit-note-delivery';
import { relayArtifactNotes } from '../artifacts/local/artifact-notes-relay';
import { designGuideSourceOf } from '../artifacts/design-guide-source';
import { saveAgentGuideChange, storedDesignGuideChanges } from '../artifacts/design-guide-store';
import { WorktreeManager, prepareWorktreeForRemoval } from '../git/worktree-manager';
import { worktreeOwnerOf } from '../git/remote-worktree';
import { sendToRenderer } from '../ipc/send-to-renderer';
import { applyProjectBoardPromptChange, readProjectPromptFiles } from '../board-prompts/prompt-store';
import { englishText } from '../../shared/i18n/english';
import { reportUnrecognisedArtifactDomains } from '../artifacts/artifact-domain-report';
import {
  propagateBoardProfileChange,
  propagateStrategyToLiveSessions,
  buildColumnStrategyChanges,
} from '../ipc/handlers/strategy-propagation';
import type { CommandContext } from './commands';
import type { IpcContext } from '../ipc/ipc-context';
import type { AppConfig, Task } from '../../shared/types';
import { RequestResolver } from './mcp-http/project-resolver';
import { prResolveOptionsFromGitConfig, prRepollInFlightFromGitConfig } from '../pr/pr-linking';
import type { TaskKnowledge } from '../retrieval/task-knowledge';
import { retrievalClient } from '../retrieval/retrieval-client';
import { taskSummariesOn } from '../../shared/retrieval/answer-agent';
import { agentPathsForProject } from '../remote/host-paths';
import { hostAccessFor } from '../remote/host-transfer';

/**
 * After an agent's task write: report the hosts of the artifacts agents added
 * that Kangentic does not recognise. Every call is safe to repeat, since a host
 * is reported once per install.
 */
function reportAgentArtifactDomains(task: Task): void {
  const added = (task.artifacts ?? []).filter((artifact) => artifact.source === 'agent');
  if (added.length > 0) reportUnrecognisedArtifactDomains(added.map((artifact) => artifact.url), 'agent');
}

/**
 * Resolve a project ID to a CommandContext, or return null if the project
 * isn't recognised. The HTTP server calls this once per request to scope
 * tool execution to the requested project.
 */
export function buildCommandContextForProject(
  ipcContext: IpcContext,
  projectId: string,
): CommandContext | null {
  const project = ipcContext.projectRepo.getById(projectId);
  if (!project) return null;
  const projectPath = project.path;
  const agentPaths = agentPathsForProject(project);

  return {
    projectId,
    getProjectDb: () => getProjectDb(projectId),
    getProjectPath: () => projectPath,
    findBoardsNamed: (name) => findBoardsNamed(ipcContext.projectRepo.list(), name, projectId),
    catchUpWithFiles: () => ipcContext.boardConfigManager.catchUpWithFiles(projectId, projectPath),
    agentPaths: () => agentPaths,
    hostAccess: () => (agentPaths.hostId ? hostAccessFor(agentPaths.hostId) : null),
    // Bound to the request's project: a cross-project create validates its
    // priority against the board it files into. An empty or unreadable scale
    // reads as the seeded one in `priorityScaleOf`, rather than failing the call.
    getBacklogDisplayConfig: () => {
      try {
        const backlog = ipcContext.configManager.getEffectiveConfig(projectPath).backlog;
        return { priorities: backlog?.priorities ?? [], labelColors: backlog?.labelColors ?? {} };
      } catch (error) {
        console.warn('[mcp] Could not read the priority scale and label colors; using the seeded scale:', error);
        return { priorities: [], labelColors: {} };
      }
    },
    getDevServerPortRange: () => {
      const devServer = ipcContext.configManager.getEffectiveConfig(projectPath).devServer;
      return { rangeStart: devServer?.portRangeStart, rangeEnd: devServer?.portRangeEnd };
    },
    // Board default FIRST, matching `resolveEffectiveBaseBranch` in
    // ipc/helpers/task-git.ts, which is what actually decides the base a
    // worktree gets cut from. `defaultBaseBranch` is team-shared through
    // kangentic.json and overlays the effective config, so reading the config
    // alone reports `main` for a project whose board says `develop` - and the
    // linker would then measure a task against a base its worktree was never
    // cut from. The ForPath variant is required, not incidental: an MCP tool
    // call routinely targets a project that is not the active board.
    getDefaultBaseBranch: () => {
      try {
        // `||`, not `??`: an empty string in either layer falls through, exactly
        // as `resolveEffectiveBaseBranch` does it. Under `??` an empty base
        // would win and defeat the linker's base-tip bail, whose three ref forms
        // can none of them match an empty branch name.
        return ipcContext.boardConfigManager.getDefaultBaseBranchForPath(projectPath)
          || ipcContext.configManager.getEffectiveConfig(projectPath).git?.defaultBaseBranch;
      } catch {
        // An unreadable config must not fail the tool call; it just leaves the
        // linker on its 'main' fallback.
        return undefined;
      }
    },
    // Same project binding and the same failure posture as the base branch:
    // an unreadable config reads as every option off, never a failed call.
    // The key mapping itself is the linker's, so a sweep and a tool-triggered
    // resolve of the same PR can never disagree.
    getPrResolveOptions: () => {
      try {
        return prResolveOptionsFromGitConfig(ipcContext.configManager.getEffectiveConfig(projectPath).git);
      } catch {
        return {};
      }
    },
    // Same binding, failure posture, and shared mapping as the resolve options.
    getPrRepollInFlight: () => {
      try {
        return prRepollInFlightFromGitConfig(ipcContext.configManager.getEffectiveConfig(projectPath).git);
      } catch {
        return false;
      }
    },
    getSessionTurnStartedAt: (sessionId) => ipcContext.sessionManager.workTurnStartedAt(sessionId),
    // The cap is global-only and a project file's copy is dropped on read (parseProjectOverrides),
    // so the effective config of any project reads the value the queue was given
    // (applyRuntimeConfig, register-all).
    readAgentSlots: () => ({
      running: ipcContext.sessionManager.agentSlotsInUse,
      queued: ipcContext.sessionManager.queuedCount,
      cap: agentSessionCap(ipcContext.configManager.getEffectiveConfig(projectPath).agent),
    }),
    // Explicit path, not the active project: a cross-project tool call must
    // resolve its profile selector against the board it is targeting. The same
    // reason applies to the write - an agent syncing profiles between projects
    // targets a board that is usually not the one on screen.
    getBoardProfiles: () => ipcContext.boardConfigManager.getBoardProfiles(projectPath),
    setBoardProfiles: (profiles) => {
      const previousProfiles = ipcContext.boardConfigManager.getBoardProfiles(projectPath);
      ipcContext.boardConfigManager.setBoardProfiles(profiles, projectPath);
      // Profiles are config-only, so no board-changed event covers them; without
      // this push an open Board Manager would keep showing the pre-edit list.
      // The renderer filters on projectId and ignores other projects' writes.
      sendToRenderer(ipcContext.mainWindow, IPC.BOARD_CONFIG_BOARD_PROFILES_CHANGED, projectId);
      // The same live-session propagation the Board Manager's own save runs: an
      // agent retuning a profile ("swap Opus 4.8 for Opus 5 everywhere") has to
      // reach in-flight sessions exactly as a human edit does. Scoped to the
      // ACTIVE project - `propagateStrategyToLiveSessions` resolves sessions
      // through the active context, and a background project has no live PTYs to
      // update; its tasks pick the change up from config when they next spawn.
      if (projectId === ipcContext.currentProjectId) {
        propagateBoardProfileChange(ipcContext, previousProfiles, profiles, projectId);
      }
    },
    // The request's project, like the profiles: an agent can save a prompt to a
    // board that is not on screen. The store writes by the rules Settings uses
    // and tells every window. Starter text is read in English here, as every
    // MCP answer is.
    getBoardPromptFiles: () => readProjectPromptFiles(ipcContext, projectPath).files,
    applyBoardPromptChange: (change) => applyProjectBoardPromptChange(ipcContext, projectPath, change, englishText),

    onTaskCreated: (task, columnName, swimlaneId) => {
      sendToRenderer(
        ipcContext.mainWindow, IPC.TASK_CREATED_BY_AGENT, task.id, task.title, columnName, projectId,
      );
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'task-created', ids: [task.id] });
      reportAgentArtifactDomains(task);
      // Auto-spawn fire-and-forget so the tool call returns immediately
      // and Claude doesn't block on a multi-second PTY spawn.
      autoSpawnForTask(ipcContext, projectId, task, swimlaneId).catch((err) => {
        console.error('[mcp-http auto-spawn] Failed:', err);
      }).finally(() => {
        // The push above reloaded the board before the spawn wrote the task's
        // agent, worktree and session. Quiet re-sync, or the board keeps a task
        // with none of them and the context bar names the default agent.
        sendToRenderer(ipcContext.mainWindow, IPC.TASK_SESSION_RESYNC, projectId);
      });
    },

    onTaskUpdated: (task) => {
      sendToRenderer(ipcContext.mainWindow, IPC.TASK_UPDATED_BY_AGENT, task.id, task.title, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'task-updated', ids: [task.id] });
      reportAgentArtifactDomains(task);
    },

    // Same board invalidation as onTaskUpdated, on the quiet channel. Used by
    // the link-time PR re-resolve, which is a write the app fired in response
    // to the agent's write - the agent's own call already toasted, and the
    // re-resolve usually restores exactly the state that write cleared.
    onTaskPrLinkChanged: (task) => {
      sendToRenderer(ipcContext.mainWindow, IPC.TASK_PR_LINK_CHANGED, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'task-updated', ids: [task.id] });
    },

    // The same apply step the ContextBar pick runs, so a pin an agent or the
    // phone sets reaches the running session instead of waiting for the next
    // spawn. Only the fields the write moved count, as on a pick. Per-task
    // locked so it cannot race a drag. Not limited to the active project the
    // way a column edit is: this restarts an existing session in place and
    // spawns nothing new, which is what the pick already does for any project.
    //
    // Deferred a macrotask, not just backgrounded: the lock starts its body
    // synchronously, and the restart writes the agent's exit sequence into the
    // PTY. Run inline, that lands before the tool reply is sent, so an agent
    // updating its own task loses the reply that tells it its turn is ending.
    onTaskSettingsChanged: (task, changed) => {
      if (!task.session_id) return;
      const taskId = task.id;
      setImmediate(() => {
        void withTaskLock(taskId, () => applyTaskSettingsToLiveSession(
          ipcContext, projectId, projectPath, taskId, changed,
        )).then((result) => {
          // A restart (or a failed one) cleared task.session_id, so the board
          // holds a stale id. Quiet re-sync, as a column edit's restart sends.
          if (!result.ok || result.mode === 'restart') {
            sendToRenderer(ipcContext.mainWindow, IPC.TASK_SESSION_RESYNC, projectId);
          }
          if (!result.ok) {
            console.warn(`[mcp-http update_task] Could not apply settings to task ${taskId.slice(0, 8)}: ${result.reason}`);
          }
        }).catch((error) => {
          console.error(`[mcp-http update_task] Settings apply failed for task ${taskId.slice(0, 8)}:`, error);
        });
      });
    },

    // Whether the task has an agent, beside its column in the task reads (#1501).
    readTaskAgentState: (task, role) => taskAgentState(ipcContext, projectId, task, role),

    // Another agent changed this task's description or attachments (#1501): its
    // own agent hears about it after its turn, or at its next start.
    notifyTaskAgentOfEdit: (task, note) => deliverTaskEditNote(ipcContext, projectId, task, note),

    // The owner's words on a saved version, relayed by the task's agent (#1495): the Artifacts
    // view's own Send, so the Design agent gets the version's files and the note shows on it.
    relayArtifactNotes: (task, relay) => relayArtifactNotes(ipcContext, projectId, task, relay),

    // The owner's note as a design guide rule (#1510). The guide is the app's, so no project is named.
    designGuide: {
      changes: () => storedDesignGuideChanges(ipcContext),
      save: (summary, change, taskId) => saveAgentGuideChange(ipcContext, summary, change, taskId),
      sourceOf: (sessionId) => designGuideSourceOf(ipcContext.sessionManager, sessionId),
    },

    onTaskDeleted: (task, sessionIds) => {
      // Kill any live PTY for the task. The exit promise is captured BETWEEN the
      // kill and the remove: awaitExit resolves at once for a row that is gone,
      // and a young session's kill waits out its exit-sequence grace
      // (SessionManager.kill), so the reap and the worktree removal below must
      // wait for the process, not for the call.
      let sessionExited: Promise<void> = Promise.resolve();
      if (task.session_id) {
        try {
          ipcContext.sessionManager.kill(task.session_id);
          sessionExited = ipcContext.sessionManager.awaitExit(task.session_id);
          ipcContext.sessionManager.remove(task.session_id);
        } catch { /* may already be dead */ }
      }
      // Resolves once a spawn of the task still in flight has settled: the PTY
      // its host may already have started holds the worktree until it exits,
      // and the task row may not name that session yet (see task-cleanup.ts).
      const spawnsSettled = ipcContext.sessionManager.removeByTaskId(task.id);

      // The exit wait and the reap run BEFORE the per-project git queue is
      // taken: holding it for the grace would head-of-line block every other
      // task's worktree work in the project (see task-cleanup.ts).
      const worktreePath = task.worktree_path;
      void (async () => {
        await sessionExited;
        await spawnsSettled;
        // The task's Design agent (#1370) runs under its own made-up task id,
        // so the removal above does not reach it. Before the reap, as at Done.
        await endDesignAgentFor(ipcContext, projectId, task.id);
        // Its pop-out windows and offscreen lane go once its sessions have,
        // as `cleanupTaskSession` does for the UI delete.
        closeTaskWindows(projectId, task.id);
        // An MCP delete is a terminal transition, so it kills what the task's
        // agents left running, exactly as the UI delete path does in
        // `cleanupTaskSession`. Every task, worktree or not: a project-folder
        // task's dev server outlives it just the same. Before the removal: a
        // live process holding the worktree as its cwd is what makes the
        // delete fail on Windows.
        const reapVerdict = await reapTaskLeftovers(ipcContext, projectPath, [{ id: task.id, worktree_path: worktreePath, title: task.title }], { caller: 'mcp_delete' });
        // The removal above took only the live session's folder: a paused
        // session's path was already detached, and an earlier session of the
        // task is not in the registry at all.
        await removeSessionFolders({ projectPath, sessionIds, sessionManager: ipcContext.sessionManager });
        // Best-effort worktree + branch cleanup
        if (!worktreePath) return;
        // The agent's exit fired a churn capture into this worktree. Let it
        // finish before the folder goes, as the UI delete does, so the task
        // keeps its last capture.
        await waitForChurnRead(worktreePath);
        // Outside the queue, as the UI delete does (`deleteTaskWorktree`): it
        // waits for a creation still setting this path up, which a removal
        // inside the queue would refuse, leaving the worktree and branch behind.
        await prepareWorktreeForRemoval(worktreePath, 'thorough');
        const worktreeManager = new WorktreeManager(projectPath);
        await worktreeManager.withLock(async () => {
          const removed = await worktreeManager.removeWorktree(worktreePath, {
            owner: worktreeOwnerOf(task),
            caller: 'mcp_delete',
            reapLeftRunning: reapVerdict.tasksLeftRunningInWorktree.has(task.id),
          });
          if (removed && task.branch_name) {
            const config = ipcContext.configManager.getEffectiveConfig(projectPath);
            if (config.git.autoCleanup) {
              try { await worktreeManager.pruneWorktrees(); } catch { /* best effort */ }
              await worktreeManager.removeBranch(task.branch_name);
            }
          }
        }, { label: `mcp-worktree:${task.id.slice(0, 8)}` });
      })().catch((error) => {
        console.error(`[mcp-http delete] Cleanup failed for task ${task.id.slice(0, 8)}:`, error);
      });

      sendToRenderer(ipcContext.mainWindow, IPC.TASK_DELETED_BY_AGENT, task.id, task.title, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'task-deleted', ids: [task.id] });
    },

    // The only callback here that does NOT hand-roll its own push + bus pair.
    // handleTaskMove owns the fan-out for every one of its callers, keyed on the
    // origin passed in - which also drops the raw-SQL re-read this used to need
    // purely to recover a title for the toast.
    onTaskMove: async (input, options) => {
      const message = options?.message?.trim();
      // Whether the owner asked for this move (`isOwnersCall`). A transcript
      // read starts now and the move awaits it once it has registered
      // (`handleTaskMove`), so a newer move of the task still supersedes this
      // one during the read.
      const ownerRequested = isOwnersCall(ipcContext.sessionManager, options?.callerSessionId);
      const moveOptions = {
        ...(options?.moverIsTaskAgent ? { moverIsTaskAgent: true } : {}),
        ...(options?.moverSessionId ? { moverSessionId: options.moverSessionId } : {}),
        ...(message ? { carriesMessage: true } : {}),
        ownerRequested,
      };
      await handleTaskMove(ipcContext, input, 'agent', projectId, projectPath, moveOptions);
      if (!message) return;
      // Only once the task really landed: a refused or superseded move has
      // nobody in the destination to hand the message to.
      const landed = getProjectRepos(ipcContext, projectId).tasks.getById(input.taskId);
      if (landed?.swimlane_id !== input.targetSwimlaneId) return;
      const columnName = getProjectRepos(ipcContext, projectId).swimlanes.getById(input.targetSwimlaneId)?.name ?? 'the next column';
      void deliverMessageAfterMove(ipcContext, projectId, input.taskId, columnName, message);
    },

    readRunGroups: () => readRunGroups(ipcContext.sessionManager, projectId),

    onTasksReordered: (swimlane, orderedTaskIds) => {
      // SWIMLANE_UPDATED_BY_AGENT, not TASK_UPDATED_BY_AGENT, and the channel
      // rather than `onSwimlaneUpdated`.
      //
      // The channel: the renderer fires a toast per push, and the task one
      // names a single card ("Task updated by agent: X"), so an eight-card
      // reorder would announce one arbitrary card. The swimlane handler is
      // deliberately kind-agnostic ("Column changed by agent") - see the
      // comment on it in `useAgentDrivenInvalidation` - which is exactly right
      // for a reorder, and it runs the same `scheduleBoardReload()` that
      // refetches tasks.
      //
      // Not the callback: `onSwimlaneUpdated` also writes back to
      // `kangentic.json` and propagates column strategy to live sessions. A
      // reorder changes neither the column's config nor any session.
      sendToRenderer(ipcContext.mainWindow, IPC.SWIMLANE_UPDATED_BY_AGENT, swimlane.id, swimlane.name, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'task-updated', ids: orderedTaskIds });
      // In a column with an agent limit the order is its line, so the next
      // task to start, and each waiting card's place, may have changed.
      ipcContext.sessionManager.drainQueue();
    },

    onSwimlaneUpdated: (swimlane, previous) => {
      sendToRenderer(ipcContext.mainWindow, IPC.SWIMLANE_UPDATED_BY_AGENT, swimlane.id, swimlane.name, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids: [swimlane.id] });
      // Persist team-shared column fields (color, model/effort/permission
      // overrides, auto-command, ...) to kangentic.json so an agent's column
      // edit survives a restart and reaches teammates via git. Project-scoped
      // so a cross-project update_column reaches the right project's file, not
      // just the currently-active one. Best-effort: writeBackForProject never
      // throws, and says why when it did not write, which the tool reports.
      const notSavedReason = ipcContext.boardConfigManager.writeBackForProject(projectId, projectPath);
      // A limit turned off lets the next tasks start in ANY project. This starts
      // what already waits, so it needs none of the scoping below.
      ipcContext.sessionManager.drainQueue();
      // The same live-session propagation the Board Manager's own save runs. This
      // path used to do NOTHING here, so an agent editing a column missed even
      // the model/effort injection the UI path has, on top of the auto_spawn
      // reconcile.
      //
      // Scoped to the ACTIVE project deliberately, and NOT because a background
      // project has no live sessions - it can have them, which is what the
      // cross-project Agent Monitor and the sidebar's per-project agent counts
      // are built on. The reason is blast radius: this reconcile SPAWNS, and a
      // spawn creates a worktree and checks out a branch in a checkout the user
      // is not looking at. A background project's tasks pick the new column
      // config up when they next spawn. The cost is that an agent turning
      // auto_spawn off on a non-focused project leaves that project's agents
      // running until it is next opened.
      if (previous && projectId === ipcContext.currentProjectId) {
        propagateStrategyToLiveSessions(
          ipcContext,
          'MCP_UPDATE_COLUMN',
          buildColumnStrategyChanges({ context: ipcContext, projectId, before: previous, after: swimlane }),
          projectId,
        );
      }
      return notSavedReason;
    },

    onSwimlaneDeleted: (swimlane) => {
      // Reuses SWIMLANE_UPDATED_BY_AGENT rather than adding a delete channel:
      // the renderer's only consumer (useAgentDrivenInvalidation) treats it as
      // "this project's columns changed, re-read them", which is exactly right
      // for a delete.
      sendToRenderer(ipcContext.mainWindow, IPC.SWIMLANE_UPDATED_BY_AGENT, swimlane.id, swimlane.name, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'swimlane-updated', ids: [swimlane.id] });
      // Load-bearing, not just for teammates: kangentic.json re-seeds the DB on
      // project open (applyConfigOnOpen runs before the export), so without this
      // the deleted column is re-created from the stale file entry - with the
      // same uuid - the next time the project is opened. The column's
      // kangentic.local.json entry goes first, for the same reason.
      ipcContext.boardConfigManager.removeLocalColumn(projectId, projectPath, swimlane.id);
      return ipcContext.boardConfigManager.writeBackForProject(projectId, projectPath);
    },

    onBacklogChanged: () => {
      sendToRenderer(ipcContext.mainWindow, IPC.BACKLOG_CHANGED_BY_AGENT, projectId);
      ipcContext.boardEvents.emitBoardChanged({ projectId, change: 'backlog-changed', ids: [] });
    },

    onLabelColorsChanged: (colors) => {
      ipcContext.configManager.save({ backlog: { labelColors: colors } } as Partial<AppConfig>);
      sendToRenderer(ipcContext.mainWindow, IPC.BACKLOG_LABEL_COLORS_CHANGED);
    },

    // The SAME entry point the failure toast's Run again action uses, so an
    // agent re-running an automation and a user clicking Run again get
    // identical behavior: the task lock, the five-minute budget, a fresh run
    // row, and the task's current state rather than the state at failure time.
    onRunAutomation: (automationId, taskId) =>
      runAutomationAgain(ipcContext, projectId, taskId, automationId),

    // Written summaries show whatever the Task summaries switch says: the
    // switch stops new ones being written, and the ones already written keep
    // helping, as they do in search and Ask. The whole read waits on the index,
    // which is the switch that says whether the index may be read at all.
    readTaskKnowledge: async (taskIds) => {
      let knowledgeGraph: AppConfig['knowledgeGraph'];
      try {
        knowledgeGraph = ipcContext.configManager.load().knowledgeGraph;
      } catch {
        knowledgeGraph = undefined;
      }
      if (knowledgeGraph?.indexingEnabled === false) return { indexOn: false };
      let byTask: Map<string, TaskKnowledge>;
      try {
        byTask = await retrievalClient.call('task.knowledge', { projectId, taskIds });
      } catch (error) {
        console.warn('[MCP] could not read task knowledge:', error instanceof Error ? error.message : error);
        byTask = new Map();
      }
      return { indexOn: true, summariesOn: taskSummariesOn(knowledgeGraph), byTask };
    },

    listSessionSummaries: () => retrievalClient.call('sessions.summaries', { projectId }),

    // The completed task view's own two reads, so `get_task_report` shows
    // what the view shows. The report carries no git commits, so the git
    // read skips their web links.
    readTaskReport: (taskId, options) => readTaskReport(ipcContext, projectId, taskId, options),
    readTaskChanges: (taskId) => readTaskChanges(ipcContext, { projectId, taskId }, { commitWebLinks: false }),

    readTaskRunningWork: (task, ownerProjectId = projectId) => readTaskRunningWork(task, {
      hasLiveOrStartingSession: (taskId) => ipcContext.sessionManager.hasLiveOrStartingSession(taskId),
      defaultBaseBranchOf: (taskToRead) => resolveEffectiveBaseBranch(
        ipcContext,
        taskToRead,
        ownerProjectId === projectId ? projectPath : ipcContext.projectRepo.getById(ownerProjectId)?.path ?? projectPath,
      ),
    }),
    hasLiveOrStartingSession: (taskId) => ipcContext.sessionManager.hasLiveOrStartingSession(taskId),
    resolveOwnerApproval: (callerSessionId, tasks) => resolveOwnerApproval({
      sessions: ipcContext.sessionManager,
      projectNameOf: (id) => ipcContext.projectRepo.getById(id)?.name ?? null,
    }, callerSessionId, tasks),
  };
}

/**
 * Build a `RequestResolver` bound to the given URL-path project. Each MCP
 * HTTP request gets its own resolver so per-tool `project` arguments can
 * swap the active context while the URL remains stable. Returns null when
 * the project is unknown - the HTTP server responds 404 in that case.
 */
export function createRequestResolver(
  ipcContext: IpcContext,
  defaultProjectId: string,
): RequestResolver | null {
  const project = ipcContext.projectRepo.getById(defaultProjectId);
  if (!project) return null;
  const defaultContext = buildCommandContextForProject(ipcContext, defaultProjectId);
  if (!defaultContext) return null;
  return new RequestResolver({
    ipcContext,
    defaultContext,
    defaultProjectId,
    defaultProjectName: project.name,
  });
}
