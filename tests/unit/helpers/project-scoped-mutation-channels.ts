/**
 * The renderer-driven mutation channels of `.claude/rules/project-scoped-ipc.md`: each one
 * forwards an explicit projectId, captured at interaction time, as its trailing IPC argument.
 *
 * Shared because two tests read it and must not drift apart:
 * - `project-scoped-ipc.test.ts` holds each one to forwarding the projectId in preload;
 * - `task-write-announce.test.ts` holds each task-row write to announcing itself on the
 *   board-changed bus, and to the main window when it comes from another window.
 *
 * Keep in sync with the prose list in the rule when the set grows.
 */
export const PROJECT_SCOPED_MUTATION_CHANNELS: ReadonlySet<string> = new Set([
  'TASK_CREATE',
  'TASK_UPDATE',
  'TASK_DELETE',
  'TASK_MOVE',
  'TASK_UNARCHIVE',
  'TASK_BULK_DELETE',
  'TASK_BULK_UNARCHIVE',
  'TASK_SWITCH_BRANCH',
  'TASK_UPDATE_FROM_BASE',
  'TASK_SET_RUNTIME_OVERRIDE',
  'TASK_RESOLVE_PR',
  // Pastes into the task's agent or holds a message for its next one.
  'TASK_PR_SEND_CHECKS',
  // Pastes a Changes panel comment into the task's agent or holds it for its next one.
  'TASK_CHANGES_COMMENT',
  // Pastes a saved prompt into the task's agent or holds it for its next one.
  'TASK_SEND_BOARD_PROMPT',
  'TASK_SET_DETAIL_VIEW_STATE',
  // Deletes a board task as it creates the backlog item, and the Agent Monitor
  // demotes a task of a project the board is not on.
  'BACKLOG_DEMOTE',
  // Commit, push, pull a fork pull request's head and create a pull request in a
  // task's checkout, or a Command Terminal's: each can write the task's row.
  'GIT_COMMIT',
  'GIT_PUSH',
  'GIT_PULL_PULL_REQUEST',
  'GIT_CREATE_PULL_REQUEST',
  // Stage, unstage and discard: they write the checkout of the project they name.
  'GIT_STAGE_FILES',
  'GIT_DISCARD_FILE',
  'SESSION_SPAWN',
  'SESSION_SUSPEND',
  'SESSION_RESUME',
  'SESSION_RESUME_ON_OPEN',
  'SESSION_RESET',
  'SESSION_RECONCILE',
]);
