import type { OwnerReply } from '../agent/shared/agent-reply';
import type { ApprovalDeed, NamedInQuestion } from './pending-asks';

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

const VERB_SHOWN: Record<ApprovalDeed['verb'], RegExp> = {
  delete: /\bdelet(?:e|es|ing)\b/i,
  move: /\bmov(?:e|es|ing)\b/i,
};

/** What the agent showed, without what a client adds: bold, code marks and curly quotes. */
function plainShown(shown: string): string {
  return shown.replace(/[\u201C\u201D]/g, '"').replace(/[*`]/g, '').replace(/\s+/g, ' ');
}

/**
 * Whether what the agent showed names a place, its kind and its whole quoted
 * name together: "Bug" is not read in "Bugfix", and a board never stands for a
 * project of its name.
 */
function namesPlace(shown: string, place: NamedInQuestion): boolean {
  if (place.kind === 'task') return namesTask(shown, place.displayId);
  return plainShown(shown).toLowerCase().includes(plainShown(`${place.kind} "${place.name}"`).toLowerCase());
}

/** A yes with a condition is not a yes to the question: "yes, but keep #12". */
const YES_WITH_A_CONDITION = /\b(?:but|except|unless|only|keep|leave|not|don't|first|after|before|until|wait)\b/i;

/**
 * `judgeOwnerReplies` for one deed that cannot be undone. The question shown
 * must use its verb and every name in it, and a yes that adds a condition is
 * `unclear`, since nothing here can carry the condition out.
 */
export function judgeDeedReplies(replies: readonly OwnerReply[], deed: Pick<ApprovalDeed, 'verb' | 'names'>): ReplyVerdict {
  for (const reply of [...replies].reverse()) {
    if (reply.kind === 'interrupt') return 'unclear';
    const asked = reply.kind === 'answer' ? `${reply.question}\n${reply.shown}` : reply.shown;
    const asksThis = VERB_SHOWN[deed.verb].test(asked) && deed.names.every((name) => namesPlace(asked, name));
    if (!asksThis) {
      if (reply.kind === 'answer') continue;
      return 'unclear';
    }
    const said = reply.text.trim();
    if (/^no\b/i.test(said)) return 'declined';
    return /^yes\b/i.test(said) && !YES_WITH_A_CONDITION.test(said.replace(/\u2019/g, "'")) ? 'approved' : 'unclear';
  }
  return 'none';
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
