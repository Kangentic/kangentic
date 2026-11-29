/**
 * Agent-session-id capture gating in SessionTelemetry.
 *
 * The status-file channel (Claude's statusline -> status.json) is the
 * authoritative, continuous id-report channel: its payload carries the CURRENT
 * session id on every write, so a mid-session move (the user runs /clear,
 * Claude Code continues under a brand-new id) re-reports here.
 *
 * Every parser in this file lacks `statusFile.parseSessionStart`, so these
 * cases pin the channel as such an adapter sees it: every id change is a
 * switch. An adapter that declares it (Claude) switches only once a
 * SessionStart hook that moves the conversation named the id, because more
 * than one process can write one status file; that gate is pinned in
 * session-telemetry-conversation-switch.test.ts.
 *
 * Contract pinned by this file:
 *  - The status-file channel is CHANGE-SENSITIVE: it fires onAgentSessionId on
 *    the first id-bearing write and again whenever the reported id CHANGES,
 *    never on same-id churn (status.json rewrites every ~10s).
 *  - The PTY-output channel (notifyAgentSessionId) and the hook channel
 *    (captureHookSessionIds) stay strictly ONE-SHOT: multi-shot output capture
 *    would reintroduce the OpenCode stale-flag-echo poisoning bug (a PSReadLine
 *    autosuggestion echoing a stale `--session <uuid>` re-captured mid-session).
 *  - A capture on any channel closes the one-shot channels; only the status
 *    file may later revise the id.
 *
 * Test tier: Unit (vitest, no Electron, no processes).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { ActivityDetection } from '../../src/shared/types';
import type { AgentParser, SessionUsage } from '../../src/shared/types';
import { AntigravityStatusParser } from '../../src/main/agent/adapters/antigravity/status-parser';

interface CapturedId {
  sessionId: string;
  agentReportedId: string;
}

function makeTelemetry(captured: CapturedId[]): SessionTelemetry {
  return new SessionTelemetry(
    {
      onUsageChange: () => {},
      onActivityChange: () => {},
      onEvent: () => {},
      onIdleTimeout: () => {},
      onPlanExit: () => {},
      onPRCandidate: () => {},
      onAgentSessionId: (sessionId, agentReportedId) => {
        captured.push({ sessionId, agentReportedId });
      },
      requestSuspend: () => {},
      isSessionRunning: () => true,
    },
    { disableBgShellWatcher: true },
  );
}

function statusUsage(agentSessionId?: string): SessionUsage {
  return {
    sessionId: agentSessionId,
    contextWindow: {
      usedPercentage: 10,
      usedTokens: 100_000,
      cacheTokens: 0,
      totalInputTokens: 100_000,
      totalOutputTokens: 500,
      contextWindowSize: 1_000_000,
    },
    cost: { totalCostUsd: 0.05, totalDurationMs: 500 },
    model: { id: 'claude-opus-4-8', displayName: 'Opus 4.8' },
  };
}

/**
 * Minimal parser exposing only what captureHookSessionIds consumes
 * (runtime.sessionId.fromHook). The remaining AgentParser surface is
 * irrelevant to the gate under test.
 */
function makeHookCaptureParser(): AgentParser {
  const partial = {
    detectFirstOutput: () => false,
    runtime: {
      activity: ActivityDetection.hooks(),
      sessionId: {
        fromHook: (hookContext: string): string | null => {
          const parsed = JSON.parse(hookContext) as { session_id?: string };
          return parsed.session_id ?? null;
        },
      },
    },
  };
  return partial as unknown as AgentParser;
}

function sessionStartLine(agentSessionId: string): string {
  return JSON.stringify({
    ts: 1,
    type: 'session_start',
    hookContext: JSON.stringify({ session_id: agentSessionId }),
  });
}

// Sentry DESKTOP-4J: an agy session whose hooks were silent got its id only from the shutdown
// summary, minutes late. Its status line names the ACTIVE conversation, which may move to a
// subagent view or a side question, so it is taken only as the first capture, through the real
// Antigravity parser.
describe('SessionTelemetry: a first-capture-only status id (Antigravity)', () => {
  const firstId = '11111111-1111-4111-8111-111111111111';
  const laterId = '22222222-2222-4222-8222-222222222222';
  let captured: Array<CapturedId & { source: string }>;
  let rowId: string | null;
  let telemetry: SessionTelemetry;

  function agyStatus(conversationId: string): SessionUsage {
    const usage = AntigravityStatusParser.parseStatus(JSON.stringify({
      model: { id: 'gemini-3.5-flash', display_name: 'Gemini 3.5 Flash' },
      conversation_id: conversationId,
    }));
    if (!usage) throw new Error('the parser read no usage');
    return usage;
  }

  beforeEach(() => {
    captured = [];
    rowId = null;
    telemetry = new SessionTelemetry(
      {
        onUsageChange: () => {},
        onActivityChange: () => {},
        onEvent: () => {},
        onIdleTimeout: () => {},
        onPlanExit: () => {},
        onPRCandidate: () => {},
        onAgentSessionId: (sessionId, agentReportedId, options) => {
          captured.push({ sessionId, agentReportedId, source: options.source });
          rowId = agentReportedId;
        },
        agentSessionIdOf: () => rowId,
        requestSuspend: () => {},
        isSessionRunning: () => true,
      },
      { disableBgShellWatcher: true },
    );
    telemetry.initSession('s1');
  });

  afterEach(() => {
    telemetry.dispose();
  });

  it('adopts the first id, under its own source, and ignores a later different one', () => {
    telemetry.processStatusUpdate('s1', agyStatus(firstId));
    telemetry.processStatusUpdate('s1', agyStatus(firstId));
    telemetry.processStatusUpdate('s1', agyStatus(laterId));
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: firstId, source: 'status_first' }]);
    expect(telemetry.hasAgentSessionId('s1')).toBe(true);
  });

  it('never replaces an id the row holds from its spawn (a resume)', () => {
    rowId = firstId;
    telemetry.processStatusUpdate('s1', agyStatus(laterId));
    expect(captured).toEqual([]);
  });

  it('never replaces an id a hook captured first', () => {
    telemetry.initSession('s2', makeHookCaptureParser());
    telemetry.captureHookSessionIds('s2', [sessionStartLine(firstId)]);
    telemetry.processStatusUpdate('s2', agyStatus(laterId));
    expect(captured.map((entry) => [entry.agentReportedId, entry.source])).toEqual([[firstId, 'hook']]);
  });

  function telemetryWith(
    agentSessionIdOf: ((sessionId: string) => string | null) | undefined,
    sink: Array<CapturedId & { source: string }>,
  ): SessionTelemetry {
    return new SessionTelemetry(
      {
        onUsageChange: () => {},
        onActivityChange: () => {},
        onEvent: () => {},
        onIdleTimeout: () => {},
        onPlanExit: () => {},
        onPRCandidate: () => {},
        onAgentSessionId: (sessionId, agentReportedId, options) => {
          sink.push({ sessionId, agentReportedId, source: options.source });
        },
        ...(agentSessionIdOf ? { agentSessionIdOf } : {}),
        requestSuspend: () => {},
        isSessionRunning: () => true,
      },
      { disableBgShellWatcher: true },
    );
  }

  it('never adopts over an id already reported, even when the row lookup answers none', () => {
    const sink: Array<CapturedId & { source: string }> = [];
    const alwaysNull = telemetryWith(() => null, sink);
    alwaysNull.initSession('s3', makeHookCaptureParser());
    alwaysNull.captureHookSessionIds('s3', [sessionStartLine(firstId)]);
    alwaysNull.processStatusUpdate('s3', agyStatus(laterId));
    expect(sink.map((entry) => [entry.agentReportedId, entry.source])).toEqual([[firstId, 'hook']]);
    alwaysNull.dispose();
  });

  it('adopts nothing when the host has no agentSessionIdOf callback (fails closed)', () => {
    const sink: Array<CapturedId & { source: string }> = [];
    const noLookup = telemetryWith(undefined, sink);
    noLookup.initSession('s4');
    noLookup.processStatusUpdate('s4', agyStatus(firstId));
    expect(sink).toEqual([]);
    noLookup.dispose();
  });

  it('does not adopt an empty first-capture id', () => {
    const usage: SessionUsage = { ...agyStatus(firstId), firstCaptureSessionId: '' };
    telemetry.processStatusUpdate('s1', usage);
    expect(captured).toEqual([]);
  });
});

describe('SessionTelemetry: status-file channel id capture is change-sensitive', () => {
  let captured: CapturedId[];
  let telemetry: SessionTelemetry;

  beforeEach(() => {
    captured = [];
    telemetry = makeTelemetry(captured);
    telemetry.initSession('s1');
  });

  afterEach(() => {
    telemetry.dispose();
  });

  it('fires once on the first id-bearing status write', () => {
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
    expect(telemetry.hasAgentSessionId('s1')).toBe(true);
  });

  it('does not re-fire on same-id status churn', () => {
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toHaveLength(1);
  });

  it('RE-fires when the status file reports a DIFFERENT id (mid-session fork, e.g. /clear)', () => {
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-b'));
    expect(captured).toEqual([
      { sessionId: 's1', agentReportedId: 'agent-id-a' },
      { sessionId: 's1', agentReportedId: 'agent-id-b' },
    ]);
    // A second fork keeps working (repeated /clear).
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-c'));
    expect(captured).toHaveLength(3);
    expect(captured[2].agentReportedId).toBe('agent-id-c');
    expect(telemetry.hasAgentSessionId('s1')).toBe(true);
  });

  it('a first status write WITHOUT a session id does not consume the capture', () => {
    telemetry.processStatusUpdate('s1', statusUsage(undefined));
    expect(captured).toHaveLength(0);
    // Legacy semantics preserved: the session counts as "checked" (this gates
    // the SessionIdManager diagnostic timer and output scanning).
    expect(telemetry.hasAgentSessionId('s1')).toBe(true);
    // A later id-bearing write still captures.
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
  });

  it('removeSession resets the channel so a reused id would capture fresh', () => {
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.removeSession('s1');
    telemetry.initSession('s1');
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toHaveLength(2);
  });
});

describe('SessionTelemetry: each capture channel names its source', () => {
  type CaptureOptions = { source: string; conversationMoved?: boolean; inferred?: boolean };
  let optionsSeen: CaptureOptions[];
  let telemetry: SessionTelemetry;

  beforeEach(() => {
    optionsSeen = [];
    telemetry = new SessionTelemetry(
      {
        onUsageChange: () => {},
        onActivityChange: () => {},
        onEvent: () => {},
        onIdleTimeout: () => {},
        onPlanExit: () => {},
        onPRCandidate: () => {},
        onAgentSessionId: (_sessionId, _agentReportedId, options) => {
          optionsSeen.push(options);
        },
        requestSuspend: () => {},
        isSessionRunning: () => true,
      },
      { disableBgShellWatcher: true },
    );
  });

  afterEach(() => {
    telemetry.dispose();
  });

  it('a status write reports source status', () => {
    telemetry.initSession('s1');
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(optionsSeen).toEqual([{ source: 'status' }]);
  });

  it('a hook capture reports source hook', () => {
    telemetry.initSession('s1', makeHookCaptureParser());
    telemetry.captureHookSessionIds('s1', [sessionStartLine('agent-id-a')]);
    expect(optionsSeen).toEqual([{ source: 'hook' }]);
  });

  it('an inferred id reports source index and inferred', () => {
    telemetry.initSession('s1');
    telemetry.notifyInferredAgentSessionId('s1', 'guessed-id');
    expect(optionsSeen).toEqual([{ source: 'index', inferred: true }]);
  });

  it('notifyAgentSessionId passes the source it was given through', () => {
    telemetry.initSession('s1');
    telemetry.notifyAgentSessionId('s1', 'agent-id-a', 'scrollback');
    expect(optionsSeen).toEqual([{ source: 'scrollback' }]);
  });
});

describe('SessionTelemetry: one-shot channels stay one-shot and close after a status capture', () => {
  let captured: CapturedId[];
  let telemetry: SessionTelemetry;

  beforeEach(() => {
    captured = [];
    telemetry = makeTelemetry(captured);
  });

  afterEach(() => {
    telemetry.dispose();
  });

  it('notifyAgentSessionId (PTY output) fires once and never again', () => {
    telemetry.initSession('s1');
    telemetry.notifyAgentSessionId('s1', 'pty-id-a', 'output');
    telemetry.notifyAgentSessionId('s1', 'pty-id-b', 'output');
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'pty-id-a' }]);
  });

  it('after a status capture, notifyAgentSessionId does not fire (poisoning pin)', () => {
    telemetry.initSession('s1');
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.notifyAgentSessionId('s1', 'stale-echoed-id', 'output');
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
  });

  it('after a status capture, captureHookSessionIds is inert', () => {
    telemetry.initSession('s1', makeHookCaptureParser());
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    telemetry.captureHookSessionIds('s1', [sessionStartLine('hook-id-c')]);
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
  });

  it('a hook capture seeds the status channel: same-id status is quiet, a fork still fires', () => {
    telemetry.initSession('s1', makeHookCaptureParser());
    telemetry.captureHookSessionIds('s1', [sessionStartLine('agent-id-a')]);
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
    // The first statusline write reports the SAME id the hook already
    // delivered: no redundant re-fire.
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toHaveLength(1);
    // A later fork (different id) still fires through the status channel.
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-b'));
    expect(captured).toHaveLength(2);
    expect(captured[1].agentReportedId).toBe('agent-id-b');
  });

  it('a PTY-output capture (notifyAgentSessionId) seeds the status channel: same-id status is quiet, a fork still fires', () => {
    // Mirrors the hook-capture-seeds test above, but for the OTHER one-shot
    // channel: notifyAgentSessionId is called by SessionManager when an
    // adapter's runtime.sessionId.fromOutput scrapes the id from raw PTY
    // output. It seeds lastReportedAgentSessionIds the same way the hook
    // channel does (see the `// Seed the status channel's change detection`
    // comment in notifyAgentSessionId), so a same-id status write is quiet
    // and only a genuine fork re-fires.
    telemetry.initSession('s1');
    telemetry.notifyAgentSessionId('s1', 'agent-id-a', 'output');
    expect(captured).toEqual([{ sessionId: 's1', agentReportedId: 'agent-id-a' }]);
    // The first statusline write reports the SAME id the PTY-output channel
    // already delivered: no redundant re-fire.
    // Red: commenting out the `this.lastReportedAgentSessionIds.set(...)`
    // seed line inside notifyAgentSessionId makes this re-fire (length 2).
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-a'));
    expect(captured).toHaveLength(1);
    // A later fork (different id) still fires through the status channel.
    telemetry.processStatusUpdate('s1', statusUsage('agent-id-b'));
    expect(captured).toHaveLength(2);
    expect(captured[1].agentReportedId).toBe('agent-id-b');
  });
});
