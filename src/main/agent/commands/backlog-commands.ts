import fs from 'node:fs';
import { TaskRepository } from '../../db/repositories/task-repository';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { AttachmentRepository } from '../../db/repositories/attachment-repository';
import { BacklogAttachmentRepository } from '../../db/repositories/backlog-attachment-repository';
import {
  addPreparedAttachments,
  attachmentFailureNote,
  attachmentsOfCall,
  requestedAttachmentCount,
  withHostAttachments,
  type PreparedAttachments,
} from './attachment-input';
import { onBoardNote, requireBoard } from './board-resolver';
import { resolveColumn } from './column-resolver';
import { scheduleLinkTimeResolve } from './task-commands';
import { linkPromotedPullRequest } from '../../pr/promoted-pull-request';
import { mcpCommandReporter } from '../mcp-http/tool-reporting';
import { isLabelListOrAbsent, LABELS_NOT_A_LIST, priorityName, priorityScaleError, priorityScaleOf, splitLabelEntries } from './label-and-priority';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import type { BacklogTaskUpdateInput } from '../../../shared/types';

// Backlog items keep a lower description cap than board tasks (whose cap is
// TASK_DESCRIPTION_MAX_LENGTH in src/shared/board/task-description-limit.ts).
// handleCreateTask enforces this before routing a `column: "Backlog"` create
// here, so an over-cap backlog description fails loudly instead of being
// silently truncated.
export const BACKLOG_DESCRIPTION_MAX_LENGTH = 10_000;

export const handleListBacklog: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const priorityFilter = params.priority as number | null;
  const query = (params.query as string | null)?.toLowerCase() ?? null;

  const db = context.getProjectDb();
  const backlogRepo = new BacklogRepository(db);

  let items = backlogRepo.list();

  if (priorityFilter !== null && priorityFilter !== undefined) {
    items = items.filter((item) => item.priority === priorityFilter);
  }
  if (query) {
    items = items.filter(
      (item) =>
        item.title.toLowerCase().includes(query) ||
        item.description.toLowerCase().includes(query) ||
        item.labels.some((label) => label.toLowerCase().includes(query)),
    );
  }

  if (items.length === 0) {
    const filterNote = query ? ` matching "${query}"` : '';
    return { success: true, message: `No backlog tasks found${filterNote}.`, data: [] };
  }

  const scale = priorityScaleOf(context);
  const lines = items.map((item) => {
    const priorityLabel = priorityName(item.priority, scale);
    const labelString = item.labels.length > 0 ? ` [${item.labels.join(', ')}]` : '';
    return `- ${item.title} (${priorityLabel})${labelString} (id: ${item.id})`;
  });

  return {
    success: true,
    message: `${items.length} backlog task(s):\n${lines.join('\n')}`,
    data: items.map((item) => ({
      id: item.id,
      title: item.title,
      description: item.description,
      priority: item.priority,
      priorityLabel: priorityName(item.priority, scale),
      labels: item.labels,
      createdAt: item.created_at,
    })),
  };
};

export const handleCreateBacklogTask: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse | Promise<CommandResponse> => withHostAttachments(params.attachments, context, (prepared) => createBacklogItem(params, context, prepared));

function createBacklogItem(
  params: Record<string, unknown>,
  context: CommandContext,
  hostAttachments: PreparedAttachments | null,
): CommandResponse {
  const title = String(params.title ?? '').slice(0, 200);
  const description = String(params.description ?? '').slice(0, BACKLOG_DESCRIPTION_MAX_LENGTH);
  const priority = (params.priority as number | null | undefined) ?? 0;
  const attachments = params.attachments as Array<{ filePath: string; filename?: string }> | null;

  // Observability for the "labels dropped on a large description" bug
  // (task #229). Logs the raw `labels` value as received (before the `?? []`
  // fallback above), so an absent key is visible as null.
  console.log('[create_backlog_task] received args:', {
    descriptionLength: description.length,
    labels: params.labels ?? null,
  });

  // Names go to the row, colors to the project's label colors.
  const rawLabels = params.labels;
  if (!isLabelListOrAbsent(rawLabels)) return { success: false, error: LABELS_NOT_A_LIST };
  const { names: labelNames, colors: labelColorMap } = splitLabelEntries(rawLabels);

  if (!title.trim()) {
    return { success: false, error: 'Title is required' };
  }

  const scale = priorityScaleOf(context);
  const priorityRefusal = priorityScaleError(priority, scale);
  if (priorityRefusal !== null) return { success: false, error: priorityRefusal };

  const db = context.getProjectDb();
  const backlogRepo = new BacklogRepository(db);

  const item = backlogRepo.create({
    title,
    description,
    priority: priority,
    labels: labelNames,
  });

  // Process file attachments if provided
  let attachmentNote = '';
  const toAttach = attachmentsOfCall(attachments, hostAttachments, context);
  if (toAttach) {
    const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
    // host-value-ok: the attachment store is on this computer
    const projectPath = context.getProjectPath();
    const { failures } = addPreparedAttachments(
      toAttach,
      (file) => backlogAttachmentRepo.add(projectPath, item.id, file.filename, file.base64Data, file.mediaType),
      'create_backlog_task',
    );
    attachmentNote = attachmentFailureNote(failures);
  }

  // Persist label colors to config if any were provided
  if (Object.keys(labelColorMap).length > 0) {
    context.onLabelColorsChanged(labelColorMap);
  }

  context.onBacklogChanged();

  const priorityLabel = priorityName(item.priority, scale);
  return {
    success: true,
    data: { id: item.id, title: item.title, priority: priorityLabel, labels: item.labels },
    message: `Created backlog task "${item.title}" (priority: ${priorityLabel}, id: ${item.id})${attachmentNote}`,
  };
}

export const handleUpdateBacklogItem: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse | Promise<CommandResponse> => withHostAttachments(params.attachments, context, (prepared) => updateBacklogItem(params, context, prepared));

function updateBacklogItem(
  params: Record<string, unknown>,
  context: CommandContext,
  hostAttachments: PreparedAttachments | null,
): CommandResponse {
  const itemId = params.itemId as string;
  const newTitle = (params.title ?? null) as string | null;
  const newDescription = (params.description ?? null) as string | null;
  const newPriority = (params.priority ?? null) as number | null;
  const rawLabels = params.labels ?? null;
  if (!isLabelListOrAbsent(rawLabels)) return { success: false, error: LABELS_NOT_A_LIST };
  const newAttachments = (params.attachments ?? null) as Array<{ filePath: string; filename?: string }> | null;

  // Observability for the "labels dropped on a large description" bug
  // (task #229). See the matching note in handleCreateBacklogTask.
  console.log('[update_backlog_item] received args:', {
    descriptionLength: typeof newDescription === 'string' ? newDescription.length : null,
    labels: rawLabels,
  });

  if (!itemId) {
    return { success: false, error: 'itemId is required' };
  }

  const scale = priorityScaleOf(context);
  if (newPriority !== null) {
    const priorityRefusal = priorityScaleError(newPriority, scale);
    if (priorityRefusal !== null) return { success: false, error: priorityRefusal };
  }

  const db = context.getProjectDb();
  const backlogRepo = new BacklogRepository(db);

  const existing = backlogRepo.getById(itemId);
  if (!existing) {
    return {
      success: false,
      error: `Backlog item "${itemId}" not found. If you remember this ID from before a backlog -> board promotion, the new task has a different UUID - search for it by title with kangentic_search_tasks or kangentic_find_task.`,
    };
  }

  const updates: Record<string, unknown> = { id: existing.id };
  const changedFields: string[] = [];

  if (newTitle !== null) {
    updates.title = String(newTitle).slice(0, 200);
    changedFields.push('title');
  }
  if (newDescription !== null) {
    updates.description = String(newDescription).slice(0, BACKLOG_DESCRIPTION_MAX_LENGTH);
    changedFields.push('description');
  }
  if (newPriority !== null) {
    updates.priority = Number(newPriority);
    changedFields.push('priority');
  }

  let labelColorMap: Record<string, string> = {};
  if (rawLabels !== null) {
    const split = splitLabelEntries(rawLabels);
    labelColorMap = split.colors;
    updates.labels = split.names;
    changedFields.push('labels');
  }

  // Attach files if provided (additive - existing attachments are untouched).
  let attachmentsAdded = 0;
  let attachmentNote = '';
  const toAttach = attachmentsOfCall(newAttachments, hostAttachments, context);
  if (toAttach) {
    const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
    // host-value-ok: the attachment store is on this computer
    const projectPath = context.getProjectPath();
    const { added, failures } = addPreparedAttachments(
      toAttach,
      (file) => backlogAttachmentRepo.add(projectPath, existing.id, file.filename, file.base64Data, file.mediaType),
      'update_backlog_item',
    );
    attachmentsAdded = added;
    attachmentNote = attachmentFailureNote(failures);
    if (attachmentsAdded > 0) changedFields.push('attachments');
  }

  if (changedFields.length === 0) {
    const attachmentsRequested = requestedAttachmentCount(toAttach);
    return {
      success: false,
      error: attachmentsRequested > 0
        ? `Failed to attach any of the ${attachmentsRequested} requested file(s); no other fields were updated.${attachmentNote}`
        : 'No fields provided to update',
    };
  }

  // The attach loop above must run BEFORE this update/getById: backlog
  // attachment_count is a stored column synced inside BacklogAttachmentRepository.add,
  // so re-reading the row here picks up the fresh count. (Contrast handleUpdateTask,
  // where attachment_count is a computed JOIN aggregate, so its re-fetch happens
  // after the loop instead.)
  const hasScalarChange = Object.keys(updates).length > 1;
  const updated = hasScalarChange ? backlogRepo.update(updates as unknown as BacklogTaskUpdateInput) : (backlogRepo.getById(existing.id) ?? existing);

  if (Object.keys(labelColorMap).length > 0) {
    context.onLabelColorsChanged(labelColorMap);
  }

  context.onBacklogChanged();

  const priorityLabel = priorityName(updated.priority, scale);
  return {
    success: true,
    message: `Updated ${changedFields.join(', ')} for "${updated.title}".${attachmentNote}`,
    data: {
      id: updated.id,
      title: updated.title,
      description: updated.description,
      priority: updated.priority,
      priorityLabel,
      labels: updated.labels,
      ...(newAttachments !== null || toAttach !== null ? { attachmentCount: updated.attachment_count, attachmentsAdded } : {}),
    },
  };
}

export const handleDeleteBacklogItem: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const itemId = params.itemId as string;

  if (!itemId) {
    return { success: false, error: 'itemId is required' };
  }

  const db = context.getProjectDb();
  const backlogRepo = new BacklogRepository(db);
  const item = backlogRepo.getById(itemId);
  if (!item) {
    return {
      success: false,
      error: `Backlog item "${itemId}" not found. If you remember this ID from before a backlog -> board promotion, the new task has a different UUID - search for it by title with kangentic_search_tasks or kangentic_find_task.`,
    };
  }

  const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
  backlogAttachmentRepo.deleteByTaskId(item.id);
  backlogRepo.delete(item.id);

  context.onBacklogChanged();

  return {
    success: true,
    message: `Deleted backlog item "${item.title}".`,
    data: { id: item.id, title: item.title },
  };
};

export const handlePromoteBacklog: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const itemIds = params.itemIds as string[];
  const columnName = params.column as string | null;

  if (!itemIds || itemIds.length === 0) {
    return { success: false, error: 'At least one backlog task ID is required' };
  }

  const db = context.getProjectDb();
  const backlogRepo = new BacklogRepository(db);
  const taskRepo = new TaskRepository(db);

  const onBoard = requireBoard(db, context, params.board, 'Nothing left the backlog.');
  if ('error' in onBoard) return { success: false, error: onBoard.error };
  const resolution = resolveColumn(db, columnName, onBoard.board.id, 'todo', {
    refuseDone: 'a backlog item cannot be promoted straight there',
  });
  if ('error' in resolution) {
    return { success: false, error: resolution.error };
  }
  const { swimlane: targetSwimlane } = resolution;

  const backlogAttachmentRepo = new BacklogAttachmentRepository(db);
  const attachmentRepo = new AttachmentRepository(db);
  // host-value-ok: the attachment store is on this computer
  const projectPath = context.getProjectPath();

  const promoted: Array<{ taskId: string; title: string }> = [];
  const notFound: string[] = [];

  for (const itemId of itemIds) {
    const item = backlogRepo.getById(itemId);
    if (!item) {
      notFound.push(itemId);
      continue;
    }

    const task = taskRepo.create({
      title: item.title,
      description: item.description,
      swimlane_id: targetSwimlane.id,
      labels: item.labels,
      priority: item.priority,
      externalId: item.external_id ?? undefined,
      externalSource: item.external_source ?? undefined,
      externalRepository: item.external_repository ?? undefined,
      externalUrl: item.external_url ?? undefined,
      issueLinks: backlogRepo.listIssueLinks(itemId),
    });

    // Copy backlog attachments to task attachments
    const backlogAttachments = backlogAttachmentRepo.list(itemId);
    for (const backlogAttachment of backlogAttachments) {
      try {
        const buffer = fs.readFileSync(backlogAttachment.file_path);
        const base64Data = buffer.toString('base64');
        attachmentRepo.add(projectPath, task.id, backlogAttachment.filename, base64Data, backlogAttachment.media_type);
      } catch (error) {
        console.error(`[promote_backlog] Failed to copy attachment "${backlogAttachment.filename}":`, error);
      }
    }
    // Clean up backlog attachment files
    backlogAttachmentRepo.deleteByTaskId(itemId);

    backlogRepo.delete(itemId);
    promoted.push({ taskId: task.id, title: task.title });

    context.onTaskCreated(task, targetSwimlane.name, targetSwimlane.id);

    // An item imported from a pull request in this project's repository becomes
    // the task's linked PR. Decided after `onTaskCreated`, which starts the spawn
    // that takes the task lock, as `create_task` orders its link-time resolve.
    const externalUrl = item.external_url;
    if (externalUrl) {
      void (async () => {
        // host-value-ok: the same path the link-time resolve reads the remote from
        const linked = await linkPromotedPullRequest(taskRepo, task.id, externalUrl, projectPath);
        if (!linked) return;
        context.onTaskPrLinkChanged?.(linked);
        scheduleLinkTimeResolve(task.id, taskRepo, context);
      })().catch((error: unknown) => {
        // The task stays unlinked until the background sweep or a link_pr call.
        mcpCommandReporter.report(error, { tags: { command: 'promote_backlog', stage: 'link_pr' } });
      });
    }
  }

  context.onBacklogChanged();

  if (promoted.length === 0) {
    return {
      success: false,
      error: `No backlog tasks found for the provided IDs. If you remember an ID from before a previous promotion, the new task has a different UUID - search for the current ID with kangentic_search_tasks.`,
    };
  }

  const lines = promoted.map((item) => `- "${item.title}" (task id: ${item.taskId})`);
  let message = `Moved ${promoted.length} item(s) to ${targetSwimlane.name}${onBoardNote(onBoard)}:\n${lines.join('\n')}`;
  if (notFound.length > 0) {
    message += `\n\nNot found: ${notFound.join(', ')}`;
  }

  return {
    success: true,
    message,
    data: { promoted, targetColumn: targetSwimlane.name, notFound },
  };
};
