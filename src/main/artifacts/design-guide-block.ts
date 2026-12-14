/**
 * The design guide as an agent gets it (#1370, #1448): one tagged block, whichever message carries it.
 * A note or an Edit from the Artifacts view carries it (`local/artifact-messages.ts`), and so does a
 * column's message that names `{{design_guide}}` (`agent/shared/task-template-resolvers.ts`). One
 * builder, so `guideInText` finds either and the delivery record (`design-guide-delivery.ts`) counts
 * both as the same guide.
 *
 * Pure: the template resolvers import it, and they run with plain objects in tests.
 */

const GUIDE_OPEN = '<design_guide>';
const GUIDE_CLOSE = '</design_guide>';

/**
 * The guide's first line. A copy goes again after an edit or a compaction, so the agent may hold an
 * older one, and research on instruction drift finds a model does not settle two copies by itself.
 */
export const GUIDE_REPLACES = 'This guide replaces any design guide you were given before it.';

/** The block's lines: the tag, the line that retires an older copy, the guide, the closing tag. */
export function designGuideBlockLines(guide: string): string[] {
  return [GUIDE_OPEN, GUIDE_REPLACES, guide.trim(), GUIDE_CLOSE];
}

/** The block as one text. */
export function designGuideBlock(guide: string): string {
  return designGuideBlockLines(guide).join('\n');
}

/**
 * The guide a text carries in a block, or null when it carries none. The last block wins, as it does
 * for the agent that reads them. Line endings are read as `\n`, since a typed message may carry `\r\n`.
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
  const guide = normalized.slice(guideStart, end).trim();
  return guide === '' ? null : guide;
}
