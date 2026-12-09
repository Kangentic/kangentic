/**
 * The Kilo CLI adapter (`src/main/agent/adapters/kilo/`).
 *
 * Two fixtures come from a real Kilo CLI 7.8.40, run on Windows through a
 * scratch wrapper against a stub model provider:
 *
 * - `tests/fixtures/kilo-models-verbose-7.8.40.txt` is `kilo models --verbose`
 *   output, signed out and trimmed to three models. Its `stub/stub-model` block
 *   is the probe's stub provider; the two `kilo/aion-labs/...` blocks are Kilo
 *   gateway models, listed with no sign-in. It is replayed through
 *   `parseOpenCodeModels`, the reader the adapter's model picker uses.
 * - `tests/fixtures/kilo-plugin-events-7.8.40.json` is what the packaged
 *   OpenCode activity plugin wrote while Kilo ran it. `planTurn` and
 *   `permissionWait` are replayed by key through the adapter's event parser into
 *   the real activity engine. The three `planFollowup*` captures (a `plan_exit`,
 *   then Kilo's "Ready to implement?" question answered each way) are replayed
 *   into the real `SessionTelemetry`, which holds the plan approval gate, the
 *   plan exit callback that moves the card, the plan-mode trail and the
 *   session id follow.
 * - `tests/fixtures/kilo-7.8.40-resume-missing.txt` is the raw PTY output of
 *   `kilo --session <id>` for an id the scratch `kilo.db` has no row for (exit 1,
 *   before the alternate screen), read by the adapter's startup-failure hooks.
 *
 * Nothing here starts a Kilo CLI: every read is of a fixture or a temp
 * database, and every server is a fake `fetch`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KiloAdapter, kiloAnswerArgs, kiloAnswerEnv } from '../../src/main/agent/adapters/kilo/kilo-adapter';
import { buildKiloCommand, buildKiloEnv, KILO_REMOTE_SESSION_NOT_CREATED } from '../../src/main/agent/adapters/kilo/command-builder';
import { abandonKiloServerSession, createKiloServerSession, kiloServerTarget, probeKiloServer } from '../../src/main/agent/adapters/kilo/remote-client';
import { isKiloSessionId } from '../../src/main/agent/adapters/kilo/session-id';
import { kiloAuthPath, kiloDataDirectory, kiloDbPath } from '../../src/main/agent/adapters/kilo/paths';
import { kiloSupportsAutoApprove } from '../../src/main/agent/adapters/kilo/version';
import { parseOpenCodeModels } from '../../src/main/agent/adapters/opencode/capability-discovery';
import { activityPluginUrl } from '../../src/main/agent/adapters/opencode/command-builder';
import { packagedPluginScript } from '../../src/main/agent/adapters/opencode/hook-manager';
import { loadBetterSqlite3 } from '../../src/main/agent/adapters/opencode/session-history-parser';
import { ActivityEngine } from '../../src/main/activity-engine/engine';
import { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { UserConfigurationError } from '../../src/shared/error-reporting/user-configuration-error';
import { assessResumeConversationWithEvidence, type ResumeLineageRecord } from '../../src/main/transition-engine/resume-conversation-guard';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { ResolvedExecutionTarget, SessionEvent } from '../../src/shared/types';

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const MEASURED = '7.8.40';

function spawnOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/local/bin/kilo',
    taskId: 'task-1',
    cwd: '/work/project',
    permissionMode: 'acceptEdits',
    shell: 'bash',
    ...overrides,
  };
}

const remoteTarget: ResolvedExecutionTarget = {
  url: 'http://10.0.0.5:4096',
  auth: { kind: 'basic', username: '', password: 'server-secret' },
  workingDirectory: '/srv/project',
};

describe('the models fixture', () => {
  it('reads every model `kilo models --verbose` listed, the stub provider and the gateway ones', () => {
    const inventory = parseOpenCodeModels(fs.readFileSync(path.join(FIXTURES, 'kilo-models-verbose-7.8.40.txt'), 'utf8'));
    expect(inventory.models).toContain('stub/stub-model');
    const gateway = inventory.models.filter((model) => model.startsWith('kilo/aion-labs/'));
    expect(gateway).toHaveLength(2);
    expect(inventory.models).toHaveLength(3);
    for (const model of inventory.models) expect(inventory.displayNames[model]).toBeTruthy();
  });
});

describe('the resume-missing fixture', () => {
  const finalOutput = fs.readFileSync(path.join(FIXTURES, 'kilo-7.8.40-resume-missing.txt'), 'utf8');
  const adapter = new KiloAdapter();
  const missingId = 'ses_0000000000000000000000bogus';

  it('names the missing conversation for the id it was told to resume, and no other', () => {
    expect(adapter.namesMissingConversation(finalOutput, missingId)).toBe(true);
    expect(adapter.namesMissingConversation(finalOutput, 'ses_db7ff5f38ffesp2F2Lw6ytkhAm')).toBe(false);
  });

  it('gives the card a sentence for it, and none for other output', () => {
    expect(adapter.describeStartupFailure(finalOutput, 1)).toMatch(/^Kilo CLI found no session to resume \(ses_00000000\)\./);
    expect(adapter.describeStartupFailure('Error: something else\r\n', 1)).toBeNull();
  });

  it('never reads the sentence out of a line that only quotes it', () => {
    const quoted = `> why does it say Error: Session not found: ${missingId}\r\n`;
    expect(adapter.namesMissingConversation(quoted, missingId)).toBe(false);
    expect(adapter.describeStartupFailure(quoted, 1)).toBeNull();
  });
});

describe('the plugin events fixture', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'kilo-plugin-events-7.8.40.json'), 'utf8')) as Record<string, unknown>;
  const adapter = new KiloAdapter();
  let engine: ActivityEngine;
  const sessionId = 'kilo-session';

  beforeEach(() => {
    engine = new ActivityEngine({ onActivityChange() { /* read through getState */ } }, { idleStabilityWindowMs: 0 });
    engine.initSession(sessionId);
  });
  afterEach(() => engine.dispose());

  /** Each line as the status-file watcher reads it: serialized, then the adapter's parser. */
  function replay(key: string, onEvent: (event: SessionEvent) => void): void {
    const lines = fixture[key] as unknown[];
    expect(Array.isArray(lines) && lines.length > 0).toBe(true);
    for (const line of lines) {
      const event = adapter.runtime.statusFile?.parseEvent(JSON.stringify(line));
      expect(event).not.toBeNull();
      engine.processEvent(sessionId, event as SessionEvent);
      onEvent(event as SessionEvent);
    }
  }

  it('planTurn: the hook names the session, the turn runs, and its idle ends it', () => {
    const states: string[] = [];
    let capturedId: string | null = null;
    replay('planTurn', (event) => {
      if (event.type === 'session_start' && event.hookContext) capturedId = adapter.runtime.sessionId?.fromHook?.(event.hookContext) ?? null;
      states.push(`${event.type}:${engine.getState(sessionId)?.activity}`);
    });
    expect(capturedId).toBe('ses_db883e76cffeoowq35O1gTo0JZ');
    expect(states).toContain('tool_start:thinking');
    expect(states.at(-1)).toBe('idle:idle');
  });

  it('permissionWait: the Plan agent\'s approval prompt reads as a permission wait', () => {
    const states: string[] = [];
    replay('permissionWait', (event) => {
      states.push(`${event.type}${event.detail ? `/${event.detail}` : ''}:${engine.getState(sessionId)?.activity}`);
      if (event.detail === 'permission') expect(engine.getState(sessionId)?.permissionWaitKind).toBe('approval');
    });
    expect(states).toContain('idle/permission:permission');
    expect(states.at(-1)).toBe('idle:idle');
  });
});

describe('the plan follow-up: Kilo\'s answer to "Ready to implement?" is the plan\'s approval', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'kilo-plugin-events-7.8.40.json'), 'utf8')) as Record<string, unknown>;
  const sessionId = 'kilo-session';
  let telemetry: SessionTelemetry;
  let planExits: number;
  let turnStarts: string[];
  let capturedIds: Array<{ id: string; moved: boolean }>;
  let spawnedWithId: string | null;

  beforeEach(() => {
    vi.useFakeTimers();
    planExits = 0;
    turnStarts = [];
    capturedIds = [];
    spawnedWithId = null;
    telemetry = new SessionTelemetry(
      {
        onUsageChange: () => {},
        onActivityChange: () => {},
        onEvent: () => {},
        onIdleTimeout: () => {},
        onPlanExit: () => { planExits += 1; },
        onPRCandidate: () => {},
        onAgentSessionId: (_sessionId, agentReportedId, options) => {
          capturedIds.push({ id: agentReportedId, moved: options?.conversationMoved === true });
        },
        agentSessionIdOf: () => spawnedWithId,
        onTurnStarted: (_sessionId, _turnStartedAt, cause) => { turnStarts.push(cause); },
        requestSuspend: () => {},
        isSessionRunning: () => true,
      },
      { disableBgShellWatcher: true },
    );
    telemetry.initSession(sessionId, new KiloAdapter());
  });
  afterEach(() => {
    telemetry.dispose();
    vi.useRealTimers();
  });

  /** Each line the way session-manager hands a batch on: the hooks read raw, the event through the adapter's parser. */
  function replay(key: string, options: { skipFirstSessionStart?: boolean; onEvent?: (event: SessionEvent) => void } = {}): void {
    const adapter = new KiloAdapter();
    let lines = fixture[key] as Array<Record<string, unknown>>;
    if (options.skipFirstSessionStart) lines = lines.slice(1);
    for (const line of lines) {
      const raw = JSON.stringify(line);
      telemetry.captureHookSessionIds(sessionId, [raw]);
      telemetry.noteSessionStartHooks(sessionId, [raw]);
      const event = adapter.runtime.statusFile?.parseEvent(raw) as SessionEvent;
      telemetry.ingestEvents(sessionId, [event]);
      options.onEvent?.(event);
    }
  }

  it('"Continue here" approves the plan: the card moves, the turn restarts, and the session reads out of plan mode', () => {
    const waitKinds: Array<string | undefined> = [];
    const planModes: Array<boolean | null> = [];
    replay('planFollowupContinue', {
      onEvent: (event) => {
        if (event.type === 'idle' && event.detail === 'permission') {
          const reason = telemetry.getActivityReason(sessionId);
          waitKinds.push(reason?.kind === 'permission' ? reason.waitKind : undefined);
        }
        planModes.push(telemetry.reportedPlanMode(sessionId));
      },
    });
    // The follow-up question waits as a plan approval, not a plain question.
    expect(waitKinds).toEqual(['approval']);
    // The prompt to the plan agent reported plan mode; the approval left it.
    expect(planModes).toContain(true);
    expect(telemetry.reportedPlanMode(sessionId)).toBe(false);
    // Kilo's own plan_exit completing is not the approval; the answer is, once.
    expect(planExits).toBe(1);
    expect(turnStarts).toContain('plan-approval');
    // The implementing turn's idle ends it once the engine's idle window passes.
    vi.advanceTimersByTime(10_000);
    expect(telemetry.getSessionActivity(sessionId)).toBe('idle');
  });

  it('"Start new session" approves the plan too, and the session follows Kilo to the new Code session', () => {
    replay('planFollowupNewSession');
    expect(planExits).toBe(1);
    expect(capturedIds).toEqual([
      { id: 'ses_db7ff5f38ffesp2F2Lw6ytkhAm', moved: false },
      { id: 'ses_db7ff5500ffexjntOzj6QiKPuv', moved: true },
    ]);
  });

  it('a resumed session, which writes no session_start of its own, still follows "Start new session"', () => {
    spawnedWithId = 'ses_db7ff5f38ffesp2F2Lw6ytkhAm';
    // The plugin's status.json names no session, and its first write closes the
    // one-shot hook capture, so the move is measured against the spawned id.
    const status = new KiloAdapter().runtime.statusFile!.parseStatus(JSON.stringify({
      kangenticOpenCodeStatus: 1,
      model: { id: 'stub/stub-model', name: 'stub-model' },
      contextLimit: 0,
      context: { input: 1234, output: 56, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      totals: { input: 1234, output: 56, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0,
    }));
    expect(status).not.toBeNull();
    telemetry.processStatusUpdate(sessionId, status!);
    replay('planFollowupNewSession', { skipFirstSessionStart: true });
    expect(capturedIds).toEqual([{ id: 'ses_db7ff5500ffexjntOzj6QiKPuv', moved: true }]);
  });

  it('"Keep refining" approves nothing and the session stays in plan mode', () => {
    replay('planFollowupKeepRefining');
    expect(planExits).toBe(0);
    expect(turnStarts).not.toContain('plan-approval');
    expect(telemetry.reportedPlanMode(sessionId)).toBe(true);
    expect(telemetry.getSessionActivity(sessionId)).toBe('idle');
  });

  it('leaves a question that is not the plan follow-up, and every OpenCode line, as the plugin wrote it', () => {
    const parse = new KiloAdapter().runtime.statusFile!.parseEvent;
    expect(parse(JSON.stringify({ ts: 1, type: 'notification', detail: 'question.replied', questionKey: 'other.question', answerKey: 'plan.followup.answer.continue' })))
      .toEqual({ ts: 1, type: 'notification', detail: 'question.replied' });
    expect(parse(JSON.stringify({ ts: 1, type: 'idle', detail: 'permission', waitKind: 'question' })))
      .toEqual({ ts: 1, type: 'idle', detail: 'permission', waitKind: 'question' });
    expect(parse(JSON.stringify({ ts: 1, type: 'prompt' }))).toEqual({ ts: 1, type: 'prompt' });
    expect(parse(JSON.stringify({ ts: 1, type: 'prompt', agent: 'code' }))).toEqual({ ts: 1, type: 'prompt', planMode: false });
    expect(parse('{"ts":1,"type":"idle"')).toBeNull();
  });
});

describe('buildKiloCommand on this computer', () => {
  it('opens a Plan column in the plan agent with the model and the prompt', () => {
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'plan', model: 'stub/stub-model', prompt: 'look around' }), MEASURED))
      .toBe("/usr/local/bin/kilo --agent plan --model stub/stub-model --prompt 'look around'");
  });

  it('opens Code for acceptEdits and names no agent for the default mode', () => {
    expect(buildKiloCommand(spawnOptions(), MEASURED)).toBe('/usr/local/bin/kilo --agent code');
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'default' }), MEASURED)).toBe('/usr/local/bin/kilo');
    // A shared column's Claude-shaped modes edit, so they open Code: a resume that named
    // no agent would restore Plan, and the plan-boundary restart would repeat on every move.
    for (const permissionMode of ['auto', 'dontAsk'] as const) {
      expect(buildKiloCommand(spawnOptions({ permissionMode, resume: true, sessionId: 'ses_abc' }), MEASURED))
        .toBe('/usr/local/bin/kilo --session ses_abc --agent code');
    }
  });

  it('adds --auto for Code (Auto-approve) on the measured release, on a resume too, and not on an older or unknown one', () => {
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'bypassPermissions' }), MEASURED)).toBe('/usr/local/bin/kilo --auto --agent code');
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'bypassPermissions', resume: true, sessionId: 'ses_abc' }), MEASURED))
      .toBe('/usr/local/bin/kilo --auto --session ses_abc --agent code');
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'bypassPermissions' }), '7.8.39')).toBe('/usr/local/bin/kilo --agent code');
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'bypassPermissions' }), null)).toBe('/usr/local/bin/kilo --agent code');
  });

  it('resumes by id in the column\'s agent and model, with no prompt, since the message is typed in after', () => {
    // A stated agent wins on resume (Plan to Code and back, measured on 7.8.40), so a
    // card moved out of a Plan column resumes able to edit.
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'plan', resume: true, sessionId: 'ses_abc', prompt: 'next' }), MEASURED))
      .toBe('/usr/local/bin/kilo --session ses_abc --agent plan');
    expect(buildKiloCommand(spawnOptions({ resume: true, sessionId: 'ses_abc', model: 'stub/stub-model-2' }), MEASURED))
      .toBe('/usr/local/bin/kilo --session ses_abc --agent code --model stub/stub-model-2');
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'default', resume: true, sessionId: 'ses_abc' }), MEASURED))
      .toBe('/usr/local/bin/kilo --session ses_abc');
  });

  it('names no agent on a resume that keeps the session\'s own, so the agent its last message went to survives a pause', () => {
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'plan', resume: true, sessionId: 'ses_abc', keepSessionPermissionMode: true }), MEASURED))
      .toBe('/usr/local/bin/kilo --session ses_abc');
    // A fresh spawn ignores it: there is no session to keep.
    expect(buildKiloCommand(spawnOptions({ permissionMode: 'plan', keepSessionPermissionMode: true }), MEASURED))
      .toBe('/usr/local/bin/kilo --agent plan');
  });

  it('passes a gateway model id with several slashes whole, and reads it back whole', () => {
    const command = buildKiloCommand(spawnOptions({ model: 'kilo/aion-labs/aion-2.0' }), MEASURED);
    expect(command).toBe('/usr/local/bin/kilo --agent code --model kilo/aion-labs/aion-2.0');
    expect(new KiloAdapter().configuredModelFromCommand(command)?.id).toBe('kilo/aion-labs/aion-2.0');
  });

  it('compares versions by number, not text', () => {
    expect(kiloSupportsAutoApprove('7.10.0')).toBe(true);
    expect(kiloSupportsAutoApprove('8.0.0')).toBe(true);
    expect(kiloSupportsAutoApprove('7.8.4')).toBe(false);
  });
});

describe('buildKiloEnv on this computer', () => {
  it('keeps the TUI off a running daemon and names the packaged plugin and Kangentic\'s server inline', () => {
    const env = buildKiloEnv(spawnOptions({
      eventsOutputPath: '/work/project/.kangentic/sessions/s1/events.jsonl',
      mcpServerEnabled: true,
      mcpServerUrl: 'http://127.0.0.1:9000/mcp',
      mcpServerToken: 'token-1',
    }));
    expect(env?.KILO_NO_DAEMON).toBe('1');
    const config = JSON.parse(env?.KILO_CONFIG_CONTENT ?? '{}') as {
      plugin?: string[];
      mcp?: { kangentic?: { url?: string } };
      agent?: Record<string, { permission: Record<string, string> }>;
    };
    const script = packagedPluginScript(false);
    expect(script).toBeTruthy();
    expect(config.plugin).toEqual([activityPluginUrl(script as string, null)]);
    expect(config.mcp?.kangentic?.url).toBe('http://127.0.0.1:9000/mcp');
    expect(config.agent?.plan.permission).toEqual({ 'kangentic_*': 'allow' });
    expect(config.agent?.ask.permission).toEqual({ 'kangentic_*': 'allow' });
    expect(config.agent?.code).toBeUndefined();
  });

  it('carries no inline config when there is nothing to add', () => {
    expect(buildKiloEnv(spawnOptions())).toEqual({ KILO_NO_DAEMON: '1' });
  });
});

describe('a read-only launch (a workflow\'s own agent)', () => {
  it('runs Kilo\'s Ask agent on every start, a resume that would keep its agent included, and never auto-approves', () => {
    const readOnly = { readOnly: true, permissionMode: 'bypassPermissions' as const };
    expect(buildKiloCommand(spawnOptions({ ...readOnly, prompt: 'plan it' }), MEASURED))
      .toBe("/usr/local/bin/kilo --agent ask --prompt 'plan it'");
    expect(buildKiloCommand(spawnOptions({ ...readOnly, resume: true, sessionId: 'ses_abc', keepSessionPermissionMode: true }), MEASURED))
      .toBe('/usr/local/bin/kilo --session ses_abc --agent ask');
  });

  it('locks Ask: the catch-all and every tool Kilo seals are denied, only reads and Kangentic\'s tools allowed', () => {
    const env = buildKiloEnv(spawnOptions({
      readOnly: true,
      mcpServerEnabled: true,
      mcpServerUrl: 'http://127.0.0.1:9000/mcp',
      mcpServerToken: 'token-1',
    }));
    const config = JSON.parse(env?.KILO_CONFIG_CONTENT ?? '{}') as { agent?: Record<string, { permission: Record<string, string> }> };
    const ask = config.agent?.ask.permission ?? {};
    // Kilo's own `guarded` list at v7.8.40 plus `edit`: what a user's agent.ask.permission
    // reopened in the probe, so each must carry Kangentic's deny to take the user's slot.
    for (const tool of ['*', 'bash', 'edit', 'write', 'task', 'notebook_edit', 'notebook_execute', 'agent_manager', 'repo_clone']) {
      expect(ask[tool]).toBe('deny');
    }
    const allowed = Object.entries(ask).filter(([, action]) => action === 'allow').map(([tool]) => tool);
    expect(allowed.sort()).toEqual(['glob', 'grep', 'kangentic_*', 'list', 'question', 'read', 'webfetch', 'websearch']);
    // The deny of the catch-all comes before every allow, so a new key's allow is not undone by it.
    const keys = Object.keys(ask);
    expect(keys.indexOf('*')).toBeLessThan(Math.min(...allowed.map((tool) => keys.indexOf(tool))));
    expect(config.agent?.plan.permission).toEqual({ 'kangentic_*': 'allow' });
  });

  it('is declared, so the workflow agent asks for it', () => {
    expect(new KiloAdapter().supportsReadOnlyLaunch).toBe(true);
  });
});

describe('remote mode', () => {
  it('attaches to the server-made session in the server folder, with the password only in the env', () => {
    const options = spawnOptions({ executionTarget: remoteTarget, sessionId: 'ses_remote', prompt: 'do it', permissionMode: 'plan' });
    const command = buildKiloCommand(options, MEASURED);
    expect(command).toBe('/usr/local/bin/kilo attach http://10.0.0.5:4096 --dir /srv/project --session ses_remote');
    expect(command).not.toContain('server-secret');
    expect(buildKiloEnv(options)).toEqual({ KILO_SERVER_PASSWORD: 'server-secret' });
  });

  it('passes a username other than the server default with -u', () => {
    const target: ResolvedExecutionTarget = { ...remoteTarget, auth: { kind: 'basic', username: 'ops', password: 'pw' } };
    expect(buildKiloCommand(spawnOptions({ executionTarget: target, sessionId: 'ses_remote' }), MEASURED))
      .toBe('/usr/local/bin/kilo attach http://10.0.0.5:4096 --dir /srv/project -u ops --session ses_remote');
  });

  it('refuses a fresh remote launch the server made no session for, as the user\'s to fix', () => {
    const build = (): string => buildKiloCommand(spawnOptions({ executionTarget: remoteTarget }), MEASURED, 'The folder /srv/project was not found on the Kilo CLI server.');
    expect(build).toThrow(UserConfigurationError);
    expect(build).toThrow('The folder /srv/project was not found on the Kilo CLI server.');
    expect(() => buildKiloCommand(spawnOptions({ executionTarget: remoteTarget }), MEASURED)).toThrow(KILO_REMOTE_SESSION_NOT_CREATED);
  });

  it('fills in the server default username for a request', () => {
    const target = kiloServerTarget(remoteTarget);
    expect(target.auth).toEqual({ kind: 'basic', username: 'kilo', password: 'server-secret' });
  });
});

describe('createKiloServerSession', () => {
  interface Call { url: string; method: string; authorization: string | undefined; body: string | undefined }

  function fakeServer(answers: Record<string, { status: number; body?: unknown }>): { fetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method: init?.method ?? 'GET', authorization: headers.Authorization, body: init?.body as string | undefined });
      const route = Object.keys(answers).find((key) => new URL(url).pathname.endsWith(key));
      const answer = route ? answers[route] : { status: 404 };
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
    }) as typeof fetch;
    return { fetch: fetchImpl, calls };
  }

  it('checks the folder, makes the session there, and starts its first turn in the column\'s agent with no model', async () => {
    const server = fakeServer({ '/file': { status: 200, body: [] }, '/session': { status: 200, body: { id: 'ses_new' } }, '/prompt_async': { status: 204 } });
    const created = await createKiloServerSession(remoteTarget, { permissionMode: 'plan', prompt: 'Plan the work' }, server.fetch);
    expect(created).toEqual({ sessionId: 'ses_new', failure: null });
    expect(server.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /file', 'POST /session', 'POST /session/ses_new/prompt_async',
    ]);
    for (const call of server.calls) {
      expect(new URL(call.url).searchParams.get('directory')).toBe('/srv/project');
      expect(call.authorization).toBe(`Basic ${Buffer.from('kilo:server-secret').toString('base64')}`);
    }
    expect(JSON.parse(server.calls[2].body ?? '{}')).toEqual({ agent: 'plan', parts: [{ type: 'text', text: 'Plan the work' }] });
  });

  it('makes no turn when the launch has no prompt', async () => {
    const server = fakeServer({ '/file': { status: 200, body: [] }, '/session': { status: 200, body: { id: 'ses_new' } } });
    expect(await createKiloServerSession(remoteTarget, { permissionMode: 'acceptEdits', prompt: undefined }, server.fetch))
      .toEqual({ sessionId: 'ses_new', failure: null });
    expect(server.calls).toHaveLength(2);
  });

  it('names a folder the server does not have, and makes no session in it', async () => {
    const server = fakeServer({ '/file': { status: 500 } });
    const created = await createKiloServerSession(remoteTarget, { permissionMode: 'plan', prompt: 'x' }, server.fetch);
    expect(created.sessionId).toBeNull();
    expect(created.failure).toContain('/srv/project');
    expect(server.calls).toHaveLength(1);
  });

  it('says a refused password apart from a missing folder', async () => {
    const server = fakeServer({ '/file': { status: 401 } });
    const created = await createKiloServerSession(remoteTarget, undefined, server.fetch);
    expect(created.failure).toMatch(/username or password/);
  });

  it('answers an unreachable server with a reason, never a throw', async () => {
    const failing = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    const created = await createKiloServerSession(remoteTarget, undefined, failing);
    expect(created).toEqual({ sessionId: null, failure: 'The Kilo CLI server could not be reached. Check its URL with Test connection.' });
  });

  it('Test connection asks health as the server default user', async () => {
    const server = fakeServer({ '/global/health': { status: 200, body: { healthy: true, version: '7.8.40' } } });
    expect(await probeKiloServer({ url: remoteTarget.url, auth: remoteTarget.auth }, server.fetch)).toEqual({ reachable: true, version: '7.8.40' });
    expect(server.calls[0].authorization).toBe(`Basic ${Buffer.from('kilo:server-secret').toString('base64')}`);
  });
});

describe('KiloAdapter remote session lifecycle', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a local spawn is not asked for an id', async () => {
    expect(await new KiloAdapter().createSessionId('/bin/kilo', '/work/project')).toEqual({ agentSessionId: null, outcome: 'not_asked' });
  });

  it('a failed server session refuses the launch with the server\'s reason', async () => {
    vi.stubGlobal('fetch', (async () => new Response(null, { status: 500 })) as typeof fetch);
    const adapter = new KiloAdapter();
    const creation = await adapter.createSessionId('/bin/kilo', '/work/project', null, remoteTarget, { permissionMode: 'plan', prompt: 'x' });
    expect(creation).toEqual({ agentSessionId: null, outcome: 'failed' });
    expect(() => adapter.buildCommand(spawnOptions({ cwd: '/work/project', executionTarget: remoteTarget })))
      .toThrow('The folder /srv/project was not found on the Kilo CLI server.');
  });
});

describe('abandoning a server session a spawn made and then stopped before attaching', () => {
  afterEach(() => vi.unstubAllGlobals());

  interface Call { url: string; method: string; authorization: string | undefined }

  function recordingFetch(behaviour: 'ok' | 'reject'): { fetch: typeof fetch; calls: Call[] } {
    const calls: Call[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), method: init?.method ?? 'GET', authorization: headers.Authorization });
      if (behaviour === 'reject') throw new TypeError('fetch failed');
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    return { fetch: fetchImpl, calls };
  }

  const kiloBasic = `Basic ${Buffer.from('kilo:server-secret').toString('base64')}`;

  // Red: dropping the abort request, swapping the two, or sending the folder unencoded fails this.
  it('aborts the first turn, then deletes the session, in the server folder, as the server default user', async () => {
    const server = recordingFetch('ok');
    await abandonKiloServerSession(remoteTarget, 'ses_kilo00000000000000000001', server.fetch);

    const encodedFolder = encodeURIComponent('/srv/project');
    expect(server.calls).toEqual([
      { url: `http://10.0.0.5:4096/session/ses_kilo00000000000000000001/abort?directory=${encodedFolder}`, method: 'POST', authorization: kiloBasic },
      { url: `http://10.0.0.5:4096/session/ses_kilo00000000000000000001?directory=${encodedFolder}`, method: 'DELETE', authorization: kiloBasic },
    ]);
  });

  // Red: letting the rejection escape would fail a spawn that is already being torn down.
  it('never throws when the server cannot be reached', async () => {
    const server = recordingFetch('reject');
    await expect(abandonKiloServerSession(remoteTarget, 'ses_kilo00000000000000000001', server.fetch)).resolves.toBeUndefined();
    expect(server.calls).toHaveLength(1);
  });

  it('KiloAdapter.abandonFreshSession sends both requests without being awaited', async () => {
    const server = recordingFetch('ok');
    vi.stubGlobal('fetch', server.fetch);
    new KiloAdapter().abandonFreshSession('ses_kilo00000000000000000001', remoteTarget);
    await vi.waitFor(() => expect(server.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']));
    expect(server.calls[0].url).toContain('/session/ses_kilo00000000000000000001/abort');
  });
});

// The published OpenCode 1 route shapes Kilo keeps (`GET /global/health`,
// `POST /session`, `GET /file?path=.`), kept as JSON under tests/fixtures/kilo-serve/.
// They are not a live capture of a `kilo serve`: a hand-written reply would pass
// whatever the parser reads, so these follow the documented Session.Info and health shapes.
describe('kilo serve replies in the OpenCode 1 route shapes', () => {
  const SERVE_FIXTURES = path.join(FIXTURES, 'kilo-serve');
  const served: Record<string, string> = {
    '/global/health': 'global-health.json',
    '/session': 'session-created.json',
    '/file': 'file-list-empty.json',
  };

  function fixtureServer(): typeof fetch {
    return (async (input: string | URL | Request) => {
      const file = served[new URL(String(input)).pathname];
      if (!file) return new Response(null, { status: 404 });
      return new Response(fs.readFileSync(path.join(SERVE_FIXTURES, file), 'utf8'), { status: 200 });
    }) as typeof fetch;
  }

  // Red: reading another field than `healthy` and `version`, or `id`, from the reply fails these.
  it('probes healthy and reports the version', async () => {
    expect(await probeKiloServer({ url: remoteTarget.url, auth: remoteTarget.auth }, fixtureServer()))
      .toEqual({ reachable: true, version: '7.8.40' });
  });

  it('makes a session whose id is the reply\'s id, after the folder check answered []', async () => {
    const created = await createKiloServerSession(remoteTarget, undefined, fixtureServer());
    expect(created).toEqual({ sessionId: 'ses_f19901e1fffekSE4Do8fuQuTEb', failure: null });
    expect(isKiloSessionId(created.sessionId)).toBe(true);
  });
});

describe('isKiloSessionId', () => {
  // Red: loosening the pattern to OpenCode's word-character test accepts the rejected rows.
  it.each([
    ['ses_' + 'a'.repeat(8)],
    ['ses_f19901e1fffekSE4Do8fuQuTEb'],
    ['ses_' + 'Z9'.repeat(32)],
  ])('accepts %s', (value) => {
    expect(isKiloSessionId(value)).toBe(true);
  });

  it.each([
    ['another prefix', 'abc_f19901e1fffekSE4Do8fuQuTEb'],
    ['no prefix', 'f19901e1fffekSE4Do8fuQuTEb'],
    ['too short', 'ses_' + 'a'.repeat(7)],
    ['too long', 'ses_' + 'a'.repeat(65)],
    ['a hyphen', 'ses_abc-defgh12345'],
    ['whitespace', 'ses_abcdefgh 12345'],
    ['a trailing newline', 'ses_abcdefgh12345\n'],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(isKiloSessionId(value)).toBe(false);
  });

  it('rejects values that are not strings', () => {
    for (const value of [null, undefined, 42, {}, ['ses_abcdefgh12345']]) expect(isKiloSessionId(value)).toBe(false);
  });

  it('is what KiloAdapter.runtime.sessionId.fromHook reads, so a non-ses_ id is not captured', () => {
    const fromHook = new KiloAdapter().runtime.sessionId?.fromHook;
    expect(fromHook?.(JSON.stringify({ sessionID: 'ses_f19901e1fffekSE4Do8fuQuTEb' }))).toBe('ses_f19901e1fffekSE4Do8fuQuTEb');
    expect(fromHook?.(JSON.stringify({ session_id: 'ses_f19901e1fffekSE4Do8fuQuTEb' }))).toBe('ses_f19901e1fffekSE4Do8fuQuTEb');
    expect(fromHook?.(JSON.stringify({ sessionID: 'not-a-kilo-id' }))).toBeNull();
    expect(fromHook?.(JSON.stringify({ sessionID: '../ses_f19901e1fffekSE4Do8fuQuTEb' }))).toBeNull();
    expect(fromHook?.(JSON.stringify({ sessionID: 12345678 }))).toBeNull();
    expect(fromHook?.('not json')).toBeNull();
  });
});

describe('paths and the session database', () => {
  let dataHome: string;
  const savedXdg = process.env.XDG_DATA_HOME;
  const savedKiloDb = process.env.KILO_DB;

  beforeEach(() => {
    dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-kilo-data-'));
    process.env.XDG_DATA_HOME = dataHome;
    delete process.env.KILO_DB;
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedXdg;
    if (savedKiloDb === undefined) delete process.env.KILO_DB; else process.env.KILO_DB = savedKiloDb;
    fs.rmSync(dataHome, { recursive: true, force: true });
  });

  it('keeps Kilo\'s data under <data>/kilo, and honours KILO_DB absolute or relative', () => {
    expect(kiloDataDirectory()).toBe(path.join(dataHome, 'kilo'));
    expect(kiloDbPath()).toBe(path.join(dataHome, 'kilo', 'kilo.db'));
    expect(kiloAuthPath()).toBe(path.join(dataHome, 'kilo', 'auth.json'));
    process.env.KILO_DB = 'other.db';
    expect(kiloDbPath()).toBe(path.join(dataHome, 'kilo', 'other.db'));
    const absolute = path.join(dataHome, 'elsewhere', 'k.db');
    process.env.KILO_DB = absolute;
    expect(kiloDbPath()).toBe(absolute);
  });

  it('reads auth as signed in for a provider key, and unknown otherwise since the gateway runs signed out', async () => {
    const adapter = new KiloAdapter();
    expect(await adapter.probeAuth('/bin/kilo')).toBeNull();
    fs.mkdirSync(path.join(dataHome, 'kilo'), { recursive: true });
    fs.writeFileSync(kiloAuthPath(), '{}');
    expect(await adapter.probeAuth('/bin/kilo')).toBeNull();
    fs.writeFileSync(kiloAuthPath(), JSON.stringify({ kilo: { type: 'api', key: 'k' } }));
    expect(await adapter.probeAuth('/bin/kilo')).toBe(true);
  });

  /** OpenCode 1's tables, which `kilo.db` keeps (measured on 7.8.40). */
  const SCHEMA = `
CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL, version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, revert text, permission text, time_created integer NOT NULL, time_updated integer NOT NULL, time_compacting integer, time_archived integer, workspace_id text, path text, agent text, model text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, metadata text);
CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
`;

  it('captures a new session\'s id, finds it, and reads its transcript from kilo.db, not opencode.db', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-kilo-project-'));
    try {
      fs.mkdirSync(path.join(dataHome, 'kilo'), { recursive: true });
      const DatabaseConstructor = loadBetterSqlite3();
      if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
      const database = new DatabaseConstructor(kiloDbPath());
      database.exec(SCHEMA);
      const created = Date.now();
      // Kilo stores the directory with forward slashes on Windows (measured on 7.8.40).
      database.prepare('INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ses_kilo00000000000000000001', 'proj', 'slug', project.replace(/\\/g, '/'), 'Title', '7.8.40', created, created, 'plan');
      database.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)')
        .run('msg_user', 'ses_kilo00000000000000000001', created, created, JSON.stringify({ role: 'user', time: { created } }));
      database.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)')
        .run('prt_user', 'msg_user', 'ses_kilo00000000000000000001', created, created, JSON.stringify({ type: 'text', text: 'hello kilo' }));
      database.close();

      const adapter = new KiloAdapter();
      const captured = await adapter.runtime.sessionId?.fromFilesystem?.({ spawnedAt: new Date(created - 1000), cwd: project });
      expect(captured).toBe('ses_kilo00000000000000000001');
      expect(await adapter.locateSessionHistoryFile('ses_kilo00000000000000000001', project)).toBe(kiloDbPath());
      const transcript = await adapter.parseTranscript('ses_kilo00000000000000000001', project);
      expect(transcript.sourcePath).toBe(kiloDbPath());
      expect(JSON.stringify(transcript.entries)).toContain('hello kilo');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  /** A `kilo.db` with OpenCode 1's tables and, unless `empty`, one session row, `ses_kilo...kept`. */
  function writeKiloDb(options: { empty?: boolean } = {}): void {
    fs.mkdirSync(path.dirname(kiloDbPath()), { recursive: true });
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(kiloDbPath());
    database.exec(SCHEMA);
    const created = Date.now();
    if (!options.empty) {
      database.prepare('INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ses_kilo0000000000000000kept', 'proj', 'slug', '/work/project', 'Title', MEASURED, created, created);
    }
    database.close();
  }

  it('proves a conversation gone only when kilo.db was read and holds no row for it', async () => {
    const adapter = new KiloAdapter();
    const ask = (agentSessionId: string, extra: { place?: null; cwd?: string } = {}): Promise<boolean> => (
      adapter.proveConversationGone({ agentSessionId, reportedPaths: [], cwd: extra.cwd ?? '/work/project', place: extra.place })
    );
    // No database yet proves nothing.
    expect(await ask('ses_kilo00000000000000deleted')).toBe(false);
    // A file that is not a database proves nothing either.
    fs.mkdirSync(path.dirname(kiloDbPath()), { recursive: true });
    fs.writeFileSync(kiloDbPath(), 'not a database');
    expect(await ask('ses_kilo00000000000000deleted')).toBe(false);
    fs.rmSync(kiloDbPath(), { force: true });

    // An empty store, such as a default one an answer run made while the TUI
    // keeps its sessions under another KILO_DB, proves nothing.
    writeKiloDb({ empty: true });
    expect(await ask('ses_kilo00000000000000deleted')).toBe(false);
    fs.rmSync(kiloDbPath(), { force: true });

    writeKiloDb();
    expect(await ask('ses_kilo0000000000000000kept')).toBe(false);
    expect(await ask('ses_kilo00000000000000deleted')).toBe(true);

    // A folder that runs on a `kilo serve` server keeps its sessions there.
    adapter.buildCommand(spawnOptions({ cwd: '/work/remote', executionTarget: remoteTarget, sessionId: 'ses_remote' }));
    expect(await ask('ses_kilo00000000000000deleted', { cwd: '/work/remote' })).toBe(false);
  });

  it('starts a lineage with turns fresh when kilo.db has no row for it, with no transcript path reported', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-kilo-guard-'));
    try {
      writeKiloDb();
      const adapter = new KiloAdapter();
      const recordWithTurns = (agentSessionId: string): ResumeLineageRecord => ({
        id: '6fc5d715-77ca-47d6-9c50-8f27ad05e4a7', transcript_path: null, total_input_tokens: 6170, total_output_tokens: 56, total_cost_usd: 0, agent_session_id: agentSessionId,
      });
      const assess = (agentSessionId: string) => assessResumeConversationWithEvidence({
        adapter, agentSessionId, records: [recordWithTurns(agentSessionId)], cwd: project, projectPath: project,
      });
      expect((await assess('ses_kilo00000000000000deleted')).verdict).toBe('expired');
      expect((await assess('ses_kilo0000000000000000kept')).verdict).toBe('unknown');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('judges a remote lineage resumed after an app restart unknown, since it records no turns', async () => {
    // After a restart the adapter's remoteTargetsByCwd map is empty, so
    // proveConversationGone cannot tell this id lives on a `kilo serve` server and
    // would say gone: kilo.db on this computer holds no row for a server session.
    // What keeps the resume safe is that the guard asks for that proof only when
    // the lineage had turns, and a remote Kilo lineage leaves its token and cost
    // totals at zero. Red: if the guard asked the proof for a zero-turn lineage
    // (or the totals of a remote lineage became non-zero), this verdict would
    // leave `unknown` and the resume would be replaced by a fresh conversation.
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-kilo-remote-guard-'));
    try {
      writeKiloDb();
      const adapter = new KiloAdapter();
      const remoteId = 'ses_remote000000000000server';
      const record = (totals: { input: number; output: number; cost: number }): ResumeLineageRecord => ({
        id: '6fc5d715-77ca-47d6-9c50-8f27ad05e4a7', transcript_path: null,
        total_input_tokens: totals.input, total_output_tokens: totals.output, total_cost_usd: totals.cost, agent_session_id: remoteId,
      });
      const assess = (totals: { input: number; output: number; cost: number }) => assessResumeConversationWithEvidence({
        adapter, agentSessionId: remoteId, records: [record(totals)], cwd: project, projectPath: project,
      });

      const noTurns = await assess({ input: 0, output: 0, cost: 0 });
      expect(noTurns.verdict).toBe('unknown');

      // Control: the same record with recorded tokens reaches the proof, kilo.db
      // has no row for it, and the verdict is `expired`. This documents the known
      // limit: a remote lineage that did record tokens would be misjudged after a
      // restart. Passing the execution target into the proof is the fix not taken.
      const withTurns = await assess({ input: 6170, output: 56, cost: 0 });
      expect(withTurns.verdict).toBe('expired');
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('the answer run', () => {
  it('runs the read-only Plan agent with JSON events and no external plugins', () => {
    expect(kiloAnswerArgs('stub/stub-model')).toEqual(['run', '--agent', 'plan', '--format', 'json', '--pure', '--model', 'stub/stub-model']);
    expect(kiloAnswerArgs(null)).toEqual(['run', '--agent', 'plan', '--format', 'json', '--pure']);
  });

  it('lets the Plan agent call Kangentic\'s search without asking', () => {
    const env = kiloAnswerEnv({ kind: 'http', url: 'http://127.0.0.1:9000/mcp', token: 't' });
    expect(env.KILO_NO_DAEMON).toBe('1');
    const config = JSON.parse(env.KILO_CONFIG_CONTENT) as { agent: { plan: { permission: Record<string, string> } } };
    expect(config.agent.plan.permission).toEqual({ 'kangentic_*': 'allow' });
    expect(kiloAnswerEnv(null)).toEqual({ KILO_NO_DAEMON: '1' });
  });
});
