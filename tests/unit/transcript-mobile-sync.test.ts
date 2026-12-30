/**
 * The retrieval worker's `transcript.mobileSync` and `transcript.mobileRelease`:
 * one phone subscription's sync state lives in the worker, keyed by `syncId`,
 * and a sync the worker does not know answers a `diff` with a `reset`.
 *
 * The handlers are driven directly. `resolveTaskTranscript` is the one thing
 * replaced, so a test can hold a read open and release it when it chooses; the
 * sync bookkeeping, `TranscriptSync` and the preview are the shipped ones.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { TranscriptEntry } from '../../src/shared/types';
import type { ResolvedTaskTranscript } from '../../src/main/agent/transcript-service';
import type { WorkerContext } from '../../src/main/retrieval/worker/methods';

const { resolveTaskTranscriptMock } = vi.hoisted(() => ({ resolveTaskTranscriptMock: vi.fn() }));

vi.mock('../../src/main/agent/transcript-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/transcript-service')>();
  return { ...actual, resolveTaskTranscript: resolveTaskTranscriptMock };
});

import { transcriptHandlers } from '../../src/main/retrieval/worker/transcript-methods';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { MessageTrailSessionFacts } from '../../src/main/agent/message-trail-tracker';
import type { TranscriptEventPayload } from '@kangentic/protocol';

type ResolvedRead = ResolvedTaskTranscript | null;

/** `resolveTaskTranscript` is mocked, so the database is never touched. */
const context: WorkerContext = {
  getDb: () => ({}) as unknown as Database.Database,
  closeDb: () => undefined,
  vecLoadError: () => null,
  emit: () => undefined,
};

function userEntry(uuid: string): TranscriptEntry {
  return { kind: 'user', uuid, ts: 1000, text: `text for ${uuid}` };
}

function assistantEntry(uuid: string, text: string): TranscriptEntry {
  return { kind: 'assistant', uuid, ts: 2000, blocks: [{ type: 'text', text }] };
}

/** A live, non-degraded transcript: the only kind `TranscriptSync.diff` patches with a delta. */
function transcriptOf(revision: number, entries: TranscriptEntry[]): ResolvedTaskTranscript {
  return { revision, entries, source: 'live', degraded: false } as ResolvedTaskTranscript;
}

function deferredRead(): { promise: Promise<ResolvedRead>; resolve: (value: ResolvedRead) => void } {
  let resolve: (value: ResolvedRead) => void = () => undefined;
  const promise = new Promise<ResolvedRead>((resolveRead) => { resolve = resolveRead; });
  return { promise, resolve };
}

function mobileSync(syncId: string, mode: 'seed' | 'diff') {
  return transcriptHandlers['transcript.mobileSync']({ syncId, projectId: 'project-1', sessionId: 'session-1', mode, remoteTargets: [] }, context);
}

function mobileRelease(syncId: string) {
  return transcriptHandlers['transcript.mobileRelease']({ syncId }, context);
}

// What the phone was seeded with, and one revision later: the same entries
// (same uuids, same object references) plus one appended. A diff against a seed
// of the first is a `delta`; a diff against nothing is a `reset`, so the two
// cannot be confused with the other ways `diff` itself answers a reset (a
// degraded source, a shrink, a uuid that moved).
const seededEntries = [userEntry('u1'), assistantEntry('a1', 'the first reply')];
const seeded = transcriptOf(1, seededEntries);
const appended = transcriptOf(2, [...seededEntries, userEntry('u2')]);

beforeEach(() => {
  resolveTaskTranscriptMock.mockReset();
});

describe('transcript.mobileSync', () => {
  // Every sync id is fresh: the worker keeps its sync state in module scope.

  it('answers a diff after a seed with only what changed (control)', async () => {
    const syncId = 'sync-control';
    resolveTaskTranscriptMock.mockResolvedValueOnce(seeded);
    expect(await mobileSync(syncId, 'seed')).toEqual({ payloads: [], preview: 'the first reply' });

    resolveTaskTranscriptMock.mockResolvedValueOnce(appended);
    const diffed = await mobileSync(syncId, 'diff');

    expect(diffed.payloads).toEqual([
      expect.objectContaining({ mode: 'delta', revision: 2, totalEntries: 3, upserts: [expect.objectContaining({ index: 2 })] }),
    ]);
  });

  it('answers a diff for a sync the worker never saw with a reset, so the phone refetches its window', async () => {
    resolveTaskTranscriptMock.mockResolvedValueOnce(appended);

    const diffed = await mobileSync('sync-never-seen', 'diff');

    expect(diffed.payloads).toEqual([{ mode: 'reset', revision: 2, totalEntries: 3 }]);
  });

  // Red-green: this pins the `releasedMidRead` / `releasedDuringRead` guard in
  // `transcript.mobileSync`. The seed's read is still awaiting when the release
  // lands. Without the guard the seed finishes afterwards, `mobileSyncs.set`
  // recreates the state the release just deleted, and nothing ever releases it
  // again (a sync id is never reused): the seed then returns the preview and not
  // `{ payloads: [], preview: null }`, and the later diff finds a known sync and
  // answers a `delta` where it must answer a `reset`. Both assertions go red.
  it('leaves no sync state behind when a release lands while the seed is still awaiting its read', async () => {
    const syncId = 'sync-released-mid-seed';
    const heldRead = deferredRead();
    resolveTaskTranscriptMock.mockReturnValueOnce(heldRead.promise);

    // The handler reaches its await synchronously, so the read is in flight here.
    const seeding = mobileSync(syncId, 'seed');
    await mobileRelease(syncId);
    heldRead.resolve(seeded);

    // The subscription is gone: the late seed sends nothing and keeps nothing.
    expect(await seeding).toEqual({ payloads: [], preview: null });

    resolveTaskTranscriptMock.mockResolvedValueOnce(appended);
    const diffed = await mobileSync(syncId, 'diff');

    expect(diffed.payloads).toEqual([{ mode: 'reset', revision: 2, totalEntries: 3 }]);
  });

  // Red-green: the release marker must outlive the first of two reads in
  // flight. If the first read to finish cleared it, the second would see no
  // release, create the state and leave it behind: the later diff would answer
  // a `delta`, not a `reset`.
  it('keeps ignoring a released subscription until every read that was awaiting it has finished', async () => {
    const syncId = 'sync-released-mid-two-reads';
    const firstRead = deferredRead();
    const secondRead = deferredRead();
    resolveTaskTranscriptMock.mockReturnValueOnce(firstRead.promise);
    resolveTaskTranscriptMock.mockReturnValueOnce(secondRead.promise);

    const firstSeed = mobileSync(syncId, 'seed');
    const secondSeed = mobileSync(syncId, 'seed');
    await mobileRelease(syncId);
    firstRead.resolve(seeded);
    expect(await firstSeed).toEqual({ payloads: [], preview: null });
    secondRead.resolve(seeded);
    expect(await secondSeed).toEqual({ payloads: [], preview: null });

    resolveTaskTranscriptMock.mockResolvedValueOnce(appended);
    const diffed = await mobileSync(syncId, 'diff');

    expect(diffed.payloads).toEqual([{ mode: 'reset', revision: 2, totalEntries: 3 }]);
  });

  it('forgets a seeded subscription on release, so its next diff is a reset', async () => {
    const syncId = 'sync-released-after-seed';
    resolveTaskTranscriptMock.mockResolvedValueOnce(seeded);
    await mobileSync(syncId, 'seed');

    await mobileRelease(syncId);
    resolveTaskTranscriptMock.mockResolvedValueOnce(appended);
    const diffed = await mobileSync(syncId, 'diff');

    expect(diffed.payloads).toEqual([{ mode: 'reset', revision: 2, totalEntries: 3 }]);
  });
});

/**
 * A Command Terminal has no `sessions` row, so main names its conversation in
 * the call. What is sent matters more than what is read: a phone in the stores
 * does not recover from a `reset` it did not need (Chat stays on "Loading
 * conversation..." until the screen is reopened), and does follow an empty
 * window with deltas from index 0.
 *
 * Real files, with a stand-in agent that reads one entry per line.
 */
describe('a Command Terminal in the phone reads', () => {
  let folder: string;
  let nextTerminal = 0;
  let terminalId: string;

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-mobile-sync-terminal-'));
    nextTerminal += 1;
    terminalId = `terminal-${nextTerminal}`;
    // What the task read answers for a terminal's ids: they are on no row.
    resolveTaskTranscriptMock.mockResolvedValue(null);
    vi.spyOn(agentRegistry, 'getBySessionType').mockReturnValue({
      displayName: 'Stub Agent',
      parseTranscript: async (agentSessionId: string) => {
        const sourcePath = path.join(folder, `${agentSessionId}.jsonl`);
        if (!fs.existsSync(sourcePath)) return { entries: [], sourcePath };
        const lines = fs.readFileSync(sourcePath, 'utf-8').split('\n').filter(Boolean);
        return { entries: lines.map((line) => JSON.parse(line) as TranscriptEntry), sourcePath };
      },
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** A conversation id no other test uses: the worker's file cache is in module scope. */
  function conversation(name: string): string {
    return `${terminalId}-${name}`;
  }

  function append(agentSessionId: string, ...entries: TranscriptEntry[]): void {
    fs.appendFileSync(path.join(folder, `${agentSessionId}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  }

  function readParams(agentSessionId: string | null) {
    const commandTerminal: MessageTrailSessionFacts = { sessionType: 'stub_agent', agentSessionId, cwd: folder };
    return { projectId: 'project-1', sessionId: terminalId, taskId: 'made-up-task', commandTerminal, remoteTargets: [] };
  }

  function sync(agentSessionId: string | null, mode: 'seed' | 'diff') {
    return transcriptHandlers['transcript.mobileSync']({ syncId: `sync-${terminalId}`, mode, ...readParams(agentSessionId) }, context);
  }

  function readWindow(agentSessionId: string | null, page: { beforeIndex?: number; limit?: number } = {}) {
    return transcriptHandlers['transcript.window']({ ...page, ...readParams(agentSessionId) }, context);
  }

  /** `[index, uuid]` of every entry sent, in order. Fails on a payload that is no delta. */
  function upsertsOf(payloads: TranscriptEventPayload[]): Array<[number, string]> {
    return payloads.flatMap((payload) => {
      if (payload.mode !== 'delta') throw new Error(`expected a delta, got ${payload.mode}`);
      return payload.upserts.map((upsert): [number, string] => [upsert.index, upsert.entry.uuid]);
    });
  }

  it('returns the conversation by window, and pages back through it', async () => {
    const live = conversation('a');
    append(live, userEntry('u1'), assistantEntry('a1', 'one'), userEntry('u2'));

    const tail = await readWindow(live, { limit: 2 });
    const older = await readWindow(live, { limit: 2, beforeIndex: tail.startIndex });

    expect(tail).toMatchObject({ totalEntries: 3, startIndex: 1 });
    expect(tail.entries.map((entry) => entry.uuid)).toEqual(['a1', 'u2']);
    expect(older).toMatchObject({ revision: tail.revision, totalEntries: 3, startIndex: 0 });
    expect(older.entries.map((entry) => entry.uuid)).toEqual(['u1']);
  });

  it('sends a new terminal its first message as a delta from index 0, never a reset', async () => {
    const live = conversation('a');
    expect(await sync(null, 'seed')).toEqual({ payloads: [], preview: null });
    const opened = await readWindow(null);
    expect(opened).toMatchObject({ totalEntries: 0, entries: [] });
    // The id is captured, and a session event lands before the file does.
    expect((await sync(live, 'diff')).payloads).toEqual([]);

    append(live, userEntry('u1'), assistantEntry('a1', 'the first reply'));
    const { payloads, preview } = await sync(live, 'diff');

    expect(upsertsOf(payloads)).toEqual([[0, 'u1'], [1, 'a1']]);
    expect(payloads[0].revision).toBeGreaterThan(opened.revision);
    expect(preview).toBe('the first reply');
  });

  it('sends each later message as a delta, and an unchanged file as nothing', async () => {
    const live = conversation('a');
    append(live, userEntry('u1'));
    await sync(live, 'seed');
    expect((await sync(live, 'diff')).payloads).toEqual([]);

    append(live, assistantEntry('a1', 'one'));
    expect(upsertsOf((await sync(live, 'diff')).payloads)).toEqual([[1, 'a1']]);
    append(live, userEntry('u2'));
    expect(upsertsOf((await sync(live, 'diff')).payloads)).toEqual([[2, 'u2']]);
  });

  it('sends a message that grew after it was sent again, at its own index', async () => {
    const live = conversation('a');
    append(live, userEntry('u1'), assistantEntry('a1', 'half a'));
    await sync(live, 'seed');

    // Same uuid, more text: an agent that rewrites its newest record in place.
    fs.rmSync(path.join(folder, `${live}.jsonl`));
    append(live, userEntry('u1'), assistantEntry('a1', 'half a reply, now whole'));
    const { payloads, preview } = await sync(live, 'diff');

    expect(upsertsOf(payloads)).toEqual([[1, 'a1']]);
    expect(preview).toBe('half a reply, now whole');
  });

  it('sends a reset to a phone whose subscription this worker does not know', async () => {
    const live = conversation('a');
    append(live, userEntry('u1'));

    const { payloads } = await sync(live, 'diff');

    expect(payloads).toEqual([{ mode: 'reset', revision: expect.any(Number), totalEntries: 1 }]);
  });

  it('sends a reset on a move to another conversation, then follows the new one with deltas', async () => {
    const before = conversation('a');
    const after = conversation('b');
    append(before, userEntry('u1'), assistantEntry('a1', 'old reply'));
    await sync(before, 'seed');
    const held = await readWindow(before);

    const moved = await sync(after, 'diff');
    expect(moved.payloads).toEqual([{ mode: 'reset', revision: expect.any(Number), totalEntries: 0 }]);
    expect(moved.payloads[0].revision).toBeGreaterThan(held.revision);

    append(after, userEntry('u2'), assistantEntry('a2', 'new reply'));
    const next = await sync(after, 'diff');
    expect(upsertsOf(next.payloads)).toEqual([[0, 'u2'], [1, 'a2']]);
    expect(next.preview).toBe('new reply');
    expect((await readWindow(after)).entries.map((entry) => entry.uuid)).toEqual(['u2', 'a2']);
  });

  it('sends a reset when the new conversation already holds messages', async () => {
    const before = conversation('a');
    const after = conversation('b');
    append(before, userEntry('u1'));
    append(after, userEntry('u2'), assistantEntry('a2', 'resumed reply'));
    await sync(before, 'seed');

    expect((await sync(after, 'diff')).payloads).toEqual([{ mode: 'reset', revision: expect.any(Number), totalEntries: 2 }]);
  });

  it('keeps an empty window for an agent with no transcript parser', async () => {
    const live = conversation('a');
    append(live, userEntry('u1'));
    vi.mocked(agentRegistry.getBySessionType).mockReturnValue({ displayName: 'Stub Agent' } as never);

    expect(await readWindow(live)).toEqual({ revision: 0, totalEntries: 0, startIndex: 0, entries: [] });
    expect(await sync(live, 'seed')).toEqual({ payloads: [], preview: null });
    // Nor a reset, which is what a diff with no sync state otherwise sends.
    expect(await sync(live, 'diff')).toEqual({ payloads: [], preview: null });
  });
});
