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

/** Whether the last thing a message asks is about the verb, so "Push the branch too?" under it is not. */
function lastAsksTo(shown: string, verb: ApprovalDeed['verb']): boolean {
  const lastQuestion = /([^.!?\n]*)\?[^?]*$/.exec(shown)?.[1] ?? '';
  return new RegExp(`\\b${VERB_FORMS[verb]}\\b`, 'i').test(lastQuestion);
}

/**
 * Whether a reply is a yes and nothing else. Only listed words may follow it,
 * since no list holds every way to add a condition, a question or a change of
 * mind.
 */
function isPlainYes(said: string, deed: Pick<ApprovalDeed, 'verb' | 'names'>): boolean {
  const [subject] = deed.names;
  const place = placePattern(subject);
  const named = subject.kind === 'task' ? place : `(?:${place}|${subject.kind})`;
  const words = 'please|sure|ok|okay|go ahead|do (?:it|that|this|so)|proceed|confirm(?:ed)?|recommended|thanks|thank you'
    + `|${deed.verb} (?:it|this|that|(?:the )?${named})`;
  return new RegExp(`^yes(?:[ .,!()]+(?:${words}))*[ .,!()]*$`).test(plainShown(said).toLowerCase());
}

/**
 * `judgeOwnerReplies` for one deed that cannot be undone. The question answered
 * must state the deed itself. For a question box that is the box's own text,
 * never the message above it. Anything but a plain yes or a no is `unclear`,
 * which asks again.
 */
export function judgeDeedReplies(replies: readonly OwnerReply[], deed: Pick<ApprovalDeed, 'verb' | 'names'>): ReplyVerdict {
  for (const reply of [...replies].reverse()) {
    if (reply.kind === 'interrupt') return 'unclear';
    if (reply.kind === 'answer') {
      if (!statesDeed(reply.question, deed)) continue;
    } else if (!statesDeed(reply.shown, deed) || !lastAsksTo(reply.shown, deed.verb)) {
      return 'unclear';
    }
    const said = reply.text.trim();
    if (/^no\b/i.test(said)) return 'declined';
    return isPlainYes(said, deed) ? 'approved' : 'unclear';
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
