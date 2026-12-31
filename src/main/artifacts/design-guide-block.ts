/**
 * The design guide as an agent gets it (#1370, #1448): one tagged block, whichever message carries it.
 * A note or an Edit from the Artifacts view carries it (`local/artifact-messages.ts`), and so does a
 * column's message that names `{{design_guide}}` (`agent/shared/task-template-resolvers.ts`). One
 * builder, so `guideInText` finds either and the delivery record (`design-guide-delivery.ts`) counts
 * both as the same guide.
 *
 * Pure: the template resolvers import it, and they run with plain objects in tests.
 */
import { designGuideVersion } from './design-guide-version';

const GUIDE_OPEN = '<design_guide>';
const GUIDE_CLOSE = '</design_guide>';

/**
 * The guide's first line. A copy goes again after a compaction, so the agent may hold an
 * older one, and research on instruction drift finds a model does not settle two copies by itself.
 */
export const GUIDE_REPLACES = 'This guide replaces any design guide you were given before it.';

/** The line that says which text this copy is, for a change made from it (`design-guide-version.ts`). */
const versionLine = (guide: string): string => `Guide version: ${designGuideVersion(guide)}`;
const VERSION_LINE = /^Guide version: [0-9a-f]{8}\n/;

/**
 * The block's lines: the tag, the line that retires an older copy, the version, the guide, the closing
 * tag. A guide the owner edited as text may hold the tag itself, which would end the block early, so it is
 * escaped. The version is of the guide itself, not of the escaped text.
 */
export function designGuideBlockLines(guide: string): string[] {
  const body = guide.trim().replace(/<(?=\/?design_guide\b)/gi, '&lt;');
  return [GUIDE_OPEN, GUIDE_REPLACES, versionLine(guide), body, GUIDE_CLOSE];
}

/** The block as one text. */
export function designGuideBlock(guide: string): string {
  return designGuideBlockLines(guide).join('\n');
}

/**
 * Texts an agent reads together, with the guide in them once. Each held note was written for an agent
 * that has no guide yet, so each carries one. The newest guide goes where the first one stood, ahead
 * of every note it is for, and the other blocks are taken out.
 */
export function withOneGuide(texts: readonly string[]): string[] {
  const blocks = new RegExp(`(${GUIDE_OPEN}\\n${GUIDE_REPLACES}\\n[\\s\\S]*?\\n${GUIDE_CLOSE})(\\n?)`, 'g');
  const newest = texts.flatMap((text) => [...text.matchAll(blocks)]).at(-1)?.[1];
  if (newest === undefined) return [...texts];
  let placed = false;
  return texts.map((text) => text.replace(blocks, (_match, _block: string, lineEnd: string) => {
    if (placed) return '';
    placed = true;
    // The end of line is the replaced block's own: a guide that ended its message has none.
    return newest + lineEnd;
  }));
}

/**
 * The guide a text carries in a block, or null when it carries none. The last block wins, as it does
 * for the agent that reads them. The version line is not part of the guide, and a block written before
 * there was one is read too. Line endings are read as `\n`, since a typed message may carry `\r\n`.
 */
export function guideInText(text: string): string | null {
  // Most texts carry no block: skip the copy below for them.
  if (!text.includes(GUIDE_OPEN)) return null;
  const normalized = text.replace(/\r\n?/g, '\n');
  const opening = `${GUIDE_OPEN}\n${GUIDE_REPLACES}\n`;
  const start = normalized.lastIndexOf(opening);
  if (start === -1) return null;
  const guideStart = start + opening.length;
  const end = normalized.indexOf(`\n${GUIDE_CLOSE}`, guideStart);
  if (end === -1) return null;
  const guide = normalized.slice(guideStart, end).replace(VERSION_LINE, '').trim();
  return guide === '' ? null : guide;
}
