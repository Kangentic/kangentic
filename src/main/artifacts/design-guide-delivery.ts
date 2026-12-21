/**
 * Which agent conversations have the design guide (#1370, `src/shared/artifacts/design-guide.ts`).
 *
 * The guide rides the first notes or Edit message a conversation gets, the Design agent's or the
 * task's own, and again only when the conversation no longer holds it. A column whose message names
 * `{{design_guide}}` gives it to its agent in that message, before the first drawing (#1448), and
 * `noteGuideGiven` records it here so the first note does not paste it again. A Publish never carries
 * it, so this is kept apart from the Design agent's brief (`design-agent-prompt.ts`), which a
 * Publish does carry. The guide goes once because each copy stays in the conversation's history
 * for good, and two different copies leave the agent to pick between them.
 *
 * So a guide that changes after a conversation got it, by a rule an agent added, an edit in Settings
 * or a new default, does not go again (#1510): the conversation keeps the guide it has, and the next
 * one starts with the new text. What is recorded is that a conversation has a guide, not which.
 *
 * It goes again when:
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
 * A guide carried by a held message (no agent running) is recorded when that message goes in with
 * the next agent's opening one, since that prompt is recorded as Kangentic's text.
 *
 * Kangentic's text is recorded before it goes in, so a typed text that never went in takes its
 * record back (`TerminalSubmit` -> `recordKangenticTypedFailed` -> `guideNotDelivered`): a column's
 * message as much as an Edit. An opening prompt whose agent never starts needs no take-back, since
 * the next start is a new conversation.
 *
 * Known cost: a column's message carries the block each time it is sent, so a card that enters the
 * column again in the same conversation gets one more copy. Its tag says it replaces the earlier one.
 *
 * Known gap: a guide recorded before the agent reports its conversation id is kept in memory as
 * any conversation of that session. A conversation the agent starts over before it reports one
 * (a `/clear` in its first turn) is still read as having the guide.
 */

import type { IpcContext } from '../ipc/ipc-context';
import type { AppConfig, SessionEvent } from '../../shared/types';
import { EventType } from '../../shared/types';
import { designGuideInEffect } from '../../shared/artifacts/design-guide-changes';
import { getExistingProjectDb } from '../db/database';
import { DesignGuideDeliveryRepository } from '../db/repositories/design-guide-delivery-repository';
import { createChokepointReporter } from '../analytics/handled-report';
import { onKangenticText } from '../automations/turn-end/typed-message-ledger';
import { guideInText } from './design-guide-block';

/** Sessions remembered at most. More than run at once on any machine. */
const MAX_REMEMBERED = 200;

interface GuideSent {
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

function hasStoredGuide(projectId: string, conversation: string): boolean {
  try {
    return (repository(projectId)?.guideHashFor(conversation) ?? null) !== null;
  } catch (error) {
    guideDeliveryReporter.report(error, { tags: { stage: 'guide_read' } });
    return false;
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
  const kept = keptConversation(conversation);
  const sent = guideSent.get(sessionId);
  const sameConversation = sent !== undefined
    && (sent.conversation === null || conversation.id === null || sent.conversation === conversation.id);
  if (sent && sameConversation) {
    // Its conversation id came after the guide did: keep the delivery past a restart now.
    if (sent.conversation === null && conversation.id !== null) {
      if (kept !== null) store(projectId, kept, guide);
      remember(sessionId, { ...sent, conversation: conversation.id });
    }
    return { guide: null, delivered: NOTHING_TO_RECORD };
  }
  // A conversation carried on from before this session: a restart, or a `/resume`.
  if (kept !== null && hasStoredGuide(projectId, kept)) {
    remember(sessionId, { conversation: kept, projectId });
    return { guide: null, delivered: NOTHING_TO_RECORD };
  }
  const compactionsAtCheck = compactions.get(sessionId) ?? 0;
  return {
    guide,
    delivered: () => {
      // A compaction while the message went in may have summarized it with the rest.
      if ((compactions.get(sessionId) ?? 0) !== compactionsAtCheck) return;
      remember(sessionId, { conversation: conversation.id, projectId });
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

/**
 * A text Kangentic gave a session carried the guide, so its conversation has it (#1448): a column's
 * message that names `{{design_guide}}`, on a command line or typed in, or a held note that rode the
 * next agent's opening message. A later note to that conversation then goes without it.
 */
export function noteGuideGiven(projectId: string, sessionId: string, text: string, conversation: GuideConversation): void {
  const guide = guideInText(text);
  if (guide === null) return;
  guideDelivery(projectId, sessionId, guide, conversation).delivered();
}

/**
 * A message that carried the guide never went in. Its text was recorded before the paste
 * (`noteGuideGiven`), so the record is taken back and the next message carries the guide.
 */
export function guideNotDelivered(projectId: string, sessionId: string, conversation: GuideConversation): void {
  guideSent.delete(sessionId);
  const kept = keptConversation(conversation);
  if (kept === null) return;
  try {
    repository(projectId)?.forget(kept);
  } catch (error) {
    // The next message then goes without the guide this conversation never got.
    guideDeliveryReporter.report(error, { tags: { stage: 'guide_forget' } });
  }
}

/** The conversation a session's messages go to, as the caller reads it from the session and its agent. */
export type GuideConversationLookup = (sessionId: string) => GuideConversation;

/**
 * The design guide as Settings > Artifacts holds it, or the default, for a message that resolves
 * `{{design_guide}}` in a project. The setting is global, so this is the same text a note carries.
 */
export function configuredDesignGuide(
  configManager: { getEffectiveConfig(projectPath?: string): AppConfig },
  projectPath: string | null | undefined,
): string {
  return designGuideInEffect(configManager.getEffectiveConfig(projectPath || undefined).artifacts);
}

/**
 * Forget a conversation's guide when it compacts, record a guide that any text Kangentic gave a
 * task's session carried, and take the record back when that text never went in. Registered once
 * per run.
 */
export function registerDesignGuideDelivery(context: IpcContext, conversationOf: GuideConversationLookup): void {
  context.sessionManager.on('event', (sessionId: string, event: SessionEvent) => {
    if (event.type === EventType.Compact) forgetGuideOnCompaction(context, sessionId);
  });
  onKangenticText({
    given: (projectId, sessionId, text) => {
      try {
        noteGuideGiven(projectId, sessionId, text, conversationOf(sessionId));
      } catch (error) {
        // The text still goes in. Unrecorded, the first note carries the guide once more.
        guideDeliveryReporter.report(error, { tags: { stage: 'guide_note' } });
      }
    },
    notDelivered: (projectId, sessionId, text) => {
      try {
        if (guideInText(text) !== null) guideNotDelivered(projectId, sessionId, conversationOf(sessionId));
      } catch (error) {
        // The record stays, so the next note goes without a guide this conversation never got.
        guideDeliveryReporter.report(error, { tags: { stage: 'guide_take_back' } });
      }
    },
  });
}
