export { getProjectRepos } from './project-repos';
// resolveProjectContext is intentionally NOT re-exported through this barrel:
// handlers import it directly from './project-repos'. It is a pure context
// reader, and many handler unit tests vi.mock this barrel to stub the
// side-effectful helpers (getProjectRepos, ensureTaskWorktree, ...). Importing
// the pure resolver from the submodule keeps those tests exercising the real
// implementation instead of forcing every mock to re-declare it.
export { ensureLocalIgnores } from './project-setup';
export {
  ensureTaskWorktree,
  ensureTaskBranchCheckout,
  notifySpawnBlocked,
  BranchCheckoutBlockedError,
} from './task-git';
export type { SpawnFailureStep } from './task-git';
export { createTransitionEngine, spawnAgent, autoSpawnForTask, resolveSpawnOverrides } from './agent-spawn';
export type { AgentSpawnOptions } from './agent-spawn';
export {
  cleanupTaskSession,
  cleanupTaskResources,
  deleteTaskWorktree,
  reapTaskLeftovers,
  leftoverSweepOptions,
  scheduleDoneWorktreeRemovalRetry,
} from './task-cleanup';
export { reportAutomationFailures } from './automation-failures';
export { openAttachmentFile } from './attachment-open';
export type { OpenableAttachment, OpenAttachmentOptions } from './attachment-open';
export { openPathBounded, OPEN_PATH_TIMEOUT_MS } from './open-path';
export type { OpenPathBoundedOptions } from './open-path';
