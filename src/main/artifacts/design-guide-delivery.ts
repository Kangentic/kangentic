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

/**
 * The guide this message carries: the whole text, or null when the conversation already has it.
 * `conversation` is the session's agent conversation id now, when it has reported one.
 */
export function guideToSend(projectId: string, sessionId: string | null, guide: string, conversation: string | null = null): string | null {
  // A held message is the next agent's opening one, and that agent has nothing yet.
  if (sessionId === null) return guide;
  const key = designGuideKey(guide);
  const sent = guideSent.get(sessionId);
  const sameConversation = sent !== undefined
    && (sent.conversation === null || conversation === null || sent.conversation === conversation);
  if (sent && sameConversation && sent.key === key) {
    // Its conversation id came after the guide did: keep the delivery past a restart now.
    if (sent.conversation === null && conversation !== null) {
      store(projectId, conversation, guide);
      remember(sessionId, { ...sent, conversation });
    }
    return null;
  }
  // A conversation carried on from before this session: a restart, or a `/resume`.
  if (conversation !== null && storedKey(projectId, conversation) === key) {
    remember(sessionId, { key, conversation, projectId });
    return null;
  }
  return guide;
}

/** The conversation has this guide: its message is in. */
export function noteGuideSent(projectId: string, sessionId: string, guide: string, conversation: string | null = null): void {
  remember(sessionId, { key: designGuideKey(guide), conversation, projectId });
  if (conversation !== null) store(projectId, conversation, guide);
}

/** The session is gone. Its conversation's delivery stays, for a start that carries it on. */
export function forgetGuide(sessionId: string): void {
  guideSent.delete(sessionId);
}

/** The session's conversation compacted, so the guide it was sent is summarized away. */
export function forgetGuideOnCompaction(context: IpcContext, sessionId: string): void {
  const sent = guideSent.get(sessionId);
  guideSent.delete(sessionId);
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
