/**
 * The pty host's router (#913): which of the local core and the SSH link hub gets each message. It
 * runs the real router, hub, link and helper over an in-memory stream, with a stub standing in for
 * the local core, so the routing is the only thing under test.
 *
 * What a user loses if it breaks: a keystroke or a kill sent to the wrong machine, a remote session
 * the core answers for (and invents a ring for), or a quit that tears the host down before the
 * remote agents were told to end.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { HostRouter, type RoutedCore } from '../../src/main/remote/host-router';
import { HostUnreachableError } from '../../src/main/remote/link/host-unreachable-error';
import type { PortForwarderOptions } from '../../src/main/remote/link/port-forward';
import type { PtyHostEvent, PtyHostSpawnParams } from '../../src/main/pty/host/protocol';
import type { RemoteHostConnection } from '../../src/main/remote/protocol/messages';
import { dialHelper, makeHelperRig, settle, spawnParams, type HelperRig } from './helpers/remote-link-rig';

const connection: RemoteHostConnection = { sshPath: 'ssh', args: ['host-a'], remoteCommand: 'relay', installId: 'install-a', label: 'a test computer' };

interface Rig {
  router: HostRouter;
  core: RoutedCore & { handleCommand: ReturnType<typeof vi.fn>; handleRequest: ReturnType<typeof vi.fn>; attachRendererPort: ReturnType<typeof vi.fn>; noteRemoteActivity: ReturnType<typeof vi.fn>; noteRemoteSessionEnded: ReturnType<typeof vi.fn> };
  helperRig: HelperRig;
  /** The daemon the next dial reaches; a test points it at a new one to model the host restarting. */
  target: { current: HelperRig };
  events: PtyHostEvent[];
}

const teardown: Array<() => void> = [];

function makeRig(helperRig: HelperRig = makeHelperRig(2, { homeDirectory: process.cwd(), baseEnv: { SHELL: '/bin/zsh' } })): Rig {
  const core = {
    handleCommand: vi.fn(),
    handleRequest: vi.fn(async () => 'core-answer'),
    attachRendererPort: vi.fn(),
    noteRemoteActivity: vi.fn(),
    noteRemoteSessionEnded: vi.fn(),
    liveChildCount: 0,
  };
  const events: PtyHostEvent[] = [];
  const target = { current: helperRig };
  const router = new HostRouter({
    core: core as unknown as RoutedCore,
    emit: (event) => events.push(event),
    connectTo: () => async () => dialHelper(target.current),
    reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
  });
  teardown.push(() => router.hub.removeHost('host-a'), () => helperRig.helper.dispose());
  return { router, core: core as Rig['core'], helperRig, target, events };
}

function fullSpawn(sessionId: string, ptyId: number, hostId?: string): PtyHostSpawnParams {
  return { ...spawnParams(sessionId, `task-${sessionId}`, hostId), ptyId, sentAtMs: Date.now() };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
});

async function addHost(rig: Rig): Promise<void> {
  const added = rig.router.handleRequest('remote', { op: 'addHost', hostId: 'host-a', connection });
  await settle();
  expect(await added).toEqual({ ok: true });
  await settle(300);
}

describe('spawns', () => {
  it('sends a spawn that names a host to the link, and starts the PTY on the host', async () => {
    const rig = makeRig();
    await addHost(rig);

    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    const result = await spawning;

    expect(result).toMatchObject({ ok: true });
    expect(rig.core.handleRequest).not.toHaveBeenCalled();
    expect(rig.helperRig.spawnPty).toHaveBeenCalledTimes(1);
  });

  it('sends a spawn that names no host to the core', async () => {
    const rig = makeRig();
    await addHost(rig);

    await rig.router.handleRequest('spawn', fullSpawn('local-1', 12));

    expect(rig.core.handleRequest).toHaveBeenCalledWith('spawn', expect.objectContaining({ sessionId: 'local-1' }));
    expect(rig.helperRig.spawnPty).not.toHaveBeenCalled();
  });

  it('fails a spawn onto a host it has no connection for, with a sentence, and never asks the core', async () => {
    const rig = makeRig();

    const attempt = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-missing'));
    // The host's state, never its id: the sentence reaches a terminal (Sentry DESKTOP-4N).
    const refusal = await attempt.then(() => null, (error: unknown) => error);
    expect((refusal as Error).message).toBe('This host is not connected.');
    expect((refusal as Error).name).toBe('HostUnreachableError');
    expect(rig.core.handleRequest).not.toHaveBeenCalled();
  });
});

describe('commands after a spawn', () => {
  it('follow the PTY: a remote PTY\'s write reaches the host, a local PTY\'s reaches the core', async () => {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;

    rig.router.handleCommand({ type: 'write', ptyId: 11, data: 'hello' });
    rig.router.handleCommand({ type: 'write', ptyId: 99, data: 'local' });
    await settle();

    expect(rig.helperRig.fakes[0].write).toHaveBeenCalledWith('hello');
    expect(rig.core.handleCommand).toHaveBeenCalledTimes(1);
    expect(rig.core.handleCommand).toHaveBeenCalledWith({ type: 'write', ptyId: 99, data: 'local' });
  });

  it('go to both for what every host must hear: what a renderer shows, and a session\'s removal', async () => {
    const rig = makeRig();
    await addHost(rig);

    rig.router.handleCommand({ type: 'setRendererFocus', rendererId: 1, sessionIds: ['a'] });
    rig.router.handleCommand({ type: 'removeSession', sessionId: 'a' });

    expect(rig.core.handleCommand).toHaveBeenCalledTimes(2);
  });

  it('a request for a remote session follows it to its host, and any other goes to the core', async () => {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;

    const local = await rig.router.handleRequest('getRawScrollback', { sessionId: 'local-1' });
    expect(local).toBe('core-answer');
    expect(rig.core.handleRequest).toHaveBeenCalledWith('getRawScrollback', { sessionId: 'local-1' });

    const remote = rig.router.handleRequest('getRawScrollback', { sessionId: 'remote-1' });
    await settle();
    await remote;
    expect(rig.core.handleRequest).toHaveBeenCalledTimes(1);
  });
});

// The pty host carries an SSH agent's terminal, so its App Nap hold must follow that agent too.
// Otherwise macOS may nap the host in the background while the agent works (Sentry DESKTOP-43).
describe('the local core\'s App Nap hold for an agent on a host', () => {
  async function workingRemoteAgent(): Promise<Rig> {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;
    rig.router.handleCommand({ type: 'setActivity', sessionId: 'remote-1', activity: 'thinking' });
    return rig;
  }

  it('hears a remote session\'s activity, and a local session\'s only as the command itself', async () => {
    const rig = await workingRemoteAgent();
    expect(rig.core.noteRemoteActivity).toHaveBeenCalledWith('remote-1', 'thinking');
    expect(rig.core.handleCommand).not.toHaveBeenCalled();

    rig.core.noteRemoteActivity.mockClear();
    rig.router.handleCommand({ type: 'setActivity', sessionId: 'local-1', activity: 'thinking' });
    expect(rig.core.noteRemoteActivity).not.toHaveBeenCalled();
    expect(rig.core.handleCommand).toHaveBeenCalledWith({ type: 'setActivity', sessionId: 'local-1', activity: 'thinking' });
  });

  it('hears the agent end when its PTY exits, since a crash mid-turn sends no idle', async () => {
    const rig = await workingRemoteAgent();
    rig.helperRig.fakes[0].exit(1);
    await settle();
    expect(rig.core.noteRemoteSessionEnded).toHaveBeenCalledWith('remote-1');
  });

  it('ignores a late thinking for a session whose PTY exited, though the host still gets it', async () => {
    const rig = await workingRemoteAgent();
    rig.helperRig.fakes[0].exit(1);
    await settle();
    rig.core.noteRemoteActivity.mockClear();
    const link = rig.router.hub.linkOf('host-a');
    if (!link) throw new Error('no link');
    const post = vi.spyOn(link, 'post');
    const late = { type: 'setActivity', sessionId: 'remote-1', activity: 'thinking' } as const;

    expect(rig.router.hub.ownsCommand(late)).toBe(true);
    rig.router.handleCommand(late);

    expect(post).toHaveBeenCalledWith(late);
    expect(rig.core.noteRemoteActivity).not.toHaveBeenCalled();
  });

  it('hears it end when its host is removed, after which no idle would find its way here', async () => {
    const rig = await workingRemoteAgent();
    await rig.router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });
    expect(rig.core.noteRemoteSessionEnded).toHaveBeenCalledWith('remote-1');
  });

  it('hears it end when the host came back without it', async () => {
    const rig = await workingRemoteAgent();
    const restarted = makeHelperRig(1, { homeDirectory: process.cwd() });
    teardown.push(() => restarted.helper.dispose());
    rig.target.current = restarted;
    rig.helperRig.linkStreams[0].destroy();
    await settle(1_000);
    expect(rig.core.noteRemoteSessionEnded).toHaveBeenCalledWith('remote-1');
  });

  it('keeps holding through a dropped link, since the agent goes on working', async () => {
    const rig = await workingRemoteAgent();
    rig.helperRig.linkStreams[0].destroy();
    await settle(1_000);
    expect(rig.core.noteRemoteSessionEnded).not.toHaveBeenCalled();
  });
});

describe('the remote request', () => {
  it('asks the helper on a host for what main cannot know of it', async () => {
    const rig = makeRig();
    await addHost(rig);

    const asked = rig.router.handleRequest('remote', { op: 'helper', hostId: 'host-a', method: 'hostInfo', params: {} });
    await settle();

    expect(await asked).toMatchObject({ shellName: 'zsh', shellPath: '/bin/zsh' });
  });

  it('gives the link the wait a long request names', async () => {
    const rig = makeRig();
    await addHost(rig);
    const link = rig.router.hub.linkOf('host-a');
    if (!link) throw new Error('no link');
    const requestHelper = vi.spyOn(link, 'requestHelper').mockResolvedValue({ code: 0, stdout: '', stderr: '', timedOut: false });

    await rig.router.handleRequest('remote', { op: 'helper', hostId: 'host-a', method: 'runCommand', params: { file: 'true', args: [], timeoutMs: 7_200_000 }, timeoutMs: 7_210_000 });

    expect(requestHelper).toHaveBeenCalledWith('runCommand', expect.anything(), 7_210_000);
  });

  it('refuses to ask a host it holds no link for', async () => {
    const rig = makeRig();
    await expect(rig.router.handleRequest('remote', { op: 'helper', hostId: 'nobody', method: 'hostInfo', params: {} })).rejects.toThrow('This host is not connected.');
  });

  it('stops dialing a host that was removed and forgets its routes', async () => {
    const rig = makeRig();
    await addHost(rig);

    await rig.router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });

    expect(rig.router.hub.linkOf('host-a')).toBeUndefined();
    await expect(rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'))).rejects.toThrow('This host is not connected.');
  });
});

describe('forwarding a host\'s dev-server ports', () => {
  it('asks the host which ports listen over its link, starts an ssh for a wanted one, and ends it when the host is removed', async () => {
    const proc = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-router-proc-'));
    fs.mkdirSync(path.join(proc, 'net'));
    // 127.0.0.1:7300 listening.
    fs.writeFileSync(path.join(proc, 'net', 'tcp'), '  sl  local_address rem_address   st\n   0: 0100007F:1C84 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0\n');
    const spawned: Array<{ file: string; args: string[] }> = [];
    const stopped: unknown[] = [];
    const bound = new Set<number>();
    const helperRig = makeHelperRig(1, { homeDirectory: proc, baseEnv: { SHELL: '/bin/zsh' }, procDirectory: proc });
    const core = { handleCommand: vi.fn(), handleRequest: vi.fn(), attachRendererPort: vi.fn(), noteRemoteActivity: vi.fn(), noteRemoteSessionEnded: vi.fn(), liveChildCount: 0 };
    const router = new HostRouter({
      core: core as unknown as RoutedCore,
      emit: () => undefined,
      connectTo: () => async () => dialHelper(helperRig),
      reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
      forwarding: {
        spawnProcess: ((file: string, args: string[]) => {
          spawned.push({ file, args });
          bound.add(7300);
          return Object.assign(new EventEmitter(), { stderr: new PassThrough(), exitCode: null, pid: 1 });
        }) as unknown as typeof spawn,
        isLocalPortBound: async (port) => bound.has(port),
        stopProcess: (child) => stopped.push(child),
        pollMs: 500,
      },
    });
    teardown.push(() => router.hub.removeHost('host-a'), () => helperRig.helper.dispose(), () => fs.rmSync(proc, { recursive: true, force: true }));

    await router.handleRequest('remote', { op: 'setForwards', hostId: 'host-a', ports: [7300] });
    const added = router.handleRequest('remote', { op: 'addHost', hostId: 'host-a', connection });
    await settle();
    await added;
    // The helper reads the kernel's table with real file I/O, which fake timers do not advance.
    for (let attempt = 0; attempt < 40 && spawned.length === 0; attempt += 1) {
      await settle(250);
      await fs.promises.stat(proc);
    }
    await settle(1000);

    expect(spawned).toHaveLength(1);
    expect(spawned[0].args).toEqual(['-N', '-o', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:7300:localhost:7300', 'host-a']);
    expect(await router.handleRequest('remote', { op: 'listForwards', hostId: 'host-a' })).toEqual([{ port: 7300, state: 'forwarding' }]);

    await router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });
    expect(stopped).toHaveLength(1);
    expect(await router.handleRequest('remote', { op: 'listForwards', hostId: 'host-a' })).toEqual([]);
  });
});

describe('the port forwarder asking a host that has no link', () => {
  it('is refused with a HostUnreachableError that says the host is not connected', async () => {
    const rig = makeRig();
    const { requestListening } = (rig.router.forwarder as unknown as { options: PortForwarderOptions }).options;

    const refusal = await requestListening('host-never-added').then(() => null, (error: unknown) => error as Error);

    expect(refusal).toBeInstanceOf(HostUnreachableError);
    expect(refusal?.name).toBe('HostUnreachableError');
    expect(refusal?.message).toBe('This host is not connected.');
  });
});

describe('a link coming back', () => {
  it('reports a connection state as its own event, never as an exit', async () => {
    const rig = makeRig();
    await addHost(rig);

    expect(rig.events.some((event) => event.type === 'remoteLink' && event.hostId === 'host-a' && event.state === 'connected')).toBe(true);
    expect(rig.events.some((event) => event.type === 'exit')).toBe(false);
  });

  it('reports sessions the host no longer holds as lost, with the host', async () => {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;

    // The host was restarted: the daemon there is new and holds nothing. The connection drops and the
    // same link redials, into the new daemon.
    const restarted = makeHelperRig(1, { homeDirectory: process.cwd() });
    teardown.push(() => restarted.helper.dispose());
    rig.target.current = restarted;
    rig.helperRig.linkStreams[0].destroy();
    await settle(1_000);

    expect(rig.events).toContainEqual({ type: 'remoteSessions', hostId: 'host-a', lost: ['remote-1'], adoptable: [] });
    expect(rig.events.some((event) => event.type === 'exit')).toBe(false);
  });

  it('reports a live session on the host that the app holds no row for as adoptable', async () => {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;

    // The app restarted: a new router (a new boot) reconnects to the same daemon, which still runs the agent.
    const reborn = makeRig(rig.helperRig);
    await addHost(reborn);

    const adoptable = reborn.events.find((event) => event.type === 'remoteSessions' && event.adoptable.length > 0);
    expect(adoptable).toMatchObject({ hostId: 'host-a', lost: [] });
    expect(adoptable?.type === 'remoteSessions' && adoptable.adoptable.map((record) => record.sessionId)).toEqual(['remote-1']);
  });
});

describe('a new app process rejoining what the host kept running', () => {
  async function leaveRunning(sessionIds: string[]): Promise<{ first: Rig; second: Rig }> {
    const first = makeRig(makeHelperRig(sessionIds.length, { homeDirectory: process.cwd() }));
    await addHost(first);
    for (const [index, sessionId] of sessionIds.entries()) {
      const spawning = first.router.handleRequest('spawn', fullSpawn(sessionId, 11 + index, 'host-a'));
      await settle();
      await spawning;
    }
    // The app quit and left them: its link stopped, the daemon and its PTYs stayed. A new process has a new boot.
    await first.router.handleRequest('remote', { op: 'removeHost', hostId: 'host-a' });
    const second = makeRig(first.helperRig);
    await addHost(second);
    return { first, second };
  }

  it('rebinds a live session to the PTY id the new process made, and delivers its exit under it', async () => {
    const { second, first } = await leaveRunning(['remote-1']);

    const adopting = second.router.handleRequest('remote', { op: 'adopt', hostId: 'host-a', sessions: [{ sessionId: 'remote-1', ptyId: 1 }] });
    await settle();
    expect(await adopting).toEqual([{ sessionId: 'remote-1', rejoined: true }]);

    // Its commands follow the new id to the host, not to the local core.
    second.router.handleCommand({ type: 'write', ptyId: 1, data: 'still here' });
    await settle();
    expect(first.helperRig.fakes[0].write).toHaveBeenCalledWith('still here');
    expect(second.core.handleCommand).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'write' }));

    first.helperRig.fakes[0].exit(3);
    await settle();
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'exit', ptyId: 1, sessionId: 'remote-1', exitCode: 3 }));
  });

  it('does not rejoin a session that exited while the app was away, and leaves no route for it', async () => {
    const { second, first } = await leaveRunning(['remote-1', 'remote-2']);
    first.helperRig.fakes[0].exit(0);
    await settle();

    const adopting = second.router.handleRequest('remote', {
      op: 'adopt',
      hostId: 'host-a',
      sessions: [{ sessionId: 'remote-1', ptyId: 1 }, { sessionId: 'remote-2', ptyId: 2 }],
    });
    await settle();
    expect(await adopting).toEqual([
      { sessionId: 'remote-1', rejoined: false },
      { sessionId: 'remote-2', rejoined: true },
    ]);

    // The exited session's id goes to the local core now, which knows nothing of it.
    second.router.handleCommand({ type: 'write', ptyId: 1, data: 'late' });
    expect(second.core.handleCommand).toHaveBeenCalledWith({ type: 'write', ptyId: 1, data: 'late' });
  });

  it('refuses a host it has no connection for, with a sentence', async () => {
    const rig = makeRig();
    await expect(rig.router.handleRequest('remote', { op: 'adopt', hostId: 'host-missing', sessions: [] })).rejects.toThrow('This host is not connected.');
  });
});

describe('quitting', () => {
  it('lets go of the host and ends nothing there: the agent keeps running, and nothing is typed into it', async () => {
    const rig = makeRig();
    await addHost(rig);
    const spawning = rig.router.handleRequest('spawn', fullSpawn('remote-1', 11, 'host-a'));
    await settle();
    await spawning;

    rig.router.beginShutdown();

    expect(rig.core.handleCommand).toHaveBeenCalledWith({ type: 'shutdown' });
    await settle(2_000);

    const fake = rig.helperRig.fakes[0];
    expect(fake.write).not.toHaveBeenCalled();
    expect(fake.kill).not.toHaveBeenCalled();
    expect(rig.helperRig.helper.snapshot().sessions.find((entry) => entry.sessionId === 'remote-1')?.alive).toBe(true);
    // No link is left to wait for.
    expect(rig.router.liveChildCount).toBe(0);
    expect(rig.router.hub.linkOf('host-a')?.state).toBe('stopped');
  });

  it('counts the core\'s PTYs too, so the host process waits for either', async () => {
    const rig = makeRig();
    rig.core.liveChildCount = 2;
    expect(rig.router.liveChildCount).toBe(2);
  });
});
