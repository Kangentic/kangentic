/**
 * Where the worker's read for the owner's answer starts, and when it gives up (#1431). The cases in
 * owner-replies-read.test.ts cover the read that works, a missing file and a read that stops short.
 *
 * What a user loses if these go: a transcript that was replaced or rotated under the read is read
 * from its new tail, where the question's marker may be missing or an older one answers, and a
 * running task is reset on a yes that belongs to another conversation. Or the messages typed while
 * the agent worked are read from a different place than the entries, and a "wait" that took the yes
 * back is missed.
 *
 * Real readOwnerReplies and real readWindows over a stub adapter and a fake file size.
 *
 * Tier: Unit.
 */
import { describe, expect, it } from 'vitest';
import { readOwnerReplies } from '../../src/main/agent/message-trail-read';
import type { TranscriptEntry } from '../../src/shared/types';

const MARKER = 'approval-0123456789ab';
const FACTS = { sessionType: 'claude_agent', agentSessionId: 'conversation-1', cwd: '/mock/project' };
const FOUR_MIB = 4 * 1024 * 1024;

const entries = [
  { kind: 'tool_result', uuid: 'marker', ts: 100, toolUseId: 'mcp-1', content: MARKER },
  { kind: 'user', uuid: 'owner', ts: 200, text: 'yes' },
] as TranscriptEntry[];

interface Calls {
  windowStarts: number[];
  queuedStarts: number[];
}

function adapterWith(totalBytesOfWindow: (windowNumber: number) => number): { adapter: Parameters<typeof readOwnerReplies>[0]; calls: Calls } {
  const calls: Calls = { windowStarts: [], queuedStarts: [] };
  const adapter = {
    locateSessionHistoryFile: async () => '/mock/session.jsonl',
    parseTranscriptWindow: async (_id: string, _cwd: string, startByte: number) => {
      calls.windowStarts.push(startByte);
      const totalBytes = totalBytesOfWindow(calls.windowStarts.length);
      return { entries, sourcePath: '/mock/session.jsonl', nextByteOffset: totalBytes, totalBytes };
    },
    readQueuedUserMessages: async (_id: string, _cwd: string, startByte: number) => {
      calls.queuedStarts.push(startByte);
      return [];
    },
  };
  return { adapter: adapter as unknown as Parameters<typeof readOwnerReplies>[0], calls };
}

describe('the worker\'s read for the owner\'s answer', () => {
  it('starts 4 MiB before the end of a large file, for the entries and for the queued messages alike', async () => {
    const fileBytes = 10 * 1024 * 1024;
    const { adapter, calls } = adapterWith(() => fileBytes);

    const replies = await readOwnerReplies(adapter, FACTS, MARKER, async () => fileBytes);

    expect(replies).toEqual([{ kind: 'message', text: 'yes', shown: '' }]);
    expect(calls.windowStarts[0]).toBe(fileBytes - FOUR_MIB);
    expect(calls.queuedStarts).toEqual([fileBytes - FOUR_MIB]);
  });

  it('starts at the beginning of a file smaller than that', async () => {
    const fileBytes = 1024 * 1024;
    const { adapter, calls } = adapterWith(() => fileBytes);

    await readOwnerReplies(adapter, FACTS, MARKER, async () => fileBytes);

    expect(calls.windowStarts[0]).toBe(0);
    expect(calls.queuedStarts).toEqual([0]);
  });

  it('cannot tell when the file shrank under the read, even once the new tail reads to its end', async () => {
    const fileBytes = 10 * 1024 * 1024;
    // The first window finds the file replaced by a much shorter one. Every later window reads it to its end.
    const { adapter, calls } = adapterWith(() => 1024);

    const replies = await readOwnerReplies(adapter, FACTS, MARKER, async () => fileBytes);

    expect(replies).toBeNull();
    // It did re-anchor and read on, so the null is the re-anchor's and not a read that never ended.
    expect(calls.windowStarts.length).toBeGreaterThan(1);
    expect(calls.queuedStarts).toEqual([]);
  });
});
