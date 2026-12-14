/**
 * Claude Code's question box, read from real transcript lines (#1431).
 *
 * What a user loses if these go: a "No" to the reset question, given in a box that also asked
 * something else, is read as a yes by an answer to the other question, and running work is reset
 * after the owner said no. Or a note they added to take their pick back ("Yes", "not #212") is
 * dropped, and the yes stands.
 *
 * The fixture holds two exchanges captured from Claude Code 2.1.337 and sanitized: a box of two
 * questions answered No then Yes, and a box of one answered Yes. They go through the real
 * transcript parser, the real marker read and the real judge. Only the marker line and the agent's
 * text lines are added here.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseClaudeTranscript } from '../../src/main/agent/adapters/claude/transcript-parser';
import { ownerRepliesAfter, type OwnerReply } from '../../src/main/agent/shared/agent-reply';
import { judgeOwnerReplies } from '../../src/main/running-work-approval/judge-reply';
import type { TranscriptEntry } from '../../src/shared/types';

const MARKER = 'approval-0123456789ab';
const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'claude-question-box.jsonl');
const FIRST_QUESTION = 'Reset Task #212? Any progress will be lost.';

type FixtureLine = Record<string, unknown>;

const fixtureLines = (): FixtureLine[] => fs.readFileSync(FIXTURE_PATH, 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => JSON.parse(line) as FixtureLine);

/** Kangentic's reply to the agent's call, which holds the marker, written before the box. */
function markerLine(): FixtureLine {
  return {
    type: 'user',
    uuid: 'marker-line',
    timestamp: '2026-12-10T12:00:00.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', content: `Ask the owner. (${MARKER})`, tool_use_id: 'toolu_marker' }] },
  };
}

/** The agent's own words, as one assistant text line. */
function agentTextLine(text: string, timestamp: string): FixtureLine {
  return {
    type: 'assistant',
    uuid: `text-${timestamp}`,
    timestamp,
    message: { id: `message-${timestamp}`, role: 'assistant', content: [{ type: 'text', text }] },
  };
}

let workDirectory: string;

beforeEach(() => {
  workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-question-box-'));
});

afterEach(() => {
  fs.rmSync(workDirectory, { recursive: true, force: true });
});

async function parse(lines: FixtureLine[]): Promise<TranscriptEntry[]> {
  const filePath = path.join(workDirectory, 'conversation.jsonl');
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return parseClaudeTranscript(filePath);
}

async function repliesAfter(lines: FixtureLine[]): Promise<OwnerReply[]> {
  const replies = ownerRepliesAfter(await parse(lines), [], MARKER);
  expect(replies).not.toBeNull();
  return replies ?? [];
}

describe('what the parser reads from a question box', () => {
  it('reads every question\'s answer and marks both calls as asking the user', async () => {
    const entries = await parse([markerLine(), ...fixtureLines()]);

    const calls = entries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks : []))
      .filter((block) => block.type === 'tool_use');
    expect(calls.map((call) => call.asksUser)).toEqual([true, true]);

    const results = entries.filter((entry) => entry.kind === 'tool_result' && entry.answers);
    const answerTexts = results.map((entry) => (entry.kind === 'tool_result' ? entry.answers?.map((pair) => pair.answer) : []));
    expect(answerTexts).toEqual([['No', 'Yes'], ['Yes']]);
    const firstBox = results[0];
    expect(firstBox.kind === 'tool_result' && firstBox.answers?.[0].question).toContain(FIRST_QUESTION);
  });
});

describe('a box of two questions', () => {
  it('declines a reset when its own question was answered No, whatever the Yes to the other said', async () => {
    const [firstBoxCall, firstBoxResult] = fixtureLines();
    const lines = [
      markerLine(),
      agentTextLine('This resets Task #212. Any progress will be lost.', '2026-12-10T12:00:04.000Z'),
      firstBoxCall,
      firstBoxResult,
    ];

    const replies = await repliesAfter(lines);

    // The text above a box of several questions could be about any of them, so no answer is given it.
    expect(replies.map((reply) => reply.shown)).toEqual(['', '']);
    expect(judgeOwnerReplies(replies, [212], [212])).toBe('declined');
  });
});

describe('a box of one question', () => {
  it('keeps the agent\'s text above the box as what the answer was shown', async () => {
    const [, , singleBoxCall, singleBoxResult] = fixtureLines();
    const lines = [
      markerLine(),
      agentTextLine('This resets Task #212. Any progress will be lost.', '2026-12-10T12:00:14.000Z'),
      singleBoxCall,
      singleBoxResult,
    ];

    const replies = await repliesAfter(lines);

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ kind: 'answer', text: 'Yes', shown: 'This resets Task #212. Any progress will be lost.' });
    expect(judgeOwnerReplies(replies, [212], [212])).toBe('approved');
  });
});

describe('a note added to a pick', () => {
  it('joins the answer, so a Yes with "not #212" is not a yes to resetting #212', async () => {
    const [firstBoxCall, firstBoxResult] = fixtureLines();
    // No captured line carries a note, so one is added to a copy of a captured line.
    const withNote = structuredClone(firstBoxResult) as FixtureLine;
    const toolUseResult = withNote.toolUseResult as { answers: Record<string, string>; annotations: Record<string, unknown> };
    toolUseResult.answers[FIRST_QUESTION] = 'Yes';
    toolUseResult.annotations = { [FIRST_QUESTION]: { notes: 'not #212' } };

    const replies = await repliesAfter([markerLine(), firstBoxCall, withNote]);

    expect(replies[0]).toMatchObject({ kind: 'answer', text: 'Yes\nnot #212' });
    expect(judgeOwnerReplies(replies, [212], [212])).toBe('unclear');
  });

  it('leaves a plain Yes to the same question approved', async () => {
    const [firstBoxCall, firstBoxResult] = fixtureLines();
    const plainYes = structuredClone(firstBoxResult) as FixtureLine;
    (plainYes.toolUseResult as { answers: Record<string, string> }).answers[FIRST_QUESTION] = 'Yes';

    const replies = await repliesAfter([markerLine(), firstBoxCall, plainYes]);

    expect(judgeOwnerReplies(replies, [212], [212])).toBe('approved');
  });
});
