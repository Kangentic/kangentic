import fs from 'node:fs';
import { msg } from '@lingui/core/runtime-macro';
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { getProjectDb } from '../../db/database';
import { writeTransaction } from '../../db/transaction';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { RemoteItemCacheRepository } from '../../db/repositories/remote-item-cache-repository';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { AutomationRunRepository } from '../../db/repositories/automation-run-repository';
import { AttachmentRepository } from '../../db/repositories/attachment-repository';
import { BacklogAttachmentRepository } from '../../db/repositories/backlog-attachment-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { cleanupTaskResources, createTransitionEngine, getProjectRepos, ensureTaskWorktree, ensureTaskBranchCheckout, notifySpawnBlocked, spawnAgent, openAttachmentFile } from '../helpers';
import { translateText } from '../../i18n/main-i18n';
import { isAbortError } from '../../shared/abort-utils';
import { createProgressCallback, clearSpawnProgress } from '../../transition-engine/spawn-progress';
import { resolveProjectContext } from '../helpers/project-repos';
import { announceTaskBoardChange, announceTaskWrite } from '../helpers/task-write-announce';
import { handlerStepReporter } from '../helpers/handler-step-report';
import { withTaskLock } from '../task-lifecycle-lock';
import { supersedeMessageDeliveries } from '../../automations/turn-end/turn-end-passes';
import { WORKFLOW_REFUSALS } from '../../../shared/workflows/workflow-refusals';
import { workflowTitleOf } from '../../workflows/workflow-lock-check';
import { isInWorkflow } from '../../workflows/workflow-home';
import { linkPR } from '../../pr/pr-linking';
import { linkPromotedPullRequest } from '../../pr/promoted-pull-request';
import { issueLinkServers, readyIssueLinkServers } from '../../issue-links/issue-link-servers';
import { sendToRenderer } from '../send-to-renderer';
import type { IpcContext } from '../ipc-context';
import type {
  BacklogTaskCreateInput,
  BacklogTaskUpdateInput,
  BacklogPromoteInput,
  BacklogDemoteInput,
  ExternalIssue,
  ExternalSource,
  ImportCacheQuery,
  ImportReconcileInput,
  ImportReconcileResult,
  ImportExecuteInput,
  Task,
} from '../../../shared/types';
import { boardRegistry, ImportSourceStore, type SourceProject } from '../../boards';
import { parseUrlForSource } from '../../boards/shared';
import { registerAsanaIpcHandlers } from '../../boards/adapters/asana';
import { registerJiraIpcHandlers } from '../../boards/adapters/jira';
import { registerLinearIpcHandlers } from '../../boards/adapters/linear';
import { registerTrelloIpcHandlers } from '../../boards/adapters/trello';
import { registerGitLabIpcHandlers } from '../../boards/adapters/gitlab';
import { registerBitbucketIpcHandlers } from '../../boards/adapters/bitbucket';
import { priorityIndexForName, priorityScaleFrom } from '../../shared/priority-scale';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { removeTaskArtifacts } from '../../artifacts/local/local-artifact-service';

/**
 * Per-task AbortControllers for in-flight backlog promotions.
 * When a promoted task is moved before the async chain completes,
 * handleTaskMove aborts the controller to prevent orphaned sessions.
 */
const promotionControllers = new Map<string, AbortController>();

/** Abort an in-flight backlog promotion for the given task. */
export function abortBacklogPromotion(taskId: string): void {
  promotionControllers.get(taskId)?.abort();
  promotionControllers.delete(taskId);
}

function getBacklogRepo(context: IpcContext): BacklogRepository {
  if (!context.currentProjectId) throw new RefusalError('No project is currently open');
  const db = getProjectDb(context.currentProjectId);
  return new BacklogRepository(db);
}

/** Save pending attachments for a backlog task and return the task with updated attachment_count. */
function savePendingAttachments(
  db: ReturnType<typeof getProjectDb>,
  projectPath: string,
  backlogTaskId: string,
  pendingAttachments?: Array<{ filename: string; data: string; media_type: string }>,
): void {
  if (!pendingAttachments?.length) return;
  const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
  for (const attachment of pendingAttachments) {
    backlogAttachmentRepo.add(projectPath, backlogTaskId, attachment.filename, attachment.data, attachment.media_type);
  }
}

/** Per-round-trip page size for the reconcile fetch (GitHub caps per_page at 100; ADO ignores it). */
const RECONCILE_PAGE_SIZE = 100;

/**
 * How stale a cache may get before a provider with no cheap id listing is forced
 * through a full, authoritative pass. Those providers only prune on a full
 * reconcile, and the only user action that asks for one is the all-imported
 * empty state's Refresh link, which a user who imports a subset never sees. Without
 * this, an item deleted on the remote would stay in their Import dialog forever.
 */
const FULL_RECONCILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * In-flight reconciles keyed by (project, source, repository). Two reconciles for
 * one key interleave destructively: the second's upsert can commit between the
 * first's keep-list snapshot and its prune, so the first deletes rows the second
 * just wrote. The renderer's own sequence token only orders one dialog's
 * responses, and a second window is a second renderer. Chaining is enough here
 * because a reconcile is idempotent, so the follower simply re-runs against
 * whatever state the leader left.
 */
const inFlightReconciles = new Map<string, Promise<ImportReconcileResult>>();

function serializeReconcile(
  key: string,
  run: () => Promise<ImportReconcileResult>,
): Promise<ImportReconcileResult> {
  const previous = inFlightReconciles.get(key);
  // report-ok: the predecessor's own handler call got this rejection, and the IPC wrap
  // reported it. A failed reconcile must not fail the next one, it only has to finish first.
  const chained = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(run);
  inFlightReconciles.set(key, chained);
  // report-ok: the handler returns this same promise, so the IPC wrap reports its rejection.
  void chained.catch(() => undefined).finally(() => {
    if (inFlightReconciles.get(key) === chained) inFlightReconciles.delete(key);
  });
  return chained;
}

/**
 * Re-stamp `alreadyImported` on cached issues from the live backlog. The flag is
 * never persisted (it goes stale as the user imports), so it is recomputed on
 * every read of the cache.
 */
function stampAlreadyImported(
  backlogRepo: BacklogRepository,
  source: ExternalSource,
  issues: ExternalIssue[],
  repository: string,
): ExternalIssue[] {
  if (issues.length === 0) return issues;
  // By the source's repository too (#872), so another source of this provider
  // holding the same id does not mark this one's item imported.
  const imported = backlogRepo.findByExternalIds(source, issues.map((issue) => issue.externalId), repository);
  return issues.map((issue) => ({ ...issue, alreadyImported: imported.has(issue.externalId) }));
}

/**
 * An item's labels with its source's Label added, once: a label the item already
 * carries in any letter case is not added again. No Label leaves them as they are.
 */
export function withSourceTaskLabel(labels: string[], taskLabel: string | undefined): string[] {
  const trimmed = taskLabel?.trim();
  if (!trimmed) return labels;
  const lowered = trimmed.toLowerCase();
  if (labels.some((label) => label.toLowerCase() === lowered)) return labels;
  return [...labels, trimmed];
}

export function registerBacklogHandlers(context: IpcContext): void {
  /**
   * The project a source reads from, for a provider that runs in or reads the
   * project's own folder (a Script source). Undefined when no project resolves.
   */
  const sourceProjectFor = (projectId?: string | null): SourceProject | undefined => {
    const { projectPath } = resolveProjectContext(context, projectId);
    if (!projectPath) return undefined;
    return { path: projectPath };
  };

  ipcMain.handle(IPC.BACKLOG_LIST, () => {
    return getBacklogRepo(context).list();
  });

  ipcMain.handle(IPC.BACKLOG_CREATE, (_, input: BacklogTaskCreateInput) => {
    if (!context.currentProjectId || !context.currentProjectPath) {
      throw new RefusalError('No project is currently open');
    }
    const db = getProjectDb(context.currentProjectId);
    const backlogRepo = new BacklogRepository(db);
    const item = backlogRepo.create(input, issueLinkServers());
    savePendingAttachments(db, context.currentProjectPath, item.id, input.pendingAttachments);
    return backlogRepo.getById(item.id) ?? item;
  });

  ipcMain.handle(IPC.BACKLOG_UPDATE, (_, input: BacklogTaskUpdateInput) => {
    if (!context.currentProjectId || !context.currentProjectPath) {
      throw new RefusalError('No project is currently open');
    }
    const db = getProjectDb(context.currentProjectId);
    const backlogRepo = new BacklogRepository(db);
    const item = backlogRepo.update(input);
    savePendingAttachments(db, context.currentProjectPath, item.id, input.pendingAttachments);
    return backlogRepo.getById(item.id) ?? item;
  });

  ipcMain.handle(IPC.BACKLOG_DELETE, (_, id: string) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    // Clean up backlog attachments before deleting the task
    new BacklogAttachmentRepository(db).deleteByTaskId(id);
    new BacklogRepository(db).delete(id);
  });

  ipcMain.handle(IPC.BACKLOG_REORDER, (_, ids: string[], movedId?: string) => {
    getBacklogRepo(context).reorder(ids, typeof movedId === 'string' ? movedId : undefined);
  });

  ipcMain.handle(IPC.BACKLOG_BULK_DELETE, (_, ids: string[]) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
    // Clean up backlog attachments before bulk delete
    for (const id of ids) {
      backlogAttachmentRepo.deleteByTaskId(id);
    }
    new BacklogRepository(db).bulkDelete(ids);
  });

  ipcMain.handle(IPC.BACKLOG_PROMOTE, async (_, input: BacklogPromoteInput) => {
    if (!context.currentProjectId || !context.currentProjectPath) {
      throw new RefusalError('No project is currently open');
    }
    const projectId = context.currentProjectId;
    const projectPath = context.currentProjectPath;
    const db = getProjectDb(projectId);
    const backlogRepo = new BacklogRepository(db);
    const tasks = new TaskRepository(db);
    const swimlanes = new SwimlaneRepository(db);
    const automations = new AutomationRepository(db);
    const automationRuns = new AutomationRunRepository(db);
    const attachments = new AttachmentRepository(db);

    const backlogAttachments = new BacklogAttachmentRepository(db);

    const targetSwimlane = swimlanes.getById(input.targetSwimlaneId);
    if (!targetSwimlane) throw new RefusalError(`Swimlane ${input.targetSwimlaneId} not found`);

    // Phase 1: Synchronous DB work - create tasks and return immediately
    const createdTasks: Task[] = [];
    const tasksToSpawn: Task[] = [];

    // Announced however the loop ends. Each task is created as the loop reaches
    // it, so a throw partway has still put the earlier ones on the board.
    const createdTaskIds: string[] = [];
    const pullRequestCandidates: Array<{ taskId: string; externalUrl: string }> = [];
    try {
      for (const backlogTaskId of input.backlogTaskIds) {
        const item = backlogRepo.getById(backlogTaskId);
        if (!item) continue;

        // Create a task from the backlog task, carrying over labels, priority, and
        // external origin (so import dedup still sees the issue after promotion).
        const task = tasks.create({
          title: item.title,
          description: item.description,
          swimlane_id: input.targetSwimlaneId,
          labels: item.labels,
          priority: item.priority,
          externalId: item.external_id ?? undefined,
          externalSource: item.external_source ?? undefined,
          externalRepository: item.external_repository ?? undefined,
          externalUrl: item.external_url ?? undefined,
          issueLinks: backlogRepo.listIssueLinks(backlogTaskId),
        });
        createdTaskIds.push(task.id);

        // An item imported from a pull request may become the task's linked PR,
        // decided after the loop: it reads the project's remote.
        if (item.external_url) pullRequestCandidates.push({ taskId: task.id, externalUrl: item.external_url });

        // Copy backlog attachments to task attachments
        const itemAttachments = backlogAttachments.list(backlogTaskId);
        for (const backlogAttachment of itemAttachments) {
          try {
            const buffer = fs.readFileSync(backlogAttachment.file_path);
            const base64Data = buffer.toString('base64');
            attachments.add(projectPath, task.id, backlogAttachment.filename, base64Data, backlogAttachment.media_type);
          } catch (error) {
            console.error(`[BACKLOG_PROMOTE] Failed to copy attachment "${backlogAttachment.filename}":`, error);
            // The item's own files are deleted right below. A copy that failed while its
            // source is still on disk used to lose that file for good. Now this item's
            // promote is undone and the failure thrown, so the item keeps its files and
            // its place in the backlog, and the IPC wrap reports it.
            if (fs.existsSync(backlogAttachment.file_path)) {
              attachments.deleteByTaskId(task.id);
              tasks.delete(task.id);
              createdTaskIds.pop();
              throw error;
            }
            // The source is already gone, so nothing is left to lose: the promote goes on
            // without that file, and the missing file is reported.
            handlerStepReporter.report(error, { tags: { area: 'backlog', step: 'promote_attachment_missing' } });
          }
        }
        // Clean up backlog attachment files
        backlogAttachments.deleteByTaskId(backlogTaskId);

        // Remove from backlog
        backlogRepo.delete(backlogTaskId);

        const freshTask = tasks.getById(task.id) ?? task;
        createdTasks.push(freshTask);

        if (targetSwimlane.auto_spawn) {
          tasksToSpawn.push(freshTask);
        }
      }
    } finally {
      if (createdTaskIds.length > 0) {
        announceTaskBoardChange(context, projectId, { change: 'task-created', ids: createdTaskIds });
      }

      // An item imported from a pull request in this project's repository becomes
      // the task's linked PR, and its state resolves now, as the edit form's save
      // does, so the card's chip lands without waiting for the background sweep.
      // Here in the `finally`, so a throw partway still links the tasks the loop
      // put on the board. A task the loop undid is gone, and the link finds no row.
      for (const candidate of pullRequestCandidates) {
        void (async () => {
          const linked = await linkPromotedPullRequest(tasks, candidate.taskId, candidate.externalUrl, projectPath);
          if (!linked) return;
          sendToRenderer(context.mainWindow, IPC.TASK_PR_LINK_CHANGED, projectId);
          // A link pass: a read that fails leaves the bare pill, and nobody sees it fail.
          await linkPR(context, { projectId, taskId: candidate.taskId, force: true, preserveLinkOnNotFound: true, caller: 'link_pass' });
        })().catch((error: unknown) => {
          // The card keeps its bare PR pill, or no pill, until the background sweep.
          handlerStepReporter.report(error, { tags: { area: 'backlog', step: 'promote_link_pr' } });
        });
      }
    }

    // Phase 2: Fire-and-forget async work - worktree setup + agent spawn
    // Runs in background so the UI updates instantly
    if (tasksToSpawn.length > 0) {
      void (async () => {
        try {
          for (const task of tasksToSpawn) {
            const promotionController = new AbortController();
            promotionControllers.set(task.id, promotionController);
            const { signal } = promotionController;

            // Serialize against any other lifecycle op (move/suspend/resume/etc)
            // for the same task. AbortController is wired up outside the lock so
            // a concurrent move can preempt this promotion before it acquires.
            await withTaskLock(task.id, async () => {
              // Promotion spawns used to be progress-silent; the card now shows
              // the same fetch/branch/worktree phases the drag path does. The
              // finally clears on every exit, including the abort path.
              const onProgress = createProgressCallback(context.mainWindow, task.id);
              try {
                try {
                  await ensureTaskWorktree(context, task, tasks, projectPath, { signal, onProgress, projectId });
                } catch (worktreeError) {
                  if (isAbortError(worktreeError)) throw worktreeError;
                  console.error('[BACKLOG_PROMOTE] Worktree creation failed:', worktreeError);
                  notifySpawnBlocked(context, task, 'worktree', worktreeError, projectId);
                  return;
                }

                try {
                  await ensureTaskBranchCheckout(context, task, projectPath, { signal, onProgress, projectId });
                } catch (checkoutError) {
                  if (isAbortError(checkoutError)) throw checkoutError;
                  console.error('[BACKLOG_PROMOTE] Branch checkout failed:', checkoutError);
                  notifySpawnBlocked(context, task, 'checkout', checkoutError, projectId);
                  return;
                }

                const sessionRepo = new SessionRepository(db);
                const engine = createTransitionEngine(context, automations, automationRuns, tasks, sessionRepo, attachments, projectId, projectPath);
                // projectId/projectPath so the spawn preamble (override lock +
                // agent resolution) sees the project defaults instead of null.
                await spawnAgent({ context, engine, tasks, sessionRepo, task, fromSwimlaneId: '*', toLane: targetSwimlane, signal, projectId, projectPath, attachments });
              } catch (error) {
                if (isAbortError(error)) {
                  console.log(`[BACKLOG_PROMOTE] Aborted promotion for task ${task.id.slice(0, 8)}`);
                  context.sessionManager.removeByTaskId(task.id, { keepShellPanes: true });
                  tasks.update({ id: task.id, session_id: null });
                  return;
                }
                throw error;
              } finally {
                clearSpawnProgress(context.mainWindow, task.id);
                if (promotionControllers.get(task.id) === promotionController) {
                  promotionControllers.delete(task.id);
                }
              }
            });
          }
        } catch (error) {
          // The promoted task sits in its column with no agent, and the tasks after it in
          // the batch are not started. The reporter skips what spawnAgent already reported.
          handlerStepReporter.report(error, { tags: { area: 'backlog', step: 'promote_spawn' } });
          console.error('[BACKLOG_PROMOTE] Background agent spawn failed:', error);
        }
      })();
    }

    return createdTasks;
  });

  ipcMain.handle(IPC.BACKLOG_DEMOTE, async (event, input: BacklogDemoteInput, requestedProjectId?: string | null) => {
    // The task's own project, stamped by the caller: the Agent Monitor demotes a
    // task of a project the board is not on (project-scoped-ipc rule).
    const { projectId, projectPath } = resolveProjectContext(context, requestedProjectId);
    if (!projectId || !projectPath) {
      throw new RefusalError('No project is currently open');
    }
    const db = getProjectDb(projectId);
    const backlogRepo = new BacklogRepository(db);
    const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
    const { tasks, attachments } = getProjectRepos(context, projectId);

    // A demote deletes the task, which would drop it from its workflow and
    // unblock what waits for it, from a menu that says only "Backlog".
    const demotableTask = (task: Task | undefined): Task => {
      if (!task) throw new RefusalError(`Task ${input.taskId} not found`);
      if (isInWorkflow(task, projectId)) {
        throw new RefusalError(WORKFLOW_REFUSALS.removeFirst(`#${task.display_id}`, workflowTitleOf(task, projectId)));
      }
      return task;
    };
    // Refused here, before the announce below can run, so a refused demote does
    // not tell a phone the card was deleted. The check inside the lock catches
    // a task that joined a workflow while this waited. That rare refusal is
    // still announced, which costs a phone one re-read of the board.
    demotableTask(tasks.getById(input.taskId));

    // Cancel any in-flight backlog promotion BEFORE queueing on the lock so
    // a stuck promotion can be aborted by this demote.
    abortBacklogPromotion(input.taskId);

    const demotion = withTaskLock(input.taskId, async () => {
      const task = demotableTask(tasks.getById(input.taskId));

      // Cancel any pending auto_command injection before cleanup, and any
      // message still waiting to be pasted, which the scheduler does not hold.
      context.terminalSubmitScheduler.cancel(input.taskId);
      supersedeMessageDeliveries(input.taskId);

      // Clean up session, worktree, and branch. The project captured at entry:
      // a switch while this waited on the lock must not scope the leftover
      // reap or the session cleanup to the newly opened project.
      await cleanupTaskResources(context, task, tasks, projectId, projectPath);

      // Create backlog task from task, preserving labels/priority (input overrides
      // task values) and external origin so a demote->reimport stays deduplicated.
      const backlogTask = backlogRepo.createFromTask(
        task.title,
        task.description,
        input.priority ?? task.priority,
        input.labels ?? task.labels,
        { externalId: task.external_id, externalSource: task.external_source, externalUrl: task.external_url, externalRepository: task.external_repository ?? null },
        task.issue_links,
      );

      // Copy task attachments to backlog task before deleting
      const taskAttachments = attachments.list(task.id);
      for (const taskAttachment of taskAttachments) {
        try {
          const buffer = fs.readFileSync(taskAttachment.file_path);
          const base64Data = buffer.toString('base64');
          backlogAttachmentRepo.add(projectPath, backlogTask.id, taskAttachment.filename, base64Data, taskAttachment.media_type);
        } catch (error) {
          console.error(`[BACKLOG_DEMOTE] Failed to copy attachment "${taskAttachment.filename}":`, error);
          // The task's own files and its row are deleted right below. A copy that failed
          // while its source is still on disk used to lose that file for good. Now the
          // backlog row this demote just made is taken back and the failure thrown, so the
          // task stays on the board with its files, and the IPC wrap reports it.
          if (fs.existsSync(taskAttachment.file_path)) {
            backlogAttachmentRepo.deleteByTaskId(backlogTask.id);
            backlogRepo.delete(backlogTask.id);
            throw error;
          }
          // The source is already gone, so nothing is left to lose: the demote goes on
          // without that file, and the missing file is reported.
          handlerStepReporter.report(error, { tags: { area: 'backlog', step: 'demote_attachment_missing' } });
        }
      }

      // Remove task attachment files from disk before deleting the task
      attachments.deleteByTaskId(task.id);

      // Delete the task from the board
      tasks.delete(task.id);
      // Its local artifacts go with the task row, as on a delete: a backlog item holds
      // none, and the folder is keyed by this task's id. Never rejects.
      void removeTaskArtifacts(projectPath, task.id);

      // Re-fetch to get updated attachment_count
      return backlogRepo.getById(backlogTask.id) ?? backlogTask;
    });
    // Announced however the demote settles once it passed the refusals above.
    // The cleanup and the backlog row commit before the task row is deleted,
    // so a late failure has still changed both lists.
    try {
      return await demotion;
    } finally {
      announceTaskWrite(context, event, projectId, { change: 'task-deleted', ids: [input.taskId] });
    }
  });

  ipcMain.handle(IPC.BACKLOG_REMAP_PRIORITIES, (_, mapping: Record<number, number>) => {
    const projectId = context.currentProjectId;
    if (!projectId) throw new RefusalError('No project is currently open');
    const backlogRepo = getBacklogRepo(context);
    const repos = getProjectRepos(context, projectId);
    // One transaction over all three, which share the project database: a
    // failure part way would leave Priority lines naming levels the tasks no
    // longer hold. Each repository's own transaction nests as a savepoint.
    const remapAll = writeTransaction(getProjectDb(projectId), () => {
      // Board tasks take the mapping too: a task promoted before a level was
      // deleted otherwise kept a number that now names another level, or none.
      const remapped = backlogRepo.remapPriorities(mapping) + repos.tasks.remapPriorities(mapping);
      // An automation's Priority line names levels by index, so it follows the
      // same mapping and keeps matching the tasks it matched.
      repos.automations.remapFilterPriorities(mapping);
      // So does a column first message's Priority line (#1303).
      repos.swimlanes.remapFirstMessageFilterPriorities(mapping);
      return remapped;
    });
    return remapAll();
  });

  ipcMain.handle(IPC.BACKLOG_RENAME_LABEL, (_, oldName: string, newName: string) => {
    const backlogCount = getBacklogRepo(context).renameLabel(oldName, newName);
    const { tasks } = getProjectRepos(context);
    const taskCount = tasks.renameLabel(oldName, newName);
    return backlogCount + taskCount;
  });

  ipcMain.handle(IPC.BACKLOG_DELETE_LABEL, (_, name: string) => {
    const backlogCount = getBacklogRepo(context).deleteLabel(name);
    const { tasks } = getProjectRepos(context);
    const taskCount = tasks.deleteLabel(name);
    return backlogCount + taskCount;
  });

  // === Backlog Attachments ===

  ipcMain.handle(IPC.BACKLOG_ATTACHMENT_LIST, (_, backlogTaskId: string) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    return new BacklogAttachmentRepository(db).list(backlogTaskId);
  });

  ipcMain.handle(IPC.BACKLOG_ATTACHMENT_ADD, (_, input: { backlog_task_id: string; filename: string; data: string; media_type: string }) => {
    if (!context.currentProjectId || !context.currentProjectPath) {
      throw new RefusalError('No project is currently open');
    }
    const maxSize = 10 * 1024 * 1024; // 10MB
    const dataSize = Buffer.byteLength(input.data, 'base64');
    if (dataSize > maxSize) throw new RefusalError(`Attachment exceeds 10MB limit (${(dataSize / 1024 / 1024).toFixed(1)}MB)`);
    const db = getProjectDb(context.currentProjectId);
    const added = new BacklogAttachmentRepository(db).add(context.currentProjectPath, input.backlog_task_id, input.filename, input.data, input.media_type);
    // A paired phone reads the item's attachment count off the board snapshot.
    announceTaskBoardChange(context, context.currentProjectId, { change: 'backlog-changed', ids: [input.backlog_task_id] });
    return added;
  });

  ipcMain.handle(IPC.BACKLOG_ATTACHMENT_REMOVE, (_, id: string) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    const repository = new BacklogAttachmentRepository(db);
    const itemId = repository.getById(id)?.backlog_task_id;
    repository.remove(id);
    if (itemId) announceTaskBoardChange(context, context.currentProjectId, { change: 'backlog-changed', ids: [itemId] });
  });

  ipcMain.handle(IPC.BACKLOG_ATTACHMENT_GET_DATA_URL, (_, id: string) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    return new BacklogAttachmentRepository(db).getDataUrl(id);
  });

  ipcMain.handle(IPC.BACKLOG_ATTACHMENT_OPEN, async (_, id: string) => {
    if (!context.currentProjectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(context.currentProjectId);
    const attachment = new BacklogAttachmentRepository(db).getById(id);
    if (!attachment) throw new RefusalError(`Backlog attachment ${id} not found`);
    return openAttachmentFile(attachment);
  });

  // --- Import handlers ---

  ipcMain.handle(IPC.BACKLOG_IMPORT_CHECK_CLI, async (_, source: ExternalSource, repository?: string) => {
    const adapter = boardRegistry.get(source);
    if (!adapter) {
      return { available: false, authenticated: false, error: translateText(msg`Unsupported source: ${{ source }}`) };
    }
    return adapter.checkCli(typeof repository === 'string' ? repository : undefined);
  });

  // Paint instantly from the persistent cache, no network. alreadyImported is
  // re-stamped from the live backlog so a just-imported item shows imported offline.
  ipcMain.handle(IPC.BACKLOG_IMPORT_GET_CACHED, (_, input: ImportCacheQuery) => {
    const projectId = input.projectId ?? context.currentProjectId;
    if (!projectId) throw new RefusalError('No project is currently open');
    const db = getProjectDb(projectId);
    const cacheRepo = new RemoteItemCacheRepository(db);
    const backlogRepo = new BacklogRepository(db);
    const issues = cacheRepo.getForSource(input.source, input.repository);
    return { issues: stampAlreadyImported(backlogRepo, input.source, issues, input.repository) };
  });

  // Fetch items changed since the cache high-water mark, merge them in, prune
  // items the remote no longer has, and return the full merged set. A 'full' mode
  // (or an empty cache) re-fetches everything.
  ipcMain.handle(IPC.BACKLOG_IMPORT_RECONCILE, async (_, input: ImportReconcileInput) => {
    const projectId = input.projectId ?? context.currentProjectId;
    if (!projectId) throw new RefusalError('No project is currently open');
    return serializeReconcile(
      `${projectId}::${input.source}::${input.repository}`,
      () => runReconcile(projectId, input),
    );
  });

  async function runReconcile(
    projectId: string,
    input: ImportReconcileInput,
  ): Promise<ImportReconcileResult> {
    const db = getProjectDb(projectId);
    const cacheRepo = new RemoteItemCacheRepository(db);
    const backlogRepo = new BacklogRepository(db);
    const adapter = boardRegistry.requireStable(input.source);
    const findAlreadyImported = (source: ExternalSource, externalIds: string[]) =>
      backlogRepo.findByExternalIds(source, externalIds, input.repository);
    const sourceProject = sourceProjectFor(projectId);

    // A provider with a cheap id listing prunes on every reconcile, so its cache
    // never goes stale. The others prune only on a full pass, so escalate one when
    // the cache has gone too long without it (MIN(fetched_at) is the last time a
    // full pass stamped every row). An unparseable timestamp compares NaN and
    // simply does not escalate. One case stays escalated for good: if the remote
    // really does empty out, nothing is upserted, so MIN(fetched_at) never advances
    // and every open re-fetches. That is the deliberate cost of never pruning
    // against an empty set - a full fetch of nothing is cheap, and the alternative
    // was deleting the cache on a transient failure.
    const oldestFetchedAt = cacheRepo.getOldestFetchedAt(input.source, input.repository);
    const overdueForFullPass = !adapter.listExternalIds
      && oldestFetchedAt !== undefined
      && Date.now() - new Date(oldestFetchedAt).getTime() > FULL_RECONCILE_MAX_AGE_MS;

    const isFull = input.mode === 'full'
      || cacheRepo.count(input.source, input.repository) === 0
      || overdueForFullPass;
    const since = isFull ? undefined : cacheRepo.getWatermark(input.source, input.repository);

    // Fetch changed items across all states so the single cache bucket stays
    // complete. ADO returns everything in one page; GitHub loops real pages.
    const fetched: ExternalIssue[] = [];
    let page = 1;
    for (;;) {
      const result = await adapter.fetch(
        { source: input.source, repository: input.repository, page, perPage: RECONCILE_PAGE_SIZE, state: 'all', since },
        findAlreadyImported,
        sourceProject,
      );
      fetched.push(...result.issues);
      if (!result.hasNextPage) break;
      page += 1;
    }

    // A source can return the same item on two pages when its ordering shifts
    // between sequential fetches, so dedupe by externalId (keeping the last, freshest
    // copy) before the upsert. Without this the added/updated counts double-count a
    // duplicate and the same row is written twice.
    const dedupedById = new Map<string, ExternalIssue>();
    for (const issue of fetched) dedupedById.set(issue.externalId, issue);
    const toCache = [...dedupedById.values()];

    const syncTime = new Date().toISOString();
    const { added, updated } = cacheRepo.upsertMany(input.source, input.repository, toCache, syncTime);

    // Auto-prune: a cheap id listing (ADO) prunes on every reconcile; without one,
    // only a full fetch is authoritative enough to prune (its result IS the set). The
    // fetched items are already committed, so a prune failure (a transient CLI error on
    // the second call) must not fail the whole reconcile and hide the just-synced data;
    // degrade to no prune this round instead.
    // An EMPTY authoritative set never prunes. "The remote really has nothing" and
    // "the provider could not answer" arrive here as the same empty array, and
    // pruning against it deletes every cached row for the source - the whole cache,
    // silently, on a transient CLI hiccup. Skipping costs a stale row until the next
    // pass returns a real answer; not skipping costs the cache this feature exists to
    // keep. The asymmetry is what decides it, so an emptied remote clears its rows on
    // the first pass that can actually say so.
    let removed = 0;
    try {
      if (adapter.listExternalIds) {
        const keepIds = await adapter.listExternalIds({ source: input.source, repository: input.repository }, sourceProject);
        if (keepIds.length > 0) {
          removed = cacheRepo.pruneMissing(input.source, input.repository, keepIds);
        }
      } else if (isFull && toCache.length > 0) {
        removed = cacheRepo.pruneMissing(input.source, input.repository, toCache.map((issue) => issue.externalId));
      }
    } catch (error) {
      // An item deleted on the remote stays in the Import dialog until a later pass prunes.
      // The reporter skips a provider that is unreachable.
      handlerStepReporter.report(error, { tags: { area: 'backlog', step: 'import_prune' } });
      console.warn('[BACKLOG_IMPORT_RECONCILE] prune step failed; skipping prune this round', error);
    }

    const all = cacheRepo.getForSource(input.source, input.repository);
    return { issues: stampAlreadyImported(backlogRepo, input.source, all, input.repository), added, updated, removed };
  }

  ipcMain.handle(IPC.BACKLOG_IMPORT_EXECUTE, async (_, input: ImportExecuteInput) => {
    if (!context.currentProjectId || !context.currentProjectPath) {
      throw new RefusalError('No project is currently open');
    }
    const db = getProjectDb(context.currentProjectId);
    const backlogRepo = new BacklogRepository(db);
    const adapter = boardRegistry.requireStable(input.source);

    const externalIds = input.issues.map((issue) => issue.externalId);
    const alreadyImportedIds = backlogRepo.findByExternalIds(input.source, externalIds, input.repository);

    // Fetch deferred per-item detail (e.g. ADO comments) for the selected items
    // and fold it into each body, so the imported backlog item carries the same
    // content the pre-defer list fetch used to. Deferring this moved the call from
    // list time to import time, which also moved when its failure lands: a
    // transient CLI error used to fail a list the user could just reopen, and would
    // now throw away an import they had already chosen items for. Comments are
    // supplementary, so degrade to the un-hydrated bodies and still import.
    let issuesToImport = input.issues;
    let detailUnavailable = 0;
    if (adapter.hydrateForImport) {
      try {
        issuesToImport = await adapter.hydrateForImport(input.repository, input.issues);
      } catch (error) {
        // report-ok: the provider's detail fetch failed, and the import result tells the user
        // how many items came in without their comments.
        console.warn('[BACKLOG_IMPORT_EXECUTE] hydrate step failed; importing without deferred detail', error);
        // Report it rather than degrading silently. The items import fine, but they
        // are missing content the user would otherwise have got, and nothing else on
        // the item says so.
        detailUnavailable = input.issues.length;
      }
    }

    const importedItems = [];
    let skippedDuplicates = 0;
    let totalSkippedAttachments = 0;
    // A provider's priority arrives as a name ("High"); the project's own scale,
    // which a person may have renamed, decides which index it lands on.
    const priorityScale = priorityScaleFrom(
      context.configManager.getEffectiveConfig(context.currentProjectPath).backlog?.priorities,
    );
    // The Label the dialog held, then the saved source's. The dialog's copy is
    // what the user saw; a source that has not reached disk still stamps it.
    const fromDialog = typeof input.taskLabel === 'string' ? input.taskLabel.trim() : '';
    const fromStore = input.sourceId
      ? new ImportSourceStore(context.currentProjectPath, context.configManager).list().find((saved) => saved.id === input.sourceId)?.taskLabel
      : undefined;
    const sourceTaskLabel = fromDialog || fromStore;
    // Each item is linked to the issue its URL names, so a self-managed server must be known first.
    const linkServers = await readyIssueLinkServers();

    for (const issue of issuesToImport) {
      if (alreadyImportedIds.has(issue.externalId)) {
        skippedDuplicates++;
        continue;
      }

      // Download inline images from the issue body (source-agnostic)
      const { attachments: inlineAttachments, skippedCount: inlineSkipped } =
        await adapter.downloadImages(issue.body);
      totalSkippedAttachments += inlineSkipped;

      // Download file attachments if the source supports them (e.g. Azure DevOps AttachedFile relations)
      const downloadedAttachments = [...inlineAttachments];
      if (adapter.downloadFileAttachments && issue.fileAttachments?.length) {
        const { attachments: fileAttachments, skippedCount: fileSkipped } =
          await adapter.downloadFileAttachments(issue.fileAttachments);
        downloadedAttachments.push(...fileAttachments);
        totalSkippedAttachments += fileSkipped;
      }

      const attachmentMetadata = downloadedAttachments.map((attachment) => ({
        originalUrl: attachment.sourceUrl,
        filename: attachment.filename,
      }));

      const item = backlogRepo.create({
        title: issue.title,
        description: issue.body,
        priority: priorityIndexForName(issue.priority, priorityScale),
        labels: withSourceTaskLabel(issue.labels, sourceTaskLabel),
        assignee: issue.assignee ?? undefined,
        itemType: adapter.workItemTypeIsItemType ? issue.itemType || undefined : undefined,
        dueDate: issue.dueDate || undefined,
        externalId: issue.externalId,
        externalSource: input.source,
        externalUrl: issue.externalUrl,
        externalRepository: input.repository,
        syncStatus: 'imported',
        externalMetadata: attachmentMetadata.length > 0 ? { attachments: attachmentMetadata } : undefined,
      }, linkServers);

      // Save downloaded images as backlog attachments
      if (downloadedAttachments.length > 0) {
        const pendingAttachments = downloadedAttachments.map((attachment) => ({
          filename: attachment.filename,
          data: attachment.data,
          media_type: attachment.mediaType,
        }));
        savePendingAttachments(db, context.currentProjectPath, item.id, pendingAttachments);
      }

      const refreshedItem = backlogRepo.getById(item.id) ?? item;
      importedItems.push(refreshedItem);
    }

    return {
      imported: importedItems.length,
      skippedDuplicates,
      skippedAttachments: totalSkippedAttachments,
      detailUnavailable,
      items: importedItems,
    };
  });

  ipcMain.handle(IPC.BACKLOG_IMPORT_SOURCES_LIST, () => {
    if (!context.currentProjectPath) throw new RefusalError('No project is currently open');
    return new ImportSourceStore(context.currentProjectPath, context.configManager).list();
  });

  ipcMain.handle(IPC.BACKLOG_IMPORT_SOURCES_ADD, async (_, input: { source: ExternalSource; url: string; taskLabel?: string; name?: string }) => {
    if (!context.currentProjectPath) throw new RefusalError('No project is currently open');
    const store = new ImportSourceStore(context.currentProjectPath, context.configManager);
    const adapter = boardRegistry.get(input.source);
    const taskLabel = typeof input.taskLabel === 'string' ? input.taskLabel : undefined;
    // A source the form names (a Script source) keeps that name; nothing below renames it.
    const name = typeof input.name === 'string' && input.name.trim() !== '' ? input.name.trim().slice(0, 100) : undefined;

    // A provider that validates sources (Jira) checks the parsed source against
    // the remote before anything is saved, so a board the account cannot open is
    // refused in the popover instead of saved as a source that never loads. Its
    // refusal reaches the renderer as the popover's error line.
    if (adapter?.prepareSource) {
      const { repository } = parseUrlForSource(input.source, input.url);
      const prepared = await adapter.prepareSource(repository, sourceProjectFor());
      return store.add(input.source, input.url, {
        label: prepared.label,
        repository: prepared.repository ?? repository,
        scopeKind: prepared.scopeKind,
        host: prepared.host,
      }, taskLabel);
    }

    const source = store.add(input.source, input.url, undefined, taskLabel, name);

    // Let the adapter enrich the label with a human-readable name if it can
    // (e.g. Asana: project GID -> project name). Best-effort; any failure
    // keeps the sync label produced by the URL parser.
    if (adapter?.resolveLabel && name === undefined) {
      try {
        const resolved = await adapter.resolveLabel(source.repository);
        if (resolved && resolved !== source.label) {
          const updated = store.updateLabel(source.id, resolved);
          if (updated) return updated;
        }
      } catch {
        // report-ok: the provider could not name the source, and the label the URL parser
        // made stays on the row the user just added.
      }
    }
    return source;
  });

  ipcMain.handle(IPC.BACKLOG_IMPORT_SOURCES_REMOVE, (_, id: string) => {
    if (!context.currentProjectPath) throw new RefusalError('No project is currently open');
    new ImportSourceStore(context.currentProjectPath, context.configManager).remove(id);
  });

  ipcMain.handle(IPC.BACKLOG_IMPORT_SOURCES_UPDATE, (_, input: { id: string; taskLabel: string; name?: string }) => {
    if (!context.currentProjectPath) throw new RefusalError('No project is currently open');
    const updated = new ImportSourceStore(context.currentProjectPath, context.configManager).update(input.id, {
      taskLabel: typeof input.taskLabel === 'string' ? input.taskLabel : '',
      ...(typeof input.name === 'string' ? { name: input.name.trim().slice(0, 100) } : {}),
    });
    if (!updated) throw new RefusalError('That source is no longer saved.');
    return updated;
  });

  // Asana and Jira own their own IPC surfaces under
  // src/main/boards/adapters/<provider>/ipc-handlers.ts so each adapter folder is
  // self-contained. Register them here because their sign-in is part of the
  // backlog import flow.
  registerAsanaIpcHandlers();
  registerJiraIpcHandlers();
  registerLinearIpcHandlers();
  registerTrelloIpcHandlers();
  registerGitLabIpcHandlers();
  registerBitbucketIpcHandlers();
}
