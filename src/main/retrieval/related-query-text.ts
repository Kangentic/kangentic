/**
 * The parts of related work both processes need: the text a search runs on
 * (the question's content words, and the texts its query vectors are embedded
 * from), how its results are keyed, and the title a result with no name gets.
 *
 * Pure, and kept apart from `related-work.ts`, which reads the index and runs
 * only in the retrieval worker: main embeds `relatedQueryTexts` before it calls
 * the worker (only main embeds), and the worker's search reads the same words
 * for its keyword query. One definition keeps the texts main embeds and the
 * texts the search asks for identical.
 */

/** Handed tasks that carry their best passage into the prompt; the rest carry facts only. */
export const PASSAGES_SHOWN = 12;

/** Characters of a task's title and description its related work is ranked by,
 *  in `kangentic_search relatedToTask`. Enough to carry the task's meaning; past
 *  this the embedding blurs. */
export const TASK_TEXT_CHARS = 1_200;

/** What the agent reads for a conversation with no name. A row sent to the window shows a
 *  translated one instead (`shownTitle` in `ipc/handlers/search.ts`). */
export const UNTITLED_CONVERSATION = 'Untitled';

/** Where a task's best passage is kept in `ProjectRelatedWork.passages`. */
export function passageKey(projectId: string, chunkId: number): string {
  return `${projectId}:${chunkId}`;
}

/**
 * Words that shape a question without saying what it is about. Removed before
 * the keyword search and the content-word embedding, or "most", "tasks" and
 * "touched" would match every conversation in the index.
 */
const QUESTION_WORDS = new Set((
  'a an and are as at be been being but by can could did do does doing done for from had has have how i if in '
  + 'into is it its me most my no not of on or our so than that the their them then there these they this those '
  + 'to was we were what when where which who why will with would you your task tasks work worked related relate '
  + 'about any all many much times time ever more some touched touch change changed changes spend spent cost '
  + 'costs expensive cheapest longest biggest largest used took take show list find tell give'
).split(' '));

/**
 * The words a question is about, lower-cased, in order, without duplicates.
 * Letters of any script are kept: the full-text index tokenizes them
 * (`unicode61`), and an ASCII-only class cut "naïve" into "na" and "ve".
 */
export function contentWords(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !QUESTION_WORDS.has(word));
  return [...new Set(words)];
}

/**
 * What the question is embedded as: the question itself, and its content words
 * with the earlier questions' (so a follow-up searches the same subject).
 */
export function relatedQueryTexts(question: string, anchorQuestions: ReadonlyArray<string>): string[] {
  const topic = contentWords(`${question} ${anchorQuestions.join(' ')}`).join(' ');
  return [question.trim(), topic].filter((text, index, all) => text && all.indexOf(text) === index);
}
