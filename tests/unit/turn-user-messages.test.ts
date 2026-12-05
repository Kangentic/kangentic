/**
 * The user's messages in one turn, read back from the agent's transcript for a Text match on the
 * user's message (#1078): `turnUserMessages`, Claude's queued-input parse, and the read's
 * fail-closed rules in `readTurnUserMessages`.
 *
 * What a user loses if these go: a card that moves on an earlier turn's "signed off", or on a
 * sign-off a later "not signed off" typed mid-turn should have overruled. Every case where the turn
 * cannot be read exactly must answer null (unreadable), never a guess.
 */
import { describe, expect, it } from 'vitest';
import { turnUserMessages } from '../../src/main/agent/shared/agent-reply';
import { queuedHumanMessageOf } from '../../src/main/agent/adapters/claude/queued-user-messages';
import { readTurnUserMessages, TURN_USER_MESSAGES_MAX_WINDOWS } from '../../src/main/agent/message-trail-read';
import { canReadTurnUserMessages } from '../../src/main/agent/shared/transcript-reader-capability';
import type { ParsedTranscriptWindow } from '../../src/main/agent/agent-adapter';
import type { TranscriptEntry } from '../../src/shared/types';

function user(text: string, ts: number): TranscriptEntry {
  return { kind: 'user', uuid: `user-${ts}`, ts, text } as TranscriptEntry;
}

function assistant(text: string, ts: number): TranscriptEntry {
  return { kind: 'assistant', uuid: `assistant-${ts}`, ts, blocks: [{ type: 'text', text }] } as unknown as TranscriptEntry;
}

describe('turnUserMessages', () => {
  it('lists the turn\'s user messages oldest first, merging queued ones by time', () => {
    const entries = [user('Make the header bold', 100), assistant('Done.', 200)];
    const queued = [{ text: 'signed off', ts: 150 }];
    expect(turnUserMessages(entries, queued)).toEqual({ messages: ['Make the header bold', 'signed off'] });
  });

  it('leaves out a background job\'s notification and the agent\'s own text', () => {
    const entries = [user('<task-notification>build done</task-notification>', 100), assistant('signed off', 200)];
    expect(turnUserMessages(entries, [{ text: '<task-notification>x</task-notification>', ts: 300 }])).toEqual({ messages: [] });
  });

  describe('the owner\'s stop (Esc), #1352', () => {
    function stop(ts: number): TranscriptEntry {
      return { kind: 'user', uuid: `stop-${ts}`, ts, text: '[Request interrupted by user]', interrupt: true };
    }

    it('is not a message, and is placed after the messages before it', () => {
      const entries = [user('signed off', 100), assistant('Moving on.', 150), stop(200), user('wait one more thing', 300)];
      expect(turnUserMessages(entries)).toEqual({ messages: ['signed off', 'wait one more thing'], interruptedAfter: 1 });
    });

    it('places the last stop among queued messages by time', () => {
      const entries = [user('first', 100), stop(200), user('second', 300), stop(400)];
      expect(turnUserMessages(entries, [{ text: 'queued', ts: 350 }])).toEqual({ messages: ['first', 'second', 'queued'], interruptedAfter: 3 });
    });

    it('reads a message stamped in the stop\'s own millisecond as before it', () => {
      const entries = [user('signed off', 200), stop(200), user('later', 300)];
      expect(turnUserMessages(entries)).toEqual({ messages: ['signed off', 'later'], interruptedAfter: 1 });
    });

    it('reads a queued message stamped in the stop\'s own millisecond as before it', () => {
      const entries = [user('first', 100), stop(200), user('later', 300)];
      expect(turnUserMessages(entries, [{ text: 'queued', ts: 200 }])).toEqual({ messages: ['first', 'queued', 'later'], interruptedAfter: 2 });
    });

    it('lets the last of several stops decide, whatever order they were read in', () => {
      const entries = [user('first', 100), stop(200), user('second', 300), stop(400), user('third', 500)];
      expect(turnUserMessages(entries)).toEqual({ messages: ['first', 'second', 'third'], interruptedAfter: 2 });
      const reversed = [user('first', 100), stop(400), user('second', 300), stop(200), user('third', 500)];
      expect(turnUserMessages(reversed)).toEqual({ messages: ['first', 'second', 'third'], interruptedAfter: 2 });
    });

    it('never takes the opening\'s skip', () => {
      const entries = [stop(50), user('Say "signed off" when done', 100), user('signed off', 200)];
      expect(turnUserMessages(entries, [], { skipsOpening: true })).toEqual({ messages: ['signed off'], interruptedAfter: 0 });
    });
  });

  describe('skipsOpening (a read from the start of a conversation Kangentic opened)', () => {
    it('leaves out the first prompt only, and keeps every later one and every queued one', () => {
      const entries = [user('Say "signed off" when done', 100), assistant('Working.', 200), user('signed off', 300)];
      const queued = [{ text: 'looks good', ts: 250 }];
      expect(turnUserMessages(entries, queued, { skipsOpening: true })).toEqual({ messages: ['looks good', 'signed off'] });
    });

    it('skips a background job\'s notification before the opening, never the opening\'s turn after it', () => {
      const entries = [user('<task-notification>x</task-notification>', 50), user('Say "signed off"', 100)];
      expect(turnUserMessages(entries, [], { skipsOpening: true })).toEqual({ messages: [] });
    });

    it('takes the skip on an opening read as a slash-command entry, so the owner\'s next message counts', () => {
      const command = { kind: 'system', subtype: 'command', uuid: 'command-1', ts: 100, text: '/code-review' } as TranscriptEntry;
      expect(turnUserMessages([command, user('signed off', 200)], [], { skipsOpening: true })).toEqual({ messages: ['signed off'] });
    });

    it('passes a session boundary by, so the opening after it still takes the skip', () => {
      const boundary = { kind: 'system', subtype: 'session_boundary', uuid: 'boundary-1', ts: 50, text: 'Session resumed' } as TranscriptEntry;
      const entries = [boundary, user('Say "signed off" when done', 100), user('signed off', 200)];
      expect(turnUserMessages(entries, [], { skipsOpening: true })).toEqual({ messages: ['signed off'] });
    });

    it('never skips a queued message, even with no prompt in the entries', () => {
      expect(turnUserMessages([], [{ text: 'signed off', ts: 100 }], { skipsOpening: true })).toEqual({ messages: ['signed off'] });
    });
  });
});

describe('Claude\'s queued input (queuedHumanMessageOf)', () => {
  // The shape a real transcript carries (sanitized), measured on Claude Code 2.1.30x.
  const queuedLine = {
    type: 'attachment',
    timestamp: '2026-11-12T20:00:00.000Z',
    attachment: {
      type: 'queued_command',
      prompt: 'signed off',
      commandMode: 'prompt',
      origin: { kind: 'human' },
      timestamp: '2026-11-12T20:00:00.000Z',
      humanTurn: true,
    },
  };

  it('reads a person\'s message typed mid-turn', () => {
    expect(queuedHumanMessageOf(queuedLine)).toEqual({ text: 'signed off', ts: Date.parse('2026-11-12T20:00:00.000Z') });
  });

  it('never reads a background job\'s notice, another origin, or another shape', () => {
    expect(queuedHumanMessageOf({ ...queuedLine, attachment: { ...queuedLine.attachment, commandMode: 'task-notification' } })).toBeNull();
    expect(queuedHumanMessageOf({ ...queuedLine, attachment: { ...queuedLine.attachment, origin: { kind: 'agent' } } })).toBeNull();
    expect(queuedHumanMessageOf({ ...queuedLine, attachment: { ...queuedLine.attachment, prompt: '<task-notification>x' } })).toBeNull();
    expect(queuedHumanMessageOf({ type: 'user', message: { content: 'signed off' } })).toBeNull();
  });
});

describe('readTurnUserMessages fails closed', () => {
  const FILE_SIZE = 1000;
  const ANCHOR = { agentSessionId: 'agent-1', byteOffset: 400 };
  const FACTS = { sessionType: 'claude_agent', agentSessionId: 'agent-1', cwd: '/mock/worktree', cliTarget: null, transcriptPath: null };

  function windowOf(entries: TranscriptEntry[], startByte: number, reachesEnd: boolean): ParsedTranscriptWindow {
    return {
      entries,
      sourcePath: '/mock/transcript.jsonl',
      firstByteOffset: startByte,
      endByte: reachesEnd ? FILE_SIZE : startByte + 1,
      nextByteOffset: reachesEnd ? FILE_SIZE : startByte + 1,
      totalBytes: FILE_SIZE,
    };
  }

  function adapterOf(options: {
    reachesEnd?: boolean;
    queued?: Array<{ text: string; ts: number }> | null;
    windowed?: boolean;
    startBytes?: number[];
  } = {}) {
    const startBytes = options.startBytes ?? [];
    return {
      locateSessionHistoryFile: async () => '/mock/transcript.jsonl',
      parseTranscriptWindow: options.windowed === false ? undefined : async (_id: string, _cwd: string, startByte: number) => {
        startBytes.push(startByte);
        return windowOf([user('signed off', 100)], startByte, options.reachesEnd ?? true);
      },
      readQueuedUserMessages: async () => (options.queued === undefined ? [] : options.queued),
      parseTranscript: undefined,
    };
  }
  const fileSize = async () => FILE_SIZE;

  it('reads the turn from its own anchor when every condition holds (the control)', async () => {
    const startBytes: number[] = [];
    expect(await readTurnUserMessages(adapterOf({ startBytes }), FACTS, ANCHOR, fileSize)).toEqual({ messages: ['signed off'] });
    expect(startBytes[0]).toBe(ANCHOR.byteOffset);
  });

  it('is unreadable with no anchor (Run again, or a first turn whose conversation id was not minted)', async () => {
    expect(await readTurnUserMessages(adapterOf(), FACTS, null, fileSize)).toBeNull();
  });

  it('is unreadable when the anchor is another agent session\'s', async () => {
    expect(await readTurnUserMessages(adapterOf(), FACTS, { ...ANCHOR, agentSessionId: 'agent-2' }, fileSize)).toBeNull();
  });

  it('is unreadable when the anchor lies past the file\'s end (the file was replaced)', async () => {
    expect(await readTurnUserMessages(adapterOf(), FACTS, { ...ANCHOR, byteOffset: FILE_SIZE + 1 }, fileSize)).toBeNull();
  });

  it('is unreadable when the windows never reach the end of the turn within the window bound', async () => {
    // Each window advances one byte and ends short of the file's end, so the loop
    // spends every window it is allowed and still has not seen the end.
    const startBytes: number[] = [];
    expect(await readTurnUserMessages(adapterOf({ reachesEnd: false, startBytes }), FACTS, ANCHOR, fileSize)).toBeNull();
    expect(startBytes).toHaveLength(TURN_USER_MESSAGES_MAX_WINDOWS);
    expect(startBytes[1]).toBe(ANCHOR.byteOffset + 1);
  });

  it('is unreadable when the file shrank under the anchor (the read was re-anchored)', async () => {
    const shrunkWindow = (startByte: number): ParsedTranscriptWindow => ({
      entries: [user('signed off', 100)],
      sourcePath: '/mock/transcript.jsonl',
      firstByteOffset: startByte,
      endByte: 100,
      nextByteOffset: 100,
      totalBytes: 100,
    });
    const shrunkAdapter = { ...adapterOf(), parseTranscriptWindow: async (_id: string, _cwd: string, startByte: number) => shrunkWindow(startByte) };
    expect(await readTurnUserMessages(shrunkAdapter, FACTS, ANCHOR, fileSize)).toBeNull();
  });

  it('is unreadable when the history file cannot be located', async () => {
    const noFileAdapter = { ...adapterOf(), locateSessionHistoryFile: async () => null };
    expect(await readTurnUserMessages(noFileAdapter, FACTS, ANCHOR, fileSize)).toBeNull();
  });

  it('is unreadable when the queued-input read failed', async () => {
    expect(await readTurnUserMessages(adapterOf({ queued: null }), FACTS, ANCHOR, fileSize)).toBeNull();
  });

  it('is unreadable for an agent with no windowed reader or no queued-input reader', async () => {
    expect(await readTurnUserMessages(adapterOf({ windowed: false }), FACTS, ANCHOR, fileSize)).toBeNull();
    const noQueuedReader = { ...adapterOf(), readQueuedUserMessages: undefined };
    expect(canReadTurnUserMessages(noQueuedReader)).toBe(false);
    expect(await readTurnUserMessages(noQueuedReader, FACTS, ANCHOR, fileSize)).toBeNull();
  });
});
