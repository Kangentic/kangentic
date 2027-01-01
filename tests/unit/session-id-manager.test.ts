import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionIdManager, type SessionIdCaptureSource } from '../../src/main/pty/lifecycle/session-id-manager';
import { UNRUN_LINE_CEILING_MS } from '../../src/main/pty/lifecycle/agent-output-tracker';
import { KILL_GRACE_MS } from '../../src/main/pty/lifecycle/deferred-kill';
import type { AgentParser, StoredCliTarget } from '../../src/shared/types';

function makeAdapter(sessionIdStrategy: Partial<{
  fromOutput: (data: string) => string | null;
  fromFilesystem: (input: { spawnedAt: Date; cwd: string; shouldContinue?: () => boolean }) => Promise<string | null>;
  fromHook: (hookContext: string) => string | null;
  filesystemMatchWithinSpawnWindow: boolean;
  conversationStartsAtFirstPrompt: boolean;
}>): AgentParser {
  return {
    detectFirstOutput: (data: string) => data.length > 0,
    removeHooks: () => {},
    runtime: {
      activity: { kind: 'pty' },
      sessionId: {
        fromOutput: sessionIdStrategy.fromOutput,
        fromFilesystem: sessionIdStrategy.fromFilesystem,
        fromHook: sessionIdStrategy.fromHook,
        filesystemMatchWithinSpawnWindow: sessionIdStrategy.filesystemMatchWithinSpawnWindow,
        conversationStartsAtFirstPrompt: sessionIdStrategy.conversationStartsAtFirstPrompt,
      },
    },
  } as unknown as AgentParser;
}

describe('SessionIdManager', () => {
  let capturedIds: Map<string, string>;
  let capturedSources: Map<string, SessionIdCaptureSource>;
  let existingSessions: Set<string>;
  let manager: SessionIdManager;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    capturedIds = new Map();
    capturedSources = new Map();
    existingSessions = new Set();
    manager = new SessionIdManager({
      hasAgentSessionId: (id) => capturedIds.has(id),
      notifyAgentSessionId: (id, capturedId, source) => {
        capturedIds.set(id, capturedId);
        capturedSources.set(id, source);
      },
      sessionExists: (id) => existingSessions.has(id),
      agentSessionIdOf: (id) => capturedIds.get(id) ?? null,
    });
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });

  const UUID_REGEX = /session id:\s+([0-9a-f-]{36})/i;
  const fromOutput = (data: string): string | null => {
    const match = data.match(UUID_REGEX);
    return match ? match[1] : null;
  };

  describe('onData', () => {
    it('captures the ID from a PTY chunk using the adapter regex', () => {
      existingSessions.add('s1');
      manager.onData('s1', 'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38\n', makeAdapter({ fromOutput }));
      expect(capturedIds.get('s1')).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
      expect(capturedSources.get('s1')).toBe('output');
    });

    // The late report tells an id the live stream found from one only the
    // suspend's scan of the whole scrollback found (Sentry DESKTOP-4J).
    it('names the suspend-time scrollback scan as its own path', () => {
      manager.scanScrollback('s1', makeAdapter({ fromOutput }), 'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38\n');
      expect(capturedSources.get('s1')).toBe('scrollback');
    });

    it('spans chunks via the rolling buffer', () => {
      const adapter = makeAdapter({ fromOutput });
      manager.onData('s1', 'session id: 019d60ac-b67c-7a22-bcbb', adapter);
      expect(capturedIds.has('s1')).toBe(false);
      manager.onData('s1', '-af55c8295c38\n', adapter);
      expect(capturedIds.get('s1')).toBe('019d60ac-b67c-7a22-bcbb-af55c8295c38');
    });

    it('does nothing after the ID is already known', () => {
      const adapter = makeAdapter({ fromOutput });
      capturedIds.set('s1', 'already-captured');
      manager.onData('s1', 'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38\n', adapter);
      expect(capturedIds.get('s1')).toBe('already-captured');
    });

    it('no-ops when the adapter has no fromOutput strategy', () => {
      manager.onData('s1', 'session id: 019d60ac-b67c-7a22-bcbb-af55c8295c38\n', makeAdapter({}));
      expect(capturedIds.has('s1')).toBe(false);
    });
  });

  describe('scanScrollback', () => {
    it('captures from a full scrollback buffer', () => {
      const adapter = makeAdapter({ fromOutput });
      const scrollback = 'Gemini CLI v0.31.0\nsession id: 4231e6aa-5409-4749-9272-270e9aab079b\nExiting...';
      manager.scanScrollback('s1', adapter, scrollback);
      expect(capturedIds.get('s1')).toBe('4231e6aa-5409-4749-9272-270e9aab079b');
    });

    it('no-ops when the ID is already known', () => {
      capturedIds.set('s1', 'already');
      manager.scanScrollback('s1', makeAdapter({ fromOutput }), 'session id: 4231e6aa-5409-4749-9272-270e9aab079b');
      expect(capturedIds.get('s1')).toBe('already');
    });
  });

  describe('init with filesystem strategy', () => {
    it('resolves and notifies on successful filesystem capture', async () => {
      existingSessions.add('s1');
      const fromFilesystem = vi.fn().mockResolvedValue('filesystem-captured-uuid');
      manager.init('s1', makeAdapter({ fromFilesystem }), '/some/cwd', 'codex');
      await vi.runAllTimersAsync();
      await Promise.resolve();
      expect(fromFilesystem).toHaveBeenCalledOnce();
      expect(capturedIds.get('s1')).toBe('filesystem-captured-uuid');
    });

    it('skips the notification when the session was removed before the promise resolved', async () => {
      existingSessions.add('s1');
      const fromFilesystem = vi.fn().mockResolvedValue('late-id');
      manager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'codex');
      existingSessions.delete('s1');
      await vi.runAllTimersAsync();
      await Promise.resolve();
      expect(capturedIds.has('s1')).toBe(false);
    });

    it('logs a warning (does not throw) when the filesystem promise rejects', async () => {
      existingSessions.add('s1');
      const fromFilesystem = vi.fn().mockRejectedValue(new Error('boom'));
      manager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'codex');
      await vi.runAllTimersAsync();
      await Promise.resolve();
      expect(warnSpy).toHaveBeenCalled();
      expect(capturedIds.has('s1')).toBe(false);
    });
  });

  // The scan polls for up to 30 s. It asks whether its answer would still be
  // used, so a scan for a session that got its id another way, or is gone, ends.
  describe('init with filesystem strategy: shouldContinue', () => {
    /** Start a scan that never settles and hand back the predicate it was given. */
    function startScan(sessionId: string): () => boolean {
      const fromFilesystem = vi.fn().mockReturnValue(new Promise(() => undefined));
      manager.init(sessionId, makeAdapter({ fromFilesystem }), '/cwd', 'opencode');
      const { shouldContinue } = fromFilesystem.mock.calls[0][0] as { shouldContinue: () => boolean };
      return shouldContinue;
    }

    it('answers yes while the session exists and holds no agent session id', () => {
      existingSessions.add('s1');
      expect(startScan('s1')()).toBe(true);
    });

    it('answers no once the session holds an agent session id', () => {
      existingSessions.add('s1');
      const shouldContinue = startScan('s1');
      capturedIds.set('s1', 'plugin-id');
      expect(shouldContinue()).toBe(false);
    });

    it('answers no once the session is gone', () => {
      existingSessions.add('s1');
      const shouldContinue = startScan('s1');
      existingSessions.delete('s1');
      expect(shouldContinue()).toBe(false);
    });

    it('answers no for the old scan once the same id is spawned again, and yes for the new one', () => {
      existingSessions.add('s1');
      const oldScan = startScan('s1');
      const newScan = startScan('s1');
      expect(oldScan()).toBe(false);
      expect(newScan()).toBe(true);
    });

    // The PTY's exit means the agent is gone: a scan that went on could only find a sibling's session.
    it('answers no once the session\'s PTY exited, though the row is still registered with no id', () => {
      existingSessions.add('s1');
      existingSessions.add('s2');
      const shouldContinue = startScan('s1');
      const siblingShouldContinue = startScan('s2');
      manager.noteExited('s1');
      expect(shouldContinue()).toBe(false);
      expect(siblingShouldContinue()).toBe(true);
    });

    it('keeps answering no for an exit noted before the scan next asks, and yes for a spawn that follows', () => {
      existingSessions.add('s1');
      const oldScan = startScan('s1');
      manager.noteExited('s1');
      const newScan = startScan('s1');
      expect(oldScan()).toBe(false);
      expect(newScan()).toBe(true);
    });

    // A resume holds an id from the start and reported none yet, so its scan still runs.
    it('keeps answering yes for a resume, which holds an id but has not reported one', () => {
      const resumeManager = new SessionIdManager({
        hasAgentSessionId: () => false,
        notifyAgentSessionId: () => undefined,
        sessionExists: () => true,
        agentSessionIdOf: () => 'resumed-id',
      });
      const fromFilesystem = vi.fn().mockReturnValue(new Promise(() => undefined));
      resumeManager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'opencode');
      const { shouldContinue } = fromFilesystem.mock.calls[0][0] as { shouldContinue: () => boolean };
      expect(shouldContinue()).toBe(true);
    });

    // A status write with no id marks hasAgentSessionId true, so only
    // agentSessionIdOf says whether an id is actually held.
    it('keeps answering yes when hasAgentSessionId is true but agentSessionIdOf is null', () => {
      const flagOnlyManager = new SessionIdManager({
        hasAgentSessionId: () => true,
        notifyAgentSessionId: () => undefined,
        sessionExists: () => true,
        agentSessionIdOf: () => null,
      });
      const fromFilesystem = vi.fn().mockReturnValue(new Promise(() => undefined));
      flagOnlyManager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'opencode');
      const { shouldContinue } = fromFilesystem.mock.calls[0][0] as { shouldContinue: () => boolean };
      expect(shouldContinue()).toBe(true);
    });
  });

  // A Kimi scan runs until its first message's session appears (Sentry DESKTOP-6Z), long enough to
  // see a sibling's session in the same folder. It reads the ids other sessions claimed afresh on
  // each poll, so one a sibling captured mid-scan is passed over.
  describe('init with filesystem strategy: claimedSessionIds', () => {
    it('hands the scan a getter for the ids other sessions claim, read afresh each time', () => {
      const claimedBySiblings = new Set<string>();
      const askedFor: string[] = [];
      const claimsManager = new SessionIdManager({
        hasAgentSessionId: () => false,
        notifyAgentSessionId: () => undefined,
        sessionExists: () => true,
        agentSessionIdOf: () => null,
        claimedSessionIdsBesides: (id) => {
          askedFor.push(id);
          return new Set(claimedBySiblings);
        },
      });
      const fromFilesystem = vi.fn().mockReturnValue(new Promise(() => undefined));
      claimsManager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'kimi');
      const { claimedSessionIds } = fromFilesystem.mock.calls[0][0] as { claimedSessionIds: () => ReadonlySet<string> };
      expect([...claimedSessionIds()]).toEqual([]);
      claimedBySiblings.add('sibling-session');
      expect([...claimedSessionIds()]).toEqual(['sibling-session']);
      expect(askedFor).toEqual(['s1', 's1']);
    });

    it('passes no getter when the host gives none', () => {
      existingSessions.add('s1');
      const fromFilesystem = vi.fn().mockReturnValue(new Promise(() => undefined));
      manager.init('s1', makeAdapter({ fromFilesystem }), '/cwd', 'kimi');
      expect((fromFilesystem.mock.calls[0][0] as { claimedSessionIds?: unknown }).claimedSessionIds).toBeUndefined();
    });
  });

  // A folder scan finds the newest session file an agent wrote in a folder. With
  // two sessions of that agent started in one folder close together, the file can
  // be the other's, and recording it would make a Resume reopen the wrong
  // conversation. An ambiguous match is dropped: no id is better than a wrong one.
  // A worktree session has a folder of its own and is never ambiguous.
  describe('init with filesystem strategy: an ambiguous folder match', () => {
    /** Start a session whose folder scan resolves to `foundId` once timers run. */
    function startScanning(sessionId: string, folder: string, agentName: string, foundId: string | null): void {
      existingSessions.add(sessionId);
      manager.init(sessionId, makeAdapter({ fromFilesystem: vi.fn().mockResolvedValue(foundId) }), folder, agentName);
    }

    async function settle(): Promise<void> {
      await vi.runAllTimersAsync();
      await Promise.resolve();
    }

    it('drops the match when another session of the same agent launched in the same folder inside the window', async () => {
      startScanning('other', '/project', 'codex', null);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.has('s1')).toBe(false);
    });

    it('keeps the match when the other session in the folder is a different agent', async () => {
      startScanning('other', '/project', 'gemini', null);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    it('keeps the match when the other session is in another folder (a worktree of its own)', async () => {
      startScanning('other', '/project/.kangentic/worktrees/task-1', 'codex', null);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    it('keeps the match when the other session started outside the window', async () => {
      startScanning('other', '/project', 'codex', null);
      await vi.advanceTimersByTimeAsync(61_000);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    // A Kimi scan waits for a first message for up to the ceiling, so it can see a sibling's
    // session however far apart the two started. The empty-scan case above (the other's scan
    // ended with nothing, started over 60 s apart) is the one that stays kept.
    it('drops the match when the other session started over a minute earlier but is still scanning', async () => {
      existingSessions.add('other');
      manager.init('other', makeAdapter({ fromFilesystem: vi.fn().mockReturnValue(new Promise(() => undefined)) }), '/project', 'kimi');
      await vi.advanceTimersByTimeAsync(61_000);
      startScanning('s1', '/project', 'kimi', 'found-id');
      await settle();
      expect(capturedIds.has('s1')).toBe(false);
      const droppedWarnings = warnSpy.mock.calls.map((call) => String(call[0])).filter((message) => message.includes('still waiting for its id'));
      expect(droppedWarnings).toHaveLength(1);
    });

    // A Codex scan also waits for the first message, but only matches a rollout stamped within
    // 30 s of its own spawn. An untouched Command Terminal still scanning must not drop the match
    // of one started in the same folder over a minute later and typed into (Sentry DESKTOP-36).
    it('keeps the match when the still-scanning session\'s scan only matches near its own spawn', async () => {
      existingSessions.add('other');
      const pendingScan = vi.fn().mockReturnValue(new Promise(() => undefined));
      manager.init('other', makeAdapter({ fromFilesystem: pendingScan, filesystemMatchWithinSpawnWindow: true }), '/project', 'codex');
      await vi.advanceTimersByTimeAsync(61_000);
      existingSessions.add('s1');
      manager.init('s1', makeAdapter({ fromFilesystem: vi.fn().mockResolvedValue('found-id'), filesystemMatchWithinSpawnWindow: true }), '/project', 'codex');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    it('still drops the match of a session inside the window, whatever its scan declares', async () => {
      existingSessions.add('other');
      const pendingScan = vi.fn().mockReturnValue(new Promise(() => undefined));
      manager.init('other', makeAdapter({ fromFilesystem: pendingScan, filesystemMatchWithinSpawnWindow: true }), '/project', 'codex');
      await vi.advanceTimersByTimeAsync(20_000);
      existingSessions.add('s1');
      manager.init('s1', makeAdapter({ fromFilesystem: vi.fn().mockResolvedValue('found-id'), filesystemMatchWithinSpawnWindow: true }), '/project', 'codex');
      await settle();
      expect(capturedIds.has('s1')).toBe(false);
    });

    describe('when the other session dropped its own match', () => {
      /** `blocker` ends empty, then `other` finds an id inside the window of `blocker` and is dropped. */
      function startDroppedOther(): void {
        startScanning('blocker', '/project', 'kimi', null);
        startScanning('other', '/project', 'kimi', 'other-found-id');
      }

      it('drops the match while the other is under five minutes past its own spawn', async () => {
        startDroppedOther();
        await vi.advanceTimersByTimeAsync(61_000);
        expect(capturedIds.has('other')).toBe(false);
        startScanning('s1', '/project', 'kimi', 'found-id');
        await settle();
        expect(capturedIds.has('s1')).toBe(false);
      });

      it('keeps the match once the other is five minutes past its own spawn', async () => {
        startDroppedOther();
        await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS + 1_000);
        startScanning('s1', '/project', 'kimi', 'found-id');
        await settle();
        expect(capturedIds.get('s1')).toBe('found-id');
      });
    });

    it('keeps the match when the other session already holds a different id', async () => {
      startScanning('other', '/project', 'codex', null);
      capturedIds.set('other', 'other-id');
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    it('drops a match that another session in the folder already holds, however long ago it started', async () => {
      startScanning('other', '/project', 'codex', null);
      capturedIds.set('other', 'found-id');
      await vi.advanceTimersByTimeAsync(61_000);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBeUndefined();
    });

    it('stops counting a session once it is removed', async () => {
      startScanning('other', '/project', 'codex', null);
      manager.removeSession('other');
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    // Distinct from removeSession above: that one drops the manager's own spawn
    // record. Here the record stays and the session registry no longer lists the
    // session, which is the `sessionExists` clause of the conflict check alone.
    it('keeps the match when the other session is gone from the session registry', async () => {
      startScanning('other', '/project', 'codex', null);
      existingSessions.delete('other');
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    // A session that ended or was paused is not removed from the registry: the
    // PTY exit handler only cancels its diagnostic timer (clearDiagnostic), and its
    // row stays listed with no agent session id. The file the folder scan found
    // may be the one that session wrote before it stopped, so the match is still
    // dropped. A change that forgot an exited session's spawn record, or counted
    // only live ones, would record that file as this session's id.
    it('drops the match when the other same-agent session already ended but is still registered', async () => {
      startScanning('other', '/project', 'codex', null);
      manager.clearDiagnostic('other');
      await vi.advanceTimersByTimeAsync(10_000);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();

      expect(existingSessions.has('other')).toBe(true);
      expect(capturedIds.has('s1')).toBe(false);
      const droppedWarnings = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('Dropped a session ID'));
      expect(droppedWarnings).toHaveLength(1);
      expect(droppedWarnings[0]).toContain('same agent');
    });

    // Windows and macOS file systems are case-insensitive by default, so two
    // spellings of one folder are one folder. A case-sensitive Linux file system
    // keeps them apart, so the same pair there is two folders and the match stays.
    // Plain strings, nothing is written to disk.
    it.skipIf(process.platform === 'linux')('treats cwd strings that differ only in letter case as one folder', async () => {
      startScanning('other', '/Project', 'codex', null);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.has('s1')).toBe(false);
    });

    it.runIf(process.platform === 'linux')('keeps cwd strings that differ only in letter case apart as two folders', async () => {
      startScanning('other', '/Project', 'codex', null);
      startScanning('s1', '/project', 'codex', 'found-id');
      await settle();
      expect(capturedIds.get('s1')).toBe('found-id');
    });
  });

  // Codex's rollout is stamped with its launch, which is when the shell ran the typed line, and its
  // scan's window runs 30 s past that (Sentry DESKTOP-36 on 0.72.0, GitHub #1261). So whether a
  // folder match could be a sibling's is a question of launch times, with the floor at the spawn.
  describe('init with filesystem strategy: an ambiguous folder match, by launch', () => {
    let lineRanAt: Map<string, number>;
    let launchManager: SessionIdManager;

    beforeEach(() => {
      lineRanAt = new Map();
      launchManager = new SessionIdManager({
        hasAgentSessionId: (id) => capturedIds.has(id),
        notifyAgentSessionId: (id, capturedId) => { capturedIds.set(id, capturedId); },
        sessionExists: (id) => existingSessions.has(id),
        agentSessionIdOf: (id) => capturedIds.get(id) ?? null,
        typedLineRanAt: (id) => lineRanAt.get(id) ?? null,
      });
    });

    /** Start a Codex session in `/project` whose folder scan resolves when the returned function is called. */
    function startCodex(sessionId: string): (foundId: string | null) => void {
      existingSessions.add(sessionId);
      let resolveScan: (foundId: string | null) => void = () => undefined;
      const fromFilesystem = vi.fn().mockReturnValue(new Promise<string | null>((resolve) => { resolveScan = resolve; }));
      launchManager.init(sessionId, makeAdapter({ fromFilesystem, filesystemMatchWithinSpawnWindow: true }), '/project', 'codex');
      return (foundId) => resolveScan(foundId);
    }

    function lineRunsAt(sessionId: string, delayMs: number): void {
      lineRanAt.set(sessionId, Date.now() + delayMs);
    }

    it('drops the match when a sibling spawned over a minute later ran its line inside this one\'s window', async () => {
      const resolveOwn = startCodex('s1');
      lineRunsAt('s1', 44_000);
      await vi.advanceTimersByTimeAsync(61_000);
      startCodex('other');
      lineRunsAt('other', 1_000);
      await vi.advanceTimersByTimeAsync(9_000);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.has('s1')).toBe(false);
    });

    it('keeps the match of a session whose line ran long before a sibling spawned close to it ran its own', async () => {
      const resolveOwn = startCodex('s1');
      lineRunsAt('s1', 1_000);
      await vi.advanceTimersByTimeAsync(10_000);
      startCodex('other');
      lineRunsAt('other', 90_000);
      await vi.advanceTimersByTimeAsync(100_000);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    // This session's own scan still starts at its spawn, so a rollout from a sibling that launched
    // then is inside it, however late this session's line ran.
    it('drops the match when a sibling launched just after this one spawned, long before this one\'s line ran', async () => {
      const resolveOwn = startCodex('s1');
      lineRunsAt('s1', 90_000);
      await vi.advanceTimersByTimeAsync(20_000);
      startCodex('other');
      lineRunsAt('other', 5_000);
      await vi.advanceTimersByTimeAsync(80_000);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.has('s1')).toBe(false);
    });

    it('drops the match while a sibling spawned within a minute of this one\'s launch has not run its line yet', async () => {
      const resolveOwn = startCodex('s1');
      lineRunsAt('s1', 44_000);
      await vi.advanceTimersByTimeAsync(75_000);
      startCodex('other');
      await vi.advanceTimersByTimeAsync(15_000);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.has('s1')).toBe(false);
    });

    // The sibling spawned 100 s before this session, so its spawn lies outside this session's window
    // (own spawn minus 60 s). It reads as launched there only once the tracker has stopped watching
    // for its line, which is UNRUN_LINE_CEILING_MS after its spawn.
    it('drops the match while a sibling whose line never ran is still under the unrun line ceiling', async () => {
      startCodex('other');
      await vi.advanceTimersByTimeAsync(100_000);
      const resolveOwn = startCodex('s1');
      await vi.advanceTimersByTimeAsync(100_000);
      // The sibling is 200 s old here, and a line may still run then (#1424).
      expect(200_000).toBeLessThan(UNRUN_LINE_CEILING_MS);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.has('s1')).toBe(false);
    });

    it('keeps the match once a sibling whose line never ran is past the unrun line ceiling', async () => {
      startCodex('other');
      await vi.advanceTimersByTimeAsync(100_000);
      const resolveOwn = startCodex('s1');
      await vi.advanceTimersByTimeAsync(UNRUN_LINE_CEILING_MS - 100_000 + 10_000);
      resolveOwn('found-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.get('s1')).toBe('found-id');
    });

    it('hands the scan the line\'s time, and none once a respawn replaced the spawn', () => {
      existingSessions.add('s1');
      const firstScan = vi.fn().mockReturnValue(new Promise(() => undefined));
      launchManager.init('s1', makeAdapter({ fromFilesystem: firstScan }), '/project', 'codex');
      const { typedLineRanAt } = firstScan.mock.calls[0][0] as { typedLineRanAt: () => Date | null };
      expect(typedLineRanAt()).toBeNull();
      lineRanAt.set('s1', Date.now() - 1_000);
      expect(typedLineRanAt()).toBeNull();
      lineRunsAt('s1', 5_000);
      expect(typedLineRanAt()?.getTime()).toBe(lineRanAt.get('s1'));
      launchManager.init('s1', makeAdapter({ fromFilesystem: vi.fn().mockReturnValue(new Promise(() => undefined)) }), '/project', 'codex');
      expect(typedLineRanAt()).toBeNull();
    });

    it('hands the scan no line time when the recorded time is not a finite number', () => {
      existingSessions.add('s1');
      const scan = vi.fn().mockReturnValue(new Promise(() => undefined));
      launchManager.init('s1', makeAdapter({ fromFilesystem: scan }), '/project', 'codex');
      const { typedLineRanAt } = scan.mock.calls[0][0] as { typedLineRanAt: () => Date | null };
      lineRanAt.set('s1', Number.NaN);
      expect(typedLineRanAt()).toBeNull();
    });
  });

  // A hook-less Codex gets its id only from the folder scan, and a group started together in one
  // folder each dropped its match for good, so none ever got an id (Sentry DESKTOP-36, GitHub
  // #1291). The scan here is a stand-in for Codex's: it polls, skips a claimed file, keeps to its
  // own window, and asks the manager about each file. The real one runs in codex-adapter.test.ts.
  describe('init with filesystem strategy: a scan that asks whether a file may be another session\'s', () => {
    type ScanOptions = Parameters<NonNullable<NonNullable<NonNullable<AgentParser['runtime']>['sessionId']>['fromFilesystem']>>[0];
    const CEILING_MS = SessionIdManager.CAPTURE_CEILING_MS;
    let files: Array<{ id: string; stampedAt: number }>;
    let prompted: Set<string>;
    let spawnedAtOf: Map<string, number>;
    let outcomes: Array<{ sessionId: string; filesystemScan: string }>;
    let judged: SessionIdManager;

    /** `typedLineRanAt` is left out unless a test gives one, as for a manager that reads every launch as the spawn. */
    function makeJudged(typedLineRanAt?: (sessionId: string) => number | null): SessionIdManager {
      return new SessionIdManager({
        hasAgentSessionId: (id) => capturedIds.has(id),
        notifyAgentSessionId: (id, capturedId, source) => {
          capturedIds.set(id, capturedId);
          judged.noteCaptured(id, source);
        },
        sessionExists: (id) => existingSessions.has(id),
        agentSessionIdOf: (id) => capturedIds.get(id) ?? null,
        claimedSessionIdsBesides: (id) => new Set([...capturedIds].filter(([holder]) => holder !== id).map(([, held]) => held)),
        // As SessionManager answers it: a row that is gone proves nothing, so it reads as prompted.
        mayHaveBeenPrompted: (id) => !existingSessions.has(id) || prompted.has(id),
        typedLineRanAt,
        onCaptureOutcome: (sessionId, outcome) => { outcomes.push({ sessionId, filesystemScan: outcome.filesystemScan }); },
      });
    }

    beforeEach(() => {
      files = [];
      prompted = new Set();
      spawnedAtOf = new Map();
      outcomes = [];
      judged = makeJudged();
    });

    async function pollFiles(options: ScanOptions): Promise<string | null> {
      const spawnedAt = options.spawnedAt.getTime();
      for (;;) {
        for (const file of files) {
          if (options.claimedSessionIds?.().has(file.id)) continue;
          if (file.stampedAt < spawnedAt - 1_000 || file.stampedAt > spawnedAt + 30_000) continue;
          if (options.mayBeAnotherSessions?.({ agentSessionId: file.id, startedAt: new Date(file.stampedAt) })) continue;
          return file.id;
        }
        if (Date.now() - spawnedAt > CEILING_MS - 2_000) return null;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (!options.shouldContinue?.()) return null;
      }
    }

    function startCodex(sessionId: string): void {
      existingSessions.add(sessionId);
      spawnedAtOf.set(sessionId, Date.now());
      judged.init(
        sessionId,
        makeAdapter({ fromFilesystem: pollFiles, filesystemMatchWithinSpawnWindow: true, conversationStartsAtFirstPrompt: true }),
        '/project',
        'codex',
      );
    }

    /** Codex writes the file at the first turn, stamped with its launch. */
    function firstTurn(sessionId: string): void {
      prompted.add(sessionId);
      files.push({ id: `${sessionId}-id`, stampedAt: spawnedAtOf.get(sessionId)! + 300 });
    }

    function close(sessionId: string): void {
      judged.removeSession(sessionId);
      existingSessions.delete(sessionId);
    }

    function dropWarnings(): string[] {
      return warnSpy.mock.calls.map((call) => String(call[0])).filter((message) => message.includes('Dropped a session ID'));
    }

    it.each([
      { first: 'a', second: 'b' },
      { first: 'b', second: 'a' },
    ])('gives two sessions started 18 s apart their own ids when $first is typed into first', async ({ first, second }) => {
      startCodex('a');
      await vi.advanceTimersByTimeAsync(18_000);
      startCodex('b');
      await vi.advanceTimersByTimeAsync(10_000);
      firstTurn(first);
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([[first, `${first}-id`]]);
      firstTurn(second);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(Object.fromEntries(capturedIds)).toEqual({ a: 'a-id', b: 'b-id' });
    });

    it('gives the sessions at 0 s and 51 s their ids, and the three prompted at 69 s none', async () => {
      startCodex('a');
      await vi.advanceTimersByTimeAsync(51_000);
      startCodex('b');
      await vi.advanceTimersByTimeAsync(18_000);
      for (const sessionId of ['c', 'd', 'e']) startCodex(sessionId);
      await vi.advanceTimersByTimeAsync(5_000);
      for (const sessionId of ['b', 'c', 'd', 'e', 'a']) firstTurn(sessionId);
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(Object.fromEntries(capturedIds)).toEqual({ a: 'a-id', b: 'b-id' });
    });

    it('gives the only prompted one of three started together its id, and nobody else', async () => {
      for (const sessionId of ['a', 'b', 'c']) startCodex(sessionId);
      await vi.advanceTimersByTimeAsync(20_000);
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect([...capturedIds]).toEqual([['b', 'b-id']]);
    });

    it('gives the last of three its id once the other two hold theirs', async () => {
      for (const sessionId of ['a', 'b', 'c']) startCodex(sessionId);
      for (const sessionId of ['a', 'b', 'c']) firstTurn(sessionId);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(capturedIds.size).toBe(0);
      // Their ids arrive another way, such as the exit summary.
      capturedIds.set('a', 'a-id');
      capturedIds.set('b', 'b-id');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(capturedIds.get('c')).toBe('c-id');
    });

    it('gives neither of two prompted sessions an id when they started together, and says so once each', async () => {
      startCodex('a');
      startCodex('b');
      firstTurn('a');
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(capturedIds.size).toBe(0);
      expect(dropWarnings()).toHaveLength(2);
    });

    // Input reaches main as an event. A file seen on the same pass as a sibling that reads as never
    // prompted may be that sibling's, with its event still on the way.
    it('does not take a sibling\'s file when the sibling\'s input is recorded just after the file is seen', async () => {
      startCodex('a');
      startCodex('b');
      prompted.add('a');
      files.push({ id: 'b-id', stampedAt: Date.now() + 300 });
      // The scans poll each second, so this is past the pass that first sees the file and before the next.
      await vi.advanceTimersByTimeAsync(1_500);
      expect(capturedIds.size).toBe(0);
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(capturedIds.size).toBe(0);
    });

    it('never hands over the file of a sibling closed with no id', async () => {
      startCodex('a');
      await vi.advanceTimersByTimeAsync(10_000);
      startCodex('b');
      prompted.add('a');
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedIds.size).toBe(0);
      close('b');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(capturedIds.size).toBe(0);
      // Its own file is still its own.
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    it('never gives a session nobody prompted the file of a sibling closed before any scan saw it', async () => {
      startCodex('a');
      startCodex('b');
      await vi.advanceTimersByTimeAsync(5_200);
      firstTurn('b');
      close('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(capturedIds.size).toBe(0);
    });

    it('never gives a prompted session the file of a sibling closed before any scan saw it', async () => {
      startCodex('a');
      await vi.advanceTimersByTimeAsync(10_000);
      startCodex('b');
      prompted.add('a');
      await vi.advanceTimersByTimeAsync(5_200);
      firstTurn('b');
      close('b');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(capturedIds.size).toBe(0);
      // Its own file is from before the closed sibling was spawned, so it is still its own.
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    // A closed session keeps what it was at the close: the same id spawned again is another spawn.
    it('never gives a respawn under the same id the file its earlier spawn wrote', async () => {
      startCodex('a');
      prompted.add('a');
      await vi.advanceTimersByTimeAsync(5_000);
      close('a');
      startCodex('a');
      files.push({ id: 'earlier-id', stampedAt: Date.now() - 200 });
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(capturedIds.size).toBe(0);
    });

    it('gives a session its own file when it was stamped after a prompted sibling had closed', async () => {
      startCodex('b');
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(5_000);
      close('b');
      await vi.advanceTimersByTimeAsync(5_000);
      startCodex('a');
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    // A task moved on before its id was found starts again at once in the same worktree. A pause
    // sees the exit before the row goes, and a reset removes the row first.
    it.each([
      { order: 'before', exitsBeforeRemoval: true },
      { order: 'after', exitsBeforeRemoval: false },
    ])('gives a restarted session its own file when the prompted one before it exited $order its removal', async ({ exitsBeforeRemoval }) => {
      startCodex('b');
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(3_000);
      if (exitsBeforeRemoval) judged.noteExited('b');
      close('b');
      if (!exitsBeforeRemoval) {
        await vi.advanceTimersByTimeAsync(200);
        judged.noteExited('b');
      }
      startCodex('a');
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    // Codex writes no file before its first prompt, so a file already there is another Codex's,
    // such as one started outside Kangentic. A prompt that comes later must not make it takeable.
    it('never takes, at its first prompt, a file that was there before it', async () => {
      startCodex('a');
      files.push({ id: 'foreign-id', stampedAt: Date.now() + 2_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    it('gives a session its file when a sibling nobody prompted is closed just after the file is seen', async () => {
      startCodex('a');
      startCodex('b');
      await vi.advanceTimersByTimeAsync(5_200);
      firstTurn('a');
      // Past the pass that first sees the file, and before the next.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(capturedIds.size).toBe(0);
      close('b');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
    });

    it('takes its own file once a sibling that got its own id first is closed', async () => {
      startCodex('a');
      startCodex('b');
      firstTurn('a');
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(5_000);
      capturedIds.set('b', 'b-id');
      judged.noteCaptured('b', 'output');
      close('b');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(capturedIds.get('a')).toBe('a-id');
    });

    // A sibling with a draft and no turn. The launches alone tell these two apart, as before.
    it('keeps the match of a session started over a minute after a sibling that was typed into', async () => {
      startCodex('a');
      prompted.add('a');
      await vi.advanceTimersByTimeAsync(61_000);
      startCodex('b');
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([['b', 'b-id']]);
    });

    it('reads a scan that ended, or is reported, with a file still in doubt as dropped', async () => {
      startCodex('a');
      startCodex('b');
      firstTurn('a');
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(31_000);
      close('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(outcomes).toEqual([
        { sessionId: 'b', filesystemScan: 'dropped' },
        { sessionId: 'a', filesystemScan: 'dropped' },
      ]);
    });

    it('reads a scan that only ever saw a sibling\'s file as empty', async () => {
      startCodex('a');
      startCodex('b');
      firstTurn('b');
      await vi.advanceTimersByTimeAsync(CEILING_MS + 1_000);
      expect([...capturedIds]).toEqual([['b', 'b-id']]);
      expect(outcomes).toEqual([{ sessionId: 'a', filesystemScan: 'empty' }]);
      expect(dropWarnings()).toEqual([]);
    });

    it('counts a sibling whose agent makes its conversation at launch, prompted or not', async () => {
      const atLaunch = makeAdapter({ fromFilesystem: pollFiles, filesystemMatchWithinSpawnWindow: true });
      for (const sessionId of ['a', 'b']) {
        existingSessions.add(sessionId);
        judged.init(sessionId, atLaunch, '/project', 'codex');
      }
      files.push({ id: 'b-id', stampedAt: Date.now() + 300 });
      prompted.add('a');
      await vi.advanceTimersByTimeAsync(CEILING_MS);
      expect(capturedIds.size).toBe(0);
    });

    /** A session of any agent in any folder whose scan never finds anything, so it only ever counts as a sibling. */
    function startOther(
      sessionId: string,
      agentName: string,
      folder: string,
      hasKnownAgentSessionId = false,
    ): void {
      existingSessions.add(sessionId);
      spawnedAtOf.set(sessionId, Date.now());
      judged.init(
        sessionId,
        makeAdapter({
          fromFilesystem: () => new Promise<string | null>(() => undefined),
          filesystemMatchWithinSpawnWindow: true,
          conversationStartsAtFirstPrompt: true,
        }),
        folder,
        agentName,
        hasKnownAgentSessionId,
      );
    }

    // The scan held one file, the sibling's. Once the sibling has that id, nothing was dropped.
    it('reads a scan whose only held file was claimed by the sibling that owns it as empty, not dropped', async () => {
      startCodex('a');
      startCodex('b');
      prompted.add('a');
      prompted.add('b');
      files.push({ id: 'b-id', stampedAt: Date.now() + 300 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(capturedIds.size).toBe(0);
      capturedIds.set('b', 'b-id');
      await vi.advanceTimersByTimeAsync(CEILING_MS + 1_000);
      expect(outcomes).toEqual([{ sessionId: 'a', filesystemScan: 'empty' }]);
    });

    describe.each([
      { state: 'registered' },
      { state: 'departed' },
    ])('a prompted sibling with no id that is $state', ({ state }) => {
      it.each([
        { reason: 'of another agent in the same folder', agentName: 'claude', folder: '/project' },
        { reason: 'of the same agent in another folder', agentName: 'codex', folder: '/elsewhere' },
      ])('does not make a session wait when it is $reason', async ({ agentName, folder }) => {
        startCodex('a');
        startOther('x', agentName, folder);
        prompted.add('x');
        if (state === 'departed') close('x');
        firstTurn('a');
        await vi.advanceTimersByTimeAsync(5_000);
        expect([...capturedIds]).toEqual([['a', 'a-id']]);
        expect(dropWarnings()).toEqual([]);
      });
    });

    // A spawn that had an id leaves no record to block a later session in its folder, however the
    // removal learns it had one.
    it.each([
      {
        how: 'noteCaptured saw the id and its row is already gone at the removal',
        hasKnownAgentSessionId: false,
        beforeClose: () => {
          capturedIds.set('x', 'x-id');
          judged.noteCaptured('x', 'output');
          capturedIds.delete('x');
        },
      },
      {
        how: 'its row still holds an id that never reached noteCaptured',
        hasKnownAgentSessionId: false,
        beforeClose: () => { capturedIds.set('x', 'x-id'); },
      },
      {
        how: 'it started with a known id and its row is gone at the removal',
        hasKnownAgentSessionId: true,
        beforeClose: () => undefined,
      },
    ])('gives a session close by its own file when a sibling closed whose id is known: $how', async ({ hasKnownAgentSessionId, beforeClose }) => {
      startCodex('a');
      startOther('x', 'codex', '/project', hasKnownAgentSessionId);
      prompted.add('x');
      beforeClose();
      close('x');
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds].filter(([sessionId]) => sessionId === 'a')).toEqual([['a', 'a-id']]);
      expect(dropWarnings()).toEqual([]);
    });

    // The scan was cleared to take the file, and a sibling got that id before the result arrived.
    it('still drops a match the scan was cleared to take when a registered sibling came to hold that id', async () => {
      startCodex('b');
      await vi.advanceTimersByTimeAsync(61_000);
      existingSessions.add('a');
      prompted.add('a');
      let askedAboutFile: boolean | undefined;
      judged.init(
        'a',
        makeAdapter({
          fromFilesystem: async (options: ScanOptions) => {
            askedAboutFile = options.mayBeAnotherSessions?.({
              agentSessionId: 'shared-id',
              startedAt: new Date(options.spawnedAt.getTime() + 300),
            });
            capturedIds.set('b', 'shared-id');
            return 'shared-id';
          },
          filesystemMatchWithinSpawnWindow: true,
          conversationStartsAtFirstPrompt: true,
        }),
        '/project',
        'codex',
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(askedAboutFile).toBe(false);
      expect(capturedIds.has('a')).toBe(false);
      expect(dropWarnings()).toHaveLength(1);
      expect(dropWarnings()[0]).toContain('already holds it');
    });

    // A file may be stamped up to one second before the sibling's spawn and still be the sibling's.
    it.each([
      { offsetMs: -1_000, taken: false },
      { offsetMs: -1_001, taken: true },
    ])('with a file stamped $offsetMs ms from a prompted sibling\'s spawn, taken is $taken', async ({ offsetMs, taken }) => {
      startCodex('a');
      await vi.advanceTimersByTimeAsync(2_000);
      startOther('b', 'codex', '/project');
      prompted.add('a');
      prompted.add('b');
      files.push({ id: 'a-id', stampedAt: spawnedAtOf.get('b')! + offsetMs });
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual(taken ? [['a', 'a-id']] : []);
    });

    it('says nothing of a file whose only blocker is a sibling nobody prompted, on the pass that first sees it, and takes it on the next', async () => {
      startCodex('a');
      startCodex('b');
      firstTurn('a');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(capturedIds.size).toBe(0);
      expect(dropWarnings()).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect([...capturedIds]).toEqual([['a', 'a-id']]);
      expect(dropWarnings()).toEqual([]);
    });

    // A closed sibling may still write for the kill's grace unless its PTY had exited by then.
    it.each([
      { exited: false, offsetMs: KILL_GRACE_MS, taken: false },
      { exited: false, offsetMs: KILL_GRACE_MS + 1, taken: true },
      { exited: true, offsetMs: 0, taken: false },
      { exited: true, offsetMs: 1, taken: true },
    ])('with the sibling\'s PTY exited $exited, a file stamped $offsetMs ms after its close is taken: $taken', async ({ exited, offsetMs, taken }) => {
      startCodex('a');
      startCodex('b');
      prompted.add('a');
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(10_000);
      if (exited) judged.noteExited('b');
      close('b');
      files.push({ id: 'a-id', stampedAt: Date.now() + offsetMs });
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual(taken ? [['a', 'a-id']] : []);
    });

    // A closed sibling's row is gone, so when its shell ran the typed line is what was read at the
    // close. A slow shell launches its agent long after the spawn, close to a session started then.
    it.each([
      { line: 'ran 100 s after its spawn', lineRanAfterMs: 100_000, closedAfterMs: 130_000 },
      // It launched by its close, if at all, however long the scan goes on after that.
      { line: 'was never seen to run', lineRanAfterMs: null, closedAfterMs: 105_000 },
    ])('never takes the file of a closed sibling whose line $line', async ({ lineRanAfterMs, closedAfterMs }) => {
      const lineRanAt = new Map<string, number>();
      judged = makeJudged((sessionId) => (existingSessions.has(sessionId) ? lineRanAt.get(sessionId) ?? null : null));
      const startedAt = Date.now();
      startCodex('b');
      prompted.add('b');
      await vi.advanceTimersByTimeAsync(100_000);
      startCodex('a');
      prompted.add('a');
      if (lineRanAfterMs !== null) lineRanAt.set('b', startedAt + lineRanAfterMs);
      await vi.advanceTimersByTimeAsync(closedAfterMs - 100_000);
      close('b');
      // Past the time a line is still watched for, counted from b's spawn.
      await vi.advanceTimersByTimeAsync(20_000);
      files.push({ id: 'b-id', stampedAt: startedAt + 100_300 });
      await vi.advanceTimersByTimeAsync(5_000);
      expect([...capturedIds]).toEqual([]);
    });

    // A distro's clock can drift from this computer's, so a stamp there cannot be compared.
    it('hands a session in a WSL distro no such question', () => {
      existingSessions.add('s1');
      const scan = vi.fn().mockReturnValue(new Promise(() => undefined));
      judged.init('s1', makeAdapter({ fromFilesystem: scan }), '/project', 'codex', false, { kind: 'wsl', distro: 'Ubuntu' } as StoredCliTarget);
      expect((scan.mock.calls[0][0] as ScanOptions).mayBeAnotherSessions).toBeUndefined();
    });
  });

  describe('diagnostic timer', () => {
    it('warns after 30s when no capture fired', () => {
      manager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'claude');
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).toHaveBeenCalled();
      const message = warnSpy.mock.calls[0]?.[0] as string;
      expect(message).toContain('claude session ID not captured');
    });

    it('does NOT warn when capture happened before the timeout', () => {
      manager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'claude');
      capturedIds.set('s1', 'already');
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does NOT arm the timer for adapters without a session-ID strategy', () => {
      manager.init('s1', { runtime: {} } as unknown as AgentParser, '/cwd', 'unknown');
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('clearDiagnostic cancels the pending warning', () => {
      manager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'claude');
      manager.clearDiagnostic('s1');
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does NOT arm the timer when hasKnownAgentSessionId=true (caller-owned UUID)', () => {
      // Adapters like Qwen and Kimi pass --session-id <uuid> at spawn time.
      // The agent's session ID is fixed by us, so the "not captured" warning
      // would be a false positive. spawn-flow signals this via the flag.
      manager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'qwen', true);
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('the outcome of a session past the window', () => {
    function managerWithOutcomes(): { outcomeManager: SessionIdManager; windowPassed: ReturnType<typeof vi.fn>; outcomes: ReturnType<typeof vi.fn> } {
      const windowPassed = vi.fn();
      const outcomes = vi.fn();
      const outcomeManager = new SessionIdManager({
        hasAgentSessionId: (id) => capturedIds.has(id),
        notifyAgentSessionId: (id, capturedId, source) => {
          capturedIds.set(id, capturedId);
          capturedSources.set(id, source);
        },
        sessionExists: (id) => existingSessions.has(id),
        agentSessionIdOf: (id) => capturedIds.get(id) ?? null,
        onCaptureWindowPassed: windowPassed,
        onCaptureOutcome: outcomes,
      });
      return { outcomeManager, windowPassed, outcomes };
    }

    it('names what the folder scan did: a match another session could own is dropped', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('other');
      existingSessions.add('s1');
      outcomeManager.init('other', makeAdapter({ fromFilesystem: async () => null }), '/shared', 'codex');
      outcomeManager.init('s1', makeAdapter({ fromFilesystem: async () => 'found-id' }), '/shared', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      outcomeManager.removeSession('s1');

      // The outcome carries when it was settled, so the report needs no clock of its own.
      expect(outcomes).toHaveBeenCalledWith('s1', { kind: 'never', settledBy: 'removed', settledAt: Date.now(), filesystemScan: 'dropped' });
    });

    it('names a scan that failed, and one still polling', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('failed');
      existingSessions.add('polling');
      outcomeManager.init('failed', makeAdapter({ fromFilesystem: async () => { throw new Error('EACCES'); } }), '/a', 'codex');
      outcomeManager.init('polling', makeAdapter({ fromFilesystem: () => new Promise(() => undefined) }), '/b', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      outcomeManager.removeSession('failed');
      outcomeManager.removeSession('polling');

      expect(outcomes.mock.calls.map((call) => [call[0], call[1].filesystemScan])).toEqual([['failed', 'failed'], ['polling', 'pending']]);
    });

    // A status write with no id marks hasAgentSessionId true, so only
    // agentSessionIdOf says whether an id is actually held.
    it('treats a session as having no id when hasAgentSessionId is true but agentSessionIdOf is null', async () => {
      const windowPassed = vi.fn();
      const outcomes = vi.fn();
      const flagOnlyManager = new SessionIdManager({
        hasAgentSessionId: () => true,
        notifyAgentSessionId: () => undefined,
        sessionExists: () => true,
        agentSessionIdOf: () => null,
        onCaptureWindowPassed: windowPassed,
        onCaptureOutcome: outcomes,
      });
      flagOnlyManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(windowPassed).toHaveBeenCalledWith('s1');

      flagOnlyManager.removeSession('s1');
      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(outcomes).toHaveBeenCalledWith('s1', { kind: 'never', settledBy: 'removed', settledAt: Date.now(), filesystemScan: 'none' });
    });

    it('records an empty folder scan on the never outcome', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      outcomeManager.init('s1', makeAdapter({ fromFilesystem: async () => null }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      outcomeManager.removeSession('s1');

      expect(outcomes).toHaveBeenCalledWith('s1', { kind: 'never', settledBy: 'removed', settledAt: Date.now(), filesystemScan: 'empty' });
    });

    it('records a found folder scan on the never outcome when the id was not accepted', async () => {
      const windowPassed = vi.fn();
      const outcomes = vi.fn();
      const refusingManager = new SessionIdManager({
        hasAgentSessionId: () => true,
        notifyAgentSessionId: () => undefined,
        sessionExists: () => true,
        agentSessionIdOf: () => null,
        onCaptureWindowPassed: windowPassed,
        onCaptureOutcome: outcomes,
      });
      refusingManager.init('s1', makeAdapter({ fromFilesystem: async () => 'found-id' }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      refusingManager.removeSession('s1');

      expect(outcomes).toHaveBeenCalledWith('s1', { kind: 'never', settledBy: 'removed', settledAt: Date.now(), filesystemScan: 'found' });
    });

    it('records a found folder scan on a late outcome', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      let resolveScan: (capturedId: string | null) => void = () => undefined;
      const scan = new Promise<string | null>((resolve) => { resolveScan = resolve; });
      outcomeManager.init('s1', makeAdapter({ fromFilesystem: () => scan }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      resolveScan('late-id');
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedIds.get('s1')).toBe('late-id');
      expect(capturedSources.get('s1')).toBe('filesystem');
      outcomeManager.noteCaptured('s1', 'filesystem');

      expect(outcomes).toHaveBeenCalledTimes(1);
      // When it was captured, and how long after the spawn: the report counts from the first prompt with the one, and buckets the other.
      expect(outcomes.mock.calls[0][1]).toEqual({ kind: 'late', capturedAfterMs: 31_000, capturedAt: Date.now(), capturedBy: 'filesystem', filesystemScan: 'found' });
    });

    it('settles an earlier spawn under the same id on init, so its ceiling never fires for the new spawn', async () => {
      const { outcomeManager, windowPassed, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      outcomeManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(windowPassed).toHaveBeenCalledTimes(1);
      expect(outcomes).not.toHaveBeenCalled();

      // Respawn under the same id with no removeSession in between.
      outcomeManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(outcomes).toHaveBeenCalledWith('s1', { kind: 'never', settledBy: 'removed', settledAt: Date.now(), filesystemScan: 'none' });

      // The second spawn started 31 s after the first, so its own ceiling lands
      // 31 s after the first spawn's. Step across the first spawn's ceiling: any
      // outcome inside that span can only be the old ceiling firing on the new
      // spawn, which is now past its own window and held.
      const secondSpawnOffsetMs = 31_000;
      outcomes.mockClear();
      await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS - secondSpawnOffsetMs - 1_000);
      expect(outcomes).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(outcomes).not.toHaveBeenCalled();
    });

    it('holds nothing and arms nothing without the callbacks, as in the pty host', async () => {
      existingSessions.add('s1');
      manager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(vi.getTimerCount()).toBe(0);
      manager.noteCaptured('s1', 'output');
      manager.removeSession('s1');
    });

    it('reports a session that holds an id but never called noteCaptured as late at the ceiling, once', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      outcomeManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      capturedIds.set('s1', 'quiet-id');
      await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS);

      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(outcomes.mock.calls[0][0]).toBe('s1');
      // No path said it delivered the id, so the report cannot name one.
      expect(outcomes.mock.calls[0][1]).toMatchObject({ kind: 'late', capturedBy: 'unknown' });
      outcomeManager.removeSession('s1');
      expect(outcomes).toHaveBeenCalledTimes(1);
    });

    it('reports a session that holds an id but never called noteCaptured as late when removed, once', async () => {
      const { outcomeManager, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      outcomeManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      await vi.advanceTimersByTimeAsync(31_000);
      capturedIds.set('s1', 'quiet-id');
      outcomeManager.removeSession('s1');
      await vi.advanceTimersByTimeAsync(SessionIdManager.CAPTURE_CEILING_MS);

      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(outcomes.mock.calls[0][1].kind).toBe('late');
    });

    it('ignores a filesystem scan result from a spawn since replaced under the same id', async () => {
      existingSessions.add('s1');
      let resolveFirstScan: (capturedId: string | null) => void = () => undefined;
      const firstScan = new Promise<string | null>((resolve) => { resolveFirstScan = resolve; });
      manager.init('s1', makeAdapter({ fromFilesystem: () => firstScan }), '/cwd', 'codex');
      manager.removeSession('s1');
      manager.init('s1', makeAdapter({ fromFilesystem: () => new Promise(() => undefined) }), '/cwd', 'codex');

      resolveFirstScan('stale-id');
      await vi.advanceTimersByTimeAsync(0);

      expect(capturedIds.has('s1')).toBe(false);
    });

    it('says nothing of a capture before the window', async () => {
      const { outcomeManager, windowPassed, outcomes } = managerWithOutcomes();
      existingSessions.add('s1');
      outcomeManager.init('s1', makeAdapter({ fromOutput }), '/cwd', 'codex');
      capturedIds.set('s1', 'early-id');
      outcomeManager.noteCaptured('s1', 'output');
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(windowPassed).not.toHaveBeenCalled();
      expect(outcomes).not.toHaveBeenCalled();
    });
  });

  describe('removeSession', () => {
    it('clears timer and drops scanner state', () => {
      const adapter = makeAdapter({ fromOutput });
      manager.init('s1', adapter, '/cwd', 'claude');
      manager.onData('s1', 'session id: 019d60ac-b67c-7a22-bcbb', adapter);
      manager.removeSession('s1');
      vi.advanceTimersByTime(30_000);
      expect(warnSpy).not.toHaveBeenCalled();
      // Scanner was dropped, so the tail alone won't match
      manager.onData('s1', '-af55c8295c38\n', adapter);
      expect(capturedIds.has('s1')).toBe(false);
    });
  });
});
