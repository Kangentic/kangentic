import type { DiffWatcher } from '../../git/diff-watcher';
import type { IpcContext } from '../../ipc/ipc-context';
import type { CapabilityRouter } from '../capability-router';
import type { SubscriptionRegistry } from '../session/subscription-registry';
import type { PushRegistrationStore } from '../push/push-registration-store';
import type { SpawnProgressFeed } from '../spawn-progress-feed';
import type { QueuePlaceFeed } from '../queue-place-feed';
import { handleReadStream } from './read-stream';
import { handleReadBoard } from './read-board';
import { handleReadDiff } from './read-diff';
import { handleSendUserMessage } from './send-user-message';
import { handleMoveTask } from './move-task';
import { handleInteractiveTerminal } from './interactive-terminal';
import { handleAnswerPermissionPrompt } from './answer-permission-prompt';
import { handleBoardTool } from './board-tool';
import { handleRegisterPush } from './register-push';
import { handleStartSession } from './start-session';
import { handlePauseSession } from './pause-session';
import { handleCommandTerminal } from './command-terminal';
import { handleUploadAttachment } from './upload-attachment';

export interface CapabilityHandlerDeps {
  context: IpcContext;
  /** Bridge-owned, never `context.diffWatcher` - that instance is shared with the renderer's git-diff panel and is single-watch-per-path, so a bridge teardown would kill the renderer's live watch (and vice versa). */
  diffWatcher: DiffWatcher;
  getSubscriptions: (deviceId: string) => SubscriptionRegistry;
  /** Bridge-owned push registration sidecar; register-push writes it, the push notifier reads it, read-board's project list says whether it holds the device. */
  pushRegistrations: PushRegistrationStore;
  /** Bridge-owned, throttled spawn-progress label changes; read-board forwards them as task-updated. */
  spawnProgressFeed: Pick<SpawnProgressFeed, 'onTaskSpawnProgressChanged'>;
  /** Bridge-owned queue-place changes; read-board forwards them as task-updated. */
  queuePlaceFeed: Pick<QueuePlaceFeed, 'onQueuePlacesChanged'>;
}

/**
 * Registers every Phase 2 capability verb's handler on the router, once,
 * at MobileBridgeService.attachContext() - never per-session. Deny-by-default
 * authorization already happened in CapabilityRouter.dispatch() before a
 * handler here ever runs; these only implement behavior.
 */
export function registerCapabilityHandlers(router: CapabilityRouter, deps: CapabilityHandlerDeps): void {
  router.register('read-stream', (request, session) =>
    handleReadStream(request, session, deps.context, deps.getSubscriptions(session.deviceId)));
  router.register('read-board', (request, session) =>
    handleReadBoard(request, session, deps.context, deps.getSubscriptions(session.deviceId), deps.spawnProgressFeed, deps.queuePlaceFeed, deps.pushRegistrations));
  router.register('read-diff', (request, session) =>
    handleReadDiff(request, session, deps.context, deps.getSubscriptions(session.deviceId), deps.diffWatcher));
  router.register('send-user-message', (request, session) => handleSendUserMessage(request, session, deps.context));
  router.register('move-task', (request) => handleMoveTask(request, deps.context));
  router.register('interactive-terminal', (request, session) =>
    handleInteractiveTerminal(request, deps.context, deps.getSubscriptions(session.deviceId)));
  router.register('answer-permission-prompt', (request) => handleAnswerPermissionPrompt(request, deps.context));
  router.register('board-tool-read', (request, session) => handleBoardTool(request, session, deps.context));
  router.register('board-tool-write', (request, session) => handleBoardTool(request, session, deps.context));
  router.register('register-push', (request, session) => handleRegisterPush(request, session, deps.pushRegistrations));
  router.register('start-session', (request) => handleStartSession(request, deps.context));
  router.register('pause-session', (request) => handlePauseSession(request, deps.context));
  router.register('command-terminal', (request) => handleCommandTerminal(request, deps.context));
  router.register('upload-attachment', (request, session) => handleUploadAttachment(request, session, deps.context));
}
