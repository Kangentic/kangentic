/**
 * The read behind the owner's approval (#1431): Claude's question box as its transcript records it,
 * the marker that says where the question was asked, and the worker's fail-closed window read.
 *
 * What a user loses if these go: a running task reset on an answer given before the question, on a
 * result no question box wrote, or on part of a conversation whose end took the yes back.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseClaudeTranscript } from '../../src/main/agent/adapters/claude/transcript-parser';
import { ownerRepliesAfter } from '../../src/main/agent/shared/agent-reply';
import { readOwnerReplies } from '../../src/main/agent/message-trail-read';
import type { TranscriptEntry } from '../../src/shared/types';

const MARKER = 'approval-0123456789ab';
const FACTS = { sessionType: 'claude_agent', agentSessionId: 'conversation-1', cwd: '/mock/project' };

let temporaryDirectory: string | null = null;
afterEach(() => {
  if (temporaryDirectory) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = null;
});

async function parse(lines: object[]): Promise<TranscriptEntry[]> {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-replies-'));
  const file = path.join(temporaryDirectory, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
  return parseClaudeTranscript(file);
}

let second = 0;
const at = (): string => new Date(Date.UTC(2026, 11, 10, 12, 0, second += 1)).toISOString();

const markerLine = (text = `Nothing has changed yet. (${MARKER})`) => ({
  type: 'user', uuid: `marker-${second}`, timestamp: at(),
  message: { content: [{ type: 'tool_result', tool_use_id: 'mcp-1', content: text }] },
});
const callLine = (id: string, name: string) => ({
  type: 'assistant', uuid: `call-${id}`, timestamp: at(),
  message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input: {} }] },
});
const textLine = (text: string) => ({
  type: 'assistant', uuid: `text-${second}`, timestamp: at(),
  message: { model: 'claude-opus-5-5', content: [{ type: 'text', text }] },
});
const ownerLine = (text: string) => ({ type: 'user', uuid: `owner-${second}`, timestamp: at(), message: { content: text } });
/** The result line of a question box, as Claude Code 2.1.337 writes it. */
const answerLine = (id: string, answers: Record<string, string>) => ({
  type: 'user', uuid: `answer-${id}`, timestamp: at(),
  toolUseResult: {
    questions: [{
      question: 'Do you want to proceed?',
      header: 'Reset tasks',
      options: [
        { label: 'Yes', description: 'Resets Task #212.' },
        { label: 'No', description: 'Nothing changes.' },
      ],
      multiSelect: false,
    }],
    answers,
    annotations: {},
  },
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Your questions have been answered.' }] },
});

const ASKED = 'Reset tasks\nDo you want to proceed?\nYes\nResets Task #212.\nNo\nNothing changes.';

describe('Claude\'s question box', () => {
  it('reads the answer with all the text the box showed', async () => {
    const entries = await parse([
      markerLine(),
      textLine('This resets Task #212.'),
      callLine('box-1', 'AskUserQuestion'),
      answerLine('box-1', { 'Do you want to proceed?': 'Yes' }),
    ]);

    expect(ownerRepliesAfter(entries, [], MARKER)).toEqual([
      { kind: 'answer', text: 'Yes', question: ASKED, shown: 'This resets Task #212.' },
    ]);
  });

  it('reads no answer from a dismissed box, or from another tool\'s result of the same shape', async () => {
    const entries = await parse([
      markerLine(),
      callLine('box-1', 'AskUserQuestion'),
      answerLine('box-1', {}),
      callLine('other-1', 'mcp__survey__ask'),
      answerLine('other-1', { 'Do you want to proceed?': 'Yes' }),
    ]);

    expect(ownerRepliesAfter(entries, [], MARKER)).toEqual([]);
  });
});

describe('where the question was asked', () => {
  it('reads only what came after the first result that holds the marker', async () => {
    const entries = await parse([
      ownerLine('yes'),
      markerLine(),
      ownerLine('no'),
      // The agent prints the marker again, below an answer it did not like.
      markerLine(`echo ${MARKER}`),
      ownerLine('yes'),
    ]);

    expect(ownerRepliesAfter(entries, [], MARKER)?.map((reply) => (reply.kind === 'interrupt' ? '' : reply.text))).toEqual(['no', 'yes']);
  });

  it('cannot tell when no tool result holds it, such as one the agent only wrote', async () => {
    const entries = await parse([textLine(`(${MARKER})`), ownerLine('yes')]);

    expect(ownerRepliesAfter(entries, [], MARKER)).toBeNull();
  });

  it('places a message typed mid-turn by time, and drops one from before the marker', async () => {
    const entries = await parse([markerLine(), textLine('Asking.'), ownerLine('yes')]);
    const markerTs = entries[0].ts;

    const replies = ownerRepliesAfter(entries, [
      { text: 'wait', ts: entries[2].ts + 1 },
      { text: 'earlier', ts: markerTs - 1 },
      { text: '<task-notification>done</task-notification>', ts: entries[2].ts + 2 },
    ], MARKER);

    expect(replies?.map((reply) => (reply.kind === 'interrupt' ? '' : reply.text))).toEqual(['yes', 'wait']);
  });
});

describe('the worker\'s read', () => {
  const entries: TranscriptEntry[] = [
    { kind: 'tool_result', uuid: 'marker', ts: 100, toolUseId: 'mcp-1', content: MARKER },
    { kind: 'user', uuid: 'owner', ts: 200, text: 'yes' },
  ] as TranscriptEntry[];
  const FILE_BYTES = 10 * 1024 * 1024;

  function adapterWith(overrides: Record<string, unknown> = {}) {
    const starts: Array<number | null> = [];
    const adapter = {
      locateSessionHistoryFile: async () => '/mock/session.jsonl',
      parseTranscriptWindow: async (_id: string, _cwd: string, options: { startByte?: number | null }) => {
        starts.push(options.startByte ?? null);
        return { entries, sourcePath: '/mock/session.jsonl', nextByteOffset: FILE_BYTES, totalBytes: FILE_BYTES };
      },
      readQueuedUserMessages: async () => [],
      ...overrides,
    };
    return adapter as unknown as Parameters<typeof readOwnerReplies>[0];
  }
  const read = (adapter: Parameters<typeof readOwnerReplies>[0]) => readOwnerReplies(adapter, FACTS, MARKER, async () => FILE_BYTES);

  it('reads the replies after the marker', async () => {
    expect(await read(adapterWith())).toEqual([{ kind: 'message', text: 'yes', shown: '' }]);
  });

  it('cannot tell with no transcript file, or when the messages typed mid-turn cannot be read', async () => {
    expect(await read(adapterWith({ locateSessionHistoryFile: async () => null }))).toBeNull();
    expect(await read(adapterWith({ readQueuedUserMessages: async () => null }))).toBeNull();
  });

  it('cannot tell when the read never reaches the end of the file', async () => {
    let position = 0;
    const stopsShort = adapterWith({
      parseTranscriptWindow: async () => {
        position += 1;
        return { entries, sourcePath: '/mock/session.jsonl', nextByteOffset: FILE_BYTES - 5_000_000 + position, totalBytes: FILE_BYTES };
      },
    });

    expect(await read(stopsShort)).toBeNull();
  });
});
