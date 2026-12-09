/**
 * Text match: the Condition kind checked in code against the last line of the
 * agent's final message (`src/shared/automations/final-line-match.ts`).
 *
 * The endings below are the tails of real replies this board's agents wrote,
 * taken from the recorded cases the Condition eval replays (its `build` step
 * writes them), trimmed to the lines that matter
 * and stripped of task and PR numbers. Where a real reply never showed a shape
 * the matcher must forgive (bold, a closing period, a bullet), the case is that
 * same real ending with the mark added, and says so.
 */
import { describe, it, expect } from 'vitest';
import {
  TEXT_MATCH_NO_REPLY_REASON,
  TEXT_MATCH_PLACEHOLDER,
  TEXT_MATCH_EXAMPLES,
  USER_TEXT_MATCH_MET_REASON,
  USER_TEXT_MATCH_NO_MESSAGE_REASON,
  USER_TEXT_MATCH_NOT_MET_REASON,
  USER_TEXT_MATCH_RULED_OUT_REASON,
  textMatchVerdict,
  conditionKindsAsStored,
  finalMatchLine,
  legacyTextMatch,
  lineMatchesPattern,
  matchFinalLine,
  matchUserMessage,
  normalizeForMatch,
  normalizeTextMatch,
  parseTextMatch,
  textMatchCanMatch,
  textMatchFileValue,
  textMatchLines,
  textMatchMatches,
  unmatchablePattern,
} from '../../src/shared/automations/final-line-match';
import { renderClosingBlock } from '../../scripts/review-verdict.mjs';

/** Executing: the agent's answer to Apply findings, ending on the line the column moves on. */
const EXECUTING_APPLIED = [
  '**Verification.**',
  '- The two Workflows specs, run three times each with no retries: 174 of 174 passed.',
  '- The heavy group where the flake first appeared, now including the gestures spec, with no retries: 134 of 134 passed.',
  '',
  "Nothing is committed and the task hasn't moved columns.",
  '',
  'Findings: applied',
].join('\n');

/** Executing: a reply that QUOTES the line mid-message and ends on a question. */
const EXECUTING_QUOTED_MID_MESSAGE = [
  '- **On to Code Review, not met:** "The reply does not end with \'Findings: applied\'..."',
  '- **Hovering the mark shows the agent\'s reason.** Hovering the name still shows the condition text.',
  '',
  'Want me to put this on the design canvas next to the current card for sign-off, then build it in this task\'s worktree?',
].join('\n');

/** Executing: work reported with no closing line at all. */
const EXECUTING_NO_LINE = [
  'Typecheck and lint are clean, 28 unit tests pass, and every UI spec that touches these two hooks passes.',
  '',
  "I checked all of this in the preview. Nothing is committed and the task hasn't moved columns.",
].join('\n');

/** Code Review: the report's tail, `scripts/review-verdict.mjs`'s closing block last. */
const CODE_REVIEW_READY = [
  '### Decisions made (2)',
  '',
  '1. src/shared/docs-links.ts:28: chose remove the unused contract and its pin. The alternative was keep the contract.',
  '2. README.md:23: chose keep the screenshot as the live-demo link. The alternative was drop the link.',
  '',
  'Verdict: Ready',
].join('\n');

/** Testing: the pull request skill's last line, alone. */
const TESTING_READY = [
  '- **Hero images:** the screenshots still show as missing in the PR view until the merge, because the README points at `main`.',
  '',
  'PR: ready to merge',
].join('\n');

/** Testing: a reply that names the line in a suggestion, then ends on something else. */
const TESTING_QUOTED_MID_MESSAGE = [
  '2. **Make the Conditions easier to answer**, for example "The last line of the agent\'s message is exactly `PR: ready to merge`".',
  '',
  "The PR's CI watch ended before I saw a final result, so I'm checking that next.",
].join('\n');

describe('matchFinalLine: the board rows on real endings', () => {
  it('Executing "On to Code Review" moves on a reply that ends "Findings: applied"', () => {
    expect(matchFinalLine('Findings: applied', EXECUTING_APPLIED)).toEqual({
      met: true,
      reason: 'The final line reads "Findings: applied".',
    });
  });

  it('a line quoted mid-message is not met, and the reason names the line actually read', () => {
    const match = matchFinalLine('Findings: applied', EXECUTING_QUOTED_MID_MESSAGE);
    expect(match.met).toBe(false);
    expect(match.reason).toContain('The final line reads "Want me to put this on the design canvas');
  });

  it('a reply with no closing line is not met', () => {
    expect(matchFinalLine('Findings: applied', EXECUTING_NO_LINE).met).toBe(false);
  });

  it('Code Review "On to Testing" moves on the closing block\'s verdict, and "Back for revisions" does not', () => {
    expect(matchFinalLine('Verdict: Ready', CODE_REVIEW_READY).met).toBe(true);
    expect(matchFinalLine('Verdict: Blocked', CODE_REVIEW_READY).met).toBe(false);
  });

  it('Testing "On to Merge" moves on "PR: ready to merge" and not on a reply that only names it', () => {
    expect(matchFinalLine('PR: ready to merge', TESTING_READY).met).toBe(true);
    expect(matchFinalLine('PR: ready to merge', TESTING_QUOTED_MID_MESSAGE).met).toBe(false);
  });

  it("review-verdict.mjs's real Blocked closing block ends on the verdict, so Back for revisions matches it", () => {
    const report = {
      checks: { typecheck: 'pass', hmrVitest: 'pass', scopedTests: 'none' },
      findings: [{
        id: 1,
        severity: 'medium',
        category: 'Correctness',
        location: 'src/main/cli-parser.ts:30',
        symbol: 'parseReply',
        mechanism: 'a reply shape no fixture covers',
        status: 'blocked',
        reason: 'needs a real CLI capture',
        step: 'capture a real reply into tests/fixtures/cli-reply.jsonl',
      }],
    };
    const reply = `### Decisions made (0)\n\nNone.\n\n${renderClosingBlock(report)}`;
    expect(matchFinalLine('Verdict: Blocked', reply).met).toBe(true);
    expect(matchFinalLine('Verdict: Ready', reply).met).toBe(false);
  });
});

describe('matchFinalLine: what it forgives', () => {
  // The same real ending, with the mark an agent sometimes adds.
  it.each([
    ['bold', 'Verdict: Ready', `${CODE_REVIEW_READY.replace('Verdict: Ready', '**Verdict: Ready**')}`],
    ['code marks', 'PR: ready to merge', TESTING_READY.replace('PR: ready to merge', '`PR: ready to merge`')],
    ['italics with underscores', 'Findings: applied', EXECUTING_APPLIED.replace('Findings: applied', '_Findings: applied_')],
    ['a closing period', 'Findings: applied', `${EXECUTING_APPLIED}.`],
    ['a list bullet', 'Findings: applied', EXECUTING_APPLIED.replace('Findings: applied', '- Findings: applied')],
    ['case', 'Findings: applied', EXECUTING_APPLIED.replace('Findings: applied', 'findings: APPLIED')],
    ['trailing spaces and blank lines', 'PR: ready to merge', `${TESTING_READY}   \n\n  \n`],
    ['Windows line endings', 'Verdict: Ready', CODE_REVIEW_READY.replace(/\n/g, '\r\n')],
    ['spaces inside the line', 'Verdict: Ready', CODE_REVIEW_READY.replace('Verdict: Ready', 'Verdict:   Ready')],
  ])('%s', (_shape, pattern, reply) => {
    expect(matchFinalLine(pattern, reply).met).toBe(true);
  });

  it('skips a closing line with no words in it (a code fence, a rule) and reads the one above', () => {
    expect(matchFinalLine('Findings: applied', `${EXECUTING_APPLIED}\n\`\`\``).met).toBe(true);
    expect(matchFinalLine('Findings: applied', `${EXECUTING_APPLIED}\n\n---\n`).met).toBe(true);
    expect(finalMatchLine(`${EXECUTING_APPLIED}\n**`)).toBe('Findings: applied');
  });

  it('still needs the whole line: a longer line is not met', () => {
    expect(matchFinalLine('Findings: applied', `${EXECUTING_APPLIED} (3 of 3)`).met).toBe(false);
    expect(matchFinalLine('Verdict: Ready', CODE_REVIEW_READY.replace('Verdict: Ready', 'Verdict: Ready for testing')).met).toBe(false);
  });
});

describe('matchFinalLine: wildcards', () => {
  it('* stands for any text and the pattern still covers the whole line', () => {
    expect(lineMatchesPattern('Verdict: *', 'Verdict: Blocked')).toBe(true);
    expect(lineMatchesPattern('Verdict: *', 'Verdict: Ready')).toBe(true);
    expect(lineMatchesPattern('Verdict: *', 'The verdict: Ready')).toBe(false);
    expect(lineMatchesPattern('PR: *', 'PR: ready to merge')).toBe(true);
    expect(lineMatchesPattern('* applied', 'Findings: applied')).toBe(true);
    expect(lineMatchesPattern('*ready*', 'PR: ready to merge')).toBe(true);
    expect(lineMatchesPattern('*', 'anything at all')).toBe(true);
  });

  it('keeps the space beside a wildcard, as a glob does', () => {
    expect(lineMatchesPattern('Ready for *', 'Ready for testing')).toBe(true);
    expect(lineMatchesPattern('Ready for *', 'Ready forever')).toBe(false);
    expect(lineMatchesPattern('* for review', 'for review')).toBe(false);
  });

  it('reads regex characters in a pattern as text', () => {
    expect(lineMatchesPattern('Done (all)', 'Done all')).toBe(true);
    expect(lineMatchesPattern('a.b', 'axb')).toBe(false);
  });

  it("every example in the field's tip keeps the lines it says and none it rules out", () => {
    expect(TEXT_MATCH_EXAMPLES.length).toBe(4);
    for (const example of TEXT_MATCH_EXAMPLES) {
      const value = example.patterns.join('\n');
      for (const line of example.matches) expect(textMatchMatches(value, line), `${value} on ${line}`).toBe(true);
      for (const line of example.misses) expect(textMatchMatches(value, line), `${value} on ${line}`).toBe(false);
    }
    // Built on the field's own placeholder.
    expect(textMatchMatches(TEXT_MATCH_EXAMPLES[0].patterns.join('\n'), TEXT_MATCH_PLACEHOLDER)).toBe(true);
  });
});

describe('textMatchMatches: a leading ! and one pattern per line', () => {
  it('a leading ! runs on any line but the one it names', () => {
    expect(textMatchMatches('!Design: waiting on you', 'Findings: applied')).toBe(true);
    expect(textMatchMatches('!Design: waiting on you', 'Design: waiting on you')).toBe(false);
    // The rest is read like any pattern: any case, punctuation ignored, * a wildcard.
    expect(textMatchMatches('!Design: waiting on you', '**DESIGN: waiting on you.**')).toBe(false);
    expect(textMatchMatches('!Design: *', 'Design: shelved')).toBe(false);
    expect(textMatchMatches('! Design: shelved', 'Design: shelved')).toBe(false);
  });

  it('runs when the line matches any plain pattern, in any order', () => {
    expect(textMatchMatches('Verdict: Ready\nVerdict: Blocked', 'Verdict: Blocked')).toBe(true);
    expect(textMatchMatches('Verdict: Blocked\nVerdict: Ready', 'Verdict: Ready')).toBe(true);
    expect(textMatchMatches('Verdict: Ready\nVerdict: Blocked', 'Findings: applied')).toBe(false);
  });

  it('with only ! patterns, runs on any line but those: two never cancel each other out', () => {
    const value = '!Design: waiting on you\n!Design: shelved';
    expect(textMatchMatches(value, 'Findings: applied')).toBe(true);
    expect(textMatchMatches(value, 'Design: waiting on you')).toBe(false);
    expect(textMatchMatches(value, 'Design: shelved')).toBe(false);
  });

  it('a ! pattern rules a line out of the plain ones, whichever comes first', () => {
    for (const value of ['Ready for *\n!Ready for review', '!Ready for review\nReady for *']) {
      expect(textMatchMatches(value, 'Ready for testing')).toBe(true);
      expect(textMatchMatches(value, 'Ready for review')).toBe(false);
      expect(textMatchMatches(value, 'Done')).toBe(false);
    }
  });

  it('skips blank lines and Windows line breaks', () => {
    expect(textMatchMatches('\r\n  Verdict: Ready  \r\n\r\n', 'Verdict: Ready')).toBe(true);
  });

  it('a pattern of only !, which once meant nothing, still never runs', () => {
    expect(textMatchMatches('!', 'Findings: applied')).toBe(false);
    expect(textMatchMatches('!---', 'Findings: applied')).toBe(false);
    expect(textMatchCanMatch('!')).toBe(false);
  });

  it('matchFinalLine reads the same rule, and a turn with no message runs nothing, ! included', () => {
    expect(matchFinalLine('!Design: waiting on you', EXECUTING_APPLIED).met).toBe(true);
    expect(matchFinalLine('!Findings: applied', EXECUTING_APPLIED).met).toBe(false);
    expect(matchFinalLine('!Design: waiting on you', null)).toEqual({ met: false, reason: TEXT_MATCH_NO_REPLY_REASON });
    expect(matchFinalLine('!Design: waiting on you', '\n---\n')).toEqual({ met: false, reason: TEXT_MATCH_NO_REPLY_REASON });
  });

  it('stays linear across many patterns', () => {
    // The line ends in `b`, so each pattern passes its head and tail checks and
    // walks every `a` before missing on the late `c`: the scan itself is what
    // runs, 20 times over an 8000-character line. A backtracking matcher would
    // try each `a` against each place and not finish in the time limit.
    const value = Array.from({ length: 20 }, () => `${'*a'.repeat(16)}*c*b`).join('\n');
    const line = `${'a '.repeat(4000)}b`;
    const started = performance.now();
    expect(textMatchMatches(value, line)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    // The same patterns with the `c` in the line do match, so the miss above is the scan's.
    expect(textMatchMatches(value, `${'a '.repeat(4000)}c b`)).toBe(true);
  });
});

describe('parseTextMatch, normalizeTextMatch, unmatchablePattern, legacyTextMatch', () => {
  it('splits plain from ! patterns and takes the ! and its spaces off', () => {
    expect(parseTextMatch('Ready for *\n !  Ready for review \n\nDone')).toEqual({
      plain: ['Ready for *', 'Done'],
      negated: ['Ready for review'],
    });
  });

  it('stores lines trimmed and joined, with blanks dropped, or null when none is left', () => {
    expect(normalizeTextMatch('  A \r\n\r\n B  \n')).toBe('A\nB');
    expect(normalizeTextMatch(' \n \n')).toBeNull();
    expect(normalizeTextMatch(null)).toBeNull();
  });

  it('names the first line that can never match', () => {
    expect(unmatchablePattern('Verdict: Ready\n!---\n...')).toBe('!---');
    expect(unmatchablePattern('Verdict: Ready\n!Design: *')).toBeNull();
  });

  it('a legacy pattern loses its leading !, unless that is all it is', () => {
    expect(legacyTextMatch('!Ready')).toBe('Ready');
    expect(legacyTextMatch('!! Ready')).toBe('Ready');
    expect(legacyTextMatch('Ready!')).toBe('Ready!');
    expect(legacyTextMatch('!')).toBe('!');
  });
});

describe('matchFinalLine: nothing to read', () => {
  it.each([
    ['a null reply', null],
    ['an empty reply', ''],
    ['a reply of only blank and punctuation lines', '\n  \n```\n---\n'],
  ])('%s is not met, with the no-reply reason', (_shape, reply) => {
    expect(matchFinalLine('Findings: applied', reply)).toEqual({ met: false, reason: TEXT_MATCH_NO_REPLY_REASON });
  });

  it('clips a very long final line in the reason', () => {
    const longLine = 'x'.repeat(300);
    const match = matchFinalLine('Findings: applied', longLine);
    expect(match.reason).toBe(`The final line reads "${'x'.repeat(120)}...".`);
  });

  it('normalizes case, punctuation and spaces', () => {
    expect(normalizeForMatch('  **Verdict:  Ready.**  ')).toBe('verdict ready');
  });
});

describe('matchFinalLine: characters that draw nothing', () => {
  // Built from code points, so this file holds none of them literally.
  const checkMarkEmoji = String.fromCodePoint(0x2705);
  const variationSelector = String.fromCodePoint(0xfe0f);
  const combiningKeycap = String.fromCodePoint(0x20e3);
  const zeroWidthSpace = String.fromCodePoint(0x200b);
  const zeroWidthJoiner = String.fromCodePoint(0x200d);
  const byteOrderMark = String.fromCodePoint(0xfeff);

  it.each([
    ['a check mark emoji with its variation selector before the line', CODE_REVIEW_READY.replace('Verdict: Ready', `${checkMarkEmoji}${variationSelector} Verdict: Ready`)],
    ['a zero-width space at the end of the line', `${CODE_REVIEW_READY}${zeroWidthSpace}`],
    ['a byte order mark before the line', CODE_REVIEW_READY.replace('Verdict: Ready', `${byteOrderMark}Verdict: Ready`)],
    ['a keycap emoji after the line', `${CODE_REVIEW_READY} #${variationSelector}${combiningKeycap}`],
  ])('%s still matches', (_shape, reply) => {
    expect(matchFinalLine('Verdict: Ready', reply).met).toBe(true);
  });

  it('skips a closing line of only invisible characters and reads the one above', () => {
    expect(finalMatchLine(`${CODE_REVIEW_READY}\n${zeroWidthSpace}`)).toBe('Verdict: Ready');
    expect(finalMatchLine(`${CODE_REVIEW_READY}\n${checkMarkEmoji}${variationSelector}`)).toBe('Verdict: Ready');
    expect(finalMatchLine(`${CODE_REVIEW_READY}\n${zeroWidthJoiner}${byteOrderMark}`)).toBe('Verdict: Ready');
  });
});

describe('matchFinalLine: no pattern stalls the match', () => {
  // A backtracking regular expression takes about n^k steps for k separated
  // wildcards on a line of n near-misses, so this case never finished under
  // one. The test's own timeout is the assertion.
  it('a pattern of many separated wildcards against a long line of near-misses fails at once', () => {
    const pattern = `${'*a'.repeat(16)}*b`;
    const line = 'a '.repeat(4000);
    expect(lineMatchesPattern(pattern, line)).toBe(false);
    expect(lineMatchesPattern(pattern, `${line}b`)).toBe(true);
  });

  it('reads a run of wildcards as one', () => {
    expect(lineMatchesPattern('Verdict: **', 'Verdict: Ready')).toBe(true);
    expect(lineMatchesPattern('**ready***', 'PR: ready to merge')).toBe(true);
    expect(lineMatchesPattern('a**********************b', 'a'.repeat(300))).toBe(false);
  });

  it('places each middle part after the one before, never overlapping the end', () => {
    expect(lineMatchesPattern('*ready*merge', 'PR: ready to merge')).toBe(true);
    expect(lineMatchesPattern('*merge*ready', 'PR: ready to merge')).toBe(false);
    expect(lineMatchesPattern('ab*ba', 'aba')).toBe(false);
  });
});

describe('textMatchCanMatch', () => {
  it('is false for a pattern of only punctuation, which no line with words can match', () => {
    expect(textMatchCanMatch('---')).toBe(false);
    expect(textMatchCanMatch('...')).toBe(false);
  });

  it('is true for a pattern with a word or a wildcard', () => {
    expect(textMatchCanMatch('Verdict: Ready')).toBe(true);
    expect(textMatchCanMatch('*')).toBe(true);
    expect(textMatchCanMatch('**')).toBe(true);
  });
});

describe('pattern lines: line breaks and the file value', () => {
  it('splits on a lone CR, as on LF and CRLF', () => {
    expect(textMatchLines('A\rB')).toEqual(['A', 'B']);
    expect(textMatchLines('A\r\nB\nC\rD')).toEqual(['A', 'B', 'C', 'D']);
    expect(normalizeTextMatch('A\rB')).toBe('A\nB');
  });

  it('writes one pattern as a string, several as a list, and a blank as null', () => {
    expect(textMatchFileValue(' Ready ')).toBe('Ready');
    expect(textMatchFileValue('A\nB')).toEqual(['A', 'B']);
    expect(textMatchFileValue('A\rB')).toEqual(['A', 'B']);
    expect(textMatchFileValue('  \n ')).toBeNull();
    expect(textMatchFileValue(null)).toBeNull();
  });
});

describe('conditionKindsAsStored', () => {
  it('keeps both a Text match and an Agent evaluation on a turn end', () => {
    expect(conditionKindsAsStored({ trigger: 'turn_end', condition: ' CI is green ', final_line: ' Verdict: Ready ' }))
      .toEqual({ condition: 'CI is green', final_line: 'Verdict: Ready', text_match_source: 'agent' });
  });

  it('drops a Text match off a turn end and keeps the Condition', () => {
    expect(conditionKindsAsStored({ trigger: 'enter', condition: ' CI is green ', final_line: 'Verdict: Ready' }))
      .toEqual({ condition: 'CI is green', final_line: null, text_match_source: 'agent' });
  });

  it('stores a Text match one pattern per line, blank lines dropped', () => {
    expect(conditionKindsAsStored({ trigger: 'turn_end', condition: null, final_line: '!Design: waiting on you\n\n !Design: shelved ' }))
      .toEqual({ condition: null, final_line: '!Design: waiting on you\n!Design: shelved', text_match_source: 'agent' });
  });

  it('reads a blank of either kind as none', () => {
    expect(conditionKindsAsStored({ trigger: 'turn_end', condition: '  ', final_line: '  ' }))
      .toEqual({ condition: null, final_line: null, text_match_source: 'agent' });
    expect(conditionKindsAsStored({ trigger: 'turn_end' })).toEqual({ condition: null, final_line: null, text_match_source: 'agent' });
  });

  // #1078: a source means nothing without a Text match, so it is stored only beside one.
  it('keeps the user\'s source only beside a turn-end Text match', () => {
    expect(conditionKindsAsStored({ trigger: 'turn_end', final_line: '*signed off*', text_match_source: 'user' }).text_match_source).toBe('user');
    expect(conditionKindsAsStored({ trigger: 'enter', final_line: '*signed off*', text_match_source: 'user' }).text_match_source).toBe('agent');
    expect(conditionKindsAsStored({ trigger: 'turn_end', condition: 'CI is green', text_match_source: 'user' }).text_match_source).toBe('agent');
  });
});

/** A sign-off row's patterns, the shape the Design columns use. */
const SIGN_OFF = '*signed off*\n!*not signed off*';

describe('matchUserMessage', () => {
  // The reasons are stored on the run and read by agents, and never quote the user's text.
  it('says whether the user\'s message matched, never what it said', () => {
    const met = matchUserMessage('*signed off*', { readable: true, messages: ['Design is signed off'] });
    expect(met.met).toBe(true);
    expect(met.reason).not.toContain('Design is signed off');
    expect(matchUserMessage('*signed off*', { readable: true, messages: ['the rest look good'] }).met).toBe(false);
  });

  it('fails closed on an unreadable turn and on a turn with no message from the user', () => {
    expect(matchUserMessage('*', { readable: false }).met).toBe(false);
    expect(matchUserMessage('*', { readable: true, messages: [] })).toEqual({ met: false, reason: USER_TEXT_MATCH_NO_MESSAGE_REASON });
    expect(matchUserMessage('!*not*', { readable: true, messages: ['   ', '...'] })).toEqual({ met: false, reason: USER_TEXT_MATCH_NO_MESSAGE_REASON });
  });

  // One message keeps the reasons a single read always gave, so most run rows read as before.
  it('keeps the single-message reasons for a turn with one message', () => {
    expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signed off'] })).toEqual({ met: true, reason: USER_TEXT_MATCH_MET_REASON });
    expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['not signed off'] })).toEqual({ met: false, reason: USER_TEXT_MATCH_RULED_OUT_REASON });
    expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['looks good'] })).toEqual({ met: false, reason: USER_TEXT_MATCH_NOT_MET_REASON });
  });

  describe('several messages: the newest one that matches a pattern decides', () => {
    // kangentic.com #145: a question sent while the agent worked came after the sign-off.
    it('runs on a sign-off followed by a message that matches nothing', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signed off', 'Does the scene need its own task?'] }))
        .toEqual({ met: true, reason: 'Your message 1 of 2 in this turn matched.' });
    });

    it('skips on a later refusal, naming the message that ruled it out', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signed off', 'wait, not signed off', 'one more thing'] }))
        .toEqual({ met: false, reason: 'Your message 2 of 3 in this turn matched a ! pattern.' });
    });

    it('runs on a sign-off after an earlier refusal', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['not signed off', 'ok, signed off'] }))
        .toEqual({ met: true, reason: 'Your message 2 of 2 in this turn matched.' });
    });

    // Task #1149: a typo submitted, stopped with Ctrl+C, and resubmitted. The
    // turn holds both, and the corrected one decides.
    it('runs on a sign-off resubmitted after an interrupted typo', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signedo ff', 'signed off'] }))
        .toEqual({ met: true, reason: 'Your message 2 of 2 in this turn matched.' });
    });

    it('rules out a message that matches both a plain and a ! pattern', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signed off', 'not signed off'] }).met).toBe(false);
    });

    it('names how many it read when none matched', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['looks good', 'one question'] }))
        .toEqual({ met: false, reason: 'None of your 2 messages in this turn matched a pattern.' });
    });

    // With only ! patterns every message matches something, so the newest one decides.
    it('lets the newest message decide a Text match of only ! patterns', () => {
      expect(matchUserMessage('!*wait*', { readable: true, messages: ['wait', 'go ahead'] }).met).toBe(true);
      expect(matchUserMessage('!*wait*', { readable: true, messages: ['go ahead', 'wait'] }).met).toBe(false);
    });

    it('never runs a Text match that can never match', () => {
      expect(matchUserMessage('!---', { readable: true, messages: ['signed off', 'go ahead'] }).met).toBe(false);
    });

    it('counts only messages with words', () => {
      expect(matchUserMessage(SIGN_OFF, { readable: true, messages: ['signed off', '...', 'a question'] }))
        .toEqual({ met: true, reason: 'Your message 1 of 2 in this turn matched.' });
    });
  });

  // A read carried across a restart (`carried-owner-turn.ts`) decides the same
  // way, and its reasons say the message came from the turn the restart cut off.
  describe('a read that reached back to a turn a restart cut off', () => {
    const carried = (messages: string[]) => ({ readable: true as const, messages, carriedAcrossRestart: true });

    it('names the cut-off turn in every reason', () => {
      expect(matchUserMessage('*signed off*', carried(['signed off'])))
        .toEqual({ met: true, reason: 'Your message in the turn a restart cut off matched.' });
      expect(matchUserMessage('*signed off*', carried(['looks good'])))
        .toEqual({ met: false, reason: 'Your message in the turn a restart cut off matched no pattern.' });
      expect(matchUserMessage('*signed off*\n!*not signed off*', carried(['not signed off'])))
        .toEqual({ met: false, reason: 'Your message in the turn a restart cut off matched a ! pattern.' });
      expect(matchUserMessage('*signed off*', carried([])))
        .toEqual({ met: false, reason: 'No message from you in this turn or the one a restart cut off.' });
      expect(matchUserMessage('*signed off*', carried(['signed off', 'a question'])))
        .toEqual({ met: true, reason: 'Your message 1 of 2 since the turn a restart cut off matched.' });
      expect(matchUserMessage('*signed off*\n!*not signed off*', carried(['signed off', 'not signed off'])))
        .toEqual({ met: false, reason: 'Your message 2 of 2 since the turn a restart cut off matched a ! pattern.' });
      expect(matchUserMessage('*signed off*', carried(['one', 'two'])))
        .toEqual({ met: false, reason: 'None of your 2 messages since the turn a restart cut off matched a pattern.' });
      expect(matchUserMessage('*signed off*', { ...carried(['signed off']), interruptedAfter: 1 }))
        .toEqual({ met: false, reason: 'Your message in the turn a restart cut off matched, but you stopped the turn after it.' });
      expect(matchUserMessage('*signed off*', { ...carried(['signed off', 'wait']), interruptedAfter: 1 }))
        .toEqual({ met: false, reason: 'Your message 1 of 2 since the turn a restart cut off matched, but you stopped the turn after it.' });
    });
  });

  // #1352: Esc after the message that matched takes the match back. Nothing else of the rule moves.
  describe('a stop (Esc) after the message that matched', () => {
    const read = (messages: string[], interruptedAfter?: number) => ({ readable: true as const, messages, interruptedAfter });

    it('does not run the row, and says the owner stopped the turn', () => {
      expect(matchUserMessage('*signed off*', read(['signed off'], 1)))
        .toEqual({ met: false, reason: 'Your message matched, but you stopped the turn after it.' });
      expect(matchUserMessage('*signed off*', read(['signed off', 'wait one more thing'], 1)))
        .toEqual({ met: false, reason: 'Your message 1 of 2 in this turn matched, but you stopped the turn after it.' });
    });

    it('runs the row on a match sent after the stop', () => {
      expect(matchUserMessage('*signed off*', read(['wait', 'signed off'], 1)))
        .toEqual({ met: true, reason: 'Your message 2 of 2 in this turn matched.' });
    });

    it('leaves a ! match and a turn with no stop as they were', () => {
      expect(matchUserMessage('*signed off*\n!*not signed off*', read(['not signed off'], 1)))
        .toEqual({ met: false, reason: 'Your message matched a ! pattern.' });
      expect(matchUserMessage('*signed off*', read(['signed off'])))
        .toEqual({ met: true, reason: 'Your message matched.' });
    });

    it('counts the stop among messages with words only', () => {
      expect(matchUserMessage('*signed off*', read(['   ', 'signed off', 'wait'], 2)))
        .toEqual({ met: false, reason: 'Your message 1 of 2 in this turn matched, but you stopped the turn after it.' });
    });
  });
});

describe('textMatchVerdict', () => {
  it('reads each verdict, a ! pattern winning within one text', () => {
    expect(textMatchVerdict(SIGN_OFF, 'Design is signed off')).toBe('matched');
    expect(textMatchVerdict(SIGN_OFF, 'not signed off')).toBe('ruled-out');
    expect(textMatchVerdict(SIGN_OFF, 'looks good')).toBe('silent');
    expect(textMatchVerdict('!*wait*', 'go ahead')).toBe('matched');
    expect(textMatchVerdict('!---', 'go ahead')).toBe('silent');
  });
});
