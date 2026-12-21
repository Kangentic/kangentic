import { agentRegistry } from '../agent/agent-registry';
import type { MessageTrailReadFacts } from '../agent/message-trail-tracker';
import type { OwnerReply } from '../agent/shared/agent-reply';
import { canReadTurnUserMessages } from '../agent/shared/transcript-reader-capability';
import { createChokepointReporter } from '../analytics/handled-report';
import { AGENT_REPLY_TIMEOUT_MS } from '../automations/turn-end/final-reply-reader';
import { turnStartedByOwner } from '../automations/turn-end/owner-turn';
import { ownersMessageCheck } from '../automations/turn-end/typed-message-ledger';
import { getOpenProjectDb } from '../db/database';
import type { SessionManager } from '../pty/session-manager';
import { collectRemoteTargets } from '../retrieval/remote-targets';
import { retrievalClient } from '../retrieval/retrieval-client';
import { isCommandTerminalSession } from '../../shared/sessions/session-owner';
import { judgeOwnerReplies, type ReplyVerdict } from './judge-reply';
import { PendingAsks, type ApprovalTask, type PendingAsk } from './pending-asks';

/**
 * The owner's yes to an agent resetting running tasks, read out of the
 * conversation (#1431).
 *
 * The agent's first call changes nothing and is told what to ask. Its next call
 * finds the owner's answer in the transcript, after Kangentic's own reply. The
 * answer is never a tool parameter: an agent could set one by itself.
 *
 * Only a Command Terminal, or a task's agent in a turn its owner started, may
 * ask, and only where Kangentic can read the conversation. Every other caller
 * gets the refusal it always did.
 */

export type { ApprovalTask } from './pending-asks';

export type OwnerApproval =
  | { kind: 'approved' }
  /** This caller may not ask. */
  | { kind: 'refused' }
  /** Nothing was approved. `reply` tells the agent what to do next. */
  | { kind: 'unapproved'; reply: string };

/** What the read needs of the live sessions. `SessionManager` is one. */
export type ApprovalSessions = Pick<
  SessionManager,
  'getSession' | 'getSessionAgentName' | 'getSessionCliTarget' | 'getAgentReportedTranscriptPath' | 'currentTurnAnchor'
>;

export interface OwnerApprovalDeps {
  sessions: ApprovalSessions;
  projectNameOf: (projectId: string) => string | null;
}

/**
 * How long a call waits for the owner's answer to reach the transcript: the
 * agent calls as soon as they answer.
 */
export const APPROVAL_READ_WAIT_MS = 3_000;
export const APPROVAL_READ_INTERVAL_MS = 500;

/** A read of the conversation that failed. The agent is told to ask again. */
export const ownerApprovalReporter = createChokepointReporter('owner_approval');

const pendingAsks = new PendingAsks(); // hmr-safe: main process, no HMR

/** Where a live session's conversation is, or null for one whose user messages cannot be read. */
export function conversationFactsOf(sessions: Omit<ApprovalSessions, 'currentTurnAnchor'>, sessionId: string): MessageTrailReadFacts | null {
  const session = sessions.getSession(sessionId);
  const adapter = agentRegistry.get(sessions.getSessionAgentName(sessionId) ?? '');
  if (!session?.agentSessionId || !adapter || !canReadTurnUserMessages(adapter)) return null;
  return {
    sessionType: adapter.sessionType,
    agentSessionId: session.agentSessionId,
    cwd: session.cwd,
    cliTarget: sessions.getSessionCliTarget(sessionId),
    transcriptPath: sessions.getAgentReportedTranscriptPath(sessionId),
  };
}

/** The caller's conversation, or null when it may not ask or cannot be read. */
async function conversationOf(sessions: ApprovalSessions, sessionId: string): Promise<MessageTrailReadFacts | null> {
  const session = sessions.getSession(sessionId);
  const facts = conversationFactsOf(sessions, sessionId);
  if (!session || !facts) return null;
  if (!isCommandTerminalSession(session) && !(await turnStartedByOwner(sessions, sessionId))) return null;
  return facts;
}

/** The owner's own replies after the marker, or null when they cannot be told. */
async function readReplies(
  sessions: ApprovalSessions,
  sessionId: string,
  facts: MessageTrailReadFacts,
  marker: string,
): Promise<OwnerReply[] | null> {
  try {
    const replies = await retrievalClient.call(
      'transcript.ownerReplies',
      { facts, marker, remoteTargets: collectRemoteTargets(agentRegistry) },
      { timeoutMs: AGENT_REPLY_TIMEOUT_MS },
    );
    const session = sessions.getSession(sessionId);
    if (!replies || !session) return null;
    const isOwners = ownersMessageCheck(session, getOpenProjectDb(session.projectId));
    // Nothing can say which of it Kangentic typed, so none of it counts.
    if (!isOwners) return null;
    return replies.filter((reply) => reply.kind === 'interrupt' || isOwners(reply.text));
  } catch (error) {
    ownerApprovalReporter.report(error);
    return null;
  }
}

/** The owner's verdict, waiting a little for one not in the transcript yet. Null when it cannot be read. */
async function readVerdict(
  sessions: ApprovalSessions,
  sessionId: string,
  facts: MessageTrailReadFacts,
  ask: PendingAsk,
  tasks: readonly ApprovalTask[],
): Promise<ReplyVerdict | null> {
  const displayIds = tasks.map((task) => task.displayId);
  const deadline = Date.now() + APPROVAL_READ_WAIT_MS;
  for (;;) {
    const replies = await readReplies(sessions, sessionId, facts, ask.marker);
    const verdict = replies && judgeOwnerReplies(replies, displayIds, [...ask.askedIds]);
    const answered = verdict !== null && verdict !== 'none';
    if (answered || Date.now() >= deadline) return verdict;
    await new Promise((resolve) => setTimeout(resolve, APPROVAL_READ_INTERVAL_MS));
  }
}

/** The question for the agent to put to its owner, naming the board of a task on another one. */
function questionText(ask: PendingAsk, homeProjectId: string | undefined, projectNameOf: OwnerApprovalDeps['projectNameOf']): string {
  const count = ask.tasks.size;
  const labels = [...ask.tasks.values()].map((task) => {
    const board = task.projectId === homeProjectId ? null : projectNameOf(task.projectId);
    return `- Task #${task.displayId}${board ? ` (${board})` : ''}`;
  });
  return [
    `This resets ${count} running ${count === 1 ? 'task' : 'tasks'}. Any progress will be lost.`,
    ...labels,
    'Do you want to proceed?',
  ].join('\n');
}

/**
 * Whether the owner has said yes to resetting these tasks. A yes is used up by
 * the call that finds it.
 */
export async function resolveOwnerApproval(
  deps: OwnerApprovalDeps,
  callerSessionId: string,
  tasks: readonly ApprovalTask[],
): Promise<OwnerApproval> {
  const { sessions } = deps;
  const facts = await conversationOf(sessions, callerSessionId);
  if (!facts) return { kind: 'refused' };
  const homeProjectId = sessions.getSession(callerSessionId)?.projectId;

  const reply = (ask: PendingAsk, opening: string): OwnerApproval => ({
    kind: 'unapproved',
    reply: `${opening}\n\n${questionText(ask, homeProjectId, deps.projectNameOf)}\n\n`
      + `After they answer, make the same call again. Kangentic reads their answer from this conversation. (${ask.marker})`,
  });
  const askFirst = (ask: PendingAsk): OwnerApproval => reply(
    ask,
    'Nothing has changed yet. This resets running work, so the user has to say yes. '
      + 'If their request needs other calls that also reset running work, make those first. The last reply lists every task. '
      + 'Then ask once, in these words, with your question tool (options Yes and No), or as plain text if you have none:',
  );
  const addToAsk = (): PendingAsk => pendingAsks.add(callerSessionId, facts.agentSessionId, tasks);

  pendingAsks.retain((sessionId) => sessions.getSession(sessionId) !== undefined);
  const found = pendingAsks.find(callerSessionId, facts.agentSessionId, tasks);
  if (!found) return askFirst(addToAsk());

  const verdict = await readVerdict(sessions, callerSessionId, facts, found, tasks);
  // A call beside this one used the answer, or moved the tasks, during the read.
  if (pendingAsks.find(callerSessionId, facts.agentSessionId, tasks) !== found) return askFirst(addToAsk());

  switch (verdict) {
    case 'approved':
      pendingAsks.use(found, tasks);
      return { kind: 'approved' };
    case 'declined':
      pendingAsks.use(found, tasks);
      return { kind: 'unapproved', reply: 'Nothing has changed, because the user said no. Do not ask again unless they bring it up.' };
    case 'unclear':
      // A new question, under a new marker, so nothing said so far answers it.
      pendingAsks.use(found, tasks);
      return reply(
        addToAsk(),
        'Nothing has changed. What the user said last is not a yes or a no to this question. Answer them first. Then, if they still want it, ask in these words:',
      );
    case 'none':
      return reply(
        found,
        'Nothing has changed. There is no answer to this question yet. If the user just answered it, call again in a few seconds. Otherwise ask it in these words:',
      );
    case null:
      pendingAsks.use(found, tasks);
      return askFirst(addToAsk());
  }
}

/** Test seam: forget every open question. */
export function resetOwnerApprovalForTest(): void {
  pendingAsks.clear();
}
