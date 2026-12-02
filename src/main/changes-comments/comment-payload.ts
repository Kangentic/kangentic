/**
 * The text a Changes panel comment reaches the agent as: the person's comment,
 * then a `<changes_context>` naming the branch, which diff it was written on,
 * and the picked lines as a small diff. English, since an agent reads it
 * (.claude/rules/i18n.md). Every value is escaped, since the diff and the
 * file name are the repository's text.
 */

import type { ChangesCommentInput } from '../../shared/types';
import { escapeXml } from '../agent/shared/prompt-xml';

/** A picked diff longer than this goes to a file the paste @-mentions, as the browser pane's selection does. */
export const PICKED_DIFF_INLINE_LIMIT = 800;

/** The marker a held message's diff ends with when it was cut to fit. */
export const PICKED_DIFF_CUT_MARKER = '[... cut to fit]';

export interface CommentPayloadOptions {
  branch: string | null;
  /** Where the diff went instead of the message: an @-mentionable path, relative to the agent. */
  diffFile?: string | null;
  /** The most characters the diff may take inline; a longer one is cut with the marker. */
  diffBudget?: number;
}

function viewLabel(input: ChangesCommentInput): string {
  switch (input.view) {
    case 'working': return 'unstaged changes';
    case 'staged': return 'staged changes';
    case 'branch': return 'all changes on the branch';
    case 'commit': return input.commit ? `commit ${input.commit}` : 'a commit';
  }
}

/**
 * Cut an escaped diff to `budget` characters on a line boundary, ending with the
 * marker. It cuts the text that goes out, so the result never passes the
 * budget, and it never splits an entity such as `&quot;`.
 */
export function cutDiff(escapedDiff: string, budget: number): string {
  if (escapedDiff.length <= budget) return escapedDiff;
  if (budget < PICKED_DIFF_CUT_MARKER.length) return '';
  const room = budget - PICKED_DIFF_CUT_MARKER.length - 1;
  if (room <= 0) return PICKED_DIFF_CUT_MARKER;
  let head = escapedDiff.slice(0, room);
  const lastBreak = head.lastIndexOf('\n');
  if (lastBreak > 0) {
    head = head.slice(0, lastBreak);
  } else {
    // One long line: drop an entity the cut left open.
    const lastAmpersand = head.lastIndexOf('&');
    if (lastAmpersand !== -1 && !head.includes(';', lastAmpersand)) head = head.slice(0, lastAmpersand);
  }
  return `${head}\n${PICKED_DIFF_CUT_MARKER}`;
}

export function buildChangesCommentPayload(input: ChangesCommentInput, options: CommentPayloadOptions): string {
  const comment = input.comment.trim();
  const attributes = `file="${escapeXml(input.file)}" lines="${escapeXml(input.lines)}"`;
  const lines = ['<changes_context>'];
  if (options.branch) lines.push(`  <branch>${escapeXml(options.branch)}</branch>`);
  lines.push(`  <view>${escapeXml(viewLabel(input))}</view>`);
  if (options.diffFile) {
    lines.push(`  <picked_lines ${attributes} in_file="${escapeXml(options.diffFile)}" />`);
  } else {
    // Escaped first: escaping grows the text, and the budget is for what goes out.
    const escaped = escapeXml(input.diff);
    lines.push(`  <picked_lines ${attributes}>`);
    lines.push(options.diffBudget !== undefined ? cutDiff(escaped, options.diffBudget) : escaped);
    lines.push('  </picked_lines>');
  }
  lines.push('</changes_context>');
  const parts = [comment, '', lines.join('\n')];
  if (options.diffFile) parts.push('', `@${options.diffFile}`);
  return parts.join('\n');
}
