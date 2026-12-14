import type { OwnerReply } from '../agent/shared/agent-reply';

/**
 * What the owner's replies say about resetting some tasks.
 * - `approved` / `declined`: their last reply answers the question yes / no.
 * - `unclear`: they said something else since, or stopped the agent.
 * - `none`: nothing they said answers the question yet.
 */
export type ReplyVerdict = 'approved' | 'declined' | 'unclear' | 'none';

/** Whether what the agent showed names a task, so "#21" is not read in "#212". */
function namesTask(shown: string, displayId: number): boolean {
  return new RegExp(`#${displayId}(?!\\d)`).test(shown);
}

/** Whether the owner's own words name a task, with or without the "#". */
function mentionsTask(said: string, displayId: number): boolean {
  return new RegExp(`(?<!\\d)${displayId}(?!\\d)`).test(said);
}

/**
 * Judge the owner's replies since the question, oldest first. The LAST one
 * decides, so a "wait" after a yes takes it back.
 *
 * A yes counts only as an answer to this question: what the agent showed just
 * before it (its messages, and the question box's own text) must name every
 * task and say "reset". An answer to another question box is skipped.
 *
 * A yes that names a task of the question is `unclear`: "yes, but leave #214
 * running" and "yes, reset #214" read alike here, and only one of them may
 * reset it. `askedIds` is every task the question has named, which can be more
 * than the call's own `displayIds`.
 */
export function judgeOwnerReplies(
  replies: readonly OwnerReply[],
  displayIds: readonly number[],
  askedIds: readonly number[],
): ReplyVerdict {
  for (const reply of [...replies].reverse()) {
    if (reply.kind === 'interrupt') return 'unclear';
    const asked = reply.kind === 'answer' ? `${reply.question}\n${reply.shown}` : reply.shown;
    const saysReset = /\breset/i.test(asked);
    const namesOne = displayIds.some((displayId) => namesTask(asked, displayId));
    const namesEvery = displayIds.every((displayId) => namesTask(asked, displayId));
    const answersAnotherBox = reply.kind === 'answer' && !(saysReset && namesOne);
    if (answersAnotherBox) continue;
    if (!saysReset || !namesEvery) return 'unclear';

    const said = reply.text.trim();
    if (/^no\b/i.test(said)) return 'declined';
    if (!/^yes\b/i.test(said)) return 'unclear';
    return askedIds.some((displayId) => mentionsTask(said, displayId)) ? 'unclear' : 'approved';
  }
  return 'none';
}
