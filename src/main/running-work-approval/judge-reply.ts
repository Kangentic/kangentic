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

/** What the agent showed, without what a client adds: bold, code marks and curly quotes. */
function plainShown(shown: string): string {
  return shown.replace(/[\u201C\u201D]/g, '"').replace(/[*`]/g, '').replace(/\s+/g, ' ');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A place as a question writes it, its kind and its whole quoted name together. Matched in lower case. */
function placePattern(place: NamedInQuestion): string {
  if (place.kind === 'task') return `task #${place.displayId}(?!\\d)`;
  // A folder is not read in a longer path that starts or ends with it.
  if (place.kind === 'folder') return `(?<![\\w\\\\/.-])${escapeRegExp(plainShown(place.path).toLowerCase())}(?!\\.?[\\w\\\\/-])`;
  return escapeRegExp(plainShown(`${place.kind} "${place.name}"`).toLowerCase());
}

/**
 * Whether what the agent showed names a place: "Bug" is not read in "Bugfix",
 * and a board never stands for a project of its name.
 */
function namesPlace(shown: string, place: NamedInQuestion): boolean {
  return new RegExp(placePattern(place)).test(plainShown(shown).toLowerCase());
}

const VERB_FORMS: Record<ApprovalDeed['verb'], string> = {
  delete: 'delet(?:e|es|ing)',
  move: 'mov(?:e|es|ing)',
};

/**
 * Whether the text says it does this to this. The verb has to stand right
 * before the thing: a question about deleting a board also names its project.
 */
function statesDeed(shown: string, deed: Pick<ApprovalDeed, 'verb' | 'names'>): boolean {
  const deedStated = new RegExp(`\\b${VERB_FORMS[deed.verb]} (?:the )?${placePattern(deed.names[0])}`);
  return deedStated.test(plainShown(shown).toLowerCase()) && deed.names.every((name) => namesPlace(shown, name));
}

/**
 * Whether the last thing a message asks is this deed: it states the deed again,
 * or ends on "delete it". "Push the branch too?" does not, and neither does
 * "Delete the merged branch too?", whose verb is the same.
 */
function lastAsksFor(shown: string, deed: Pick<ApprovalDeed, 'verb' | 'names'>): boolean {
  const [, upToLast, lastQuestion] = /^([\s\S]*?([^.!?\n]*))\?[^?]*$/.exec(shown) ?? [];
  if (upToLast === undefined) return false;
  if (statesDeed(lastQuestion, deed)) return true;
  return new RegExp(`\\b${deedInWords(deed)}(?: now)?[ ")]*$`).test(plainShown(upToLast).toLowerCase());
}

/**
 * Whether a reply is a yes and nothing else. Only listed words may follow it,
 * since no list holds every way to add a condition, a question or a change of
 * mind. `deedPattern` is the thing asked about in the owner's own words.
 */
function isPlainYes(said: string, deedPattern: string): boolean {
  const words = 'please|sure|ok|okay|go ahead|do (?:it|that|this|so)|proceed|confirm(?:ed)?|recommended|thanks|thank you'
    + `|${deedPattern}`;
  return new RegExp(`^yes(?:[ .,!()]+(?:${words}))*[ .,!()]*$`).test(plainShown(said).toLowerCase());
}

/** "delete it", "delete the board" or "delete the board "Bug"", in a yes or at the end of a question. */
function deedInWords(deed: Pick<ApprovalDeed, 'verb' | 'names'>): string {
  const [subject] = deed.names;
  return `${deed.verb} (?:it|this|that|(?:the )?(?:${placePattern(subject)}|${subject.kind}))`;
}

/** Never a task's number: "yes, reset #214" may mean only that one. */
const RESET_IN_WORDS = 'reset (?:it|this|that|them|these|those|both|(?:the|both|all) tasks?|all(?: of them)?)';

/**
 * `judgeOwnerReplies` for one deed that cannot be undone. The question answered
 * must state the deed itself, and nothing else may be asked after it. For a
 * question box that is the box's own text, never the message above it. Anything
 * but a plain yes or a no is `unclear`, which asks again.
 */
export function judgeDeedReplies(replies: readonly OwnerReply[], deed: Pick<ApprovalDeed, 'verb' | 'names'>): ReplyVerdict {
  for (const reply of [...replies].reverse()) {
    if (reply.kind === 'interrupt') return 'unclear';
    if (reply.kind === 'answer') {
      if (!statesDeed(reply.question, deed)) continue;
      // A box is a question with or without its mark.
      if (reply.question.includes('?') && !lastAsksFor(reply.question, deed)) return 'unclear';
    } else if (!statesDeed(reply.shown, deed) || !lastAsksFor(reply.shown, deed)) {
      return 'unclear';
    }
    const said = reply.text.trim();
    if (/^no\b/i.test(said)) return 'declined';
    return isPlainYes(said, deedInWords(deed)) ? 'approved' : 'unclear';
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
 * Anything but a plain yes or a no is `unclear`, which asks again: nothing here
 * can carry out "yes, but leave #214 running".
 */
export function judgeOwnerReplies(
  replies: readonly OwnerReply[],
  displayIds: readonly number[],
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
    return isPlainYes(said, RESET_IN_WORDS) ? 'approved' : 'unclear';
  }
  return 'none';
}
