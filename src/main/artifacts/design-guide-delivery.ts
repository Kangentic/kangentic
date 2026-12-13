/**
 * Which agent sessions have the design guide (#1370, `src/shared/artifacts/design-guide.ts`).
 *
 * The guide rides the first notes or Edit message a session gets, the Design agent's or the
 * task's own, and again after the owner changes it. A Publish never carries it, so this is kept
 * apart from the Design agent's brief (`design-agent-prompt.ts`), which a Publish does carry.
 *
 * Kept per session with the text sent and the agent's conversation id then, not as a flag: an
 * edit in Settings reaches a running agent on its next message, and so does a new conversation in
 * the same terminal (a `/clear`), which no longer holds the guide. A session's entry goes when the
 * Design agent ends. A task agent's has no end hook here, so the map keeps only the newest
 * entries: a forgotten one costs one more copy of the guide, never a message without it.
 */

/** Sessions remembered at most. More than run at once on any machine. */
const MAX_REMEMBERED = 200;

interface GuideSent {
  guide: string;
  /** The agent's conversation id when it got the guide, or null when it had reported none. */
  conversation: string | null;
}

const guideSent = new Map<string, GuideSent>();

/**
 * The guide this message carries: the whole text, or null when the session already has it.
 * `conversation` is the session's agent conversation id now, when it has reported one.
 */
export function guideToSend(sessionId: string | null, guide: string, conversation: string | null = null): string | null {
  // A held message is the next agent's opening one, and that agent has nothing yet.
  if (sessionId === null) return guide;
  const sent = guideSent.get(sessionId);
  if (!sent || sent.guide !== guide) return guide;
  const newConversation = sent.conversation !== null && conversation !== null && sent.conversation !== conversation;
  return newConversation ? guide : null;
}

/** The session has this guide: its message is in, or it carries on a conversation that had it. */
export function noteGuideSent(sessionId: string, guide: string, conversation: string | null = null): void {
  guideSent.delete(sessionId);
  guideSent.set(sessionId, { guide, conversation });
  while (guideSent.size > MAX_REMEMBERED) {
    const oldest = guideSent.keys().next().value;
    if (oldest === undefined) break;
    guideSent.delete(oldest);
  }
}

/** The session is gone. */
export function forgetGuide(sessionId: string): void {
  guideSent.delete(sessionId);
}
