/**
 * The Phase 1 gate for #913: a PTY runs in the helper, the link survives the connection
 * dying, and what the drop lost is rebuilt. The real `PtyHostClient` sits on a `RemoteLink`,
 * which dials a real `HelperServer` around the real, unchanged `PtyHostCore` over in-memory
 * duplex pairs, with a fake node-pty. The same path over a real `ssh` is the rig's gate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Duplex } from 'node:stream';
import type * as nodePty from 'node-pty';
import { HelperServer } from '../../src/main/remote/helper/helper-server';
import { RemoteLink, type RemoteLinkState } from '../../src/main/remote/link/remote-link';
import { hostHeldByAnotherInstallation, ownerLabelHoldingHost } from '../../src/shared/remote/host-held';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostEvent } from '../../src/main/pty/host/protocol';
import type { HelperSnapshot } from '../../src/main/remote/protocol/messages';
import { createFakeRendererPort, receivedOutput, type FakeRendererPort } from './helpers/fake-renderer-port';
import { createFakePty, dialHelper as dial, spawnParams, type FakePty } from './helpers/remote-link-rig';

const IDENTITY = { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' };
const FAST_RECONNECT = { initialDelayMs: 100, maxDelayMs: 400 };

interface Rig {
  helper: HelperServer;
  link: RemoteLink;
  client: PtyHostClient;
  renderer: FakeRendererPort;
  fakes: FakePty[];
  linkStreams: Duplex[];
  states: Array<{ state: RemoteLinkState; detail: string | null }>;
  events: PtyHostEvent[];
  lost: string[][];
  adoptable: string[][];
  /** Drops that lost part of what the helper sent. */
  gapCount: number;
}

const teardown: Array<() => void> = [];

function makeHelper(fakes: FakePty[], endpoint?: ConstructorParameters<typeof HelperServer>[0]['endpoint']): HelperServer {
  const helper = new HelperServer({
    coreDeps: {
      resolveAgent: () => undefined,
      transcriptSinkFor: () => null,
      coalesceMs: 0,
      platform: 'linux',
      spawnPty: vi.fn(() => {
        const next = fakes.shift();
        if (!next) throw new Error('no fake PTY queued');
        return next.pty;
      }) as unknown as typeof nodePty.spawn,
    },
    endpoint,
  });
  teardown.push(() => helper.dispose());
  return helper;
}

function makeRig(options: { fakeCount?: number; helperEndpoint?: ConstructorParameters<typeof HelperServer>[0]['endpoint'] } = {}): Rig {
  const fakes = Array.from({ length: options.fakeCount ?? 1 }, (_, index) => createFakePty(4242 + index));
  const rig = {
    helper: makeHelper(fakes, options.helperEndpoint),
    fakes: [...fakes],
    linkStreams: [] as Duplex[],
    states: [] as Rig['states'],
    events: [] as PtyHostEvent[],
    lost: [] as string[][],
    adoptable: [] as string[][],
    gapCount: 0,
  } as Rig;
  rig.link = new RemoteLink({ identity: IDENTITY, connect: async () => dial(rig), reconnect: FAST_RECONNECT });
  rig.link.setHandlers({
    onStateChanged: (state, detail) => rig.states.push({ state, detail }),
    onSessionsLost: (ids) => rig.lost.push(ids),
    onAdoptable: (records) => rig.adoptable.push(records.map((record) => record.sessionId)),
    onGap: (info) => { if (info.direction === 'incoming') rig.gapCount += 1; },
  });
  rig.client = new PtyHostClient(rig.link);
  rig.client.setEventHandler((event) => rig.events.push(event));
  rig.renderer = createFakeRendererPort();
  rig.link.attachRendererPort(1, rig.renderer.port);
  teardown.push(() => rig.link.stop());
  return rig;
}

async function settle(milliseconds = 60): Promise<void> {
  await vi.advanceTimersByTimeAsync(milliseconds);
}

async function spawnSession(rig: Rig, sessionId: string, taskId: string) {
  const spawning = rig.client.spawn(spawnParams(sessionId, taskId));
  await settle();
  const outcome = await spawning;
  if (!outcome.ok) throw outcome.error;
  return outcome.pty;
}

const outputOf = (rig: Rig, sessionId: string): string =>
  receivedOutput(rig.renderer).filter((entry) => entry.sessionId === sessionId).map((entry) => entry.data).join('');

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
});

describe('a PTY in the helper, through the link', () => {
  it('spawns, shows output on the renderer, and survives the connection dying', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    expect(rig.link.state).toBe('connected');
    rig.client.post({ type: 'setRendererFocus', rendererId: 1, sessionIds: ['s1'] });

    const exits: number[] = [];
    const pty = await spawnSession(rig, 's1', 'task-1');
    rig.client.onPtyExit(pty.ptyId, (exitCode) => exits.push(exitCode));
    expect(pty.pid).toBe(4242);
    rig.fakes[0].feed('hello');
    await settle();
    expect(outputOf(rig, 's1')).toBe('hello');

    // The connection dies. The agent does not.
    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    expect(rig.link.state).toBe('reconnecting');
    expect(rig.helper.liveSessionCount).toBe(1);
    expect(rig.fakes[0].kill).not.toHaveBeenCalled();
    rig.fakes[0].feed(' while down');

    // The link redials. Output from the gap is still on the host, in the core's ring.
    await settle(400);
    expect(rig.link.state).toBe('connected');
    expect(exits).toEqual([]);
    const scrollback = rig.client.getScrollback('s1', false);
    await settle();
    expect(await scrollback).toContain('hello while down');
    expect(rig.helper.snapshot().ownerEpoch).toBe(2);
  });

  it('delivers an exit that happened while the connection was down, once', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    const pty = await spawnSession(rig, 's1', 'task-1');
    const exits: number[] = [];
    rig.client.onPtyExit(pty.ptyId, (exitCode) => exits.push(exitCode));

    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    rig.fakes[0].exit(7);
    await settle(400);
    expect(rig.link.state).toBe('connected');
    expect(exits).toEqual([7]);
    await settle(2000);
    expect(exits).toEqual([7]);
  });

  it('rebuilds an exit the stream itself lost, from the helper\'s snapshot', async () => {
    // A retention limit of one frame: while the link is away, newer events push the exit out.
    const rig = makeRig({ fakeCount: 2, helperEndpoint: { retainLimitBytes: 1 } });
    rig.link.start();
    await settle();
    const first = await spawnSession(rig, 's1', 'task-1');
    await spawnSession(rig, 's2', 'task-2');
    const exits: number[] = [];
    rig.client.onPtyExit(first.ptyId, (exitCode) => exits.push(exitCode));

    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    rig.fakes[0].exit(3);
    for (let chunk = 0; chunk < 5; chunk += 1) rig.fakes[1].feed(`more ${chunk}`);
    await settle(400);
    expect(rig.link.state).toBe('connected');
    expect(exits).toEqual([3]);
  });

  it('reports sessions lost when the helper it comes back to holds nothing', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    await spawnSession(rig, 's1', 'task-1');

    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    rig.helper = makeHelper([]);
    await settle(400);
    expect(rig.link.state).toBe('connected');
    expect(rig.lost).toEqual([['s1']]);
  });

  it('refuses a second spawn for a task that already has a live PTY', async () => {
    const rig = makeRig({ fakeCount: 2 });
    rig.link.start();
    await settle();
    await spawnSession(rig, 's1', 'task-1');
    const second = rig.client.spawn(spawnParams('s2', 'task-1'));
    await settle();
    const outcome = await second;
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.error.message).toContain('already has a live PTY');
  });
});

/** The helper's own methods a test stands in for. */
interface HelperInternals {
  runRequest(method: string, params: unknown, raw: Buffer): unknown;
  snapshot(): HelperSnapshot;
}

/** Requests of `method` the helper has taken and not answered, oldest first. Calling one answers it. */
function holdAnswers(helper: HelperServer, method: string): Array<(result: unknown) => void> {
  const taken: Array<(result: unknown) => void> = [];
  const internals = helper as unknown as HelperInternals;
  const runRequest = internals.runRequest.bind(helper);
  vi.spyOn(internals, 'runRequest').mockImplementation((asked, params, raw) => (
    asked === method ? new Promise((resolve) => taken.push(resolve)) : runRequest(asked, params, raw)
  ));
  return taken;
}

/** Make the helper answer a snapshot as a program too old to say what it is running does. */
function hideRunning(helper: HelperServer): void {
  const internals = helper as unknown as HelperInternals;
  const snapshot = internals.snapshot.bind(helper);
  vi.spyOn(internals, 'snapshot').mockImplementation(() => {
    const { running: _running, ...older } = snapshot();
    return older;
  });
}

// Sentry DESKTOP-7F: a drop lost a reply, the link came back, and the request sat out its 30 s.
describe('a request whose answer a drop lost', () => {
  /** How the request ended, if it has. */
  interface Ending {
    result?: unknown;
    error?: Error & { code?: string; hostGap?: string; hostTookRequest?: string };
  }

  const watched = (request: Promise<unknown>): Ending => {
    const ending: Ending = {};
    request.then((result) => { ending.result = result; }, (error: Error) => { ending.error = error; });
    return ending;
  };

  /** A connected rig whose helper keeps one sent frame for a replay, and holds its answers to `method`. */
  async function makeLossyRig(method: string): Promise<{ rig: Rig; taken: Array<(result: unknown) => void> }> {
    const rig = makeRig({ fakeCount: 1, helperEndpoint: { retainLimitBytes: 1 } });
    const taken = holdAnswers(rig.helper, method);
    rig.link.start();
    await settle();
    await spawnAnother(rig);
    return { rig, taken };
  }

  /** A session whose output makes frames that push an answer out of what the helper keeps. */
  const spawnAnother = async (rig: Rig): Promise<void> => {
    rig.client.post({ type: 'setTapped', sessionIds: ['other'] });
    await spawnSession(rig, 'other', 'task-other');
  };

  /** Drop the connection, let `whileDown` run, lose all but the last frame the helper sends, and reconnect. */
  async function dropAndLose(rig: Rig, whileDown: () => void = () => undefined): Promise<void> {
    // Long enough for the helper to have said what it received.
    await settle(600);
    const gapsBefore = rig.gapCount;
    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    whileDown();
    await settle(1);
    for (let chunk = 0; chunk < 5; chunk += 1) rig.fakes[0].feed(`output ${chunk}`);
    await settle(1);
    await settle(500);
    expect(rig.link.state).toBe('connected');
    expect(rig.gapCount).toBe(gapsBefore + 1);
  }

  it.each([
    ['a read', 'hostInfo', {}],
    ['a write that checks nothing', 'writeFiles', { files: [{ path: '/home/dev/a', content: 'x' }] }],
  ] as const)('is asked again when it is %s, and answered long before its wait ends', async (_label, method, params) => {
    const { rig, taken } = await makeLossyRig(method);
    const ending = watched(rig.link.requestHelper(method, params as never));
    await settle();
    expect(taken).toHaveLength(1);

    await dropAndLose(rig, () => taken[0]('the answer that is lost'));

    expect(taken).toHaveLength(2);
    expect(ending).toEqual({});
    taken[1]('the second answer');
    await settle();
    expect(ending).toEqual({ result: 'the second answer' });
  });

  it.each([
    ['a command', 'runCommand', { file: 'make', args: [], timeoutMs: 1_000 }],
    ['a removal', 'removeFiles', { paths: ['/home/dev/a'] }],
    ['a write that checks what it replaces', 'writeFiles', { files: [{ path: '/home/dev/a', content: 'x', expect: null }] }],
  ] as const)('fails at once when it is %s, which must not run twice', async (_label, method, params) => {
    const { rig, taken } = await makeLossyRig(method);
    const ending = watched(rig.link.requestHelper(method, params as never));
    await settle();

    await dropAndLose(rig, () => taken[0]({ ok: true }));

    expect(taken).toHaveLength(1);
    expect(ending.error).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_REPLY_LOST', hostGap: 'yes', hostTookRequest: 'yes' });
  });

  it('fails a start at once, so its card says so instead of waiting half a minute', async () => {
    const rig = makeRig({ fakeCount: 1, helperEndpoint: { retainLimitBytes: 1 } });
    rig.link.start();
    await settle();
    await spawnAnother(rig);
    const taken = holdAnswers(rig.helper, 'spawn');
    const ending = watched(rig.client.spawn(spawnParams('s1', 'task-1')));
    await settle();

    await dropAndLose(rig, () => taken[0]({ ok: true, pid: 4243, previousScrollback: '' }));

    expect(ending.result).toMatchObject({ ok: false, error: { code: 'HOST_REPLY_LOST' } });
    expect(taken).toHaveLength(1);
  });

  it('keeps waiting for one the host is still running', async () => {
    const { rig, taken } = await makeLossyRig('runCommand');
    const ending = watched(rig.link.requestHelper('runCommand', { file: 'make', args: [], timeoutMs: 1_000 }));
    await settle();

    await dropAndLose(rig);
    await settle(5_000);
    expect(ending).toEqual({});

    taken[0]('made');
    await settle();
    expect(ending).toEqual({ result: 'made' });
    expect(taken).toHaveLength(1);
  });

  it('leaves one to its wait when the host\'s program is too old to say what it is running', async () => {
    const { rig, taken } = await makeLossyRig('runCommand');
    hideRunning(rig.helper);
    const ending = watched(rig.link.requestHelper('runCommand', { file: 'make', args: [], timeoutMs: 1_000 }));
    await settle();

    await dropAndLose(rig, () => taken[0]('made'));
    await settle(5_000);
    expect(ending).toEqual({});

    await settle(30_000);
    expect(ending.error).toMatchObject({ code: 'HOST_NO_ANSWER', hostGap: 'yes', hostTookRequest: 'yes' });
  });

  it('is sent once when the host had not received it, since the connection itself sends it again', async () => {
    const { rig, taken } = await makeLossyRig('hostInfo');
    let ending: Ending = {};

    await dropAndLose(rig, () => { ending = watched(rig.link.requestHelper('hostInfo', {})); });

    expect(taken).toHaveLength(1);
    expect(ending).toEqual({});
    taken[0]('the answer');
    await settle();
    expect(ending).toEqual({ result: 'the answer' });
  });

  it('fails at once when the program on the host is another one, which never had it', async () => {
    const { rig, taken } = await makeLossyRig('runCommand');
    const ending = watched(rig.link.requestHelper('runCommand', { file: 'make', args: [], timeoutMs: 1_000 }));
    // Acknowledged, so the link does not send it to the new program.
    await settle(600);
    expect(taken).toHaveLength(1);

    rig.linkStreams.at(-1)?.destroy();
    await settle(10);
    rig.helper = makeHelper([]);
    // Too old to say what it is running, so only its being another program can tell.
    hideRunning(rig.helper);
    await settle(500);

    expect(rig.link.state).toBe('connected');
    expect(ending.error).toMatchObject({ code: 'HOST_REPLY_LOST' });
  });

  it('is not what a new app\'s first connection finds, though the host\'s stream is longer than it has heard', async () => {
    const first = makeRig({ fakeCount: 1 });
    first.link.start();
    await settle();
    await spawnSession(first, 's1', 'task-1');
    first.link.stop();
    await settle(10);

    const taken = holdAnswers(first.helper, 'runCommand');
    let gaps = 0;
    const restarted = new RemoteLink({ identity: { ...IDENTITY, bootId: 'boot-2' }, connect: async () => dial(first), reconnect: FAST_RECONNECT });
    restarted.setHandlers({ onGap: (info) => { if (info.direction === 'incoming') gaps += 1; } });
    teardown.push(() => restarted.stop());
    const ending = watched(restarted.requestHelper('runCommand', { file: 'make', args: [], timeoutMs: 1_000 }));
    restarted.start();
    await settle(300);

    // The helper starts a new stream at 0 for a new boot, so there is no reset and no gap to settle.
    expect(gaps).toBe(0);
    expect(taken).toHaveLength(1);
    await settle(30_000);
    expect(ending.error).toMatchObject({ code: 'HOST_NO_ANSWER', hostGap: 'no', hostTookRequest: 'yes' });
  });

  it('is not what a new app\'s first connection finds from an older program that keeps its stream for a new boot', async () => {
    const first = makeRig({ fakeCount: 1 });
    first.link.start();
    await settle();
    await spawnSession(first, 's1', 'task-1');
    first.link.stop();
    await settle(10);

    // An older program drops what it held for a new boot and keeps counting its stream, so its reset
    // reaches the new app as a gap.
    const internals = first.helper as unknown as {
      endpoint: { beginNewStream(): void; retained: unknown[]; retainedByteCount: number };
    };
    vi.spyOn(internals.endpoint, 'beginNewStream').mockImplementation(() => {
      internals.endpoint.retained = [];
      internals.endpoint.retainedByteCount = 0;
    });
    const taken = holdAnswers(first.helper, 'runCommand');
    let gaps = 0;
    const restarted = new RemoteLink({ identity: { ...IDENTITY, bootId: 'boot-2' }, connect: async () => dial(first), reconnect: FAST_RECONNECT });
    restarted.setHandlers({ onGap: (info) => { if (info.direction === 'incoming') gaps += 1; } });
    teardown.push(() => restarted.stop());
    const ending = watched(restarted.requestHelper('runCommand', { file: 'make', args: [], timeoutMs: 1_000 }));
    restarted.start();
    await settle(300);

    expect(gaps).toBe(1);
    expect(taken).toHaveLength(1);
    await settle(30_000);
    expect(ending.error).toMatchObject({ code: 'HOST_NO_ANSWER', hostGap: 'no', hostTookRequest: 'yes' });
  });

  it('says the host never received one that waited for a connection', async () => {
    const rig = makeRig();
    const ending = watched(rig.link.requestHelper('hostInfo', {}, 1_000));
    await settle(1_100);
    expect(ending.error).toMatchObject({ code: 'HOST_LINK_DOWN', hostGap: 'no', hostTookRequest: 'no' });
  });
});

describe('quit', () => {
  it('lets go and ends nothing: the agent is not hung up, typed into or killed, and keeps running on the host', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    await spawnSession(rig, 's1', 'task-1');

    rig.link.shutdown();
    await settle(2_000);

    expect(rig.fakes[0].kill).not.toHaveBeenCalled();
    expect(rig.fakes[0].write).not.toHaveBeenCalled();
    expect(rig.link.state).toBe('stopped');
  });

  it('ignores a suspend from an earlier owner epoch', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    await spawnSession(rig, 's1', 'task-1');

    const answer = rig.link.requestHelper('suspendAll', { ownerEpoch: 99, sessions: [{ sessionId: 's1', consoleCloseIsGraceful: true }] });
    await settle();
    expect(await answer).toEqual({ suspended: 0, ignored: true });
    expect(rig.fakes[0].kill).not.toHaveBeenCalled();
  });

  it('lets go of the connection after a bounded wait when the helper never answers', async () => {
    const rig = makeRig();
    rig.link.start();
    await settle();
    rig.linkStreams.at(-1)?.destroy();
    await settle(10);

    rig.link.shutdown(500);
    await settle(600);
    expect(rig.link.state).toBe('stopped');
  });
});

describe('who owns the helper', () => {
  it('turns another installation away and leaves the owner connected', async () => {
    const owner = makeRig();
    owner.link.start();
    await settle();
    await spawnSession(owner, 's1', 'task-1');

    const strangerStates: Array<string | null> = [];
    const stranger = new RemoteLink({
      identity: { installId: 'install-b', bootId: 'boot-9', label: 'another computer' },
      connect: async () => dial(owner),
      reconnect: FAST_RECONNECT,
    });
    stranger.setHandlers({ onStateChanged: (_state, detail) => strangerStates.push(detail) });
    teardown.push(() => stranger.stop());
    stranger.start();
    await settle(300);

    expect(strangerStates.join(' ')).toContain('in use by another Kangentic installation (a test computer)');
    // What the helper really sent must read back through the parser the status book and the row use.
    const refusal = strangerStates.find((detail) => detail !== null && hostHeldByAnotherInstallation(detail)) ?? null;
    expect(ownerLabelHoldingHost(refusal)).toBe('a test computer');
    expect(stranger.state).not.toBe('connected');
    expect(owner.link.state).toBe('connected');
    expect(owner.helper.liveSessionCount).toBe(1);
  });

  it('lets the same installation take over after a restart, and reports what it left running', async () => {
    const first = makeRig();
    first.link.start();
    await settle();
    await spawnSession(first, 's1', 'task-1');
    // The old process is gone. Two live processes of one installation would only take the host back and forth.
    first.link.stop();
    await settle(10);

    const restarted = new RemoteLink({
      identity: { ...IDENTITY, bootId: 'boot-2' },
      connect: async () => dial(first),
      reconnect: FAST_RECONNECT,
    });
    const adoptable: string[][] = [];
    restarted.setHandlers({ onAdoptable: (records) => adoptable.push(records.map((record) => record.sessionId)) });
    teardown.push(() => restarted.stop());
    restarted.start();
    await settle(300);

    expect(restarted.state).toBe('connected');
    expect(adoptable).toEqual([['s1']]);
    expect(first.helper.liveSessionCount).toBe(1);
  });

  it('lets another installation take over an idle helper', async () => {
    const first = makeRig();
    first.link.start();
    await settle();
    expect(first.link.state).toBe('connected');
    first.link.stop();
    await settle(10);
    expect(first.helper.liveSessionCount).toBe(0);

    const secondStates: Array<{ state: RemoteLinkState; detail: string | null }> = [];
    const second = new RemoteLink({
      identity: { installId: 'install-b', bootId: 'boot-9', label: 'another computer' },
      connect: async () => dial(first),
      reconnect: FAST_RECONNECT,
    });
    second.setHandlers({ onStateChanged: (state, detail) => secondStates.push({ state, detail }) });
    teardown.push(() => second.stop());
    second.start();
    await settle(300);

    expect(second.state).toBe('connected');
    expect(secondStates.map((entry) => entry.detail).join(' ')).not.toContain('inside a frame');
    expect(first.helper.liveSessionCount).toBe(0);
  });
});
