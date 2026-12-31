/**
 * Background shells of a Claude session on an SSH host (GitHub #1387): one that finished releases its task,
 * one that is still running keeps it.
 *
 * Real here: SessionManager, HostRouter, the link, HelperServer, RemoteSessionRelay, the Claude adapter, the
 * hook directives `buildHooks` writes, the activity engine, the open-work ledger and the shell watcher.
 * Fake: node-pty, and the ssh byte stream (an in-memory duplex pair).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

import { EventType } from '../../src/shared/types';
import { SessionManager } from '../../src/main/pty/session-manager';
import { quickSafePoint } from '../../src/main/pty/agent-safe-point';
import { PtyHostCore } from '../../src/main/pty/host/pty-host-core';
import type { PtyHostEvent, PtyHostMethod, PtyHostRequestMap, RendererPort } from '../../src/main/pty/host/protocol';
import { HostRouter } from '../../src/main/remote/host-router';
import { RemoteHostService } from '../../src/main/remote/remote-host-service';
import { RemoteSessionRelay } from '../../src/main/remote/remote-session-relay';
import { prepareWslHookTransport } from '../../src/main/agent/shared/wsl-hook-transport';
import { mirrorPathToHost, toStoredCliTarget, type SshCliPlace } from '../../src/main/agent/shared/cli-target';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { buildHooks } from '../../src/main/agent/adapters/claude/hook-manager';
import { resetBackgroundShellTranscriptCursorsForTests } from '../../src/main/agent/adapters/claude/background-shell-transcript';
import { dialHelper, makeHelperRig } from './helpers/remote-link-rig';

const SESSION = 's1';
const AGENT_SESSION_ID = '790dfef5-8325-48fd-bd0f-bd6789a48871';
/** The watcher's cadence here. Production's 2 s would spend the test's time waiting. */
const POLL_MS = 40;

const teardown: Array<() => void> = [];
let scratch: string;
let shellFolder: string;
let hostHome: string;
let hostProject: string;

const toPosix = (value: string): string => value.replace(/\\/g, '/');

async function waitFor(what: string, condition: () => boolean): Promise<void> {
  await vi.waitFor(() => { if (!condition()) throw new Error(`still waiting for: ${what}`); }, { timeout: 15_000, interval: 10 });
}

/** The watcher's insides a test reads: which sessions it holds, and what it calls. */
interface WatcherInternals {
  pollIntervalMs: number;
  states: Map<string, unknown>;
  callbacks: {
    onRootProcessDied(sessionId: string): void;
    endExpiredHolders(sessionId: string): void;
  };
}

/** The type and directives Claude's own hook config carries for one hook event. */
const hookLines = (() => {
  const hooks = buildHooks('', '', {}, {
    eventCommand: (type: string, ...directives: string[]) => JSON.stringify({ type, directives }),
  } as never) as unknown as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  return (event: string): { type: string; directives: string[] } => JSON.parse(hooks[event][0].hooks[0].command);
})();

async function makeRig() {
  const helperRig = makeHelperRig(1, { homeDirectory: hostHome, baseEnv: { SHELL: '/bin/zsh' } });
  const listenerRef: { current: ((event: PtyHostEvent) => void) | null } = { current: null };
  const emit = (event: PtyHostEvent): void => listenerRef.current?.(event);
  const core = new PtyHostCore({ emit, resolveAgent: () => undefined, transcriptSinkFor: () => null, coalesceMs: 0, platform: 'linux', spawnPty: vi.fn() as never });
  const router = new HostRouter({ core, emit, connectTo: () => async () => dialHelper(helperRig), reconnect: { initialDelayMs: 100, maxDelayMs: 400 } });
  teardown.push(() => router.hub.removeHost('host-a'), () => helperRig.helper.dispose());
  const manager = new SessionManager({
    ptyHostTransport: {
      hostPid: null,
      post: (command: never) => router.handleCommand(command),
      attachRendererPort: (rendererId: number, port: RendererPort) => router.attachRendererPort(rendererId, port),
      request: <M extends PtyHostMethod>(method: M, params: PtyHostRequestMap[M]['params']) => router.handleRequest(method, params),
      setEventListener: (listener: (event: PtyHostEvent) => void) => { listenerRef.current = listener; },
      shutdown: () => undefined,
    },
  } as never);
  teardown.push(() => manager.killAll());
  const watcher = (manager as unknown as { telemetry: { bgShellWatcher: WatcherInternals } }).telemetry.bgShellWatcher;
  watcher.pollIntervalMs = POLL_MS;
  const rootDied = vi.spyOn(watcher.callbacks, 'onRootProcessDied');
  const endExpiredHolders = watcher.callbacks.endExpiredHolders.bind(watcher.callbacks);
  const drained = vi.spyOn(watcher.callbacks, 'endExpiredHolders');

  const service = new RemoteHostService({
    sshPath: 'ssh',
    hosts: { getById: () => undefined, list: () => [] },
    send: (request: never) => router.handleRequest('remote', request),
    asset: () => null,
    identity: { installId: 'install-a', label: 'a test computer' },
    liveSessions: (hostId: string) => manager.liveRemotePtys(hostId),
  } as never);
  await router.handleRequest('remote', {
    op: 'addHost',
    hostId: 'host-a',
    connection: { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' },
  });
  await service.hostInfo('host-a');
  manager.setRemoteSessionRelay(new RemoteSessionRelay({ files: service }));

  const place = {
    kind: 'ssh',
    hostId: 'host-a',
    home: toPosix(hostHome),
    shellName: 'zsh',
    localHome: path.join(scratch, 'mirror'),
    roots: [{ local: shellFolder, host: toPosix(hostProject) }],
    linuxCliPath: 'claude',
  } as SshCliPlace;
  const localSession = path.join(shellFolder, '.kangentic', 'sessions', SESSION);
  fs.mkdirSync(localSession, { recursive: true });
  prepareWslHookTransport(localSession);
  fs.writeFileSync(path.join(localSession, 'settings.json'), '{"hooks":{}}');
  const hostSession = path.join(hostProject, '.kangentic', 'sessions', SESSION);

  const adapter = new ClaudeAdapter();
  const cliTarget = toStoredCliTarget(place);
  // Both ends come from the adapter's own declaration, so nothing here builds a slug by hand.
  const localCopy = adapter.remoteTranscriptFiles({ agentSessionId: AGENT_SESSION_ID, cwd: shellFolder, cliTarget: cliTarget! })[0];
  const hostTranscript = mirrorPathToHost(localCopy, place)!;
  fs.mkdirSync(path.dirname(hostTranscript), { recursive: true });
  fs.writeFileSync(hostTranscript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'verify the page' }, sessionId: AGENT_SESSION_ID })}\n`);

  await manager.spawn({
    id: SESSION, taskId: 'task-1', projectId: 'project-1',
    command: `claude --session-id ${AGENT_SESSION_ID}`,
    cwd: shellFolder,
    statusOutputPath: path.join(localSession, 'status.json'),
    eventsOutputPath: path.join(localSession, 'events.jsonl'),
    exitSequence: ['\x03'],
    shell: 'zsh',
    agentParser: adapter,
    agentSessionId: AGENT_SESSION_ID,
    cliTarget,
    remote: { hostId: 'host-a', cwd: toPosix(hostProject), shellName: 'zsh' },
  } as never);
  // The status line names the transcript by its path ON THE HOST.
  fs.writeFileSync(path.join(hostSession, 'status.json'), JSON.stringify({
    session_id: AGENT_SESSION_ID, transcript_path: hostTranscript, cwd: toPosix(hostProject),
    model: { id: 'claude-model', display_name: 'Claude' },
  }));

  const turnsEnded = vi.fn();
  manager.on('turn-ended', turnsEnded);
  const turnsEndedHeld = vi.fn();
  manager.on('turn-ended-held', turnsEndedHeld);

  let recordNumber = 0;
  const hook = (event: string, payload: Record<string, unknown>): void => {
    const { type, directives } = hookLines(event);
    recordNumber += 1;
    const name = `${Date.now()}${String(recordNumber).padStart(6, '0')}-4242.rec`;
    const body = { session_id: AGENT_SESSION_ID, transcript_path: hostTranscript, hook_event_name: event, permission_mode: 'default', ...payload };
    fs.writeFileSync(path.join(hostSession, 'wsl-hooks', 'inbox', name), `K1\n${type}\n${directives.join(' ')}\n${JSON.stringify(body)}`);
  };
  const append = (...entries: Array<Record<string, unknown>>): void => {
    fs.appendFileSync(hostTranscript, entries.map((entry) => `${JSON.stringify({ sessionId: AGENT_SESSION_ID, timestamp: new Date().toISOString(), ...entry })}\n`).join(''));
  };
  const notice = (shellId: string): string =>
    `<task-notification>\n<task-id>${shellId}</task-id>\n<tool-use-id>toolu_${shellId}</tool-use-id>\n<status>completed</status>\n`
    + '<summary>Background command "Run the checks" completed (exit code 0)</summary>\n</task-notification>';
  const noticesInCopy = (shellId: string): number =>
    (fs.existsSync(localCopy) ? fs.readFileSync(localCopy, 'utf8').split(`<task-id>${shellId}</task-id>`).length - 1 : 0);

  return {
    manager, hook, append, notice, noticesInCopy, turnsEnded, turnsEndedHeld, rootDied,
    prompt: (text: string) => hook('UserPromptSubmit', { prompt: text }),
    stop: () => hook('Stop', {}),
    /** `Bash(run_in_background: true)`: PreToolUse, then PostToolUse with the id Claude gave the shell. */
    startShell: (shellId: string, command: string) => {
      const tool = { tool_name: 'Bash', tool_use_id: `toolu_${shellId}`, tool_input: { command, run_in_background: true } };
      hook('PreToolUse', tool);
      hook('PostToolUse', { ...tool, tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: shellId } });
    },
    /** What Claude writes when a shell ends mid-turn: no hook, three transcript records. */
    endShellMidTurn: (shellId: string) => append(
      { type: 'queue-operation', operation: 'enqueue', content: notice(shellId) },
      { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn' },
      { type: 'attachment', attachment: { type: 'queued_command', prompt: notice(shellId), commandMode: 'task-notification' } },
    ),
    held: () => manager.getHeldBackgroundShellIds(SESSION).sort(),
    /** Every shell the engine holds, the ones it knows no id for included. */
    heldCount: () => {
      const snapshot = manager.getActivityStatsSnapshot(SESSION);
      return snapshot === null ? null : snapshot.backgroundShellIds.length + snapshot.anonymousBackgroundShellCount;
    },
    ledger: () => manager.getOpenWork(SESSION).backgroundShells.map((shell) => shell.id).sort(),
    watched: () => watcher.states.has(SESSION),
    links: () => helperRig.linkStreams.length,
    dropLink: () => helperRig.linkStreams[helperRig.linkStreams.length - 1].destroy(),
    /**
     * The watcher asks which holders ran out as if this much later. Only that call sees the clock moved.
     * The link reads the same clock to tell a dead peer. Moved for everything, it could drop the link
     * first, and a limit that runs out while the link is down is put off.
     */
    checkExpiryAhead: (aheadMs: number) => {
      drained.mockImplementation((sessionId) => {
        const realNow = Date.now.bind(Date);
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + aheadMs);
        try { endExpiredHolders(sessionId); } finally { clock.mockRestore(); }
      });
    },
    /** Let the watcher look `count` more times, so a claim that nothing changed has had its chance to fail. */
    afterPolls: async (count: number) => {
      const target = drained.mock.calls.length + count;
      await waitFor(`${count} more watcher polls`, () => drained.mock.calls.length >= target);
    },
  };
}

beforeEach(() => {
  resetBackgroundShellTranscriptCursorsForTests();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-remote-bg-shells-'));
  shellFolder = path.join(scratch, 'shell');
  hostHome = path.join(scratch, 'host-home');
  hostProject = path.join(hostHome, 'projects', 'api');
  fs.mkdirSync(shellFolder, { recursive: true });
  fs.mkdirSync(hostProject, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(scratch, 'local-home'));
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.restoreAllMocks();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('background shells of a session on an SSH host', () => {
  it('releases the two that finished mid-turn, holds the third, and ends the turn once when it ends', async () => {
    const rig = await makeRig();
    rig.prompt('verify the page');
    rig.startShell('bshellaaa', 'npm run verify:web');
    rig.startShell('bshellbbb', 'npm run dev server');
    rig.startShell('bshellccc', 'npm run dev server');
    await waitFor('all three held', () => rig.held().length === 3);
    rig.endShellMidTurn('bshellaaa');
    rig.endShellMidTurn('bshellbbb');
    rig.stop();

    await waitFor('A and B released', () => rig.held().join() === 'bshellccc');
    await waitFor('the held turn end', () => rig.turnsEndedHeld.mock.calls.length === 1);
    await rig.afterPolls(5);
    expect(rig.held()).toEqual(['bshellccc']);
    expect(rig.ledger()).toEqual(['bshellccc']);
    expect(rig.turnsEnded).not.toHaveBeenCalled();
    expect(quickSafePoint(rig.manager, SESSION)).toBeNull();

    rig.endShellMidTurn('bshellccc');
    await waitFor('the turn end the card moves on', () => rig.turnsEnded.mock.calls.length > 0);
    await rig.afterPolls(5);
    expect(rig.turnsEnded).toHaveBeenCalledTimes(1);
    expect(rig.heldCount()).toBe(0);
    // The ledger too, or an account move and a host program update would wait on finished work.
    expect(rig.ledger()).toEqual([]);
    expect(quickSafePoint(rig.manager, SESSION)).toBe('idle');
    expect(rig.rootDied).not.toHaveBeenCalled();
  }, 30_000);

  it('releases a shell whose completion Claude delivers as a new turn', async () => {
    const rig = await makeRig();
    rig.prompt('verify the page');
    rig.startShell('bshellaaa', 'npm run verify:web');
    await waitFor('the shell held', () => rig.held().length === 1);
    rig.stop();
    await waitFor('the held turn end', () => rig.turnsEndedHeld.mock.calls.length === 1);

    rig.append({ type: 'user', promptSource: 'system', message: { role: 'user', content: rig.notice('bshellaaa') } });
    rig.prompt(rig.notice('bshellaaa'));
    rig.stop();

    await waitFor('the shell released', () => rig.held().length === 0 && rig.ledger().length === 0);
    await waitFor('the turn end', () => rig.turnsEnded.mock.calls.length > 0);
  }, 30_000);

  it('releases a shell whose completion arrives before its start, and holds another running the same command', async () => {
    const rig = await makeRig();
    rig.prompt('verify the page');
    rig.startShell('bshellccc', 'npm run dev server');
    await waitFor('C held', () => rig.held().length === 1);
    rig.endShellMidTurn('bshellbbb');
    await waitFor('B\'s completion in the copy', () => rig.noticesInCopy('bshellbbb') > 0);
    // The watcher has to read past B's completion while B is still unknown.
    await rig.afterPolls(3);

    rig.startShell('bshellbbb', 'npm run dev server');
    // The ledger opens an entry for B, so an empty wait here would pass before B's start was read.
    await waitFor('B\'s start read', () => (rig.manager.getEventsForSession(SESSION) ?? []).some((event) => event.type === EventType.BackgroundShellStart && event.detail === 'bshellbbb'));
    rig.stop();
    await waitFor('only C held', () => rig.held().join() === 'bshellccc' && rig.heldCount() === 1);
    await rig.afterPolls(5);
    expect(rig.held()).toEqual(['bshellccc']);
    expect(rig.ledger()).toEqual(['bshellccc']);
  }, 30_000);

  it('releases what finished while the link was down, and holds what did not', async () => {
    const rig = await makeRig();
    rig.prompt('verify the page');
    rig.startShell('bshellaaa', 'npm run verify:web');
    rig.startShell('bshellbbb', 'npm run dev server');
    rig.startShell('bshellccc', 'npm run dev server');
    await waitFor('all three held', () => rig.held().length === 3);
    rig.endShellMidTurn('bshellaaa');
    await waitFor('A released', () => rig.held().length === 2);

    const linksBefore = rig.links();
    rig.dropLink();
    rig.endShellMidTurn('bshellbbb');
    rig.stop();
    await waitFor('the link redialed', () => rig.links() > linksBefore);
    await waitFor('B released', () => !rig.held().includes('bshellbbb'));
    await rig.afterPolls(5);
    expect(rig.held()).toEqual(['bshellccc']);
    expect(rig.ledger()).toEqual(['bshellccc']);

    rig.endShellMidTurn('bshellccc');
    await waitFor('C released', () => rig.heldCount() === 0 && rig.ledger().length === 0);
  }, 30_000);

  it('changes nothing when a released shell\'s completion is delivered again after a reconnect', async () => {
    const rig = await makeRig();
    rig.prompt('verify the page');
    rig.startShell('bshellbbb', 'npm run dev server');
    rig.startShell('bshellccc', 'npm run dev server');
    await waitFor('both held', () => rig.held().length === 2);
    rig.endShellMidTurn('bshellbbb');
    await waitFor('B released', () => rig.held().join() === 'bshellccc');

    const linksBefore = rig.links();
    rig.dropLink();
    await waitFor('the link redialed', () => rig.links() > linksBefore);
    const noticesBefore = rig.noticesInCopy('bshellbbb');
    rig.endShellMidTurn('bshellbbb');
    rig.stop();
    await waitFor('the repeat in the copy', () => rig.noticesInCopy('bshellbbb') > noticesBefore);
    await waitFor('the held turn end', () => rig.turnsEndedHeld.mock.calls.length === 1);
    await rig.afterPolls(5);
    expect(rig.held()).toEqual(['bshellccc']);
    expect(rig.heldCount()).toBe(1);
    expect(rig.ledger()).toEqual(['bshellccc']);
    expect(rig.turnsEnded).not.toHaveBeenCalled();
  }, 30_000);

  it('holds one shell, not two, for a background command that is one word', async () => {
    const rig = await makeRig();
    rig.prompt('build it');
    rig.startShell('bshellaaa', 'make');
    await waitFor('the shell held', () => rig.held().includes('bshellaaa'));
    expect(rig.held()).toEqual(['bshellaaa']);
    expect(rig.heldCount()).toBe(1);
    expect(rig.manager.getOpenWork(SESSION).backgroundShells).toMatchObject([{ id: 'bshellaaa', command: 'make' }]);

    rig.endShellMidTurn('bshellaaa');
    rig.stop();
    await waitFor('the turn end', () => rig.turnsEnded.mock.calls.length > 0);
    expect(rig.heldCount()).toBe(0);
    expect(rig.ledger()).toEqual([]);
  }, 30_000);

  it('ends a Monitor past its own time limit, with no notice at all', async () => {
    const rig = await makeRig();
    rig.prompt('watch the log');
    const monitor = { tool_name: 'Monitor', tool_use_id: 'toolu_watch', tool_input: { command: 'tail -f build.log' } };
    rig.hook('PreToolUse', monitor);
    rig.hook('PostToolUse', { ...monitor, tool_response: { taskId: 'bmonitor1', timeoutMs: 10_000, persistent: false } });
    await waitFor('the Monitor held', () => rig.held().length === 1);
    rig.stop();
    await waitFor('the held turn end', () => rig.turnsEndedHeld.mock.calls.length === 1);
    await rig.afterPolls(3);
    expect(rig.ledger()).toEqual(['bmonitor1']);

    // Past the limit and its grace, and well inside the engine's own five minute cap.
    rig.checkExpiryAhead(90_000);
    await waitFor('the Monitor ended', () => rig.held().length === 0 && rig.ledger().length === 0);
  }, 30_000);

  it('stops watching a session once its agent has ended', async () => {
    const rig = await makeRig();
    expect(rig.watched()).toBe(true);
    rig.manager.kill(SESSION);
    await waitFor('the session unwatched', () => !rig.watched());
    expect(rig.rootDied).not.toHaveBeenCalled();
  }, 30_000);
});
