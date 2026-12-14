/**
 * The phone's Pull request section: reading a task's checks, as an action on
 * `read-diff`, and sending its problems to the agent, as one on
 * `send-user-message`. Actions rather than a verb of their own, so a View only
 * phone reads under the grant its Changes view already has, and the router
 * refuses a send from a phone that may not message an agent.
 *
 * Both run the desktop Changes panel's own functions. The logs a send reads go
 * into the agent's message and never onto the wire.
 */
import {
  PULL_REQUEST_CHECKS_SHARED_READ_MS,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type PullRequestChecksResponsePayload,
  type SendPullRequestProblemsResponsePayload,
} from '@kangentic/protocol';
import type { PRChecks, PrChecksSendResult, Task } from '../../../shared/types';
import type { IpcContext } from '../../ipc/ipc-context';
import { getProjectRepos } from '../../ipc/helpers/project-repos';
import { listTaskPrChecks, sendFailedPrChecks } from '../../pr/failed-checks-delivery';
import { PRResolverTransientError, PRResolverUnavailableError, PRSignInRequiredError } from '../../pr/shared/pr-errors';
import { resolveKnownProject } from './known-project';
import { toPullRequestChecksWire, toWireJson } from './wire-mappers';

interface PullRequestRequest {
  projectId: string;
  taskId: string;
}

interface SharedRead {
  read: Promise<PRChecks | null>;
  /** Infinity until the read settles, so a slow host is never asked twice at once. */
  expiresAt: number;
}

/** Reads every phone shares, so two phones on one task cost its host one call. */
const sharedReads = new Map<string, SharedRead>();

/** Sends on their way to an agent. A phone that timed out and tapped again joins its first send. */
const sendsInFlight = new Map<string, Promise<PrChecksSendResult>>();

/** The same parts the desktop's `usePrChecks` keys on: a PR that moved is read again at once. */
function sharedReadKey(projectId: string, task: Task): string {
  return JSON.stringify([projectId, task.id, task.pr_number, task.pr_state, task.pr_merge_readiness]);
}

function readShared(key: string, startRead: () => Promise<PRChecks | null>): Promise<PRChecks | null> {
  const now = Date.now();
  for (const [otherKey, entry] of sharedReads) {
    if (entry.expiresAt <= now) sharedReads.delete(otherKey);
  }
  const existing = sharedReads.get(key);
  if (existing) return existing.read;

  const entry: SharedRead = { read: startRead(), expiresAt: Infinity };
  sharedReads.set(key, entry);
  entry.read.then(
    () => { entry.expiresAt = Date.now() + PULL_REQUEST_CHECKS_SHARED_READ_MS; },
    () => {
      // report-ok: every caller awaits this same promise and answers the failure.
      sharedReads.delete(key);
    },
  );
  return entry.read;
}

function refusal(request: CapabilityRequestMessage, error: string): CapabilityResponseMessage {
  return { type: 'capability-response', requestId: request.requestId, ok: false, error };
}

/**
 * Runs `answer`, with a host that could not be asked turned into a fixed line.
 * A resolver error's own text can be a CLI's stderr, which is not for a phone.
 */
async function answeringHostFailures(
  request: CapabilityRequestMessage,
  answer: () => Promise<CapabilityResponseMessage>,
): Promise<CapabilityResponseMessage> {
  try {
    return await answer();
  } catch (error) {
    // Its message is Kangentic's own sentence, naming the server to connect.
    if (error instanceof PRSignInRequiredError) return refusal(request, error.message);
    if (error instanceof PRResolverUnavailableError || error instanceof PRResolverTransientError) {
      return refusal(request, "The desktop couldn't read this pull request's checks.");
    }
    throw error;
  }
}

/** `read-diff` with `action: 'pull-request-checks'`. */
export async function handleReadPullRequestChecks(
  request: CapabilityRequestMessage,
  { projectId, taskId }: PullRequestRequest,
  context: IpcContext,
): Promise<CapabilityResponseMessage> {
  const project = resolveKnownProject(context, projectId);
  if (!project) return refusal(request, `No such project: ${projectId}`);
  const task = getProjectRepos(context, project.projectId).tasks.getById(taskId);
  if (!task) return refusal(request, `No such task: ${taskId}`);

  return answeringHostFailures(request, async () => {
    const listed = await readShared(sharedReadKey(project.projectId, task), () => listTaskPrChecks(context, taskId, project.projectId));
    const payload: PullRequestChecksResponsePayload = { pullRequestChecks: listed ? toPullRequestChecksWire(listed) : null };
    return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(payload) };
  });
}

/**
 * `send-user-message` with `action: 'pull-request-problems'`. A task with no
 * pull request, or nothing on it to fix, throws the desktop button's own
 * sentence, which the router answers the phone with.
 */
export async function handleSendPullRequestProblems(
  request: CapabilityRequestMessage,
  { projectId, taskId }: PullRequestRequest,
  context: IpcContext,
): Promise<CapabilityResponseMessage> {
  const project = resolveKnownProject(context, projectId);
  if (!project) return refusal(request, `No such project: ${projectId}`);

  const sendKey = JSON.stringify([project.projectId, taskId]);
  let send = sendsInFlight.get(sendKey);
  if (!send) {
    send = sendFailedPrChecks(context, taskId, project.projectId).finally(() => sendsInFlight.delete(sendKey));
    sendsInFlight.set(sendKey, send);
  }
  const sending = send;

  return answeringHostFailures(request, async () => {
    const payload: SendPullRequestProblemsResponsePayload = await sending;
    return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(payload) };
  });
}

/** Tests start from no shared read and no send in flight. */
export function resetPullRequestChecksForTest(): void {
  sharedReads.clear();
  sendsInFlight.clear();
}
