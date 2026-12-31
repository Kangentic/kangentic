/**
 * An agent session on a remote host, through the whole path (#913): a real `SessionManager` spawns it,
 * `performSpawn` registers it with the relay and starts the PTY through the pty host's router, the
 * router sends it to the link hub, the link carries it to a real helper (the host's side, with a fake
 * PTY), and the hook files the host publishes come back through the relay into the real hook inbox.
 *
 * What a user loses if it breaks: a remote agent that never starts, one that starts with no hooks (no
 * activity, no plan approval, no MCP), or one whose last events are lost when it exits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The real flag only ever goes one way, so a test that needs the quit to begin mid-start drives this one.
const shutdownState = vi.hoisted(() => ({ shuttingDown: false }));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shutdownState.shuttingDown,
  setShuttingDown: () => { shutdownState.shuttingDown = true; },
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import type { SpawnSessionInput } from '../../src/shared/types';
import { AgentCommandTooLongError } from '../../src/main/pty/spawn/pty-spawn';
import { TYPED_LINE_BYTE_BUDGET } from '../../src/main/pty/spawn/typed-launch';
import type { AgentParser } from '../../src/shared/types';
import { PtyHostCore } from '../../src/main/pty/host/pty-host-core';
import type { PtyHostCommand, PtyHostEvent, PtyHostMethod, PtyHostRequestMap, RendererPort } from '../../src/main/pty/host/protocol';
import type { PtyHostClient, PtyHostTransport } from '../../src/main/pty/host/pty-host-client';
import { HostRouter } from '../../src/main/remote/host-router';
import { RemoteHostService } from '../../src/main/remote/remote-host-service';
import { RemoteSessionRelay } from '../../src/main/remote/remote-session-relay';
import { prepareWslHookTransport } from '../../src/main/agent/shared/wsl-hook-transport';
import { toStoredCliTarget, type SshCliPlace } from '../../src/main/agent/shared/cli-target';
import { dialHelper, makeHelperRig, type HelperRig } from './helpers/remote-link-rig';
import { createLiveSpawnRefusalSettler, type LiveSpawnRefusalDeps } from '../../src/main/remote/live-spawn-refusal';

const teardown: Array<() => void> = [];
let scratch: string;
let shellFolder: string;
let hostHome: string;
let hostProject: string;
const LONG_REMOTE_COMMAND = `claude --config 'synthetic hook "quoted" \\path' -- 'first line
${'payload 日 '.repeat(4_000)}
last line'`;

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

interface Rig {
  manager: SessionManager;
  router: HostRouter;
  service: RemoteHostService;
  postedCommands: PtyHostCommand[];
  helperRig: HelperRig;
  relay: RemoteSessionRelay;
  place: SshCliPlace;
  localSession: string;
  hostSession: string;
  eventsPath: string;
  statusPath: string;
}

/** The pty host as main sees it, with the router in front of a real core, in this process. */
function routedTransport(
  router: HostRouter,
  listenerRef: { current: ((event: PtyHostEvent) => void) | null },
  postedCommands?: PtyHostCommand[],
): PtyHostTransport {
  return {
    hostPid: null,
    post: (command: PtyHostCommand) => {
      postedCommands?.push(command);
      return router.handleCommand(command);
    },
    attachRendererPort: (rendererId: number, port: RendererPort) => router.attachRendererPort(rendererId, port),
    request: <M extends PtyHostMethod>(method: M, params: PtyHostRequestMap[M]['params']) => router.handleRequest(method, params),
    setEventListener: (listener) => { listenerRef.current = listener; },
    shutdown: () => undefined,
  };
}

/** `existing`: the host a first app process left running, which a second process (a new boot) attaches to. */
async function makeRig(existing?: HelperRig, fakeCount = 1): Promise<Rig> {
  const helperRig = existing ?? makeHelperRig(fakeCount, { homeDirectory: hostHome, baseEnv: { SHELL: '/bin/zsh' } });
  const listenerRef: { current: ((event: PtyHostEvent) => void) | null } = { current: null };
  const emit = (event: PtyHostEvent): void => listenerRef.current?.(event);
  const core = new PtyHostCore({ emit, resolveAgent: () => undefined, transcriptSinkFor: () => null, coalesceMs: 0, platform: 'linux', spawnPty: vi.fn() as never });
  const router = new HostRouter({
    core,
    emit,
    connectTo: () => async () => dialHelper(helperRig),
    reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
  });
  teardown.push(() => router.hub.removeHost('host-a'), () => helperRig.helper.dispose());

  const postedCommands: PtyHostCommand[] = [];
  const manager = new SessionManager({ ptyHostTransport: routedTransport(router, listenerRef, postedCommands) });
  teardown.push(() => manager.killAll());

  const service = new RemoteHostService({
    sshPath: 'ssh',
    hosts: { getById: () => undefined, list: () => [] },
    send: (request) => router.handleRequest('remote', request),
    asset: () => null,
    identity: { installId: 'install-a', label: 'a test computer' },
    liveSessions: (hostId) => manager.liveRemotePtys(hostId),
  });
  await router.handleRequest('remote', {
    op: 'addHost',
    hostId: 'host-a',
    connection: { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' },
  });
  await service.hostInfo('host-a');

  const relay = new RemoteSessionRelay({ files: service });
  manager.setRemoteSessionRelay(relay);

  const place: SshCliPlace = {
    kind: 'ssh',
    hostId: 'host-a',
    home: hostHome.replace(/\\/g, '/'),
    shellName: 'zsh',
    localHome: path.join(scratch, 'mirror'),
    roots: [{ local: shellFolder, host: hostProject.replace(/\\/g, '/') }],
    linuxCliPath: 'claude',
  };
  const localSession = path.join(shellFolder, '.kangentic', 'sessions', 's1');
  fs.mkdirSync(localSession, { recursive: true });
  prepareWslHookTransport(localSession);
  fs.writeFileSync(path.join(localSession, 'settings.json'), '{"hooks":{}}');
  return {
    manager,
    router,
    service,
    postedCommands,
    helperRig,
    relay,
    place,
    localSession,
    hostSession: path.join(hostProject, '.kangentic', 'sessions', 's1'),
    eventsPath: path.join(localSession, 'events.jsonl'),
    statusPath: path.join(localSession, 'status.json'),
  };
}

function spawnRemote(rig: Rig, command = 'claude --session-id abc') {
  return rig.manager.spawn({
    id: 's1',
    taskId: 'task-1',
    projectId: 'project-1',
    command,
    cwd: shellFolder,
    statusOutputPath: rig.statusPath,
    eventsOutputPath: rig.eventsPath,
    exitSequence: ['\x03'],
    shell: 'zsh',
    cliTarget: toStoredCliTarget(rig.place),
    remote: { hostId: 'host-a', cwd: hostProject.replace(/\\/g, '/'), shellName: 'zsh' },
  });
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-remote-spawn-'));
  shellFolder = path.join(scratch, 'shell');
  hostHome = path.join(scratch, 'host-home');
  hostProject = path.join(hostHome, 'projects', 'api');
  fs.mkdirSync(shellFolder, { recursive: true });
  fs.mkdirSync(hostProject, { recursive: true });
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the host events a remote agent produces, through the manager\'s own host-event path', () => {
  // Every relay test delivers by hand. Without this, dropping a case in the manager's host-event switch
  // would lose every remote hook file or transcript chunk in the real app with all of those still green.
  it('hands a hookFile event to relay.deliver and a fileChunk event to relay.deliverChunk', () => {
    const listenerRef: { current: ((event: PtyHostEvent) => void) | null } = { current: null };
    const transport: PtyHostTransport = {
      hostPid: null,
      post: () => undefined,
      attachRendererPort: () => undefined,
      request: () => Promise.resolve(undefined as never),
      setEventListener: (listener) => { listenerRef.current = listener; },
      shutdown: () => undefined,
    };
    const manager = new SessionManager({ ptyHostTransport: transport });
    const relay = { deliver: vi.fn(), deliverChunk: vi.fn(), onSessionIdFound: vi.fn() };
    manager.setRemoteSessionRelay(relay as unknown as RemoteSessionRelay);

    const hookFile: PtyHostEvent = { type: 'hookFile', sessionId: 's1', folder: 'inbox', name: '1-2.rec', content: 'K1\nidle\n\n{}' };
    const fileChunk: PtyHostEvent = { type: 'fileChunk', sessionId: 's1', key: 'transcript', offset: 0, reset: false, size: 2, data: 'aGk=' };
    expect(listenerRef.current).not.toBeNull();
    listenerRef.current?.(hookFile);
    listenerRef.current?.(fileChunk);

    expect(relay.deliver).toHaveBeenCalledTimes(1);
    expect(relay.deliver).toHaveBeenCalledWith(hookFile);
    expect(relay.deliverChunk).toHaveBeenCalledTimes(1);
    expect(relay.deliverChunk).toHaveBeenCalledWith(fileChunk);
  });
});

describe('an id found after a session on a host has started', () => {
  // The relay's tests call `setAgentSessionId` by hand. Without this, a capture that stopped reaching the relay
  // would leave a fresh Kimi with a name on its card and a transcript that never starts copying.
  it('takes the same path as any captured id, and comes back to the relay, which starts copying', async () => {
    const foundListener = vi.spyOn(RemoteSessionRelay.prototype, 'onSessionIdFound');
    const rig = await makeRig();
    const told = vi.spyOn(rig.relay, 'setAgentSessionId');
    await spawnRemote(rig);
    const reportFound = foundListener.mock.lastCall?.[0];

    reportFound?.('s1', 'agent-from-index');

    expect(rig.manager.getSession('s1')?.agentSessionId).toBe('agent-from-index');
    expect(told).toHaveBeenCalledWith('s1', 'agent-from-index');
    foundListener.mockRestore();
  });

  // A hand-run CLI in the same folder can write the only new line. Latched, that wrong id would resume someone else's conversation.
  it('stays open to the agent\'s own report, which replaces it when the two differ', async () => {
    const foundListener = vi.spyOn(RemoteSessionRelay.prototype, 'onSessionIdFound');
    const rig = await makeRig();
    await spawnRemote(rig);
    const reportFound = foundListener.mock.lastCall?.[0];
    const told = vi.spyOn(rig.relay, 'setAgentSessionId');

    reportFound?.('s1', 'agent-from-index');
    // The call the pty host's output scan makes for the exit hint (`agentSessionId` in `handleHostEvent`).
    (rig.manager as unknown as { telemetry: { notifyAgentSessionId(sessionId: string, id: string, source: 'output'): void } }).telemetry.notifyAgentSessionId('s1', 'agent-from-exit-hint', 'output');

    expect(rig.manager.getSession('s1')?.agentSessionId).toBe('agent-from-exit-hint');
    expect(told).toHaveBeenLastCalledWith('s1', 'agent-from-exit-hint');
    foundListener.mockRestore();
  });

  // A guessed id that closed the host's capture channel would latch: the agent's own report could never
  // replace it, and a resume would open someone else's conversation.
  it('keeps the host\'s capture channel open for an inferred id, and closes it for the agent\'s own report', async () => {
    const foundListener = vi.spyOn(RemoteSessionRelay.prototype, 'onSessionIdFound');
    const rig = await makeRig();
    await spawnRemote(rig);
    const reportFound = foundListener.mock.lastCall?.[0];
    const knownCommands = () => rig.postedCommands.filter((command) => command.type === 'setAgentSessionIdKnown');

    reportFound?.('s1', 'agent-from-index');
    expect(knownCommands()).toEqual([]);

    (rig.manager as unknown as { telemetry: { notifyAgentSessionId(sessionId: string, id: string, source: 'output'): void } }).telemetry.notifyAgentSessionId('s1', 'agent-from-exit-hint', 'output');
    expect(knownCommands()).toEqual([{ type: 'setAgentSessionIdKnown', sessionId: 's1' }]);
    foundListener.mockRestore();
  });
});

describe('an agent session id that arrives for a session on a host', () => {
  type TelemetryAccess = { telemetry: { notifyAgentSessionId(sessionId: string, id: string, source: 'output'): void } };
  type RegistryAccess = { registry: { get(sessionId: string): { hostId?: string } | undefined } };

  // A hook's id comes from the host and becomes part of a path here, so one that climbs out of a folder
  // must reach neither a row, the relay nor a listener.
  it('is dropped when it is no plain name: no row change, no relay call, no agent-session-id event', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    const told = vi.spyOn(rig.relay, 'setAgentSessionId');
    const emitted: string[] = [];
    rig.manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, id: string) => emitted.push(id));
    const changed = vi.fn();
    rig.manager.on('session-changed', changed);
    const ran = vi.fn();
    rig.manager.on('agent-ran', ran);
    const before = rig.manager.getSession('s1')?.agentSessionId;
    const knownBefore = rig.postedCommands.filter((command) => command.type === 'setAgentSessionIdKnown').length;

    (rig.manager as unknown as TelemetryAccess).telemetry.notifyAgentSessionId('s1', '../../x', 'output');

    // The agent did report, so the launch counts as run: one read as never started would get a retry.
    expect(ran).toHaveBeenCalledWith('s1');
    expect(rig.manager.getSession('s1')?.agentSessionId).toBe(before);
    expect(told).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(rig.postedCommands.filter((command) => command.type === 'setAgentSessionIdKnown')).toHaveLength(knownBefore);
  });

  it('is taken when it is a plain name', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    const told = vi.spyOn(rig.relay, 'setAgentSessionId');
    const emitted: string[] = [];
    rig.manager.on('agent-session-id', (_sessionId: string, _taskId: string, _projectId: string, id: string) => emitted.push(id));

    (rig.manager as unknown as TelemetryAccess).telemetry.notifyAgentSessionId('s1', 'agent-abc.1', 'output');

    expect(rig.manager.getSession('s1')?.agentSessionId).toBe('agent-abc.1');
    expect(told).toHaveBeenCalledWith('s1', 'agent-abc.1');
    expect(emitted).toEqual(['agent-abc.1']);
  });

  it('is not checked for a session that is not on a host', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    // The same session read as a local one: only a host's id comes from somewhere this computer does not trust.
    const row = (rig.manager as unknown as RegistryAccess).registry.get('s1');
    if (!row) throw new Error('the session has no registry row');
    row.hostId = undefined;

    (rig.manager as unknown as TelemetryAccess).telemetry.notifyAgentSessionId('s1', '../../x', 'output');

    expect(rig.manager.getSession('s1')?.agentSessionId).toBe('../../x');
  });
});

describe('a pty host that restarted under an agent working on a host', () => {
  // The new process never heard the agent start its turn, so without this macOS may nap it until the next change.
  it('is told again that the agent works, after its link is added back, and nothing of an idle one', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    const activityCache = vi.spyOn(rig.manager, 'getActivityCache');
    const addHostAgain = () => rig.manager.remoteHostRequest({
      op: 'addHost',
      hostId: 'host-a',
      connection: { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' },
      sessions: rig.manager.liveRemotePtys('host-a'),
    });
    const activityCommands = () => rig.postedCommands.filter((command) => command.type === 'setActivity');

    rig.postedCommands.length = 0;
    activityCache.mockReturnValue({ s1: 'idle' });
    await addHostAgain();
    expect(activityCommands()).toEqual([]);

    activityCache.mockReturnValue({ s1: 'thinking' });
    await addHostAgain();
    expect(activityCommands()).toEqual([{ type: 'setActivity', sessionId: 's1', activity: 'thinking' }]);
  });

  // Posted before the link is added, the command finds no route to the host and reaches the local core as a
  // session it does not hold, so the hold is never begun.
  it('posts that the agent works only after the addHost request has answered', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    vi.spyOn(rig.manager, 'getActivityCache').mockReturnValue({ s1: 'thinking' });
    let answerAddHost: () => void = () => undefined;
    const addHostAnswered = new Promise<void>((resolve) => { answerAddHost = resolve; });
    const handleRequest = rig.router.handleRequest.bind(rig.router) as (method: string, params: unknown) => Promise<unknown>;
    vi.spyOn(rig.router, 'handleRequest').mockImplementation((async (method: string, params: unknown) => {
      const answer = await handleRequest(method, params);
      if (method === 'remote') await addHostAnswered;
      return answer;
    }) as never);
    const activityCommands = () => rig.postedCommands.filter((command) => command.type === 'setActivity');
    rig.postedCommands.length = 0;

    const requesting = rig.manager.remoteHostRequest({
      op: 'addHost',
      hostId: 'host-a',
      connection: { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' },
      sessions: rig.manager.liveRemotePtys('host-a'),
    });
    // Long enough for the request to have been handed to the router and run, not for it to be answered.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(activityCommands()).toEqual([]);

    answerAddHost();
    await requesting;
    expect(activityCommands()).toEqual([{ type: 'setActivity', sessionId: 's1', activity: 'thinking' }]);
  });

  // The first add of a host in a run names no sessions: the agents it holds were all spawned after the link existed.
  it('posts nothing for an addHost that names no sessions, though an agent is working on that host', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    vi.spyOn(rig.manager, 'getActivityCache').mockReturnValue({ s1: 'thinking' });
    expect(rig.manager.liveRemotePtys('host-a')).toHaveLength(1);
    rig.postedCommands.length = 0;

    await rig.manager.remoteHostRequest({
      op: 'addHost',
      hostId: 'host-a',
      connection: { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' },
    });

    expect(rig.postedCommands.filter((command) => command.type === 'setActivity')).toEqual([]);
  });
});

describe('spawning an agent session on a host', () => {
  it('pushes the session\'s files before the agent exists, then starts the host\'s login shell in the project folder', async () => {
    const rig = await makeRig();

    const session = await spawnRemote(rig);

    expect(session.status).toBe('running');
    expect(session.pid).toBeNull();
    expect(fs.readFileSync(path.join(rig.hostSession, 'settings.json'), 'utf8')).toBe('{"hooks":{}}');
    expect(fs.statSync(path.join(rig.hostSession, 'wsl-hooks', 'inbox')).isDirectory()).toBe(true);
    const [file, args, options] = rig.helperRig.spawnPty.mock.calls[0] as [string, string[], { cwd: string; env: Record<string, string> }];
    expect(file).toBe('/bin/zsh');
    expect(args).toEqual(['--login']);
    expect(options.cwd).toBe(hostProject.replace(/\\/g, '/'));
    expect(options.env.KANGENTIC_TASK_ID).toBe('task-1');
    expect(Object.keys(options.env)).not.toContain('USERPROFILE');
  });

  it('pauses a resume whose host output says the conversation is missing, reading that output from the host (DESKTOP-4Y)', async () => {
    // The PTY has no pid here, so the watcher has no process tree for it and
    // the sweep can never look. The launch output is read back from the host over the link
    // and judges the launch itself, through the same pause the sweep uses.
    const rig = await makeRig();
    const neverStarted = vi.fn();
    rig.manager.on('agent-never-started', neverStarted);
    const parser = {
      reportsAgentStart: true,
      namesMissingConversation: (output: string, id: string) => output.includes(`No conversation found with session ID: ${id}`),
    } as unknown as AgentParser;
    await rig.manager.spawn({
      id: 's1',
      taskId: 'task-1',
      projectId: 'project-1',
      command: 'claude --resume conversation-1',
      cwd: shellFolder,
      statusOutputPath: rig.statusPath,
      eventsOutputPath: rig.eventsPath,
      exitSequence: ['\x03'],
      shell: 'zsh',
      agentParser: parser,
      resuming: true,
      agentSessionId: 'conversation-1',
      cliTarget: toStoredCliTarget(rig.place),
      remote: { hostId: 'host-a', cwd: hostProject.replace(/\\/g, '/'), shellName: 'zsh' },
    });
    // Past the 30 s grace, as the timer armed at spawn would find it.
    const registry = (rig.manager as unknown as { registry: Map<string, { startedAt: string }> }).registry;
    const row = registry.get('s1');
    if (!row) throw new Error('the spawn registered no session');
    row.startedAt = new Date(Date.now() - 34_000).toISOString();

    rig.helperRig.fakes[0].feed('No conversation found with session ID: conversation-1\r\n[dev@host api]$ ');

    await waitFor(() => neverStarted.mock.calls.length === 1);
    expect(neverStarted.mock.calls[0][0]).toBe('s1');
  });

  it('types the agent\'s command into the host\'s shell, quoted for it', async () => {
    const rig = await makeRig();

    await spawnRemote(rig);

    await waitFor(() => rig.helperRig.fakes[0].write.mock.calls.some((call) => String(call[0]).includes('claude --session-id abc')));
    const typed = rig.helperRig.fakes[0].write.mock.calls.map((call) => String(call[0])).find((text) => text.includes('claude --session-id abc'));
    expect(typed).toBe('clear; claude --session-id abc\r');
    expect(fs.existsSync(path.join(rig.hostSession, 'launch.sh'))).toBe(false);
  });

  it('turns a hook file the host publishes into an event in the session\'s events file', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);

    fs.writeFileSync(path.join(rig.hostSession, 'wsl-hooks', 'inbox', '1700000000000000000-4242.rec'), 'K1\nidle\n\n{}');

    await waitFor(() => fs.existsSync(rig.eventsPath) && fs.readFileSync(rig.eventsPath, 'utf8').includes('"idle"'));
  });

  it('delivers the last hook file published as the agent exited, before the exit is handled, and releases the session', async () => {
    const rig = await makeRig();
    const session = await spawnRemote(rig);
    const exits: string[] = [];
    rig.manager.on('exit', (sessionId: string) => exits.push(sessionId));

    fs.writeFileSync(path.join(rig.hostSession, 'wsl-hooks', 'inbox', '1700000000000000000-9.rec'), 'K1\nidle\n\n{}');
    rig.helperRig.fakes[0].exit(0);

    await waitFor(() => exits.includes(session.id));
    expect(fs.readFileSync(rig.eventsPath, 'utf8')).toContain('"idle"');
    await waitFor(() => !rig.relay.has('s1'));
  });

  // The spawn refuses a command its shell cannot start (`commandFitsShell`). A host is Linux whatever this computer is,
  // so Windows' command-line limit must not refuse a launch on a host: without it a long opening prompt that fits a
  // host's 131,072 bytes would be refused as `prompt-too-long` from a Windows computer.
  describe('a command over the Windows command-line limit and under Linux\'s', () => {
    const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const agentParser = {
      detectFirstOutput: () => false,
      removeHooks: vi.fn(),
      runtime: { activity: { kind: 'pty' as const, detectIdle: () => false }, sessionId: { fromOutput: () => null } },
    } as unknown as AgentParser;

    afterEach(() => {
      Object.defineProperty(process, 'platform', hostPlatform);
    });

    function asWindows(): void {
      Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'win32' });
    }

    it('stages the full command before opening the PTY and types only the launcher invocation', async () => {
      const rig = await makeRig();
      const launcherPath = path.join(rig.hostSession, 'launch.sh');
      let launcherAtSpawn: string | undefined;
      rig.helperRig.spawnPty.mockImplementationOnce(() => {
        launcherAtSpawn = fs.readFileSync(launcherPath, 'utf8');
        return rig.helperRig.fakes[0].pty;
      });
      asWindows();

      const session = await rig.manager.spawn({
        id: 's1',
        taskId: 'task-1',
        projectId: 'project-1',
        command: LONG_REMOTE_COMMAND,
        cwd: shellFolder,
        statusOutputPath: rig.statusPath,
        eventsOutputPath: rig.eventsPath,
        exitSequence: ['\x03'],
        shell: 'zsh',
        agentParser,
        cliTarget: toStoredCliTarget(rig.place),
        remote: { hostId: 'host-a', cwd: hostProject.replace(/\\/g, '/'), shellName: 'zsh' },
      });

      expect(session.status).toBe('running');
      expect(rig.helperRig.spawnPty).toHaveBeenCalledTimes(1);
      expect(launcherAtSpawn).toBe(`${LONG_REMOTE_COMMAND}\n`);
      expect(fs.existsSync(path.join(rig.localSession, 'launch.sh'))).toBe(false);
      if (hostPlatform.value !== 'win32') expect(fs.statSync(launcherPath).mode & 0o777).toBe(0o600);
      const { write } = rig.helperRig.fakes[0];
      await waitFor(() => write.mock.calls.some(([text]) => String(text).includes('launch.sh')));
      const [typed] = write.mock.calls.find(([text]) => String(text).includes('launch.sh'))!;
      expect(typed).toContain(launcherPath.replace(/\\/g, '/'));
      expect(typed).not.toContain('synthetic hook');
      expect(Buffer.byteLength(typed, 'utf8')).toBeLessThanOrEqual(TYPED_LINE_BYTE_BUDGET);

      rig.helperRig.fakes[0].exit(0);
      await waitFor(() => !rig.relay.has('s1'));
      expect(fs.existsSync(launcherPath)).toBe(false);
    });

    it('is refused for the same command on this computer as Windows (control)', async () => {
      const rig = await makeRig();
      asWindows();

      await expect(rig.manager.spawn({
        id: 's2',
        taskId: 'task-2',
        projectId: 'project-1',
        command: LONG_REMOTE_COMMAND,
        cwd: shellFolder,
        shell: 'zsh',
        agentParser,
      })).rejects.toBeInstanceOf(AgentCommandTooLongError);
    });
  });

  it('preserves a directory blocking launcher staging, cleans the pushed config, and starts nothing', async () => {
    const rig = await makeRig();
    const launcherPath = path.join(rig.hostSession, 'launch.sh');
    fs.mkdirSync(launcherPath, { recursive: true });
    fs.writeFileSync(path.join(launcherPath, 'keep.txt'), 'preserve');
    fs.writeFileSync(path.join(rig.localSession, 'mcp.json'), '{"token":"synthetic"}');

    const session = await spawnRemote(rig, LONG_REMOTE_COMMAND);

    expect(session.status).toBe('exited');
    expect(session.exitCode).toBe(-1);
    expect(rig.helperRig.spawnPty).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(launcherPath, 'keep.txt'), 'utf8')).toBe('preserve');
    expect(fs.existsSync(path.join(rig.hostSession, 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(rig.hostSession, 'mcp.json'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('preserves a dangling symlink blocking launcher staging', async () => {
    const rig = await makeRig();
    const launcherPath = path.join(rig.hostSession, 'launch.sh');
    const missingTarget = path.join(rig.hostSession, 'missing-target');
    fs.mkdirSync(rig.hostSession, { recursive: true });
    fs.symlinkSync(missingTarget, launcherPath);

    const session = await spawnRemote(rig, LONG_REMOTE_COMMAND);

    expect(session.status).toBe('exited');
    expect(rig.helperRig.spawnPty).not.toHaveBeenCalled();
    expect(fs.readlinkSync(launcherPath)).toBe(missingTarget);
    expect(fs.existsSync(missingTarget)).toBe(false);
  });

  it('ends the spawn as an exited session, not a throw, when the host has no connection, and starts nothing', async () => {
    const rig = await makeRig();
    rig.manager.setRemoteSessionRelay(new RemoteSessionRelay({
      files: {
        writeFiles: async () => { throw new Error('Connection refused'); },
        writeFileRaw: async () => ({}),
        watchHooks: async () => ({}),
        unwatchHooks: async () => ({}),
        removeFiles: async () => ({}),
        removeEmptyDirectories: async () => ({}),
      },
    }));

    // A throw here left a promoted queue row `queued` for good, so a failed registration ends the session
    // as an exited placeholder the board can show, with the host's words in its scrollback.
    const session = await spawnRemote(rig);

    expect(session.status).toBe('exited');
    expect(session.exitCode).toBe(-1);
    expect(rig.helperRig.spawnPty).not.toHaveBeenCalled();
  });
});

describe('taking back an agent a host kept running while the app was closed', () => {
  /** A first app process starts the agent and goes away without ending it; a second one attaches to the same host. */
  async function relaunch(): Promise<{ first: Rig; second: Rig }> {
    const first = await makeRig();
    await spawnRemote(first);
    // The quit: this process's link lets go. The host, and the agent on it, stay, and so do its watches.
    await first.router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await makeRig(first.helperRig);
    return { first, second };
  }

  function adoptInput(rig: Rig) {
    return {
      id: 's1',
      taskId: 'task-1',
      projectId: 'project-1',
      command: '',
      cwd: shellFolder,
      startPath: 'startup_recovery' as const,
      statusOutputPath: rig.statusPath,
      eventsOutputPath: rig.eventsPath,
      exitSequence: ['\x03' as const],
      shell: 'zsh',
      cliTarget: toStoredCliTarget(rig.place),
      remote: { hostId: 'host-a', cwd: hostProject.replace(/\\/g, '/'), shellName: 'zsh' },
      restoredGrid: { cols: 100, rows: 30 },
    };
  }

  it('registers the running agent as a session, starting nothing and typing nothing', async () => {
    const { first, second } = await relaunch();
    const typedBefore = first.helperRig.fakes[0].write.mock.calls.length;

    const session = await second.manager.adoptRemoteSession(adoptInput(second));

    expect(session?.status).toBe('running');
    expect(session?.id).toBe('s1');
    expect(first.helperRig.spawnPty).toHaveBeenCalledTimes(1);
    expect(second.manager.listSessions().map((entry) => entry.id)).toEqual(['s1']);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(first.helperRig.fakes[0].write.mock.calls.length).toBe(typedBefore);
  });

  // GitHub #392: the prompt is still on the agent's screen, and a take-back has no command to read it from.
  it('knows the ids its record\'s prompt quotes, and drops one the host reads back', async () => {
    const { second } = await relaunch();
    const quotedId = '019d60ac-b67c-7a22-bcbb-af55c8295c38';
    const ownId = '4231e6aa-5409-4749-9272-270e9aab079b';

    await second.manager.adoptRemoteSession({ ...adoptInput(second), openingText: `it said session id: ${quotedId}` });

    const internals = second.manager as unknown as {
      handleHostEvent(event: unknown): void;
      registry: { get(id: string): { agentSessionId?: string } | undefined };
    };
    internals.handleHostEvent({ type: 'agentSessionId', sessionId: 's1', capturedId: quotedId });
    expect(internals.registry.get('s1')?.agentSessionId).toBeUndefined();
    internals.handleHostEvent({ type: 'agentSessionId', sessionId: 's1', capturedId: ownId });
    expect(internals.registry.get('s1')?.agentSessionId).toBe(ownId);
  });

  it('leaves the files already on the host as they are, since a running CLI reads some of them', async () => {
    const { first, second } = await relaunch();
    const settings = path.join(first.hostSession, 'settings.json');
    const launcher = path.join(first.hostSession, 'launch.sh');
    fs.writeFileSync(settings, '{"hooks":{"edited":"on the host"}}');
    fs.writeFileSync(launcher, 'existing launcher\n');

    await second.manager.adoptRemoteSession(adoptInput(second));

    expect(fs.readFileSync(settings, 'utf8')).toBe('{"hooks":{"edited":"on the host"}}');
    expect(fs.readFileSync(launcher, 'utf8')).toBe('existing launcher\n');
  });

  it('keeps the events file the agent already wrote, and brings in what it published while nobody was attached', async () => {
    const { first, second } = await relaunch();
    fs.writeFileSync(second.eventsPath, '{"before":"the quit"}\n');
    fs.writeFileSync(path.join(first.hostSession, 'wsl-hooks', 'inbox', '1700000000000000000-4242.rec'), 'K1\nidle\n\n{}');

    await second.manager.adoptRemoteSession(adoptInput(second));

    await waitFor(() => fs.readFileSync(second.eventsPath, 'utf8').includes('"idle"'));
    expect(fs.readFileSync(second.eventsPath, 'utf8')).toContain('"before":"the quit"');
  });

  describe('an agent that stays quiet after it is taken back', () => {
    it('is on screen at once, so its terminal is not left on the launch overlay waiting for output', async () => {
      const { second } = await relaunch();
      const lifted: string[] = [];
      second.manager.on('first-output', (sessionId: string) => lifted.push(sessionId));

      await second.manager.adoptRemoteSession(adoptInput(second));

      // The fake agent writes nothing, as an idle one does. Only the take itself can say it is there.
      expect(lifted).toEqual(['s1']);
      expect(await second.manager.awaitAgentReady('s1', 20)).toBe(true);
    });

    it('has run, for a launch report that reads "never started" off an agent that shows no evidence', async () => {
      const { second } = await relaunch();
      // An adapter that reports its own start: its silence is what reads as a launch that never began.
      const agentParser = { reportsAgentStart: true } as unknown as SpawnSessionInput['agentParser'];

      await second.manager.adoptRemoteSession({ ...adoptInput(second), agentParser, agentName: 'stand-in' });

      expect(second.manager.agentStartPending('s1')).toBe(false);
    });

    it('opens with the model its record last saw, so its card and context bar show a model and not a spinner', async () => {
      const { second } = await relaunch();
      const usages: Array<{ id: string; model: string }> = [];
      second.manager.on('usage', (sessionId: string, usage: { model: { displayName: string } }) => {
        usages.push({ id: sessionId, model: usage.model.displayName });
      });

      await second.manager.adoptRemoteSession({ ...adoptInput(second), modelSoFar: { id: 'composer-2', displayName: 'Composer 2' } });

      expect(usages.some((entry) => entry.id === 's1' && entry.model === 'Composer 2')).toBe(true);
    });

    it('opens with occupancy its record last saw, so the card bar is not 0% while the agent is quiet', async () => {
      const { second } = await relaunch();
      const percents: Array<{ id: string; percent: number }> = [];
      second.manager.on('usage', (sessionId: string, usage: { contextWindow: { usedPercentage: number } }) => {
        percents.push({ id: sessionId, percent: usage.contextWindow.usedPercentage });
      });

      await second.manager.adoptRemoteSession({ ...adoptInput(second), occupancySoFar: 9.2 });

      expect(percents.some((entry) => entry.id === 's1' && entry.percent === 9.2)).toBe(true);
    });

    it('tells the adapter this process did not start the agent, so it does not ask this computer for a model', async () => {
      const { second } = await relaunch();
      const takingBack: boolean[] = [];
      const agentParser = {
        attachSession(context: { takingBack?: boolean }) {
          takingBack.push(context.takingBack === true);
        },
      } as unknown as SpawnSessionInput['agentParser'];

      await second.manager.adoptRemoteSession({ ...adoptInput(second), agentParser, agentName: 'stand-in' });

      expect(takingBack).toEqual([true]);
    });

    it('reads occupancy from the screen that is already up, so a TUI that still holds it fills the card', async () => {
      const { second } = await relaunch();
      const percents: number[] = [];
      second.manager.on('usage', (_sessionId: string, usage: { contextWindow: { usedPercentage: number } }) => {
        percents.push(usage.contextWindow.usedPercentage);
      });
      const agentParser = {
        usageFromOutput() {
          return { contextWindow: { usedPercentage: 9.2 } };
        },
      } as unknown as SpawnSessionInput['agentParser'];

      await second.manager.adoptRemoteSession({ ...adoptInput(second), agentParser, agentName: 'stand-in' });
      await waitFor(() => percents.includes(9.2));
    });

    it('adds no model when its record saw none', async () => {
      const { second } = await relaunch();
      const usages: string[] = [];
      second.manager.on('usage', (sessionId: string) => usages.push(sessionId));

      await second.manager.adoptRemoteSession(adoptInput(second));

      expect(usages).not.toContain('s1');
    });
  });

  it('ends the session when the rejoined agent exits, as any session ends', async () => {
    const { first, second } = await relaunch();
    const exits: string[] = [];
    second.manager.on('exit', (sessionId: string) => exits.push(sessionId));
    await second.manager.adoptRemoteSession(adoptInput(second));

    first.helperRig.fakes[0].exit(0);

    await waitFor(() => exits.includes('s1'));
    expect(second.manager.listSessions().find((entry) => entry.id === 's1')?.status).toBe('exited');
  });

  it('returns null, and registers nothing, when the agent exited while nobody was attached', async () => {
    const { first, second } = await relaunch();
    first.helperRig.fakes[0].exit(0);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const session = await second.manager.adoptRemoteSession(adoptInput(second));

    expect(session).toBeNull();
    expect(second.manager.listSessions()).toEqual([]);
  });

  /** The times the host was asked to hand an agent back, from the router every request passes through. */
  function adoptAsks(handleRequest: { mock: { calls: unknown[][] } }): number {
    return handleRequest.mock.calls.filter((call) => call[0] === 'remote' && (call[1] as { op?: string }).op === 'adopt').length;
  }

  // The settler hangs up what counts as let go, so a take-back counted as one would end the agent it is taking back.
  it('does not count the agent being taken back as let go while the host has not answered', async () => {
    const { second } = await relaunch();
    const handleRequest = second.router.handleRequest.bind(second.router) as (method: string, params: unknown, options?: unknown) => Promise<unknown>;
    let duringTake: { held: string[]; letGo: string[] } | null = null;
    vi.spyOn(second.router, 'handleRequest').mockImplementation((async (method: string, params: unknown, options?: unknown) => {
      if (method === 'remote' && (params as { op?: string }).op === 'adopt') {
        // One turn on: the request leaves in the same tick that records the take, which nothing else can observe.
        await Promise.resolve();
        duringTake = {
          held: second.manager.liveRemotePtys('host-a').map((route) => route.sessionId),
          letGo: [...second.manager.letGoRemoteTerminals('host-a').keys()],
        };
      }
      return handleRequest(method, params, options);
    }) as never);

    await second.manager.adoptRemoteSession(adoptInput(second));

    // The handle exists and no row holds it yet, which is all that would otherwise read as let go.
    expect(duringTake).toEqual({ held: ['s1'], letGo: [] });
  });

  describe('a record two recovery passes both ask for', () => {
    it('goes on counting the run its record holds, once however many passes ask', async () => {
      const { second } = await relaunch();
      const toolBreakdown = [{ toolName: 'Bash', callCount: 12, totalDurationMs: 900, interruptedCount: 1 }];
      const runSoFar = { toolBreakdown, compactionCount: 2 };

      await second.manager.adoptRemoteSession({ ...adoptInput(second), runSoFar });
      await second.manager.adoptRemoteSession({ ...adoptInput(second), runSoFar });

      expect(second.manager.getToolCallCount('s1')).toBe(12);
      expect(second.manager.getToolBreakdown('s1')).toEqual(toolBreakdown);
      expect(second.manager.getCompactionCount('s1')).toBe(2);
    });

    it('returns the session already held as running, and does not ask the host a second time or drain the first', async () => {
      const { first, second } = await relaunch();
      const taken = await second.manager.adoptRemoteSession(adoptInput(second));
      const handleRequest = vi.spyOn(second.router, 'handleRequest');

      const again = await second.manager.adoptRemoteSession(adoptInput(second));

      expect(taken?.status).toBe('running');
      expect(again?.id).toBe('s1');
      expect(again?.status).toBe('running');
      expect(adoptAsks(handleRequest)).toBe(0);
      expect(second.manager.listSessions().map((entry) => [entry.id, entry.status])).toEqual([['s1', 'running']]);
      expect(first.helperRig.fakes[0].kill).not.toHaveBeenCalled();
    });

    it('shares one take between two calls in the same tick: the host is asked once and the first session is not drained', async () => {
      const { first, second } = await relaunch();
      const handleRequest = vi.spyOn(second.router, 'handleRequest');
      const register = vi.spyOn(second.relay, 'register');

      const [one, other] = await Promise.all([
        second.manager.adoptRemoteSession(adoptInput(second)),
        second.manager.adoptRemoteSession(adoptInput(second)),
      ]);

      expect(adoptAsks(handleRequest)).toBe(1);
      expect(register).toHaveBeenCalledTimes(1);
      expect(one?.id).toBe('s1');
      expect(other?.id).toBe('s1');
      expect(second.manager.listSessions().map((entry) => [entry.id, entry.status])).toEqual([['s1', 'running']]);
      expect(first.helperRig.fakes[0].kill).not.toHaveBeenCalled();
    });

    it('leaves nothing in flight when the take fails, so a later call asks the host again', async () => {
      const { second } = await relaunch();
      const handleRequest = vi.spyOn(second.router, 'handleRequest');
      handleRequest.mockImplementationOnce(async () => { throw new Error('the link dropped'); });

      await expect(second.manager.adoptRemoteSession(adoptInput(second))).rejects.toThrow('the link dropped');
      expect(adoptAsks(handleRequest)).toBe(1);

      const retried = await second.manager.adoptRemoteSession(adoptInput(second));

      expect(adoptAsks(handleRequest)).toBe(2);
      expect(retried?.status).toBe('running');
    });
  });

  it('adds no session, forgets the handle and leaves the agent running when the registration with the relay fails', async () => {
    const { first, second } = await relaunch();
    const handles = (second.manager as unknown as { host: { handles: Map<number, unknown> } }).host.handles;
    const handlesBefore = handles.size;
    vi.spyOn(second.relay, 'register').mockRejectedValueOnce(new Error('the host refused the registration'));

    await expect(second.manager.adoptRemoteSession(adoptInput(second))).rejects.toThrow('the host refused the registration');

    expect(second.manager.listSessions()).toEqual([]);
    expect(handles.size).toBe(handlesBefore);
    expect(first.helperRig.fakes[0].kill).not.toHaveBeenCalled();
    // The agent is still there for the next attempt, which takes it back.
    const retried = await second.manager.adoptRemoteSession(adoptInput(second));
    expect(retried?.status).toBe('running');
  });
});

// Sentry DESKTOP-6M: the host refused a task's start because its earlier PTY was still alive there, and the
// card showed a start that failed for no reason it named. What a user loses if these break: a task on a host
// that never starts its agent after a quick drag out and back, a second agent beside the first in one worktree,
// or an agent waiting to be taken back hung up.
describe('a start the host refused because the task\'s earlier terminal is still alive there', () => {
  // The console spies each test reads are restored even when an assertion fails before its own restore.
  afterEach(() => {
    vi.restoreAllMocks();
    shutdownState.shuttingDown = false;
  });

  /** A removeSession main posted to the host for this session. */
  function removalPosted(rig: Rig, sessionId: string): boolean {
    return rig.postedCommands.some((command) => command.type === 'removeSession' && command.sessionId === sessionId);
  }

  const agentParser = {
    detectFirstOutput: () => false,
    removeHooks: vi.fn(),
    runtime: { activity: { kind: 'pty' as const, detectIdle: () => false }, sessionId: { fromOutput: () => null } },
  } as unknown as AgentParser;

  /** A start of task-1 under its own session id, with that session's folder ready to push. */
  function spawnTaskOne(rig: Rig, id: string, parser?: AgentParser) {
    const localSession = path.join(shellFolder, '.kangentic', 'sessions', id);
    fs.mkdirSync(localSession, { recursive: true });
    prepareWslHookTransport(localSession);
    fs.writeFileSync(path.join(localSession, 'settings.json'), '{"hooks":{}}');
    return rig.manager.spawn({
      id,
      taskId: 'task-1',
      projectId: 'project-1',
      command: 'claude --session-id abc',
      cwd: shellFolder,
      statusOutputPath: path.join(localSession, 'status.json'),
      eventsOutputPath: path.join(localSession, 'events.jsonl'),
      exitSequence: ['\x03'],
      shell: 'zsh',
      ...(parser ? { agentParser: parser } : {}),
      cliTarget: toStoredCliTarget(rig.place),
      remote: { hostId: 'host-a', cwd: hostProject.replace(/\\/g, '/'), shellName: 'zsh' },
    });
  }

  /**
   * The settler `remote-hosting.ts` wires, over this rig's real host service and manager. The hangup is always
   * a stub: the fake PTYs' pids could name real processes on this machine, so `HANG_UP_SCRIPT` never runs here.
   */
  function wireSettler(
    rig: Rig,
    overrides: Partial<Omit<LiveSpawnRefusalDeps, 'hangUp'>> & { hangUp?: ReturnType<typeof vi.fn<LiveSpawnRefusalDeps['hangUp']>> } = {},
  ) {
    const hangUp = overrides.hangUp ?? vi.fn<LiveSpawnRefusalDeps['hangUp']>(async () => 0);
    rig.manager.setLiveSpawnRefusalSettler(createLiveSpawnRefusalSettler({
      snapshot: (hostId) => rig.service.snapshot(hostId),
      heldHere: (hostId) => new Set(rig.manager.liveRemotePtys(hostId).map((route) => route.sessionId)),
      letGo: (hostId) => rig.manager.letGoRemoteTerminals(hostId),
      kill: (hostId, sessionId) => rig.manager.killLetGoRemoteTerminal(hostId, sessionId),
      settleGone: (hostId, sessionId, exitCode) => rig.manager.settleGoneRemoteTerminal(hostId, sessionId, exitCode),
      runningRecordIds: () => new Set<string>(),
      waitMs: 1_500,
      pollMs: 20,
      ...overrides,
      hangUp,
    }));
    return { hangUp };
  }

  /**
   * What the failed start's report says became of the refusal, read off its local `[AGENT-LAUNCH]` line. The
   * settlement rides the refused error through `handleSpawnFailure` to `recordSpawnFailure`, so this pins that
   * the outcome reaches the report and does not fall back to `not_settled`.
   */
  function reportedLiveRefusal(warned: { mock: { calls: unknown[][] } }): string | null {
    const line = warned.mock.calls.map((call) => String(call[0])).find((text) => text.includes('cause=remote-refused-live'));
    return line?.match(/live_refusal=(\S+)/)?.[1] ?? null;
  }

  async function aliveOnHost(rig: Rig): Promise<string[]> {
    return (await rig.service.snapshot('host-a')).sessions.filter((record) => record.alive).map((record) => record.sessionId);
  }

  /** A first app process starts s1 and lets go; a second one (a new boot) holds nothing of it. */
  async function afterRelaunch(): Promise<{ first: Rig; second: Rig }> {
    const first = await makeRig(undefined, 2);
    await spawnTaskOne(first, 's1');
    await first.router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { first, second: await makeRig(first.helperRig) };
  }

  it('waits for its own exiting terminal, then starts the agent with no failed start (lead a)', async () => {
    const rig = await makeRig(undefined, 2);
    const logged = vi.spyOn(console, 'log');
    let released = false;
    const { hangUp } = wireSettler(rig, {
      // The old PTY's exit lands during the wait, as a kill the host is still carrying out does.
      sleep: async (milliseconds) => {
        if (!released) {
          released = true;
          rig.helperRig.fakes[0].exit(0);
        }
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
      },
    });
    await spawnTaskOne(rig, 's1');

    // The fake's kill emits no exit, so the host still counts s1 alive when s2's start reaches it.
    const second = await spawnTaskOne(rig, 's2');

    expect(second.status).toBe('running');
    expect(rig.helperRig.spawnPty).toHaveBeenCalledTimes(2);
    expect(hangUp).not.toHaveBeenCalled();
    // The retry succeeded, so no refusal stands and the old row's host state is dropped.
    expect(removalPosted(rig, 's1')).toBe(true);
    // The refusal's code reached the spawn flow, and the PTY still exiting was read as this app's own.
    expect(logged.mock.calls.some((call) => String(call[0]).includes('(cleared_by_wait)'))).toBe(true);
    logged.mockRestore();
  });

  it('hangs up a terminal nothing holds and no record names, then starts the agent (lead b)', async () => {
    const { first, second } = await afterRelaunch();
    const logged = vi.spyOn(console, 'log');
    const { hangUp } = wireSettler(second, {
      hangUp: vi.fn<LiveSpawnRefusalDeps['hangUp']>(async (_hostId, _projectId, sessionIds) => {
        first.helperRig.fakes[0].exit(0);
        return sessionIds.size;
      }),
    });

    const session = await spawnTaskOne(second, 's2');

    expect(session.status).toBe('running');
    expect(hangUp).toHaveBeenCalledTimes(1);
    expect([...hangUp.mock.calls[0][2]]).toEqual(['s1']);
    expect(logged.mock.calls.some((call) => String(call[0]).includes('(ended_unowned)'))).toBe(true);
    logged.mockRestore();
  });

  it('ends nothing a running record names, and the card says why the start was refused', async () => {
    const { first, second } = await afterRelaunch();
    const { hangUp } = wireSettler(second, { runningRecordIds: () => new Set(['s1']) });
    const warned = vi.spyOn(console, 'warn');

    const session = await spawnTaskOne(second, 's2', agentParser);

    expect(session.status).toBe('exited');
    expect(session.startBlockedReason).toBe('host-terminal-live');
    expect(reportedLiveRefusal(warned)).toBe('pending_take_back');
    warned.mockRestore();
    expect(hangUp).not.toHaveBeenCalled();
    expect(first.helperRig.spawnPty).toHaveBeenCalledTimes(1);
    expect(await aliveOnHost(second)).toEqual(['s1']);
  });

  // An older host program deletes a live entry on `removeSession`, which disarms its one-PTY-per-task guard:
  // the next start would run a second agent beside the first. A refused start leaves the live one's entry.
  it('posts no removeSession for the live terminal when the refusal stands', async () => {
    const rig = await makeRig(undefined, 2);
    wireSettler(rig, { waitMs: 100 });
    await spawnTaskOne(rig, 's1');
    const warned = vi.spyOn(console, 'warn');

    const second = await spawnTaskOne(rig, 's2', agentParser);

    expect(second.status).toBe('exited');
    expect(second.startBlockedReason).toBe('host-terminal-live');
    expect(reportedLiveRefusal(warned)).toBe('still_live');
    warned.mockRestore();
    expect(rig.postedCommands.some((command) => command.type === 'removeSession' && command.sessionId === 's1')).toBe(false);
    expect(await aliveOnHost(rig)).toEqual(['s1']);

    // The row was kept on the host while its PTY ran. Its exit lands later, and only then does the host drop it.
    rig.helperRig.fakes[0].exit(0);
    await waitFor(() => removalPosted(rig, 's1'));
    await waitFor(async () => !(await rig.service.snapshot('host-a')).sessions.some((record) => record.sessionId === 's1'));
  });

  // A host whose snapshot reads clear while its guard still refuses: the one retry is all it gets, and the report
  // says the retry was refused rather than the first ask's outcome.
  it('tries once more after a clear answer, and reports a second refusal as retry_refused', async () => {
    const rig = await makeRig(undefined, 2);
    wireSettler(rig, { snapshot: async () => ({ sessions: [] }) });
    await spawnTaskOne(rig, 's1');
    const warned = vi.spyOn(console, 'warn');
    const asked = vi.spyOn(rig.router, 'handleRequest');

    const second = await spawnTaskOne(rig, 's2', agentParser);

    expect(second.status).toBe('exited');
    expect(second.startBlockedReason).toBe('host-terminal-live');
    expect(reportedLiveRefusal(warned)).toBe('retry_refused');
    expect(asked.mock.calls.filter((call) => call[0] === 'spawn')).toHaveLength(2);
    warned.mockRestore();
    // The stale empty list must not let the live sibling's host state go.
    expect(removalPosted(rig, 's1')).toBe(false);
    expect(await aliveOnHost(rig)).toEqual(['s1']);
  });

  // Without it the report of a start refused twice no longer says whether anything had tried to end the old agent.
  it('keeps what had been sent to the old terminal when the retry is refused too', async () => {
    const rig = await makeRig(undefined, 2);
    let asked = 0;
    wireSettler(rig, {
      snapshot: async (hostId) => {
        asked += 1;
        // Alive at the first ask, and gone at the next, though the host's own guard still refuses.
        return asked === 1 ? rig.service.snapshot(hostId) : { sessions: [] };
      },
      letGo: () => new Map([['s1', { killSentAtMs: Date.now() - 30_000, parked: false }]]),
      settleGone: () => undefined,
    });
    await spawnTaskOne(rig, 's1');
    const warned = vi.spyOn(console, 'warn');

    await spawnTaskOne(rig, 's2', agentParser);

    expect(reportedLiveRefusal(warned)).toBe('retry_refused');
    const line = warned.mock.calls.map((call) => String(call[0])).find((text) => text.includes('cause=remote-refused-live'));
    expect(line).toContain('old_kill=under_1m');
    warned.mockRestore();
  });

  it('starts nothing more when the quit begins during the settle, and reports retry_skipped', async () => {
    const rig = await makeRig(undefined, 2);
    wireSettler(rig, {
      snapshot: async () => {
        shutdownState.shuttingDown = true;
        return { sessions: [] };
      },
    });
    await spawnTaskOne(rig, 's1');
    const warned = vi.spyOn(console, 'warn');
    const asked = vi.spyOn(rig.router, 'handleRequest');

    const second = await spawnTaskOne(rig, 's2', agentParser);

    expect(second.status).toBe('exited');
    expect(reportedLiveRefusal(warned)).toBe('retry_skipped');
    expect(asked.mock.calls.filter((call) => call[0] === 'spawn')).toHaveLength(1);
    warned.mockRestore();
    expect(removalPosted(rig, 's1')).toBe(false);
  });

  /**
   * The hangup as `remote-hosting.ts` wires it, through the real `endSessionsLeftRunning`. Only the script is a stub:
   * it exits the fakes whose pids it was given, so a pid the service left out stays alive.
   */
  function wireRealHangUp(rig: Rig) {
    const hungUpPids: string[] = [];
    vi.spyOn(rig.service, 'runCommand').mockImplementation(async (_hostId, request) => {
      for (const pid of (request.args ?? []).slice(3)) {
        hungUpPids.push(pid);
        rig.helperRig.fakes.find((fake) => String(fake.pty.pid) === pid)?.exit(129);
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false } as never;
    });
    const { hangUp } = wireSettler(rig, {
      waitMs: 4_000,
      hangUp: vi.fn<LiveSpawnRefusalDeps['hangUp']>((hostId, projectId, sessionIds, keepSessionIds, waitMs) => rig.service.endSessionsLeftRunning(hostId, new Set([projectId]), {
        onlySessionIds: sessionIds,
        keepSessionIds,
        isLetGo: (sessionId) => rig.manager.letGoRemoteTerminals(hostId).has(sessionId),
        timeoutMs: waitMs,
        pollMs: 20,
      })),
    });
    return { hangUp, hungUpPids };
  }

  // Sentry DESKTOP-6S: a pause sent its one kill and finished with the terminal still up, and the Resume minutes
  // later polled it for five seconds and gave up.
  it('ends a terminal a pause let go of and left alive, then starts the resumed agent', async () => {
    const rig = await makeRig(undefined, 2);
    const { hungUpPids } = wireRealHangUp(rig);
    await spawnTaskOne(rig, 's1');
    await rig.manager.suspend('s1');
    expect(rig.manager.getSession('s1')?.status).toBe('suspended');
    expect(rig.helperRig.fakes[0].kill).toHaveBeenCalled();
    // The fake ignores the hangup, so the host still counts it alive.
    expect(await aliveOnHost(rig)).toEqual(['s1']);

    const resumed = await spawnTaskOne(rig, 's2');

    expect(resumed.status).toBe('running');
    expect(hungUpPids).toEqual([String(rig.helperRig.fakes[0].pty.pid)]);
    expect(await aliveOnHost(rig)).toEqual(['s2']);
    // The host sends the exit behind the session's last hook records, so the handle goes a little later.
    await waitFor(() => rig.manager.liveRemotePtys('host-a').length === 1);
    expect(rig.manager.liveRemotePtys('host-a').map((route) => route.sessionId)).toEqual(['s2']);
  }, 15_000);

  it('never ends a terminal a session still uses, and says why the start was refused', async () => {
    const rig = await makeRig(undefined, 2);
    const { hangUp, hungUpPids } = wireRealHangUp(rig);
    await spawnTaskOne(rig, 's1');
    // A row this task's own drain cannot see, whose terminal the host still counts as the task's.
    const row = (rig.manager as unknown as { registry: { get(sessionId: string): { taskId: string; pty: unknown } | undefined } }).registry.get('s1');
    if (!row) throw new Error('the session has no registry row');
    row.taskId = 'task-elsewhere';
    const warned = vi.spyOn(console, 'warn');

    const second = await spawnTaskOne(rig, 's2', agentParser);

    expect(second.status).toBe('exited');
    expect(reportedLiveRefusal(warned)).toBe('still_live');
    expect(hangUp).not.toHaveBeenCalled();
    expect(hungUpPids).toEqual([]);
    expect(rig.helperRig.fakes[0].kill).not.toHaveBeenCalled();
    expect(row.pty).not.toBeNull();
    expect(await aliveOnHost(rig)).toEqual(['s1']);
  }, 15_000);

  // The hangup goes by session id, and the host knows one pid per id: the one in use.
  it('does not count a stale handle as let go while its session holds a newer terminal', async () => {
    const rig = await makeRig();
    await spawnTaskOne(rig, 's1');
    const { host, registry } = rig.manager as unknown as { host: { liveRemoteHandles(hostId: string): unknown[] }; registry: { get(sessionId: string): { pty: unknown } | undefined } };
    const stale = { sessionId: 's1', killSentAtMs: 1, hasExited: false };
    vi.spyOn(host, 'liveRemoteHandles').mockReturnValue([stale, registry.get('s1')?.pty]);

    expect(rig.manager.letGoRemoteTerminals('host-a').size).toBe(0);
  });

  // A handle left behind counts as a live terminal for the rest of the run, which holds the host's program update.
  it('forgets a terminal the host says is gone, though its exit was never delivered', async () => {
    const rig = await makeRig(undefined, 2);
    let asked = 0;
    wireSettler(rig, {
      snapshot: async (hostId) => {
        const { sessions } = await rig.service.snapshot(hostId);
        asked += 1;
        return { sessions: sessions.map((record) => (asked > 1 && record.sessionId === 's1' ? { ...record, alive: false, exitCode: 129 } : record)) };
      },
    });
    await spawnTaskOne(rig, 's1');
    const exits: Array<[string, number]> = [];
    rig.manager.on('exit', (sessionId: string, exitCode: number) => { exits.push([sessionId, exitCode]); });

    await spawnTaskOne(rig, 's2', agentParser);

    await waitFor(() => !rig.manager.liveRemotePtys('host-a').some((route) => route.sessionId === 's1'));
    expect(exits).toContainEqual(['s1', 129]);
  });

  // The host counts a terminal gone before it sends the exit, which waits for the session's last hook records.
  // Settled at once, the session ended first and those records (a SessionEnd) were read by no one.
  it('takes the terminal\'s own exit when it arrives after the host said it is gone', async () => {
    const rig = await makeRig();
    await spawnTaskOne(rig, 's1');
    const exits: Array<[string, number]> = [];
    rig.manager.on('exit', (sessionId: string, exitCode: number) => { exits.push([sessionId, exitCode]); });
    rig.manager.kill('s1');
    await waitFor(() => rig.manager.letGoRemoteTerminals('host-a').has('s1'));

    rig.manager.settleGoneRemoteTerminal('host-a', 's1', null);
    expect(exits).toEqual([]);
    rig.helperRig.fakes[0].exit(7);

    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([['s1', 7]]);
  });

  it('ends nothing and tries no second start when the host cannot be asked', async () => {
    const rig = await makeRig(undefined, 2);
    const { hangUp } = wireSettler(rig, { snapshot: () => Promise.reject(new Error('the link dropped')) });
    await spawnTaskOne(rig, 's1');
    const warned = vi.spyOn(console, 'warn');
    const asked = vi.spyOn(rig.router, 'handleRequest');

    const second = await spawnTaskOne(rig, 's2', agentParser);

    expect(second.status).toBe('exited');
    expect(second.startBlockedReason).toBe('host-terminal-live');
    // A retry would read `retry_refused` and send the host a second spawn.
    expect(reportedLiveRefusal(warned)).toBe('could_not_ask');
    expect(asked.mock.calls.filter((call) => call[0] === 'spawn')).toHaveLength(1);
    warned.mockRestore();
    expect(hangUp).not.toHaveBeenCalled();
    expect(removalPosted(rig, 's1')).toBe(false);
  });
});

describe('which terminals on a host count as let go, and what is sent to one', () => {
  type RegistryAccess = { registry: { get(sessionId: string): { pty: unknown } | undefined } };

  /** s1 running on the host with no row holding its terminal, and nothing sent to it. */
  async function letGoWithNoKill(): Promise<Rig> {
    const rig = await makeRig();
    await spawnRemote(rig);
    const row = (rig.manager as unknown as RegistryAccess).registry.get('s1');
    if (!row) throw new Error('the session has no registry row');
    row.pty = null;
    return rig;
  }

  const killCommands = (rig: Rig) => rig.postedCommands.filter((command) => command.type === 'kill');

  // Its handle exists before its row does, and a terminal read as let go there would be hung up as it starts.
  it('does not count the terminal of a start still under way', async () => {
    const rig = await makeRig();
    const host = (rig.manager as unknown as { host: PtyHostClient }).host;
    const spawn = host.spawn.bind(host);
    let beforeItsRowHeldIt: { held: string[]; letGo: string[] } | null = null;
    vi.spyOn(host, 'spawn').mockImplementation(async (params) => {
      const outcome = await spawn(params);
      beforeItsRowHeldIt = {
        held: rig.manager.liveRemotePtys('host-a').map((route) => route.sessionId),
        letGo: [...rig.manager.letGoRemoteTerminals('host-a').keys()],
      };
      return outcome;
    });

    await spawnRemote(rig);

    expect(beforeItsRowHeldIt).toEqual({ held: ['s1'], letGo: [] });
  });

  // A kill that never reaches the host leaves the agent running there, and its task's next start refused.
  it('sends the kill to the host for a let-go terminal that was never sent one', async () => {
    const rig = await letGoWithNoKill();
    expect(rig.manager.letGoRemoteTerminals('host-a').get('s1')).toEqual({ killSentAtMs: null, parked: false });

    rig.manager.killLetGoRemoteTerminal('host-a', 's1');

    expect(killCommands(rig)).toHaveLength(1);
    await waitFor(() => rig.helperRig.fakes[0].kill.mock.calls.length === 1);
  });

  // A young agent's kill waits for its exit keys to be taken. Sent early, it is cut short in the middle of them.
  it('leaves a terminal whose kill is waiting out its grace alone', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    rig.manager.kill('s1');
    expect(rig.manager.letGoRemoteTerminals('host-a').get('s1')?.parked).toBe(true);

    rig.manager.killLetGoRemoteTerminal('host-a', 's1');

    expect(killCommands(rig)).toHaveLength(0);
  });

  // The settler ends nothing that is parked, so a terminal that read parked for good would never be ended.
  it('reads a terminal as parked while its kill waits, and not once the kill is sent', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    rig.manager.kill('s1');
    expect(rig.manager.letGoRemoteTerminals('host-a').get('s1')).toEqual({ killSentAtMs: null, parked: true });

    await waitFor(() => killCommands(rig).length === 1);

    const terminal = rig.manager.letGoRemoteTerminals('host-a').get('s1');
    expect(terminal?.parked).toBe(false);
    expect(terminal?.killSentAtMs).toEqual(expect.any(Number));
  });
});

// The link once dropped a PTY's route with its session, so a kill sent after `removeSession` reached this computer's
// own core, which knows no such PTY. A young agent that is typed into was left running on the host for good.
describe('removing a session whose agent on a host is still inside its exit grace', () => {
  it('still sends the kill to the host, and drops the host\'s session only once the exit has landed', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    const removals = () => rig.postedCommands.filter((command) => command.type === 'removeSession' && command.sessionId === 's1');

    rig.manager.remove('s1');

    expect(rig.manager.getSession('s1')).toBeUndefined();
    // Its exit screen still crosses the link, and must bring nothing of the removed session back.
    const changed = vi.fn();
    rig.manager.on('session-changed', changed);
    const seen = vi.fn();
    rig.manager.on('output-seen', seen);
    rig.helperRig.fakes[0].feed('\x1b[?1049h\x1b[?2004hgoodbye');
    await waitFor(() => seen.mock.calls.length > 0);
    const { inAltScreen, bracketedPasteModes } = rig.manager as unknown as { inAltScreen: Map<string, boolean>; bracketedPasteModes: Map<string, boolean> };
    expect(inAltScreen.has('s1')).toBe(false);
    expect(bracketedPasteModes.has('s1')).toBe(false);
    expect(changed).not.toHaveBeenCalled();
    await waitFor(() => rig.helperRig.fakes[0].kill.mock.calls.length > 0);
    expect(removals()).toHaveLength(0);

    rig.helperRig.fakes[0].exit(129);
    await waitFor(() => removals().length === 1);
  });

  // The removal dropped the unanswered spawn's routes, so the kill that follows the late answer reached this
  // computer's own core and the agent ran on the host with no session.
  it('ends the agent a host was still starting when its session was removed, and counts it as let go until it exits', async () => {
    const rig = await makeRig();
    const handleRequest = rig.router.handleRequest.bind(rig.router);
    vi.spyOn(rig.router, 'handleRequest').mockImplementation((method, params, options) => {
      const answer = handleRequest(method, params, options);
      // The spawn is on its way to the host, and its answer is not back.
      if (method === 'spawn') rig.manager.remove('s1');
      return answer;
    });

    await expect(spawnRemote(rig)).rejects.toMatchObject({ name: 'AbortError' });

    await waitFor(() => rig.helperRig.fakes[0].kill.mock.calls.length > 0);
    // The fake ignores its kill, so it would hold the task's next start: the settler has to be able to end it.
    expect([...rig.manager.letGoRemoteTerminals('host-a').keys()]).toEqual(['s1']);

    rig.helperRig.fakes[0].exit(129);
    await waitFor(() => rig.manager.liveRemotePtys('host-a').length === 0);
    await waitFor(async () => (await rig.service.snapshot('host-a')).sessions.length === 0);
    expect(rig.router.hub.hostOfSession('s1')).toBeNull();
  });

  it('drops the host\'s session at once when its agent had already exited', async () => {
    const rig = await makeRig();
    await spawnRemote(rig);
    rig.helperRig.fakes[0].exit(0);
    await waitFor(() => rig.manager.getSession('s1')?.status === 'exited');

    rig.manager.remove('s1');

    expect(rig.postedCommands.some((command) => command.type === 'removeSession' && command.sessionId === 's1')).toBe(true);
  });
});
