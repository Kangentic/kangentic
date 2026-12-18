/**
 * Unit tests for OpenCode remote execution ("support remote OpenCode servers").
 *
 * Covers the pieces added for `opencode attach <url> --dir <path>`:
 *  - command-builder.ts: the attach branch of buildOpenCodeCommand, and
 *    buildOpenCodeEnv returning null in remote mode.
 *  - opencode-adapter.ts: buildCommand tracking a remote target by cwd, and
 *    parseTranscript / locateSessionHistoryFile / sessionId.fromFilesystem
 *    branching on it.
 *  - remote-client.ts: probeOpenCodeServer / fetchOpenCodeSessionMessages
 *    against an injected FetchLike (no real network).
 *  - transcript-parser.ts: mapOpenCodeRemoteEntries.
 *  - agent/shared/execution-target.ts: resolveExecutionTarget.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  OpenCodeAdapter,
  OpenCodeCommandBuilder,
  OpenCodeDetector,
} from '../../src/main/agent/adapters/opencode';
import { execCliForTarget, type SshCliPlace } from '../../src/main/agent/shared/cli-target';
import { OPENCODE_REMOTE_NEEDS_SERVER_FLAG, OPENCODE_REMOTE_SESSION_NOT_CREATED } from '../../src/main/agent/adapters/opencode/version';
import { OpenCodeSessionHistoryParser } from '../../src/main/agent/adapters/opencode/session-history-parser';
import { mapOpenCodeRemoteEntries } from '../../src/main/agent/adapters/opencode/transcript-parser';
import { probeOpenCodeServer, fetchOpenCodeSessionMessages, type FetchLike } from '../../src/main/agent/adapters/opencode/remote-client';
import { resolveExecutionTarget } from '../../src/main/agent/shared/execution-target';
import { adoptRemoteTargets, collectRemoteTargets } from '../../src/main/retrieval/remote-targets';
import type { SpawnCommandOptions } from '../../src/main/agent/agent-adapter';
import type { AgentExecutionServer, ResolvedExecutionTarget } from '../../src/shared/types';

// Real target helpers by default; the SSH tests below stub the host's `--version` run.
vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return { ...actual, execCliForTarget: vi.fn(actual.execCliForTarget) };
});

const REMOTE_TARGET: ResolvedExecutionTarget = {
  url: 'http://10.0.0.5:4096',
  auth: { kind: 'basic', username: 'opencode', password: 'hunter2' },
  workingDirectory: '/home/dev/project',
};

function makeOptions(overrides: Partial<SpawnCommandOptions> = {}): SpawnCommandOptions {
  return {
    agentPath: '/usr/bin/opencode',
    taskId: 'task-001',
    cwd: '/home/dev/kangentic-worktree',
    permissionMode: 'default',
    ...overrides,
  };
}

describe('OpenCodeCommandBuilder - remote attach', () => {
  const builder = new OpenCodeCommandBuilder();

  it('emits attach <url> instead of the binary alone', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('attach');
    expect(command).toContain('http://10.0.0.5:4096');
  });

  it('passes the server working directory via --dir', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('--dir');
    expect(command).toContain('/home/dev/project');
  });

  it('omits --dir when no server working directory is configured', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      executionTarget: { ...REMOTE_TARGET, workingDirectory: null },
    });
    expect(command).not.toContain('--dir');
  });

  it('passes basic auth via --username and --password', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('--username');
    expect(command).toContain('opencode');
    expect(command).toContain('--password');
    expect(command).toContain('hunter2');
  });

  it('never emits --model in remote mode (the server is the model authority)', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      model: 'anthropic/claude-sonnet',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).not.toContain('--model');
  });

  it('resumes via --session and omits the prompt, mirroring local resume', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      resume: true,
      sessionId: 'ses_abc123',
      prompt: 'this should be dropped',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('--session');
    expect(command).toContain('ses_abc123');
    expect(command).not.toContain('--prompt');
    expect(command).not.toContain('this should be dropped');
  });

  it('emits --agent for a fresh (non-resume) spawn with a non-default permission mode', () => {
    // Coverage hole: every other remote test in this file uses
    // permissionMode: 'default', which mapPermissionModeToAgent maps to null,
    // so the `if (agentName) parts.push('--agent', ...)` branch in
    // buildOpenCodeAttachCommand's fresh-spawn path is never exercised.
    // Reverting that push would ship a fresh remote task with no initial
    // agent, uncaught by any existing assertion.
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'acceptEdits',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('--agent');
    expect(command).toContain('build');
  });

  it('omits --agent for a fresh (non-resume) spawn whose permission mode maps to no agent', () => {
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).not.toContain('--agent');
  });

  it('emits --prompt with the prompt text on a fresh (non-resume) spawn', () => {
    // Coverage hole: the only existing remote prompt assertion checks the
    // ABSENCE of --prompt on the resume path. Nothing pins that a fresh spawn
    // actually carries the initial prompt through. Reverting that push would
    // ship a fresh remote task with no initial prompt, uncaught.
    const command = builder.buildOpenCodeCommand({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      prompt: 'Implement the remote attach flow.',
      executionTarget: REMOTE_TARGET,
    });
    expect(command).toContain('--prompt');
    expect(command).toContain('Implement the remote attach flow.');
  });

  it('does not install the activity plugin in remote mode', () => {
    // A real temp dir (mirrors the per-session hold tests in
    // opencode-adapter.test.ts) so a
    // real plugin install would be observable on disk if the remote branch
    // ever fell through to the local buildHooks() call.
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangtest-opencode-remote-plugin-'));
    try {
      builder.buildOpenCodeCommand({
        opencodePath: '/usr/bin/opencode',
        taskId: 'task-001',
        cwd: projectDir,
        projectRoot: projectDir,
        permissionMode: 'default',
        eventsOutputPath: path.join(projectDir, 'events.jsonl'),
        executionTarget: REMOTE_TARGET,
      });
      expect(fs.existsSync(path.join(projectDir, '.opencode', 'plugins', 'kangentic-activity.js'))).toBe(false);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe('OpenCodeCommandBuilder.buildOpenCodeEnv - remote mode', () => {
  it('returns null when an execution target is present, even with full MCP config', () => {
    const builder = new OpenCodeCommandBuilder();
    const env = builder.buildOpenCodeEnv({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      mcpServerEnabled: true,
      mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc',
      mcpServerToken: 'token-deadbeef',
      executionTarget: REMOTE_TARGET,
    });
    expect(env).toBeNull();
  });

  it('returns null even when the execution target itself is loopback', () => {
    // `opencode attach` is a config-less HTTP client regardless of whether the
    // server it attaches to happens to be on this machine - there is no
    // config-push mechanism, so a loopback-target server is no more reachable
    // by env-var injection than a genuinely remote one. See buildOpenCodeEnv's
    // JSDoc for the verified reasoning (no "cheap first step" special case).
    const builder = new OpenCodeCommandBuilder();
    const env = builder.buildOpenCodeEnv({
      opencodePath: '/usr/bin/opencode',
      taskId: 'task-001',
      cwd: '/home/dev/kangentic-worktree',
      permissionMode: 'default',
      mcpServerEnabled: true,
      mcpServerUrl: 'http://127.0.0.1:51234/mcp/proj-abc',
      mcpServerToken: 'token-deadbeef',
      executionTarget: { ...REMOTE_TARGET, url: 'http://127.0.0.1:4096' },
    });
    expect(env).toBeNull();
  });
});

describe('OpenCodeAdapter - remote target tracking by cwd', () => {
  // A remote-mode spawn refuses an OpenCode whose version cannot be read, so every build here has a detected one.
  beforeEach(() => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parseTranscript fetches from the remote server for a remote-mode cwd', async () => {
    const adapter = new OpenCodeAdapter();
    const cwd = '/home/dev/kangentic-worktree';
    adapter.buildCommand(makeOptions({ cwd, executionTarget: REMOTE_TARGET }));

    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: 'hi' }] },
      ],
    });
    // Substitute the module-level default fetch by monkeypatching global fetch,
    // since parseTranscript calls fetchOpenCodeSessionMessages with its default
    // fetchImpl parameter (no injection point through the adapter).
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    try {
      const result = await adapter.parseTranscript('ses_abc123', cwd);
      expect(result.entries).toEqual([{ kind: 'user', uuid: 'm1', ts: expect.any(Number), text: 'hi' }]);
      expect(result.sourcePath).toBe('http://10.0.0.5:4096/session/ses_abc123/message');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('parseTranscript falls back to local SQLite parsing for a cwd with no tracked remote target', async () => {
    const adapter = new OpenCodeAdapter();
    const result = await adapter.parseTranscript('ses_nonexistent', '/home/dev/purely-local-project');
    // No real OpenCode DB in CI - empty result, but crucially NOT a remote fetch.
    expect(result.entries).toEqual([]);
  });

  it('locateSessionHistoryFile returns null for a remote-mode cwd (handoff degrades)', async () => {
    const adapter = new OpenCodeAdapter();
    const cwd = '/home/dev/kangentic-worktree';
    adapter.buildCommand(makeOptions({ cwd, executionTarget: REMOTE_TARGET }));

    const result = await adapter.locateSessionHistoryFile('ses_abc123', cwd);
    expect(result).toBeNull();
  });

  it('sessionId.fromFilesystem skips the SQLite poll for a remote-mode cwd', async () => {
    const adapter = new OpenCodeAdapter();
    const cwd = '/home/dev/kangentic-worktree';
    adapter.buildCommand(makeOptions({ cwd, executionTarget: REMOTE_TARGET }));

    const parserSpy = vi.spyOn(OpenCodeSessionHistoryParser, 'captureSessionIdFromFilesystem');
    const result = await adapter.runtime.sessionId.fromFilesystem({ spawnedAt: new Date(), cwd });
    expect(result).toBeNull();
    expect(parserSpy).not.toHaveBeenCalled();
    parserSpy.mockRestore();
  });

  it('sessionId.fromFilesystem still polls normally for a local-mode cwd', async () => {
    const adapter = new OpenCodeAdapter();
    const parserSpy = vi.spyOn(OpenCodeSessionHistoryParser, 'captureSessionIdFromFilesystem').mockResolvedValue(null);
    await adapter.runtime.sessionId.fromFilesystem({ spawnedAt: new Date(), cwd: '/home/dev/purely-local-project' });
    expect(parserSpy).toHaveBeenCalledTimes(1);
    parserSpy.mockRestore();
  });

  it('buildCommand for a local spawn clears a previously tracked remote target for the same cwd', async () => {
    const adapter = new OpenCodeAdapter();
    const cwd = '/home/dev/kangentic-worktree';

    // First spawn on this cwd is remote - locateSessionHistoryFile degrades
    // to null (handoff has no local file for a remote session).
    adapter.buildCommand(makeOptions({ cwd, executionTarget: REMOTE_TARGET }));
    const locateSpy = vi.spyOn(OpenCodeSessionHistoryParser, 'locate').mockResolvedValue('/should/not/be/used');
    expect(await adapter.locateSessionHistoryFile('ses_abc123', cwd)).toBeNull();
    expect(locateSpy).not.toHaveBeenCalled();

    // The task flips back to local mode (a fresh spawn with no
    // executionTarget) on the SAME cwd. Without the `delete` in
    // buildCommand's local branch, this cwd would keep branching to the
    // dead remote target forever.
    adapter.buildCommand(makeOptions({ cwd }));

    const result = await adapter.locateSessionHistoryFile('ses_abc123', cwd);
    expect(locateSpy).toHaveBeenCalledTimes(1);
    expect(result).toBe('/should/not/be/used');
    locateSpy.mockRestore();

    // Same flip observed through the other remote-gated consumer.
    const parserSpy = vi.spyOn(OpenCodeSessionHistoryParser, 'captureSessionIdFromFilesystem').mockResolvedValue(null);
    await adapter.runtime.sessionId.fromFilesystem({ spawnedAt: new Date(), cwd });
    expect(parserSpy).toHaveBeenCalledTimes(1);
    parserSpy.mockRestore();
  });

  it('hands the targets main\'s copy learned at spawn to the retrieval worker\'s copy, so a remote transcript is read from its server there too', async () => {
    const onMain = new OpenCodeAdapter();
    const inWorker = new OpenCodeAdapter();
    const cwd = '/home/dev/kangentic-worktree';
    onMain.buildCommand(makeOptions({ cwd, executionTarget: REMOTE_TARGET }));
    const registry = (adapter: OpenCodeAdapter) => ({ list: () => ['opencode'], get: () => adapter });

    const sent = collectRemoteTargets(registry(onMain));
    expect(sent).toEqual([{ adapter: 'opencode', targets: [[cwd, REMOTE_TARGET]] }]);
    // Structured clone is what carries it across the process boundary.
    adoptRemoteTargets(registry(inWorker), structuredClone(sent));
    const locateSpy = vi.spyOn(OpenCodeSessionHistoryParser, 'locate').mockResolvedValue('/should/not/be/used');
    expect(await inWorker.locateSessionHistoryFile('ses_abc123', cwd)).toBeNull();
    expect(locateSpy).not.toHaveBeenCalled();

    // Main's entries are the whole truth: a cwd main cleared (a local
    // respawn) is cleared in the worker's copy on the next job.
    onMain.buildCommand(makeOptions({ cwd }));
    adoptRemoteTargets(registry(inWorker), collectRemoteTargets(registry(onMain)));
    expect(await inWorker.locateSessionHistoryFile('ses_abc123', cwd)).toBe('/should/not/be/used');
    locateSpy.mockRestore();
  });

  it('declares the remoteExecution capability with OpenCode-specific info', () => {
    const adapter = new OpenCodeAdapter();
    expect(adapter.remoteExecution?.info).toMatchObject({
      urlPlaceholder: 'http://10.0.0.5:4096',
      authKind: 'basic',
      workingDirectoryScope: 'per-invocation',
    });
    // No agent-name branching in the renderer: the caveat copy is
    // adapter-authored data, not something the renderer strings together
    // by checking agent.name === 'opencode' (agent-adapters-boundary.md).
    expect(adapter.remoteExecution?.info.remoteModeCaveat).toBeTypeOf('string');
    expect(adapter.remoteExecution?.probeServer).toBeTypeOf('function');
  });
});

describe('probeOpenCodeServer', () => {
  const server: AgentExecutionServer = { url: 'http://10.0.0.5:4096', auth: { kind: 'basic', username: 'opencode', password: 'hunter2' } };

  it('returns reachable:true with the reported version on a healthy response', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ healthy: true, version: '1.14.25' }),
    });
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: true, version: '1.14.25' });
  });

  it('sends a Basic auth header derived from username/password', async () => {
    let capturedHeaders: Record<string, string> | undefined;
    const fetchImpl: FetchLike = vi.fn().mockImplementation(async (_url, init) => {
      capturedHeaders = init?.headers;
      return { ok: true, status: 200, json: async () => ({ healthy: true, version: '1.0.0' }) };
    });
    await probeOpenCodeServer(server, fetchImpl);
    expect(capturedHeaders?.Authorization).toBe(`Basic ${Buffer.from('opencode:hunter2').toString('base64')}`);
  });

  it('returns reachable:false with the HTTP status on a non-2xx response', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'Server responded with HTTP 503' });
  });

  it('returns a credentials-specific reason on 401, distinct from a generic unreachable status', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'Authentication failed - check the username and password' });
  });

  it('returns a credentials-specific reason on 403 too', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'Authentication failed - check the username and password' });
  });

  it('returns reachable:false when the body reports healthy:false', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ healthy: false }) });
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'Server reported unhealthy' });
  });

  it('never throws on a network error - returns reachable:false with the error message', async () => {
    const fetchImpl: FetchLike = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const result = await probeOpenCodeServer(server, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'ECONNREFUSED' });
  });

  it('returns reachable:false when no URL is configured, without calling fetch', async () => {
    const fetchImpl: FetchLike = vi.fn();
    const result = await probeOpenCodeServer({ url: null, auth: { kind: 'none' } }, fetchImpl);
    expect(result).toEqual({ reachable: false, reason: 'No server URL configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

});

// OpenCode 2 has no `attach`. From 2.2.5 its TUI drives a server session with
// `--server`; an OpenCode 2 before that is refused with the reason.
describe('remote mode with a local OpenCode 2', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('blocks a spawn on an OpenCode 2 before 2.2.5, and the connection test answers it before the server is asked', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.4');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const adapter = new OpenCodeAdapter();
    expect(() => adapter.buildCommand(makeOptions({ executionTarget: REMOTE_TARGET, sessionId: 'ses_x' }))).toThrow(OPENCODE_REMOTE_NEEDS_SERVER_FLAG);
    // Nothing is tracked for a spawn that never started.
    expect(adapter.remoteExecution.knownTargets()).toEqual([]);
    const probe = await adapter.remoteExecution.probeServer({ url: 'http://127.0.0.1:1', auth: { kind: 'none' } });
    expect(probe).toEqual({ reachable: false, reason: OPENCODE_REMOTE_NEEDS_SERVER_FLAG });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('opens the session the server made with --server, the prompt and --auto, and hands the password over the env only', () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    const adapter = new OpenCodeAdapter();
    const options = makeOptions({ executionTarget: REMOTE_TARGET, sessionId: 'ses_db892a6c4ffeNl4K3YiK16mCuS', prompt: 'fix it', permissionMode: 'bypassPermissions' });
    const command = adapter.buildCommand(options);
    expect(command.startsWith('/usr/bin/opencode --server http://10.0.0.5:4096 --auto --session ses_db892a6c4ffeNl4K3YiK16mCuS --prompt ')).toBe(true);
    expect(command).not.toContain('--standalone');
    expect(command).not.toContain('hunter2');
    expect(adapter.buildEnv(options)).toEqual({ OPENCODE_PASSWORD: 'hunter2' });
    expect(adapter.remoteExecution.knownTargets()).toEqual([[options.cwd, REMOTE_TARGET]]);
    // A resume opens the same session with no prompt; a server with no password gets no env.
    const resumed = adapter.buildCommand(makeOptions({ executionTarget: { ...REMOTE_TARGET, auth: { kind: 'none' } }, sessionId: 'ses_y', resume: true, prompt: 'dropped' }));
    expect(resumed).toBe('/usr/bin/opencode --server http://10.0.0.5:4096 --session ses_y');
    expect(adapter.buildEnv(makeOptions({ executionTarget: { ...REMOTE_TARGET, auth: { kind: 'none' } }, sessionId: 'ses_y' }))).toBeNull();
  });

  it('refuses a fresh spawn the server made no session for, rather than start one in this computer\'s folder', () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    expect(() => new OpenCodeAdapter().buildCommand(makeOptions({ executionTarget: REMOTE_TARGET, prompt: 'go' }))).toThrow(OPENCODE_REMOTE_SESSION_NOT_CREATED);
  });

  it('creates the session on the server in its working directory, and answers failed when the server makes none', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    const requests: Array<{ url: string; body: unknown; authorization: string | undefined }> = [];
    let answer: { status: number; body: unknown } = { status: 200, body: { data: { id: 'ses_server1' } } };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string; headers: Record<string, string> }) => {
      requests.push({ url, body: JSON.parse(init.body), authorization: init.headers.authorization ?? init.headers.Authorization });
      return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
    }));
    const adapter = new OpenCodeAdapter();
    const created = await adapter.createSessionId('/usr/bin/opencode', '/home/dev/kangentic-worktree', null, REMOTE_TARGET);
    expect(created).toEqual({ agentSessionId: 'ses_server1', outcome: 'ok' });
    expect(requests[0].url).toBe('http://10.0.0.5:4096/api/session');
    expect(requests[0].body).toEqual({ location: { directory: '/home/dev/project' } });
    expect(requests[0].authorization).toBe(`Basic ${Buffer.from('opencode:hunter2').toString('base64')}`);
    answer = { status: 500, body: {} };
    expect(await adapter.createSessionId('/usr/bin/opencode', '/home/dev/kangentic-worktree', null, REMOTE_TARGET))
      .toEqual({ agentSessionId: null, outcome: 'failed' });
  });

  it('asks an OpenCode 2 server with its own route in the connection test, and an OpenCode 1 CLI never creates a session', async () => {
    const version = vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ version: '2.4.5' }) }));
    vi.stubGlobal('fetch', fetchSpy);
    const adapter = new OpenCodeAdapter();
    const probe = await adapter.remoteExecution.probeServer({ url: 'http://10.0.0.5:4096', auth: REMOTE_TARGET.auth });
    expect(probe.reachable).toBe(true);
    expect(fetchSpy.mock.calls[0][0]).toBe('http://10.0.0.5:4096/api/info');
    version.mockReturnValue('1.18.31');
    fetchSpy.mockClear();
    expect(await adapter.createSessionId('/usr/bin/opencode', '/home/dev/kangentic-worktree', null, REMOTE_TARGET))
      .toEqual({ agentSessionId: null, outcome: 'not_asked' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('createSessionId on an OpenCode 2 below 2.2.5, and on a host', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('asks nothing of the server for a remote target when the local OpenCode 2 is below 2.2.5', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.2.4');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const created = await new OpenCodeAdapter().createSessionId('/usr/bin/opencode', '/home/dev/kangentic-worktree', null, REMOTE_TARGET);
    expect(created).toEqual({ agentSessionId: null, outcome: 'not_asked' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('mints an id by the host\'s own version, not the local detector\'s, for an SSH place', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
    vi.mocked(execCliForTarget).mockResolvedValue({ stdout: '2.4.5\n', stderr: '' });
    const place: SshCliPlace = { kind: 'ssh', hostId: 'host-test-1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [], linuxCliPath: 'opencode' };
    const created = await new OpenCodeAdapter().createSessionId('/usr/bin/opencode', '/home/dev/project', place);
    expect(vi.mocked(execCliForTarget).mock.calls[0][1]).toEqual(['--version']);
    expect(created.outcome).toBe('ok');
    expect(created.agentSessionId).toMatch(/^ses_/);
  });

  it('answers not_asked for an SSH place whose host runs OpenCode 1, whatever the local detector says', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    vi.mocked(execCliForTarget).mockResolvedValue({ stdout: '1.18.31\n', stderr: '' });
    const place: SshCliPlace = { kind: 'ssh', hostId: 'host-test-2', home: '/home/dev', shellName: 'bash', localHome: '', roots: [], linuxCliPath: 'opencode' };
    const created = await new OpenCodeAdapter().createSessionId('/usr/bin/opencode', '/home/dev/project', place);
    expect(created).toEqual({ agentSessionId: null, outcome: 'not_asked' });
  });
});

describe('OpenCodeAdapter - remote transcript route by OpenCode major', () => {
  const V2_PAGES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'opencode-v2', 'session-messages-desc-pages.json'), 'utf8')) as Array<{ data: unknown[]; cursor: { previous: string | null; next: string | null } }>;
  const V1_BODY = [{ info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: 'hi' }] }];
  const CWD = '/home/dev/kangentic-worktree';

  interface ServerBehavior {
    v1Messages: unknown[];
    v2Answers: boolean;
    v2FailsOnLaterPage: boolean;
  }

  function stubServer(behavior: ServerBehavior): string[] {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname.startsWith('/api/session/')) {
        if (!behavior.v2Answers) return { ok: true, status: 200, json: async () => ({ data: [], cursor: { previous: null, next: null } }) };
        const cursor = parsed.searchParams.get('cursor');
        if (!cursor) return { ok: true, status: 200, json: async () => V2_PAGES[0] };
        if (behavior.v2FailsOnLaterPage) return { ok: false, status: 500, json: async () => ({}) };
        const index = V2_PAGES.findIndex((page) => page.cursor.next === cursor);
        return { ok: true, status: 200, json: async () => V2_PAGES[index + 1] };
      }
      return { ok: true, status: 200, json: async () => behavior.v1Messages };
    }));
    return urls;
  }

  function adapterWithTarget(): OpenCodeAdapter {
    const adapter = new OpenCodeAdapter();
    adapter.remoteExecution.adoptTargets([[CWD, REMOTE_TARGET]]);
    return adapter;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('asks only the OpenCode 2 route on a detected 2.x, and reports its path', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    const urls = stubServer({ v1Messages: V1_BODY, v2Answers: true, v2FailsOnLaterPage: false });
    const result = await adapterWithTarget().parseTranscript('ses_abc123', CWD);
    expect(result.sourcePath).toBe('http://10.0.0.5:4096/api/session/ses_abc123/message');
    expect(result.entries.length).toBeGreaterThan(0);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => new URL(url).pathname.startsWith('/api/session/'))).toBe(true);
  });

  it('says earlier messages are missing when the OpenCode 2 paging stopped before the start', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    stubServer({ v1Messages: [], v2Answers: true, v2FailsOnLaterPage: true });
    const result = await adapterWithTarget().parseTranscript('ses_abc123', CWD);
    expect(result.entries[0]).toMatchObject({
      kind: 'system',
      subtype: 'truncated',
      text: 'Earlier messages of this conversation are not shown. The server was not asked for them.',
    });
  });

  it('adds no such notice when the OpenCode 2 history was read whole', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('v2.4.5');
    stubServer({ v1Messages: [], v2Answers: true, v2FailsOnLaterPage: false });
    const result = await adapterWithTarget().parseTranscript('ses_abc123', CWD);
    expect(result.entries.some((entry) => entry.kind === 'system' && entry.subtype === 'truncated')).toBe(false);
  });

  it('asks only the OpenCode 1 route on a detected 1.x', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue('1.18.31');
    const urls = stubServer({ v1Messages: V1_BODY, v2Answers: true, v2FailsOnLaterPage: false });
    const result = await adapterWithTarget().parseTranscript('ses_abc123', CWD);
    expect(result.sourcePath).toBe('http://10.0.0.5:4096/session/ses_abc123/message');
    expect(urls).toEqual(['http://10.0.0.5:4096/session/ses_abc123/message']);
  });

  it('falls to the OpenCode 2 route with no detected version when the OpenCode 1 route gives nothing', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
    const urls = stubServer({ v1Messages: [], v2Answers: true, v2FailsOnLaterPage: false });
    const result = await adapterWithTarget().parseTranscript('ses_abc123', CWD);
    expect(result.sourcePath).toBe('http://10.0.0.5:4096/api/session/ses_abc123/message');
    expect(new URL(urls[0]).pathname).toBe('/session/ses_abc123/message');
    expect(urls.some((url) => new URL(url).pathname.startsWith('/api/session/'))).toBe(true);
  });

  it('remembers a server that answered on the OpenCode 2 route, and asks the OpenCode 1 route first again after an empty answer', async () => {
    vi.spyOn(OpenCodeDetector.prototype, 'getCachedVersion').mockReturnValue(null);
    const behavior: ServerBehavior = { v1Messages: [], v2Answers: true, v2FailsOnLaterPage: false };
    const urls = stubServer(behavior);
    const adapter = adapterWithTarget();
    const isV1 = (url: string): boolean => !new URL(url).pathname.startsWith('/api/');

    await adapter.parseTranscript('ses_abc123', CWD);
    expect(urls.filter(isV1)).toHaveLength(1);

    urls.length = 0;
    await adapter.parseTranscript('ses_abc123', CWD);
    expect(urls.filter(isV1)).toHaveLength(0);
    expect(urls.length).toBeGreaterThan(0);

    // The V2 route now answers nothing: the server may have been replaced, so V1 is asked first on the next pass.
    behavior.v2Answers = false;
    urls.length = 0;
    await adapter.parseTranscript('ses_abc123', CWD);
    expect(urls.filter(isV1)).toHaveLength(0);
    urls.length = 0;
    await adapter.parseTranscript('ses_abc123', CWD);
    expect(urls.filter(isV1)).toHaveLength(1);
  });
});

describe('fetchOpenCodeSessionMessages', () => {
  const server: AgentExecutionServer = { url: 'http://10.0.0.5:4096/', auth: { kind: 'none' } };

  it('trims a trailing slash and URL-encodes the session id in the request path', async () => {
    let capturedUrl: string | undefined;
    const fetchImpl: FetchLike = vi.fn().mockImplementation(async (url) => {
      capturedUrl = url;
      return { ok: true, status: 200, json: async () => [] };
    });
    await fetchOpenCodeSessionMessages(server, 'ses abc/123', fetchImpl);
    expect(capturedUrl).toBe('http://10.0.0.5:4096/session/ses%20abc%2F123/message');
  });

  it('returns [] on a non-2xx response', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    const result = await fetchOpenCodeSessionMessages(server, 'ses_x', fetchImpl);
    expect(result).toEqual([]);
  });

  it('returns [] when the body is not an array', async () => {
    const fetchImpl: FetchLike = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ not: 'an array' }) });
    const result = await fetchOpenCodeSessionMessages(server, 'ses_x', fetchImpl);
    expect(result).toEqual([]);
  });

  it('never throws on a network error - returns []', async () => {
    const fetchImpl: FetchLike = vi.fn().mockRejectedValue(new Error('timeout'));
    const result = await fetchOpenCodeSessionMessages(server, 'ses_x', fetchImpl);
    expect(result).toEqual([]);
  });
});

describe('mapOpenCodeRemoteEntries', () => {
  it('maps user text, assistant reasoning/text/tool, and a paired tool_result', () => {
    const entries = mapOpenCodeRemoteEntries([
      {
        info: { id: 'm_user', role: 'user', time: { created: 1000 } },
        parts: [{ type: 'text', text: 'List the files.' }],
      },
      {
        info: { id: 'm_asst', role: 'assistant', time: { created: 2000 }, modelID: 'big-pickle' },
        parts: [
          { type: 'reasoning', text: 'I should list files.' },
          { type: 'text', text: 'Here are the files.' },
          { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'file1.txt' } },
        ],
      },
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool_result']);
    expect(entries[0]).toMatchObject({ kind: 'user', uuid: 'm_user', ts: 1000, text: 'List the files.' });
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      model: 'big-pickle',
      blocks: [
        { type: 'thinking', text: 'I should list files.' },
        { type: 'text', text: 'Here are the files.' },
        { type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'ls' } },
      ],
    });
    expect(entries[2]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_1', content: 'file1.txt', isError: false });
  });

  it('flags an error tool part via state.status', () => {
    const entries = mapOpenCodeRemoteEntries([
      {
        info: { id: 'm', role: 'assistant' },
        parts: [{ type: 'tool', callID: 'c', tool: 'bash', state: { status: 'error', output: 'failed' } }],
      },
    ]);
    expect(entries.find((entry) => entry.kind === 'tool_result')).toMatchObject({ isError: true, content: 'failed' });
  });

  it('skips a message whose id is missing entirely', () => {
    const entries = mapOpenCodeRemoteEntries([
      { info: { role: 'user' } as unknown as { id: string; role: string }, parts: [{ type: 'text', text: 'x' }] },
    ]);
    expect(entries).toEqual([]);
  });

  it('returns [] for an empty message list', () => {
    expect(mapOpenCodeRemoteEntries([])).toEqual([]);
  });
});

describe('resolveExecutionTarget', () => {
  it('returns null when no execution entry exists for the agent', () => {
    expect(resolveExecutionTarget('opencode', {}, {})).toBeNull();
  });

  it('returns null when the mode is local', () => {
    const result = resolveExecutionTarget(
      'opencode',
      { opencode: { url: 'http://10.0.0.5:4096', auth: { kind: 'none' } } },
      { opencode: { mode: 'local', workingDirectory: null } },
    );
    expect(result).toBeNull();
  });

  it('resolves the flattened target when mode is remote and a server URL is configured', () => {
    const result = resolveExecutionTarget(
      'opencode',
      { opencode: { url: 'http://10.0.0.5:4096', auth: { kind: 'basic', username: 'u', password: 'p' } } },
      { opencode: { mode: 'remote', workingDirectory: '/srv/project' } },
    );
    expect(result).toEqual({
      url: 'http://10.0.0.5:4096',
      auth: { kind: 'basic', username: 'u', password: 'p' },
      workingDirectory: '/srv/project',
    });
  });

  it('throws when mode is remote but no server URL is configured', () => {
    expect(() =>
      resolveExecutionTarget('opencode', {}, { opencode: { mode: 'remote', workingDirectory: null } }),
    ).toThrow(/no server URL is configured/);
  });
});
