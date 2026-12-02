import { describe, expect, it } from 'vitest';
import { buildChangesCommentPayload, cutDiff, PICKED_DIFF_CUT_MARKER } from '../../src/main/changes-comments/comment-payload';
import type { ChangesCommentInput } from '../../src/shared/types';

const input: ChangesCommentInput = {
  file: 'src/a&b.ts',
  lines: '2-3',
  view: 'working',
  commit: null,
  diff: '-if (a < b)\n+if (a <= b)',
  comment: '  Off by one?  ',
};

describe('buildChangesCommentPayload', () => {
  it('puts the comment first, then the escaped context', () => {
    expect(buildChangesCommentPayload(input, { branch: 'feature/x' })).toBe([
      'Off by one?',
      '',
      '<changes_context>',
      '  <branch>feature/x</branch>',
      '  <view>unstaged changes</view>',
      '  <picked_lines file="src/a&amp;b.ts" lines="2-3">',
      '-if (a &lt; b)\n+if (a &lt;= b)',
      '  </picked_lines>',
      '</changes_context>',
    ].join('\n'));
  });

  it('names a commit view by its hash and leaves the branch out when there is none', () => {
    const payload = buildChangesCommentPayload({ ...input, view: 'commit', commit: 'abc1234' }, { branch: null });
    expect(payload).toContain('<view>commit abc1234</view>');
    expect(payload).not.toContain('<branch>');
  });

  it('points at a spilled diff file and @-mentions it outside the context', () => {
    const payload = buildChangesCommentPayload(input, { branch: 'main', diffFile: '.kangentic/sessions/s/captures/1-changes.txt' });
    expect(payload).toContain('in_file=".kangentic/sessions/s/captures/1-changes.txt" />');
    expect(payload).not.toContain('if (a');
    expect(payload.endsWith('\n@.kangentic/sessions/s/captures/1-changes.txt')).toBe(true);
  });

  it('cuts a held diff to its budget on a line boundary', () => {
    const payload = buildChangesCommentPayload({ ...input, diff: 'x'.repeat(30) + '\n' + 'y'.repeat(30) }, { branch: null, diffBudget: 50 });
    expect(payload).toContain(`${'x'.repeat(30)}\n${PICKED_DIFF_CUT_MARKER}`);
    expect(payload).not.toContain('yyy');
  });
});

describe('cutDiff', () => {
  it('leaves a diff within budget alone', () => {
    expect(cutDiff('+a\n+b', 100)).toBe('+a\n+b');
  });
});
