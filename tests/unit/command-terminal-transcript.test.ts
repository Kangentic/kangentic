/**
 * `resolveCommandTerminalTranscript`: a phone's read of a Command Terminal's
 * conversation, which has no `sessions` row to anchor on. Main names the live
 * session's conversation on every read; this reads that file and gives it a
 * revision a phone can follow.
 *
 * Real files under a temp folder and the real file cache. Only the agent is a
 * stand-in, so a test can count its parses and make one fail.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptEntry } from '../../src/shared/types';
import type { MessageTrailSessionFacts } from '../../src/main/agent/message-trail-tracker';
import type { PhoneTranscript } from '../../src/main/agent/command-terminal-transcript';

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { getBySessionType: vi.fn() },
}));

import { agentRegistry } from '../../src/main/agent/agent-registry';
import { placeFromStored } from '../../src/main/agent/shared/cli-target';
import { resetForTests as resetTranscriptCache } from '../../src/main/agent/transcript-cache';
import { resetForTests, resolveCommandTerminalTranscript as resolveOrNull } from '../../src/main/agent/command-terminal-transcript';

const getBySessionType = vi.mocked(agentRegistry.getBySessionType);

let folder: string;
let parseTranscript: ReturnType<typeof vi.fn>;

function fileOf(agentSessionId: string): string {
  return path.join(folder, `${agentSessionId}.jsonl`);
}

function append(agentSessionId: string, ...entries: TranscriptEntry[]): void {
  fs.appendFileSync(fileOf(agentSessionId), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

function user(uuid: string): TranscriptEntry {
  return { kind: 'user', uuid, ts: 1000, text: `text for ${uuid}` };
}

function assistant(uuid: string, text = `reply ${uuid}`): TranscriptEntry {
  return { kind: 'assistant', uuid, ts: 2000, blocks: [{ type: 'text', text }] };
}

function factsOf(agentSessionId: string | null): MessageTrailSessionFacts {
  return { sessionType: 'stub_agent', agentSessionId, cwd: folder, cliTarget: null, transcriptPath: null };
}

/** A read of an agent that has a parser, which is never null. */
async function resolveCommandTerminalTranscript(sessionId: string, facts: MessageTrailSessionFacts): Promise<PhoneTranscript> {
  const resolved = await resolveOrNull(sessionId, facts);
  if (!resolved) throw new Error('the reader answered null for an agent with a parser');
  return resolved;
}

function uuidsOf(resolved: { entries: TranscriptEntry[] }): string[] {
  return resolved.entries.map((entry) => entry.uuid);
}

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-command-terminal-transcript-'));
  resetForTests();
  resetTranscriptCache();
  parseTranscript = vi.fn(async (agentSessionId: string) => {
    const sourcePath = fileOf(agentSessionId);
    if (!fs.existsSync(sourcePath)) return { entries: [], sourcePath };
    const lines = fs.readFileSync(sourcePath, 'utf-8').split('\n').filter(Boolean);
    return { entries: lines.map((line) => JSON.parse(line) as TranscriptEntry), sourcePath };
  });
  getBySessionType.mockReturnValue({ displayName: 'Stub Agent', parseTranscript } as never);
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('resolveCommandTerminalTranscript', () => {
  it('reads the conversation the live session names, stamped with its agent', async () => {
    append('conversation-a', user('u1'), assistant('a1'));

    const resolved = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(uuidsOf(resolved)).toEqual(['u1', 'a1']);
    expect(resolved.entries[1]).toMatchObject({ kind: 'assistant', agentName: 'Stub Agent' });
    expect(resolved).toMatchObject({ source: 'live', degraded: false });
  });

  it('is empty, never null, until the id is captured and its file exists', async () => {
    const beforeId = await resolveCommandTerminalTranscript('pty-1', factsOf(null));
    const beforeFile = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(beforeId.entries).toEqual([]);
    expect(beforeFile.entries).toEqual([]);
    // A steady revision while nothing changes, so a phone is sent nothing.
    expect((await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'))).revision).toBe(beforeFile.revision);

    append('conversation-a', user('u1'));
    const first = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
    expect(uuidsOf(first)).toEqual(['u1']);
    expect(first.revision).toBeGreaterThan(beforeFile.revision);
  });

  it('answers null for an agent with no transcript parser, and for an agent it does not know', async () => {
    append('conversation-a', user('u1'));

    getBySessionType.mockReturnValue({ displayName: 'Stub Agent' } as never);
    expect(await resolveOrNull('pty-1', factsOf('conversation-a'))).toBeNull();

    getBySessionType.mockReturnValue(undefined as never);
    expect(await resolveOrNull('pty-1', factsOf('conversation-a'))).toBeNull();
  });

  it('answers an unchanged file with no parse, after the shared file cache dropped it too', async () => {
    append('conversation-a', user('u1'));
    const first = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
    resetTranscriptCache();

    const second = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(parseTranscript).toHaveBeenCalledTimes(1);
    expect(second.revision).toBe(first.revision);
    expect(second.entries).toBe(first.entries);
  });

  it('keeps its revision when the file moved but the conversation reads the same', async () => {
    append('conversation-a', user('u1'));
    const first = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
    fs.appendFileSync(fileOf('conversation-a'), '\n');

    const second = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(parseTranscript).toHaveBeenCalledTimes(2);
    expect(second.revision).toBe(first.revision);
  });

  // `/clear` moves the terminal to a new id, whose file appears with its first
  // message. The old conversation must not be served meanwhile, though its file
  // is still there and unchanged.
  it('follows a move to another conversation, before and after its file appears', async () => {
    append('conversation-a', user('u1'), assistant('a1'));
    const old = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    const cleared = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-b'));
    expect(cleared.entries).toEqual([]);
    expect(cleared.revision).toBeGreaterThan(old.revision);
    expect((await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-b'))).revision).toBe(cleared.revision);

    append('conversation-b', user('u2'));
    const moved = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-b'));
    expect(uuidsOf(moved)).toEqual(['u2']);
    expect(moved.revision).toBeGreaterThan(cleared.revision);
  });

  // A phone drops an event whose revision is below the one it holds, so a
  // restarted worker that counted from 1 again would never reach it.
  it('gives a restarted worker a revision above every one before it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    append('conversation-a', user('u1'));
    let last = 0;
    for (let turn = 0; turn < 5; turn += 1) {
      append('conversation-a', assistant(`a${turn}`));
      const { revision } = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
      expect(revision).toBeGreaterThan(last);
      last = revision;
    }

    resetForTests();
    resetTranscriptCache();
    vi.setSystemTime(1_800_000_001_000);

    // A `/clear` just after the restart too, whose new file is not there yet.
    const cleared = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-b'));
    expect(cleared.entries).toEqual([]);
    expect(cleared.revision).toBeGreaterThan(last);
    expect((await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'))).revision).toBeGreaterThan(last);
  });

  it('keeps the last conversation when a re-read of it fails or comes back empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    append('conversation-a', user('u1'));
    const first = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    append('conversation-a', user('u2'));
    parseTranscript.mockRejectedValueOnce(new Error('EBUSY'));
    expect(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'))).toEqual(first);
    parseTranscript.mockResolvedValueOnce({ entries: [], sourcePath: null });
    expect(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'))).toEqual(first);

    expect(uuidsOf(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')))).toEqual(['u1', 'u2']);
    warn.mockRestore();
  });

  // An error here would fail the phone's seed, and the next diff would then
  // send a reset where deltas from index 0 will do.
  it('is empty, not an error, when the first read of a conversation fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    append('conversation-a', user('u1'));
    parseTranscript.mockRejectedValueOnce(new Error('EBUSY'));

    const failed = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
    const retried = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(failed.entries).toEqual([]);
    expect(uuidsOf(retried)).toEqual(['u1']);
    expect(retried.revision).toBeGreaterThan(failed.revision);
    warn.mockRestore();
  });

  it('sends one entry for a turn the file holds twice', async () => {
    append('conversation-a', user('u1'), assistant('a1'), user('u1'));

    expect(uuidsOf(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')))).toEqual(['u1', 'a1']);
  });

  // Opening Chat asks for the seed and the window together. Two parses of one
  // big file would run side by side, and Claude's incremental parse appends to
  // one shared array.
  it('parses once for two reads of one terminal that arrive together', async () => {
    append('conversation-a', user('u1'));

    const [left, right] = await Promise.all([
      resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')),
      resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')),
    ]);

    expect(parseTranscript).toHaveBeenCalledTimes(1);
    expect(right).toEqual(left);
  });

  it('keeps two terminals apart', async () => {
    append('conversation-a', user('u1'));
    append('conversation-b', user('u2'));

    const left = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));
    const right = await resolveCommandTerminalTranscript('pty-2', factsOf('conversation-b'));

    expect(uuidsOf(left)).toEqual(['u1']);
    expect(uuidsOf(right)).toEqual(['u2']);
    expect(uuidsOf(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')))).toEqual(['u1']);
  });

  it('hands the agent the folder, place and reported path main named', async () => {
    await resolveCommandTerminalTranscript('pty-1', { ...factsOf('conversation-a'), transcriptPath: '/reported/path.jsonl' });

    expect(parseTranscript).toHaveBeenCalledWith('conversation-a', folder, null, '/reported/path.jsonl');
  });

  it('hands the agent a place that is not this computer, built from the stored target', async () => {
    const cliTarget = {
      kind: 'wsl' as const,
      distro: 'Ubuntu',
      homeLinux: '/home/dev',
      homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev',
      uncRoot: '\\\\wsl.localhost\\Ubuntu',
    };

    await resolveCommandTerminalTranscript('pty-1', { ...factsOf('conversation-a'), cliTarget });

    const place = placeFromStored(cliTarget);
    expect(place).toMatchObject({ kind: 'wsl', distro: 'Ubuntu' });
    expect(parseTranscript).toHaveBeenCalledWith('conversation-a', folder, place, null);
  });

  // Each read of a terminal waits for the one before it, a failed one included.
  it('answers the read after one that rejected', async () => {
    append('conversation-a', user('u1'));
    getBySessionType.mockImplementationOnce(() => {
      throw new Error('registry unavailable');
    });

    await expect(resolveOrNull('pty-1', factsOf('conversation-a'))).rejects.toThrow('registry unavailable');

    expect(uuidsOf(await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a')))).toEqual(['u1']);
  });

  // The terminal's own memo compares the same signature as the file cache, so a
  // SQLite source that grew only in its write-ahead log is read again.
  it('reads again when a SQLite source grew only in its write-ahead log', async () => {
    const sourcePath = path.join(folder, 'sessions.db');
    const writeAheadLog = `${sourcePath}-wal`;
    const lineFor = (entry: TranscriptEntry): string => `${JSON.stringify(entry)}\n`;
    fs.writeFileSync(sourcePath, lineFor(user('u1')));
    parseTranscript.mockImplementation(async () => {
      const text = [sourcePath, writeAheadLog]
        .filter((file) => fs.existsSync(file))
        .map((file) => fs.readFileSync(file, 'utf-8'))
        .join('');
      return { entries: text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as TranscriptEntry), sourcePath };
    });
    const first = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    fs.writeFileSync(writeAheadLog, lineFor(user('u2')));
    resetTranscriptCache();
    const second = await resolveCommandTerminalTranscript('pty-1', factsOf('conversation-a'));

    expect(uuidsOf(second)).toEqual(['u1', 'u2']);
    expect(second.revision).toBeGreaterThan(first.revision);
  });
});
