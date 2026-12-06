/**
 * Unit tests for src/main/mobile-bridge/transport/relay-client.ts, focused
 * on the reconnect behavior (the one Phase-1 deliverable this module owns
 * that relay-pairing-integration.test.ts doesn't exercise - that file
 * only covers a single successful connection through to pairing
 * completion). Runs against a real local `ws` server (not the shared
 * relay-double.ts, since these tests need to unilaterally drop a
 * connection from the server side, which the double's pairing-rendezvous
 * shape doesn't model).
 */
import diagnosticsChannel from 'node:diagnostics_channel';
import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from 'vitest';
import { WebSocketServer } from 'ws';
import { RelayClient, RelayDialError, isRedialableTransport } from '../../../src/main/mobile-bridge/transport/relay-client';
import { isExpectedFailure } from '../../../src/main/analytics/handled-report';

// handled-report's only import of the Sentry module; mocked so isExpectedFailure loads alone.
vi.mock('../../../src/main/analytics/error-reporting', () => ({ reportHandledError: vi.fn() }));

/**
 * A minimal controllable stand-in for the global `WebSocket`. Deliberately
 * never fires `onopen`/`onclose` on its own: the close-during-pending-connect
 * test proves RelayClient.close() settles a still-pending connect() promise
 * ITSELF, without depending on any later socket event (a real local `ws`
 * server opens far too fast on localhost to reliably observe a
 * still-CONNECTING socket), and the redial and watchdog tests need to hold a
 * dial open for exactly as long as they choose. A test drives it with
 * `open()` (the server accepted the upgrade) and `fail(code)` (the socket
 * died: undici fires onerror and then onclose for a dial that never opened,
 * and onclose alone for an established socket).
 */
interface FakeErrorEvent {
  type: string;
  message?: string;
  error?: Error;
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  binaryType = 'blob';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: FakeErrorEvent) => void) | null = null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  closeCallCount = 0;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(): void {
    // no-op: never reached by these tests.
  }

  close(): void {
    this.closeCallCount += 1;
    // Intentionally does NOT fire onclose - see class doc comment.
  }

  private opened = false;

  open(): void {
    this.opened = true;
    this.onopen?.();
  }

  /**
   * @param errorEvent Overrides the default `{ type: 'error', message:
   * 'connect ECONNREFUSED' }` onerror payload, for a test driving
   * describeErrorEvent's other two branches (an Error with no message, or
   * neither). Only fired for a dial that never opened, same as the default.
   */
  fail(code: number, reason = '', errorEvent?: FakeErrorEvent): void {
    if (!this.opened && code === 1006) this.onerror?.(errorEvent ?? { type: 'error', message: 'connect ECONNREFUSED' });
    this.onclose?.({ code, reason, wasClean: false });
  }
}

/** The `dial` query param of the Nth fake socket's dial URL. */
function dialIdOf(index: number): string | null {
  return new URL(FakeWebSocket.instances[index].url).searchParams.get('dial');
}

function stubFakeWebSocket(): void {
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
}

async function startEchoServer(): Promise<{ url: string; wss: WebSocketServer; connectionCount: () => number }> {
  const wss = new WebSocketServer({ port: 0 });
  let connectionCount = 0;
  wss.on('connection', (socket) => {
    connectionCount += 1;
    socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const address = wss.address();
  if (!address || typeof address === 'string') throw new Error('Echo server failed to bind a port');
  return { url: `ws://127.0.0.1:${address.port}`, wss, connectionCount: () => connectionCount };
}

describe('RelayClient', () => {
  let activeClients: RelayClient[] = [];
  let activeServers: WebSocketServer[] = [];

  afterEach(async () => {
    for (const client of activeClients) client.close();
    activeClients = [];
    await Promise.all(
      activeServers.map(
        (server) =>
          new Promise<void>((resolve) => {
            for (const socket of server.clients) socket.terminate();
            server.close(() => resolve());
          }),
      ),
    );
    activeServers = [];
  });

  it('connects, sends, and receives a frame round trip', async () => {
    const { url, wss } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot' });
    activeClients.push(client);

    await client.connect();
    expect(client.state).toBe('connected');

    const framePromise = new Promise<Uint8Array>((resolve) => {
      client.onFrame(resolve);
    });
    client.send(new TextEncoder().encode('hello relay'));
    const received = await framePromise;
    expect(new TextDecoder().decode(received)).toBe('hello relay');
  });

  it('automatically reconnects after the server drops the connection', async () => {
    const { url, wss, connectionCount } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot' });
    activeClients.push(client);

    await client.connect();
    expect(connectionCount()).toBe(1);

    const states: string[] = [];
    client.onStateChange((state) => states.push(state));

    const reconnected = new Promise<void>((resolve) => {
      const unsubscribe = client.onStateChange((state) => {
        if (state === 'connected') {
          unsubscribe();
          resolve();
        }
      });
    });

    // Drop the connection from the server side.
    for (const socket of wss.clients) socket.terminate();

    await reconnected;
    expect(states).toContain('reconnecting');
    expect(client.state).toBe('connected');
    expect(connectionCount()).toBe(2);

    // The reconnected socket still works.
    const framePromise = new Promise<Uint8Array>((resolve) => client.onFrame(resolve));
    client.send(new TextEncoder().encode('still alive'));
    const received = await framePromise;
    expect(new TextDecoder().decode(received)).toBe('still alive');
  }, 15_000);

  /**
   * The guarantee revokeDevice()'s goodbye rides on: sendGoodbye() is
   * immediately followed by dispose(), which calls transport.close(). Per
   * the WHATWG close algorithm the closing handshake starts AFTER queued
   * messages, so the frame must reach the server anyway - this pins that
   * for the global (undici) WebSocket this client actually uses, the way
   * the mobile repo's relayTransport.test.ts pins it for `ws`.
   */
  it('flushes a frame written immediately before close()', async () => {
    const { url, wss } = await startEchoServer();
    activeServers.push(wss);
    const serverReceived = new Promise<Uint8Array>((resolve) => {
      wss.on('connection', (socket) => {
        socket.on('message', (data) => resolve(new Uint8Array(data as Buffer)));
      });
    });
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot' });
    activeClients.push(client);
    await client.connect();

    client.send(new TextEncoder().encode('goodbye'));
    client.close();

    const received = await serverReceived;
    expect(new TextDecoder().decode(received)).toBe('goodbye');
  });

  it('does not reconnect after an explicit close()', async () => {
    const { url, wss } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot' });
    activeClients.push(client);

    await client.connect();
    client.close();

    expect(client.state).toBe('closed');
    // Give any stray reconnect timer a chance to fire, if the bug existed.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.state).toBe('closed');
  });

  it('rejects immediately on a malformed relayUrl instead of entering the reconnect backoff loop', async () => {
    const client = new RelayClient({ relayUrl: 'not a url', slotId: 'test-slot' });
    activeClients.push(client);

    await expect(client.connect()).rejects.toThrow();
    expect(client.state).toBe('closed');

    // No reconnect timer was armed: state stays 'closed' rather than cycling into 'reconnecting'.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(client.state).toBe('closed');
  });

  it('send() throws when called before connecting', () => {
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    expect(() => client.send(new Uint8Array([1, 2, 3]))).toThrow(/not connected/);
  });

  it('send() past the per-socket byte cap redials onto a fresh socket against a real server instead of throwing', async () => {
    const { url, wss, connectionCount } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot', maxBytesPerSession: 4 });
    activeClients.push(client);

    await client.connect();
    expect(() => client.send(new Uint8Array(5))).not.toThrow();
    await vi.waitFor(() => expect(connectionCount()).toBe(2));
    await vi.waitFor(() => expect(client.state).toBe('connected'));
  });

  it('settles a still-pending connect() promise (rejects) when close() is called before the socket opens', async () => {
    stubFakeWebSocket();

    try {
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
      activeClients.push(client);

      // dial()'s Promise executor runs synchronously up through
      // `new WebSocket(url)`, so by the time connect() returns, the fake
      // socket already exists and onopen has NOT fired.
      const connectPromise = client.connect();
      expect(FakeWebSocket.instances).toHaveLength(1);

      client.close();

      await expect(connectPromise).rejects.toThrow(/closed before it opened/);
      expect(FakeWebSocket.instances[0].closeCallCount).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * A dial that never opened rejects with RelayDialError, a decided outcome the
 * error reporter skips. Sentry DESKTOP-4G was Pair a device reporting the plain
 * Error this used to be as a code defect: undici sends a network failure and a
 * non-101 answer from the relay through one handshake failure, so the client
 * cannot tell them apart. The cause carries only what the client holds, never
 * the relay URL or the slot.
 */
describe('RelayClient dial failure', () => {
  const SLOT_ID = 'a1b2c3d4e5f6-slot';
  const RELAY_URL = 'wss://relay.invalid/socket';
  let activeClients: RelayClient[] = [];

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFakeWebSocket();
  });

  afterEach(() => {
    for (const client of activeClients) client.close();
    activeClients = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function startDial(): Promise<void> {
    const client = new RelayClient({ relayUrl: RELAY_URL, slotId: SLOT_ID });
    activeClients.push(client);
    const connectPromise = client.connect();
    connectPromise.catch(() => undefined);
    return connectPromise;
  }

  async function rejectionOf(connectPromise: Promise<void>): Promise<unknown> {
    try {
      await connectPromise;
    } catch (error) {
      return error;
    }
    throw new Error('connect() resolved; expected a rejection');
  }

  function expectDecidedAndPathFree(rejection: unknown): void {
    expect(rejection).toBeInstanceOf(RelayDialError);
    expect((rejection as Error).name).toBe('RelayDialError');
    expect(isExpectedFailure(rejection)).toBe(true);
    const serialized = `${(rejection as Error).message} ${JSON.stringify(rejection)}`;
    expect(serialized).not.toContain(SLOT_ID);
    expect(serialized).not.toContain('relay.invalid');
  }

  it('a handshake that fails (onerror, then close 1006) rejects as an expected closed dial', async () => {
    const connectPromise = startDial();
    FakeWebSocket.instances[0].fail(1006, '', { type: 'error', message: `Received network error or non-101 status code. ${SLOT_ID}` });

    const rejection = await rejectionOf(connectPromise);
    expectDecidedAndPathFree(rejection);
    expect((rejection as RelayDialError).dialCause).toEqual({ kind: 'closed', errorFirst: true, closeCode: 1006, stack: 'node' });
    expect((rejection as Error).message).toBe('Relay connection closed before it opened');
  });

  it('a close with no error first records errorFirst false and the close code', async () => {
    const connectPromise = startDial();
    FakeWebSocket.instances[0].fail(1002, `reason quoting ${SLOT_ID}`);

    const rejection = await rejectionOf(connectPromise);
    expectDecidedAndPathFree(rejection);
    expect((rejection as RelayDialError).dialCause).toEqual({ kind: 'closed', errorFirst: false, closeCode: 1002, stack: 'node' });
  });

  it('close() while the dial is in flight (a superseding pairing) rejects as aborted', async () => {
    const connectPromise = startDial();
    activeClients[0].close();

    const rejection = await rejectionOf(connectPromise);
    expectDecidedAndPathFree(rejection);
    expect((rejection as RelayDialError).dialCause).toEqual({ kind: 'aborted', stack: 'node' });
  });

  it('a dial the watchdog gives up on rejects as an expected timeout', async () => {
    vi.useFakeTimers();
    const connectPromise = startDial();
    vi.advanceTimersByTime(30_000);

    const rejection = await rejectionOf(connectPromise);
    expectDecidedAndPathFree(rejection);
    expect((rejection as RelayDialError).dialCause).toEqual({ kind: 'timeout', stack: 'node' });
  });

  it('a malformed relay URL stays a plain error, which still reports', async () => {
    const client = new RelayClient({ relayUrl: 'not a url', slotId: SLOT_ID });
    activeClients.push(client);
    const rejection = await rejectionOf(client.connect());
    expect(rejection).not.toBeInstanceOf(RelayDialError);
    expect(isExpectedFailure(rejection)).toBe(false);
  });
});

/**
 * The forced redial and the dial watchdog: the two ways a socket the OS never
 * reports on gets replaced. `redialNow({ force })` is BridgeSession's lever
 * for a socket that reads open and carries nothing (its spent presence
 * budget); the watchdog is this class's own bound on a dial that reaches
 * none of its handlers, which nothing above the transport can see. Both
 * mirror kangentic-mobile's relayTransportReconnect.test.ts. Fake timers and
 * the fake socket wherever the test needs to hold a dial open; the real echo
 * server for the one property only a real socket can prove (an abandoned
 * socket's late close arming nothing).
 *
 * Constants mirror relay-client.ts: INITIAL_BACKOFF_MS 500, DIAL_TIMEOUT_MS 30s.
 */
describe('RelayClient redial and dial watchdog', () => {
  let activeClients: RelayClient[] = [];
  let activeServers: WebSocketServer[] = [];
  let logSpy: MockInstance<typeof console.log>;
  let warnSpy: MockInstance<typeof console.warn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    for (const client of activeClients) client.close();
    activeClients = [];
    await Promise.all(
      activeServers.map(
        (server) =>
          new Promise<void>((resolve) => {
            for (const socket of server.clients) socket.terminate();
            server.close(() => resolve());
          }),
      ),
    );
    activeServers = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function loggedLines(spy: MockInstance<typeof console.log>): string[] {
    return spy.mock.calls.map((call) => String(call[0]));
  }

  it('is a RedialableTransport, which the plain Transport doubles are not', () => {
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    expect(isRedialableTransport(client)).toBe(true);
    expect(
      isRedialableTransport({
        state: 'connected',
        connect: () => Promise.resolve(),
        send: () => undefined,
        close: () => undefined,
        onFrame: () => () => undefined,
        onStateChange: () => () => undefined,
      }),
    ).toBe(false);
  });

  it('a forced redial abandons the open socket, dials afresh, and the abandoned socket\'s late close arms nothing', async () => {
    const { url, wss, connectionCount } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot' });
    activeClients.push(client);
    await client.connect();
    expect(connectionCount()).toBe(1);

    const states: string[] = [];
    client.onStateChange((state) => states.push(state));
    const reconnected = new Promise<void>((resolve) => {
      const unsubscribe = client.onStateChange((state) => {
        if (state === 'connected') {
          unsubscribe();
          resolve();
        }
      });
    });

    client.redialNow({ force: true, reason: 'test' });
    // 'reconnecting' is emitted synchronously, BEFORE the new dial, so a
    // BridgeSession sees its leave-connected edge before the fresh socket.
    expect(client.state).toBe('reconnecting');

    await reconnected;
    expect(connectionCount()).toBe(2);
    expect(states).toEqual(['reconnecting', 'connected']);

    // The abandoned socket really closes (the server drops it), and its
    // close event, arriving after the successor opened, must neither null
    // the successor nor arm a third dial. Without the handler detach in
    // abandonSocket() this reads 3.
    await expect.poll(() => wss.clients.size, { timeout: 5_000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(connectionCount()).toBe(2);
    expect(client.state).toBe('connected');

    const framePromise = new Promise<Uint8Array>((resolve) => client.onFrame(resolve));
    client.send(new TextEncoder().encode('fresh socket'));
    expect(new TextDecoder().decode(await framePromise)).toBe('fresh socket');
  }, 15_000);

  it('a non-forced kick on an open socket is a no-op', () => {
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    expect(client.state).toBe('connected');

    client.redialNow({ reason: 'test' });

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].closeCallCount).toBe(0);
    expect(client.state).toBe('connected');
  });

  it('a kick mid-backoff dials at once and the stale reconnect timer never fires', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();

    // The socket drops: a 500ms reconnect is armed.
    FakeWebSocket.instances[0].fail(1006);
    expect(client.state).toBe('reconnecting');
    expect(FakeWebSocket.instances).toHaveLength(1);

    client.redialNow({ reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].open();
    expect(client.state).toBe('connected');

    // Well past the stale timer AND the watchdog: neither dials again.
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('the backoff ladder restarts at the floor after a kick', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();

    // Three failures climb the ladder: 500, 1000, then 2000 armed.
    FakeWebSocket.instances[0].fail(1006);
    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.instances[1].fail(1006);
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    FakeWebSocket.instances[2].fail(1006);

    client.redialNow({ reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(4);

    // The kicked dial fails too: the next attempt is 500ms out, not 4000.
    FakeWebSocket.instances[3].fail(1006);
    vi.advanceTimersByTime(499);
    expect(FakeWebSocket.instances).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(5);
  });

  it('is a no-op while idle, after a malformed-URL close, and after an explicit close()', async () => {
    stubFakeWebSocket();
    const idle = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(idle);
    idle.redialNow({ force: true, reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(0);

    const malformed = new RelayClient({ relayUrl: 'not a url', slotId: 'test-slot' });
    activeClients.push(malformed);
    await expect(malformed.connect()).rejects.toThrow();
    expect(malformed.state).toBe('closed');
    malformed.redialNow({ force: true, reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(malformed.state).toBe('closed');

    const closed = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(closed);
    void closed.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    closed.close();
    closed.redialNow({ force: true, reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(closed.state).toBe('closed');
  });

  it('a forced redial mid-dial rejects the pending connect() and dials again', async () => {
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    const connectPromise = client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    client.redialNow({ force: true, reason: 'test' });

    await expect(connectPromise).rejects.toMatchObject({ name: 'RelayDialError', dialCause: { kind: 'abandoned', stack: 'node' } });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[0].closeCallCount).toBe(1);
    expect(FakeWebSocket.instances[1].closeCallCount).toBe(0);
  });

  it('the dial watchdog abandons a dial that never opens and joins the backoff ladder', async () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    const connectPromise = client.connect();
    connectPromise.catch(() => undefined);

    vi.advanceTimersByTime(29_999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].closeCallCount).toBe(0);

    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances[0].closeCallCount).toBe(1);
    expect(client.state).toBe('reconnecting');
    await expect(connectPromise).rejects.toMatchObject({ name: 'RelayDialError', dialCause: { kind: 'timeout', stack: 'node' } });
    expect(loggedLines(warnSpy).some((line) => line.includes('dial timed out after 30 s'))).toBe(true);

    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('close() during a dial clears the watchdog rather than leaking it', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    vi.advanceTimersByTime(1_000);

    client.close();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(client.state).toBe('closed');
  });

  it('a superseded dial\'s watchdog never reaches its successor', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    // The first dial's watchdog would fire at 30s; it is superseded at 10s.
    vi.advanceTimersByTime(10_000);
    client.redialNow({ force: true, reason: 'test' });
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Past the first dial's deadline: the successor is untouched, and it
    // opens before its own deadline (40s) so nothing else fires either.
    vi.advanceTimersByTime(20_001);
    expect(FakeWebSocket.instances[1].closeCallCount).toBe(0);
    FakeWebSocket.instances[1].open();
    expect(client.state).toBe('connected');
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(client.state).toBe('connected');
  });

  it('logs the park-timeout close at log level and every other close at warn, with the code', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'abcd1234' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();

    // The routine churn of a parked slot: once a minute forever, so `log`.
    FakeWebSocket.instances[0].fail(4408, 'park_timeout');
    expect(loggedLines(logSpy).some((line) => line.includes('[mobile-bridge/relay-client abcd1234]') && line.includes('code 4408'))).toBe(true);
    expect(loggedLines(warnSpy).some((line) => line.includes('closed:'))).toBe(false);

    // A keepalive reap or a dead TCP peer: the signal, so `warn`.
    vi.advanceTimersByTime(500);
    FakeWebSocket.instances[1].open();
    FakeWebSocket.instances[1].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('closed: code=1006'))).toBe(true);

    // A dial that never opened folds the onerror text into one warn line.
    vi.advanceTimersByTime(500);
    FakeWebSocket.instances[2].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('dial failed: connect ECONNREFUSED'))).toBe(true);

    // The forced redial names its reason.
    vi.advanceTimersByTime(1_000);
    FakeWebSocket.instances[3].open();
    client.redialNow({ force: true, reason: 'peer went silent' });
    expect(loggedLines(warnSpy).some((line) => line.includes('forced redial (peer went silent) from connected'))).toBe(true);
  });

  // undici publishes every received ping on this documented channel with the
  // receiving socket; the test publishes the same message shape itself.
  it('names the relay ping age on the forced-redial and close lines of a Node socket', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const relayPings = diagnosticsChannel.channel('undici:websocket:ping');
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'abcd1234' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();

    client.redialNow({ force: true, reason: 'unpinged' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (unpinged) from connected, no relay ping seen');

    FakeWebSocket.instances[1].open();
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[1] });
    vi.advanceTimersByTime(12_000);
    client.redialNow({ force: true, reason: 'pinged' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (pinged) from connected, last relay ping 12 s ago');

    // A ping on ANOTHER socket says nothing about this one.
    FakeWebSocket.instances[2].open();
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[1] });
    vi.advanceTimersByTime(3_000);
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[2] });
    vi.advanceTimersByTime(40_000);
    FakeWebSocket.instances[2].fail(1006);
    expect(loggedLines(warnSpy)).toContain(
      `[mobile-bridge/relay-client abcd1234] closed: code=1006 reason="" clean=false after 43 s connected, last relay ping 40 s ago; redial in 500 ms, dial ${dialIdOf(2)}`,
    );
  });

  // BridgeSession judges a parked socket by this value, so a ping on another
  // socket, or no socket at all, must never read as a fresh ping here.
  it('reports the relay ping age of the open socket only', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const relayPings = diagnosticsChannel.channel('undici:websocket:ping');
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'abcd1234' });
    activeClients.push(client);
    expect(client.relayPingAgeMs).toBeNull();
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    // Open, but not pinged yet: nothing can be said.
    expect(client.relayPingAgeMs).toBeNull();

    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[0] });
    vi.advanceTimersByTime(20_000);
    expect(client.relayPingAgeMs).toBe(20_000);

    // The socket closes: no age while reconnecting, and the next socket
    // starts unpinged even though the old one heard a ping.
    FakeWebSocket.instances[0].fail(4408, 'park_timeout');
    expect(client.relayPingAgeMs).toBeNull();
    vi.advanceTimersByTime(500);
    FakeWebSocket.instances[1].open();
    expect(client.relayPingAgeMs).toBeNull();
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[0] });
    expect(client.relayPingAgeMs).toBeNull();
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[1] });
    expect(client.relayPingAgeMs).toBe(0);
  });

  it('reports no relay ping age on a stack whose pings JavaScript never sees', () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    const relayPings = diagnosticsChannel.channel('undici:websocket:ping');
    const client = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      webSocketConstructor: FakeWebSocket as unknown as typeof WebSocket,
      webSocketStack: 'chromium',
    });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    relayPings.publish({ payload: undefined, websocket: FakeWebSocket.instances[0] });
    expect(client.relayPingAgeMs).toBeNull();
  });

  it('sees a real server ping through Node\'s own WebSocket', async () => {
    const { url, wss } = await startEchoServer();
    activeServers.push(wss);
    const client = new RelayClient({ relayUrl: url, slotId: 'test-slot', logLabel: 'abcd1234' });
    activeClients.push(client);
    await client.connect();
    const serverSocket = [...wss.clients][0];
    const pongReceived = new Promise<void>((resolve) => serverSocket.once('pong', () => resolve()));
    serverSocket.ping();
    await pongReceived;
    client.redialNow({ force: true, reason: 'after a real ping' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (after a real ping) from connected, last relay ping 0 s ago');
  });

  it('adds no relay ping clause for a stack whose pings JavaScript never sees', () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    const client = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      logLabel: 'abcd1234',
      webSocketConstructor: FakeWebSocket as unknown as typeof WebSocket,
      webSocketStack: 'chromium',
    });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    client.redialNow({ force: true, reason: 'silent' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (silent) from connected');
  });

  // "no relay ping seen" is a statement about an OPEN socket (the relay pings
  // every 30 s and this one never got one). A socket still mid-dial has not been
  // pinged yet by definition, so the clause would read as a dead relay path.
  it('adds no relay ping clause to a forced redial that abandons a dial still in flight', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'abcd1234' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    expect(client.state).toBe('connecting');

    client.redialNow({ force: true, reason: 'mid-dial' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (mid-dial) from connecting');

    // The same holds for the retry after a failed dial: 'reconnecting', socket installed, not open.
    FakeWebSocket.instances[1].fail(1006);
    vi.advanceTimersByTime(500);
    expect(client.state).toBe('reconnecting');
    client.redialNow({ force: true, reason: 'mid-retry' });
    expect(loggedLines(warnSpy)).toContain('[mobile-bridge/relay-client abcd1234] forced redial (mid-retry) from reconnecting');
  });

  it('folds an onerror carrying only an Error, with no message, into the dial-failed warn line', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    FakeWebSocket.instances[0].fail(1006, '', { type: 'error', error: new Error('tls handshake failed') });

    expect(loggedLines(warnSpy).some((line) => line.includes('dial failed: tls handshake failed'))).toBe(true);
  });

  it('falls back to "<event type> event with no message" when onerror carries neither a message nor an error', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    FakeWebSocket.instances[0].fail(1006, '', { type: 'error' });

    expect(loggedLines(warnSpy).some((line) => line.includes('dial failed: error event with no message'))).toBe(true);
  });

  // Electron's net.WebSocket (the app's relay socket) reverses undici's shape: a bare Event with
  // no message, then a close whose reason names the failure. Measured on Electron 44.5.1:
  // reason "Error in connection establishment: net::ERR_CONNECTION_REFUSED".
  it("takes the dial failure from the close reason when the error event is Chromium's bare Event", () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    FakeWebSocket.instances[0].fail(1006, 'Error in connection establishment: net::ERR_CONNECTION_REFUSED', { type: 'error' });

    expect(
      loggedLines(warnSpy).some((line) => line.includes('dial failed: Error in connection establishment: net::ERR_CONNECTION_REFUSED')),
    ).toBe(true);
  });

  it('keeps the slot out of a dial-failure line built from a close reason', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'secret-slot-value' });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    FakeWebSocket.instances[0].fail(1006, 'handshake to ws://127.0.0.1:1/?slot=secret-slot-value failed', { type: 'error' });

    const lines = loggedLines(warnSpy);
    expect(lines.some((line) => line.includes('slot=<slot>'))).toBe(true);
    expect(lines.some((line) => line.includes('secret-slot-value'))).toBe(false);
  });

  it('dials with an injected WebSocket constructor, not the global, when one is given', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const injectedUrls: string[] = [];
    class InjectedWebSocket extends FakeWebSocket {
      constructor(url: string) {
        super(url);
        injectedUrls.push(url);
      }
    }
    const client = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      webSocketConstructor: InjectedWebSocket as unknown as typeof WebSocket,
    });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    expect(injectedUrls).toEqual([`ws://127.0.0.1:1/?slot=test-slot&role=desktop&dial=${dialIdOf(0)}`]);
    // The fake's own instance list sees it once, through the subclass; the global was not called separately.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]).toBeInstanceOf(InjectedWebSocket);
  });

  // The stack tag is what keeps a log comparable across a change of WebSocket
  // implementation: the connect-latency series that found the Chromium
  // regression had to be split by restart time because no line said which
  // stack dialed.
  it('names the dialing network stack on the connected, dial-failed and dial-timed-out lines', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const nodeClient = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'nodedial' });
    activeClients.push(nodeClient);
    void nodeClient.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    expect(loggedLines(logSpy).some((line) => line.includes('[mobile-bridge/relay-client nodedial] connected after') && line.endsWith('(via node)'))).toBe(true);

    const chromiumClient = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      logLabel: 'chromdial',
      webSocketConstructor: FakeWebSocket as unknown as typeof WebSocket,
      webSocketStack: 'chromium',
    });
    activeClients.push(chromiumClient);
    void chromiumClient.connect().catch(() => undefined);
    FakeWebSocket.instances[1].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('[mobile-bridge/relay-client chromdial] dial failed:') && line.endsWith('(via chromium)'))).toBe(true);

    // The retry sits in the 500 ms backoff, then its dial never answers.
    vi.advanceTimersByTime(500);
    vi.advanceTimersByTime(30_000);
    expect(
      loggedLines(warnSpy).some((line) => line.includes('[mobile-bridge/relay-client chromdial] dial timed out after 30 s') && line.endsWith('(via chromium)')),
    ).toBe(true);
  });

  // The stack label of an injected constructor defaults to 'injected', so a
  // test double never reads as the real Node or Chromium stack in a log.
  it('names an injected constructor with no webSocketStack as "injected" on its dial lines', () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    const client = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      logLabel: 'injdial',
      webSocketConstructor: FakeWebSocket as unknown as typeof WebSocket,
    });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    expect(loggedLines(logSpy).some((line) => line.includes('[mobile-bridge/relay-client injdial] connected after') && line.endsWith('(via injected)'))).toBe(true);

    // A forced redial abandons the open socket and dials afresh; that dial then
    // dies before it opens, which writes the dial-failed line.
    client.redialNow({ force: true, reason: 'injected stack label' });
    FakeWebSocket.instances[1].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('[mobile-bridge/relay-client injdial] dial failed:') && line.endsWith('(via injected)'))).toBe(true);
  });

  // The join key: the id the relay sees on the URL is the one the log line,
  // the Sentry breadcrumb and a report's relay_dial_id tag carry.
  it('sends each dial\'s id as the dial param and names it on that dial\'s log lines', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'dialid' });
    activeClients.push(client);
    expect(client.currentDialId).toBeNull();
    void client.connect().catch(() => undefined);

    const firstDialId = dialIdOf(0);
    expect(firstDialId).toMatch(/^[0-9a-f]{16}$/);
    expect(client.currentDialId).toBe(firstDialId);
    FakeWebSocket.instances[0].open();
    expect(loggedLines(logSpy).some((line) => line.startsWith('[mobile-bridge/relay-client dialid] connected after') && line.endsWith(`, dial ${firstDialId} (via node)`))).toBe(true);

    FakeWebSocket.instances[0].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('closed: code=1006') && line.endsWith(`, dial ${firstDialId}`))).toBe(true);

    vi.advanceTimersByTime(500);
    const secondDialId = dialIdOf(1);
    expect(secondDialId).not.toBe(firstDialId);
    expect(client.currentDialId).toBe(secondDialId);
    FakeWebSocket.instances[1].fail(1006);
    expect(loggedLines(warnSpy).some((line) => line.includes('dial failed:') && line.endsWith(`, dial ${secondDialId} (via node)`))).toBe(true);
    // The dial id rides beside the slot, never inside it.
    expect(new URL(FakeWebSocket.instances[1].url).searchParams.get('slot')).toBe('test-slot');
  });

  it('tells its observer how each dial attempt ended, and nothing for a dial it ended itself', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const outcomes: Array<{ dialId: string; stack: string; outcome: string }> = [];
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', onDialOutcome: (outcome) => outcomes.push(outcome) });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    FakeWebSocket.instances[0].open();
    // An established socket closing is not a dial outcome.
    FakeWebSocket.instances[0].fail(4408, 'park_timeout');
    vi.advanceTimersByTime(500);
    FakeWebSocket.instances[1].fail(1006);
    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(30_000);
    // A forced redial abandons the next dial: the client ended it, so no outcome.
    client.redialNow({ force: true, reason: 'test' });

    expect(outcomes).toEqual([
      { dialId: dialIdOf(0), stack: 'node', outcome: 'opened' },
      { dialId: dialIdOf(1), stack: 'node', outcome: 'failed' },
      { dialId: dialIdOf(2), stack: 'node', outcome: 'timed_out' },
    ]);
  });

  it('keeps dialing when its observer throws', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({
      relayUrl: 'ws://127.0.0.1:1',
      slotId: 'test-slot',
      onDialOutcome: () => {
        throw new Error('observer failed');
      },
    });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    expect(client.state).toBe('connected');
  });

  it('reports a throwing WebSocket constructor as a failed dial under the id the log line and currentDialId carry', () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    class ThrowingWebSocket {
      constructor(_url: string) {
        throw new Error('construction refused');
      }
    }
    vi.stubGlobal('WebSocket', ThrowingWebSocket as unknown as typeof WebSocket);
    const outcomes: Array<{ dialId: string; stack: string; outcome: string }> = [];
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'ctorthrow', onDialOutcome: (outcome) => outcomes.push(outcome) });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toEqual({ dialId: client.currentDialId, stack: 'node', outcome: 'failed' });
    expect(outcomes[0].dialId).toMatch(/^[0-9a-f]{16}$/);
    const failedLine = loggedLines(warnSpy).find((line) => line.includes('dial failed: construction refused'));
    expect(failedLine).toBeDefined();
    expect(failedLine!.endsWith(`, dial ${outcomes[0].dialId} (via node)`)).toBe(true);
  });

  it('reports a watchdog timeout once as timed_out, and a late close from the timed-out socket adds nothing', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const outcomes: Array<{ dialId: string; stack: string; outcome: string }> = [];
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', onDialOutcome: (outcome) => outcomes.push(outcome) });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    vi.advanceTimersByTime(30_000);
    expect(outcomes).toEqual([{ dialId: dialIdOf(0), stack: 'node', outcome: 'timed_out' }]);

    // The watchdog detached the socket's handlers, so its late close is inert.
    FakeWebSocket.instances[0].fail(1006);
    expect(outcomes).toEqual([{ dialId: dialIdOf(0), stack: 'node', outcome: 'timed_out' }]);
  });

  it('reports no outcome when close() ends a dial that is still connecting', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const outcomes: Array<{ dialId: string; stack: string; outcome: string }> = [];
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', onDialOutcome: (outcome) => outcomes.push(outcome) });
    activeClients.push(client);
    void client.connect().catch(() => undefined);

    client.close();
    FakeWebSocket.instances[0].fail(1006);
    vi.advanceTimersByTime(30_000);

    expect(outcomes).toEqual([]);
  });

  it('close() detaches the socket, so its late close after a reconnect cannot fail the new dial', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const outcomes: Array<{ dialId: string; stack: string; outcome: string }> = [];
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', onDialOutcome: (outcome) => outcomes.push(outcome) });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    client.close();
    void client.connect().catch(() => undefined);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const firstDialId = dialIdOf(0);
    const secondDialId = dialIdOf(1);
    expect(secondDialId).not.toBe(firstDialId);

    // The first socket's close event arrives only now, after the second dial began.
    FakeWebSocket.instances[0].fail(1006);
    expect(outcomes.some((outcome) => outcome.dialId === firstDialId)).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1].open();
    expect(client.state).toBe('connected');
    expect(outcomes).toEqual([{ dialId: secondDialId, stack: 'node', outcome: 'opened' }]);
  });

  describe('fallback stack', () => {
    class FallbackWebSocket extends FakeWebSocket {}
    const fallbackOption = (isPreferred?: () => boolean) => ({
      webSocketConstructor: FallbackWebSocket as unknown as typeof WebSocket,
      stack: 'chromium',
      isPreferred,
    });
    const stackOf = (index: number) => (FakeWebSocket.instances[index] instanceof FallbackWebSocket ? 'chromium' : 'node');

    it('dials with the primary while it works and never touches the fallback', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      FakeWebSocket.instances[0].open();
      FakeWebSocket.instances[0].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect([stackOf(0), stackOf(1)]).toEqual(['node', 'node']);
    });

    it('gives the fallback a turn after two failed primary dials, then holds it for 30 minutes once it opens', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'fallback', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);

      FakeWebSocket.instances[0].fail(1006);
      vi.advanceTimersByTime(500);
      FakeWebSocket.instances[1].fail(1006);
      vi.advanceTimersByTime(1000);
      expect([stackOf(0), stackOf(1), stackOf(2)]).toEqual(['node', 'node', 'chromium']);

      FakeWebSocket.instances[2].open();
      expect(loggedLines(warnSpy).some((line) => line.includes('[mobile-bridge/relay-client fallback] node failed 2 dials in a row and chromium opened; dialing via chromium for the next 30 min'))).toBe(true);

      // Inside the hold, every redial stays on the fallback.
      FakeWebSocket.instances[2].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect(stackOf(3)).toBe('chromium');

      // Past the hold, the primary gets its chance again.
      FakeWebSocket.instances[3].open();
      vi.advanceTimersByTime(30 * 60 * 1000);
      FakeWebSocket.instances[3].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect(stackOf(4)).toBe('node');
    });

    // "Two failed dials in a row" means in a row: a refused dial during a relay
    // restart followed by a dial that opened must not leave a count behind that
    // the next lone failure tips over into a stack switch.
    it('does not count failed primary dials that a successful open separates', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'separated', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);

      // One refused dial, then the retry opens: the count is back to zero.
      FakeWebSocket.instances[0].fail(1006);
      vi.advanceTimersByTime(500);
      FakeWebSocket.instances[1].open();
      // The relay parks and closes the socket; an open socket's close is not a failed dial.
      FakeWebSocket.instances[1].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);

      // A second lone refusal, two failures overall but not two in a row.
      // (The ladder doubled on that close, so this retry waits 1000 ms.)
      FakeWebSocket.instances[2].fail(1006);
      vi.advanceTimersByTime(1000);

      expect([0, 1, 2, 3].map(stackOf)).toEqual(['node', 'node', 'node', 'node']);
      expect(FakeWebSocket.instances).toHaveLength(4);
    });

    // The count is of PRIMARY dials. A proxy that is configured but down fails
    // dials on the preferred fallback; once the proxy answer flips to DIRECT the
    // primary has not failed at all and gets the same two-dial grace as any
    // other first-time dial, not an immediate hand-back to the fallback.
    it('does not charge failed fallback dials to the primary', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      let proxied = true;
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption(() => proxied) });
      activeClients.push(client);
      void client.connect().catch(() => undefined);

      // The proxied dials die on the fallback, twice.
      FakeWebSocket.instances[0].fail(1006);
      vi.advanceTimersByTime(500);
      FakeWebSocket.instances[1].fail(1006);
      // The proxy answer flips: the next dial goes out on the primary...
      proxied = false;
      vi.advanceTimersByTime(1000);
      FakeWebSocket.instances[2].fail(1006);
      vi.advanceTimersByTime(2000);

      // ...and its single failure is not two in a row, so the retry stays on it.
      expect([0, 1, 2, 3].map(stackOf)).toEqual(['chromium', 'chromium', 'node', 'node']);
    });

    // The hold runs 30 minutes from the open where the primary had just failed.
    // A later fallback open inside it is routine (a park timeout redials on the
    // fallback) and must not push the end of the hold out, or a network that
    // came back would stay on the fallback for as long as the phone keeps a
    // session parked.
    it('does not extend the hold when the fallback opens again inside it', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'noextend', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);

      FakeWebSocket.instances[0].fail(1006);
      vi.advanceTimersByTime(500);
      FakeWebSocket.instances[1].fail(1006);
      vi.advanceTimersByTime(1000);
      // The fallback opens where the primary failed twice: the hold starts here.
      expect(stackOf(2)).toBe('chromium');
      FakeWebSocket.instances[2].open();
      const holdsLogged = () => loggedLines(warnSpy).filter((line) => line.includes('dialing via chromium for the next 30 min')).length;
      expect(holdsLogged()).toBe(1);

      // 20 minutes into the hold the fallback's socket is parked and closed, and
      // the redial opens on the fallback again.
      vi.advanceTimersByTime(20 * 60 * 1000);
      FakeWebSocket.instances[2].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect(stackOf(3)).toBe('chromium');
      FakeWebSocket.instances[3].open();
      // Not a second hold: only an open that followed primary failures starts one.
      expect(holdsLogged()).toBe(1);

      // 10 minutes later is past 30 minutes from the FIRST open but only 10
      // from the second. The original deadline governs, so the primary is back.
      vi.advanceTimersByTime(10 * 60 * 1000);
      FakeWebSocket.instances[3].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect(stackOf(4)).toBe('node');
    });

    it('alternates the two stacks while both keep failing, so a relay that is down is retried on each', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      for (let attempt = 0; attempt < 5; attempt++) {
        FakeWebSocket.instances[attempt].fail(1006);
        vi.advanceTimersByTime(30_000);
      }
      expect(FakeWebSocket.instances.slice(0, 6).map((_, index) => stackOf(index))).toEqual(['node', 'node', 'chromium', 'node', 'chromium', 'node']);
    });

    it('counts a dial-watchdog timeout as a failed primary dial', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      vi.advanceTimersByTime(30_000);
      vi.advanceTimersByTime(500);
      vi.advanceTimersByTime(30_000);
      vi.advanceTimersByTime(1000);
      expect([stackOf(0), stackOf(1), stackOf(2)]).toEqual(['node', 'node', 'chromium']);
    });

    it('counts a primary constructor that throws as a failed dial, so the third dial uses the fallback', () => {
      vi.useFakeTimers();
      FakeWebSocket.instances = [];
      let primaryConstructionAttempts = 0;
      class ThrowingWebSocket {
        constructor(_url: string) {
          primaryConstructionAttempts += 1;
          throw new Error('construction refused');
        }
      }
      vi.stubGlobal('WebSocket', ThrowingWebSocket as unknown as typeof WebSocket);
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'throwing', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      vi.advanceTimersByTime(500);
      vi.advanceTimersByTime(1000);

      // Two dials threw on the primary; the third went to the fallback, which constructs fine.
      expect(primaryConstructionAttempts).toBe(2);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(FakeWebSocket.instances[0]).toBeInstanceOf(FallbackWebSocket);
      const throwingLines = loggedLines(warnSpy).filter((line) => line.startsWith('[mobile-bridge/relay-client throwing] dial failed: construction refused;'));
      expect(throwingLines).toHaveLength(2);
      expect(throwingLines[0]).toMatch(/^\[mobile-bridge\/relay-client throwing\] dial failed: construction refused; redial in 500 ms, dial [0-9a-f]{16} \(via node\)$/);
      // Each attempt names its own dial, so the relay's log can tell them apart.
      const loggedDialIds = throwingLines.map((line) => /, dial ([0-9a-f]{16}) /.exec(line)?.[1]);
      expect(loggedDialIds[0]).toBeDefined();
      expect(loggedDialIds[0]).not.toBe(loggedDialIds[1]);
    });

    it('mints a fresh dial id for every attempt, the fallback stack\'s turns included', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption() });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      FakeWebSocket.instances[0].fail(1006);
      vi.advanceTimersByTime(500);
      FakeWebSocket.instances[1].fail(1006);
      vi.advanceTimersByTime(1000);
      expect([stackOf(0), stackOf(1), stackOf(2)]).toEqual(['node', 'node', 'chromium']);

      const dialIds = [0, 1, 2].map(dialIdOf);
      for (const dialId of dialIds) expect(dialId).toMatch(/^[0-9a-f]{16}$/);
      expect(new Set(dialIds).size).toBe(3);
      expect(client.currentDialId).toBe(dialIds[2]);
    });

    it('dials with the fallback from the first dial while it is preferred (a configured proxy), and logs no hold', () => {
      vi.useFakeTimers();
      stubFakeWebSocket();
      let proxied = true;
      const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', fallbackWebSocket: fallbackOption(() => proxied) });
      activeClients.push(client);
      void client.connect().catch(() => undefined);
      expect(stackOf(0)).toBe('chromium');
      FakeWebSocket.instances[0].open();
      expect(loggedLines(warnSpy).some((line) => line.includes('dialing via chromium for the next'))).toBe(false);

      // The proxy goes away: the next dial is back on the primary.
      proxied = false;
      FakeWebSocket.instances[0].fail(4408, 'park_timeout');
      vi.advanceTimersByTime(500);
      expect(stackOf(1)).toBe('node');
    });
  });

  // The cap is per socket and only resets on open. Throwing at it left the
  // socket open with a sender whose every later frame also hit the cap, and
  // the session above had already sealed the refused frame, so the phone's
  // receive counter could no longer line up. A fresh socket resets both.
  it('redials instead of throwing once the per-socket byte cap is reached', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot', logLabel: 'bytecap', maxBytesPerSession: 100 });
    activeClients.push(client);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();

    client.send(new Uint8Array(60));
    expect(() => client.send(new Uint8Array(60))).not.toThrow();
    expect(loggedLines(warnSpy).some((line) => line.includes('[mobile-bridge/relay-client bytecap] per-socket byte cap'))).toBe(true);
    expect(FakeWebSocket.instances[0].closeCallCount).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The new socket starts with a fresh budget.
    FakeWebSocket.instances[1].open();
    expect(() => client.send(new Uint8Array(60))).not.toThrow();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('reports the open socket\'s bufferedAmount, and 0 with no socket', () => {
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    expect(client.bufferedAmount).toBe(0);
    void client.connect().catch(() => undefined);
    FakeWebSocket.instances[0].open();
    Object.assign(FakeWebSocket.instances[0], { bufferedAmount: 2048 });
    expect(client.bufferedAmount).toBe(2048);
  });

  it('scheduleReconnect() arms the reconnect timer before emitting "reconnecting", so a re-entrant kick clears the timer instead of racing one that was never armed', async () => {
    // Pins the ORDER inside scheduleReconnect(): the reconnect timer must be
    // armed before setState('reconnecting') emits, because a listener that
    // reacts to that emission by calling redialNow() runs synchronously,
    // re-entrantly, from inside this very call. If the emit ran first, the
    // kick would find no timer to clear, and the timer armed moments later
    // by the (still-running) original scheduleReconnect() call would go on
    // to fire its own second dial.
    vi.useFakeTimers();
    stubFakeWebSocket();
    const client = new RelayClient({ relayUrl: 'ws://127.0.0.1:1', slotId: 'test-slot' });
    activeClients.push(client);
    const connectPromise = client.connect();
    connectPromise.catch(() => undefined);
    expect(FakeWebSocket.instances).toHaveLength(1);

    let kicked = false;
    client.onStateChange((state) => {
      if (state !== 'reconnecting' || kicked) return;
      kicked = true;
      // Non-forced: this.socket is already null at this point (onclose
      // cleared it before scheduleReconnect ran), so this reaches the
      // "dial now" branch rather than being skipped as a no-op kick.
      client.redialNow({ reason: 'test kick' });
    });

    // The dial never opens: this fires onerror then onclose, which schedules
    // a reconnect and emits 'reconnecting' - synchronously running the kick
    // above from inside that emission.
    FakeWebSocket.instances[0].fail(1006);

    // Exactly one new socket was dialed by the kick.
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The original INITIAL_BACKOFF_MS (500ms) timer was cleared by the
    // kick: letting it elapse, and a bit beyond, must not dial a third.
    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The re-entrant kick did not orphan the transport: close() still works
    // and the original connect() promise settles instead of hanging forever.
    client.close();
    expect(client.state).toBe('closed');
    await expect(connectPromise).rejects.toThrow();
  });
});
