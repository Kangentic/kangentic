export type { CommandContext, CommandResponse, CommandHandler } from './types';
export { resolveColumn, listActiveSwimlanes } from './column-resolver';

import { handleCreateTask, handleUpdateTask, handleDeleteTask, handleMoveTask, handleReorderTasks, handleLinkPr, handleLinkIssue, handleRemoveAttachment } from './task-commands';
import { handleUpdateColumn, handleCreateColumn, handleDeleteColumn } from './column-commands';
import { handleListColumns, handleListTasks } from './inventory-commands';
import {
  handleListAutomations,
  handleSetAutomations,
  handleGetAutomationRuns,
  handleRunAutomation,
} from './automation-commands';
import {
  handleListBoardProfiles,
  handleCreateBoardProfile,
  handleUpdateBoardProfile,
  handleDeleteBoardProfile,
} from './profile-commands';
import { handleListPrompts, handleCreatePrompt, handleUpdatePrompt, handleDeletePrompt } from './prompt-commands';
import { handleSearchTasks, handleFindTask, handleGetCurrentTask } from './search-commands';
import { handleGetTaskReport } from './task-report-commands';
import { handleGetTaskStats, handleBoardSummary, handleListSessions, handleGetSessionHistory, handleGetColumnDetail } from './analytics-commands';
import { handleGetUsageStats } from './usage-commands';
import { handleListBacklog, handleCreateBacklogTask, handlePromoteBacklog, handleUpdateBacklogItem, handleDeleteBacklogItem } from './backlog-commands';
import { handleGetHandoffContext } from './handoff-commands';
import { handleGetTranscript, handleQueryDb } from './inspect-commands';
import { handleGetSessionFiles, handleGetSessionEvents } from './session-files-commands';
import { handleGetActivityIntervals } from './activity-interval-commands';
import { handleReserveDevPorts, handleCheckDevPorts } from './dev-port-commands';
import { handleSwitchAccount } from './account-commands';
import {
  handleListWorkflows,
  handleGetWorkflow,
  handleSaveWorkflow,
  handleStartWorkflow,
  handlePauseWorkflow,
  handleResumeWorkflow,
  handleRenameWorkflow,
  handleAddWorkflowTask,
  handleLinkWorkflowTasks,
  handleUnlinkWorkflowTasks,
  handleSetTaskRoute,
  handleRemoveFromWorkflow,
  handleSendWorkflowTaskToTodo,
  handleRequestProjectAccess,
  handleDeleteWorkflow,
} from './workflow-commands';
import { handleArtifactSave, handleArtifactOriginal, handleArtifactKit, handleArtifactList, handleArtifactRead, handleArtifactPicture, handleArtifactRename, handleArtifactDelete, handleArtifactOpen, handleArtifactNotes } from './artifact-commands';
import { handleDesignGuide } from './design-guide-commands';
import type { CommandHandler } from './types';

/**
 * A command that ends in a write of `kangentic.json` takes a closed project's
 * files in first. That write puts the whole database in the file, so a board or
 * a column a git pull added since the project was last open would be lost.
 */
function afterReadingFiles(handler: CommandHandler): CommandHandler {
  return async (params, context) => {
    await context.catchUpWithFiles?.();
    return handler(params, context);
  };
}

/**
 * Registry mapping command method names to their handler functions.
 * Used by the in-process MCP HTTP server (mcp-http-server.ts) to
 * dispatch tool calls into the right handler.
 */
export const commandHandlers: Record<string, CommandHandler> = {
  create_task: handleCreateTask,
  update_task: handleUpdateTask,
  delete_task: handleDeleteTask,
  move_task: handleMoveTask,
  reorder_tasks: handleReorderTasks,
  link_pr: handleLinkPr,
  link_issue: handleLinkIssue,
  remove_attachment: handleRemoveAttachment,
  update_column: afterReadingFiles(handleUpdateColumn),
  create_column: afterReadingFiles(handleCreateColumn),
  delete_column: afterReadingFiles(handleDeleteColumn),
  list_columns: handleListColumns,
  list_automations: handleListAutomations,
  set_automations: afterReadingFiles(handleSetAutomations),
  get_automation_runs: handleGetAutomationRuns,
  run_automation: handleRunAutomation,
  list_board_profiles: handleListBoardProfiles,
  create_board_profile: afterReadingFiles(handleCreateBoardProfile),
  update_board_profile: afterReadingFiles(handleUpdateBoardProfile),
  delete_board_profile: afterReadingFiles(handleDeleteBoardProfile),
  list_prompts: handleListPrompts,
  create_prompt: handleCreatePrompt,
  update_prompt: handleUpdatePrompt,
  delete_prompt: handleDeletePrompt,
  list_tasks: handleListTasks,
  search_tasks: handleSearchTasks,
  find_task: handleFindTask,
  get_task_report: handleGetTaskReport,
  get_current_task: handleGetCurrentTask,
  get_task_stats: handleGetTaskStats,
  get_usage_stats: handleGetUsageStats,
  board_summary: handleBoardSummary,
  list_sessions: handleListSessions,
  get_session_history: handleGetSessionHistory,
  get_column_detail: handleGetColumnDetail,
  list_backlog: handleListBacklog,
  create_backlog_task: handleCreateBacklogTask,
  promote_backlog: handlePromoteBacklog,
  update_backlog_item: handleUpdateBacklogItem,
  delete_backlog_item: handleDeleteBacklogItem,
  get_handoff_context: handleGetHandoffContext,
  get_transcript: handleGetTranscript,
  query_db: handleQueryDb,
  get_session_files: handleGetSessionFiles,
  get_session_events: handleGetSessionEvents,
  get_activity_intervals: handleGetActivityIntervals,
  reserve_dev_ports: handleReserveDevPorts,
  check_dev_ports: handleCheckDevPorts,
  switch_account: handleSwitchAccount,
  list_workflows: handleListWorkflows,
  get_workflow: handleGetWorkflow,
  save_workflow: handleSaveWorkflow,
  start_workflow: handleStartWorkflow,
  pause_workflow: handlePauseWorkflow,
  resume_workflow: handleResumeWorkflow,
  rename_workflow: handleRenameWorkflow,
  add_workflow_task: handleAddWorkflowTask,
  link_workflow_tasks: handleLinkWorkflowTasks,
  unlink_workflow_tasks: handleUnlinkWorkflowTasks,
  set_task_route: handleSetTaskRoute,
  remove_from_workflow: handleRemoveFromWorkflow,
  send_workflow_task_to_todo: handleSendWorkflowTaskToTodo,
  request_project_access: handleRequestProjectAccess,
  delete_workflow: handleDeleteWorkflow,
  artifact_save: handleArtifactSave,
  artifact_original: handleArtifactOriginal,
  artifact_kit: handleArtifactKit,
  artifact_list: handleArtifactList,
  artifact_read: handleArtifactRead,
  artifact_picture: handleArtifactPicture,
  artifact_rename: handleArtifactRename,
  artifact_delete: handleArtifactDelete,
  artifact_open: handleArtifactOpen,
  artifact_notes: handleArtifactNotes,
  design_guide: handleDesignGuide,
};
