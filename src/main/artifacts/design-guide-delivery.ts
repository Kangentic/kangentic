/**
 * Which agent conversations have the design guide (#1370, `src/shared/artifacts/design-guide.ts`).
 *
 * The guide rides the first notes or Edit message a conversation gets, the Design agent's or the
 * task's own, and again only when the conversation no longer holds it. A Publish never carries
 * it, so this is kept apart from the Design agent's brief (`design-agent-prompt.ts`), which a
 * Publish does carry. The guide goes once because each copy stays in the conversation's history
 * for good, and two different copies leave the agent to pick between them.
 *
 * It goes again when:
 * - the owner edited it in Settings, so the text differs from what the conversation has;
 * - the conversation compacted: a compaction summarizes earlier messages, so the guide in one is
 *   no longer there word for word ('event' `Compact`, below);
 * - the terminal moved to a new conversation (a `/clear`).
 *
 * A conversation's delivery is kept in the project's database under the agent's own conversation
 * id (`DesignGuideDeliveryRepository`), so a restart that carries the conversation on does not
 * paste it again. A session whose agent has reported no conversation id yet is kept here in
 * memory until it does. A delivery that cannot be read sends the guide: one more copy costs
 * tokens, a message without it costs the owner's layout.
 *
 * Only an agent that reports its compactions (`AgentAdapter.reportsCompaction`) has its delivery
 * kept past the session. Any other would keep a delivery its conversation summarized away, so it
 * gets the guide again in each new session, as a restart.
 *
 * Known cost: a guide carried by a held message (no agent running) is not recorded, so the next
 * message to that agent carries it once more. Its tag says it replaces the earlier copy.
 */

import type { IpcContext } from '../ipc/ipc-context';
import type { SessionEvent } from '../../shared/types';
import { EventType } from '../../shared/types';
import { getExistingProjectDb } from '../db/database';
import { DesignGuideDeliveryRepository, designGuideKey } from '../db/repositories/design-guide-delivery-repository';
import { createChokepointReporter } from '../analytics/handled-report';

/** Sessions remembered at most. More than run at once on any machine. */
const MAX_REMEMBERED = 200;

interface GuideSent {
  /** `designGuideKey` of the text sent. */
  key: string;
  /** The agent's conversation id when it got the guide, or null when it had reported none. */
  conversation: string | null;
  projectId: string;
}

const guideSent = new Map<string, GuideSent>();

/** Compactions seen per session, so a delivery checked before one is not recorded after it. */
const compactions = new Map<string, number>();

/** The conversation a message goes to. */
export interface GuideConversation {
  /** The agent's conversation id now, or null when it has reported none. */
  id: string | null;
  /** Its agent reports compactions (`AgentAdapter.reportsCompaction`), so the delivery may outlive the session. */
  reportsCompaction: boolean;
}

/** What one message does about the guide. */
export interface GuideDelivery {
  /** The whole guide, or null when the conversation already has it. */
  guide: string | null;
  /** The message is in. Records the guide it carried, unless the conversation compacted meanwhile. */
  delivered(): void;
}

const guideDeliveryReporter = createChokepointReporter('local_artifacts');

function repository(projectId: string): DesignGuideDeliveryRepository | null {
  const db = getExistingProjectDb(projectId);
  return db ? new DesignGuideDeliveryRepository(db) : null;
}

function storedKey(projectId: string, conversation: string): string | null {
  try {
    return repository(projectId)?.guideHashFor(conversation) ?? null;
  } catch (error) {
    guideDeliveryReporter.report(error, { tags: { stage: 'guide_read' } });
    return null;
  }
}

function store(projectId: string, conversation: string, guide: string): void {
  try {
    repository(projectId)?.record(conversation, guide);
  } catch (error) {
    // The session's entry in memory still holds it until a restart.
    guideDeliveryReporter.report(error, { tags: { stage: 'guide_write' } });
  }
}

function remember(sessionId: string, entry: GuideSent): void {
  guideSent.delete(sessionId);
  guideSent.set(sessionId, entry);
  while (guideSent.size > MAX_REMEMBERED) {
    const oldest = guideSent.keys().next().value;
    if (oldest === undefined) break;
    guideSent.delete(oldest);
  }
}

const NOTHING_TO_RECORD = (): void => undefined;

/** The id the database keeps the delivery under: none for an agent that cannot say it compacted. */
function keptConversation(conversation: GuideConversation): string | null {
  return conversation.reportsCompaction ? conversation.id : null;
}

/**
 * What a message to `sessionId` does about the guide. A null session is a held message, the
 * next agent's opening one: that agent has nothing yet.
 */
export function guideDelivery(projectId: string, sessionId: string | null, guide: string, conversation: GuideConversation): GuideDelivery {
  if (sessionId === null) return { guide, delivered: NOTHING_TO_RECORD };
  const key = designGuideKey(guide);
  const kept = keptConversation(conversation);
  const sent = guideSent.get(sessionId);
  const sameConversation = sent !== undefined
    && (sent.conversation === null || conversation.id === null || sent.conversation === conversation.id);
  if (sent && sameConversation && sent.key === key) {
    // Its conversation id came after the guide did: keep the delivery past a restart now.
    if (sent.conversation === null && conversation.id !== null) {
      if (kept !== null) store(projectId, kept, guide);
      remember(sessionId, { ...sent, conversation: conversation.id });
    }
    return { guide: null, delivered: NOTHING_TO_RECORD };
  }
  // A conversation carried on from before this session: a restart, or a `/resume`.
  if (kept !== null && storedKey(projectId, kept) === key) {
    remember(sessionId, { key, conversation: kept, projectId });
    return { guide: null, delivered: NOTHING_TO_RECORD };
  }
  const compactionsAtCheck = compactions.get(sessionId) ?? 0;
  return {
    guide,
    delivered: () => {
      // A compaction while the message went in may have summarized it with the rest.
      if ((compactions.get(sessionId) ?? 0) !== compactionsAtCheck) return;
      remember(sessionId, { key, conversation: conversation.id, projectId });
      if (kept !== null) store(projectId, kept, guide);
    },
  };
}

/** The session is gone. Its conversation's delivery stays, for a start that carries it on. */
export function forgetGuide(sessionId: string): void {
  guideSent.delete(sessionId);
  compactions.delete(sessionId);
}

/** The session's conversation compacted, so the guide it was sent is summarized away. */
export function forgetGuideOnCompaction(context: IpcContext, sessionId: string): void {
  const sent = guideSent.get(sessionId);
  guideSent.delete(sessionId);
  const count = (compactions.get(sessionId) ?? 0) + 1;
  compactions.delete(sessionId);
  compactions.set(sessionId, count);
  // A session dropped here reads 0 again, which a delivery checked at a higher count takes as a compaction.
  while (compactions.size > MAX_REMEMBERED) {
    const oldest = compactions.keys().next().value;
    if (oldest === undefined) break;
    compactions.delete(oldest);
  }
  const session = context.sessionManager.getSession(sessionId);
  const projectId = session?.projectId ?? sent?.projectId;
  const conversation = session?.agentSessionId ?? sent?.conversation ?? null;
  if (!projectId || conversation === null) return;
  try {
    repository(projectId)?.forget(conversation);
  } catch (error) {
    // The next message then goes without the guide this conversation lost.
    guideDeliveryReporter.report(error, { tags: { stage: 'guide_forget' } });
  }
}

/** Forget a conversation's guide when it compacts. Registered once per run. */
export function registerDesignGuideDelivery(context: IpcContext): void {
  context.sessionManager.on('event', (sessionId: string, event: SessionEvent) => {
    if (event.type === EventType.Compact) forgetGuideOnCompaction(context, sessionId);
  });
}
