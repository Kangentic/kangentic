/**
 * The Changes panel comment payload keeps its diff under the hold cap even
 * when escaping grows it. cutDiff cuts the ESCAPED text, and
 * buildChangesCommentPayload escapes before it cuts. Before the fix the cut ran
 * on the raw diff, so a diff of quotes and angle brackets grew about six-fold
 * past the budget.
 */
import { describe, it, expect } from 'vitest';
import type { ChangesCommentInput } from '../../src/shared/types';
import { escapeXml } from '../../src/main/agent/shared/prompt-xml';
import { MOVE_MESSAGE_MAX_CHARS } from '../../src/main/agent/commands/move-message-limit';
import {
  buildChangesCommentPayload,
  cutDiff,
  PICKED_DIFF_CUT_MARKER,
} from '../../src/main/changes-comments/comment-payload';

const SLACK_CHARS = 200;

function hostileDiff(totalChars: number): string {
  const line = `+${'"<>&\''.repeat(19)}`;
  const lines: string[] = [];
  let length = 0;
  while (length < totalChars) {
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join('\n');
}

describe('buildChangesCommentPayload with a diff budget', () => {
  it('stays under the hold cap for a diff that escaping makes several times longer', () => {
    const input: ChangesCommentInput = {
      file: 'src/a.ts',
      lines: '1-9',
      view: 'working',
      commit: null,
      comment: 'Please look at this',
      diff: hostileDiff(30_000),
    };
    const branch = 'feature/x';
    // The same budget send-comment.ts's inlineDiffBudget computes.
    const skeleton = buildChangesCommentPayload({ ...input, diff: '' }, { branch });
    const diffBudget = Math.max(0, MOVE_MESSAGE_MAX_CHARS - skeleton.length - SLACK_CHARS);

    const payload = buildChangesCommentPayload(input, { branch, diffBudget });

    expect(escapeXml(input.diff).length).toBeGreaterThan(MOVE_MESSAGE_MAX_CHARS);
    expect(payload.length).toBeLessThanOrEqual(MOVE_MESSAGE_MAX_CHARS);
    expect(payload).toContain(`${PICKED_DIFF_CUT_MARKER}\n  </picked_lines>`);
  });
});

describe('cutDiff', () => {
  it('never leaves a split entity on one long escaped line', () => {
    const escaped = escapeXml('"'.repeat(40));
    for (let budget = 20; budget <= 60; budget += 1) {
      const result = cutDiff(escaped, budget);
      if (escaped.length <= budget) {
        expect(result).toBe(escaped);
        continue;
      }
      expect(result.endsWith(PICKED_DIFF_CUT_MARKER)).toBe(true);
      const beforeMarker = result.slice(0, result.length - PICKED_DIFF_CUT_MARKER.length - 1);
      expect(beforeMarker, `budget ${budget}`).toMatch(/^(&quot;)*$/);
    }
  });

  it('returns an empty string when the budget cannot hold the marker', () => {
    const escaped = escapeXml('"'.repeat(40));
    expect(cutDiff(escaped, PICKED_DIFF_CUT_MARKER.length - 1)).toBe('');
    expect(cutDiff(escaped, 0)).toBe('');
  });

  it('never returns more than the budget', () => {
    const escaped = escapeXml('<a>"b"&\n'.repeat(80)).slice(0, 500);
    expect(escaped.length).toBe(500);
    for (let budget = 0; budget <= 100; budget += 1) {
      expect(cutDiff(escaped, budget).length, `budget ${budget}`).toBeLessThanOrEqual(budget);
    }
  });
});
