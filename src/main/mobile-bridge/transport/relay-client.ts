import { randomBytes } from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import type { Transport, TransportState, Unsubscribe } from '@kangentic/protocol';
import { mobileBridgeReporter } from '../mobile-bridge-report';

/**
 * The desktop's outbound relay connection: dials OUT to a blind WebSocket
 * relay (self-hostable or Kangentic's hosted one) and reconnects with
 * capped backoff. The relay forwards only opaque ciphertext frames - it
 * authenticates nothing and reads nothing, since every frame sent through
 * it is already Noise-encrypted (or, during pairing, is itself a Noise
 * handshake message).
 *
 * It dials with Node's global `WebSocket` (undici), read at dial time, or with
 * a constructor a test injects. In the app it also carries a fallback stack,
 * Electron's `net.WebSocket` (relay-websocket.ts), which honours the system
 * proxy, PAC/WPAD and the OS certificate store where undici ignores all three.
 * The fallback dials outright while a proxy is configured, and otherwise after
 * undici has failed twice in a row (chooseWebSocket()). relay-websocket.ts has
 * the measurements behind that order. This file imports nothing from Electron
 * itself. It does import the bridge's reporter, for the two dial failures that
 * are not the network (see RelayDialError).
 * `ws` is a devDependency used only by the in-repo relay test double
 * (tests/unit/mobile-bridge/).
 *
 * Wire contract with the relay (the relay SERVER lives in a separate repo):
 * connect to `${relayUrl}?slot=<hex-encoded-slot-id>&role=desktop`, where the
 * slot id is derived - `derivePairingSlotId(token)` during pairing, and
 * `deriveSessionSlotId(desktopKey, phoneKey)` for an ongoing session - so
 * the relay can rendezvous the two connections presenting the SAME value.
 * The relay never sees the slot id's cryptographic meaning, only its bytes.
 * `role` is a metrics hint the relay attributes its waiting-peer gauge by;
 * it is authenticated by nothing, can never cause a rejection, and nothing
 * in pairing or routing reads it (kangentic-relay's guards/peerRole.ts).
 * `dial` is a fresh random id for each dial attempt, exactly 16 lowercase hex
 * characters, minted from a CSPRNG in dial(). It lets a desktop Sentry event
 * (tag `relay_dial_id`) be matched to the relay's own log of the same dial.
 * It is advisory: unauthenticated, never a reason to reject, and ignored when
 * malformed. It is minted per attempt and never per install or session, so the
 * relay's logs cannot link one user's connections over time. It is not
 * derived from the slot and grants nothing. The desktop defines this
 * parameter; the relay reads it only from its own release that logs it.
 *
 * Both slots are ROUTING LABELS, never key material. That is a deliberate
 * property to preserve: the slot rides in a URL query string, which is the
 * most-logged part of a request, so anything secret placed here is published
 * to every hop that can read a request URI. The pairing slot used to be the
 * pairing token verbatim, which meant dialing published the Noise PSK.
 *
 * Accountless: no Kangentic account/entitlement coupling here. Any such
 * gate lives only on the hosted relay's own connection-acceptance policy,
 * per the open-core design - this client behaves identically against a
 * self-hosted or hosted relay.
 *
 * Liveness is NOT this class's job. A socket can read OPEN and carry nothing
 * indefinitely: a router restart leaves the desktop holding an ESTABLISHED
 * socket the relay reaped minutes ago, and the OS never reports it (measured
 * on 2026-09-18: four sockets sat that way for 31 minutes). BridgeSession
 * makes the verdict and `redialNow({ force })` is how it acts on it: its
 * presence budget on a socket the phone answered on, and the relay's own
 * pings (`relayPingAgeMs`, read here, judged there) on a parked one. What
 * this class does own is the one state nothing above it can see: a dial that
 * never opens, never errors, and never closes, which the dial watchdog bounds.
 */

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
const BACKOFF_MULTIPLIER = 2;

/**
 * How long a dial may sit without reaching `onopen`, `onerror`, or `onclose`
 * before it is abandoned and the backoff ladder takes over. undici's own
 * connector bounds TCP and TLS at 10 s; this covers a black-holed upgrade
 * reply, the only way a transport can sit in 'connecting' for minutes. Every
 * presence path in BridgeSession skips a non-connected transport, so nothing
 * above this class could ever rescue such a dial.
 */
const DIAL_TIMEOUT_MS = 30_000;

/**
 * kangentic-relay's CLOSE_CODE.PARK_TIMEOUT: a connection that stayed unpaired
 * past the relay's park timeout (`PARK_TIMEOUT_MS` in kangentic-relay). For a
 * roster device whose phone is away this fires once per park timeout forever,
 * so it is the one close that logs at `log` level; every other code is a
 * diagnostic edge and logs at `warn`, which log-mirror.ts persists on every
 * build.
 */
const RELAY_CLOSE_CODE_PARK_TIMEOUT = 4408;

/**
 * A WHATWG WebSocket constructor: Node's global `WebSocket`, Electron's
 * `net.WebSocket`, or a test double. The client uses only the standard surface
 * (`binaryType`, the four `on*` handlers, `send`, `close`).
 */
export type RelayWebSocketConstructor = new (url: string) => WebSocket;

/**
 * A second network stack the client can dial with: Electron's `net.WebSocket`
 * in the app (relay-websocket.ts). Used outright while `isPreferred()` says so
 * (a configured system proxy), and otherwise only after the primary stack has
 * failed PRIMARY_FAILURES_BEFORE_FALLBACK dials in a row.
 */
export interface RelayWebSocketFallback {
  webSocketConstructor: RelayWebSocketConstructor;
  stack: string;
  /** Read at each dial; true while the system needs this stack (a proxy is configured for the relay URL). */
  isPreferred?: () => boolean;
}

/**
 * Consecutive failed primary dials before the fallback stack gets a turn. Two,
 * so a single refused dial during a relay restart never switches stacks, while
 * a network that can only be crossed by the fallback (a TLS-inspecting
 * firewall whose root is in the OS store but not in Node's bundled CAs) costs
 * two short failures before the dial that works.
 */
const PRIMARY_FAILURES_BEFORE_FALLBACK = 2;

/**
 * How long the client keeps dialing with the fallback once it opened where
 * the primary had just failed. Bounded rather than permanent, because a network
 * that was down for both stacks and came back during the fallback's turn looks
 * the same, and that case should return to the primary.
 */
const FALLBACK_HOLD_MS = 30 * 60 * 1000;

/**
 * When the relay last pinged each undici socket. The relay pings every socket
 * every 30 s (kangentic-relay's PING_INTERVAL_MS) and terminates one that
 * missed the previous pong, and undici publishes each received ping on its
 * documented 'undici:websocket:ping' diagnostics channel with the receiving
 * `WebSocket` (measured on Electron 44.5.1's Node 24.21 and undici 7.29.1: a
 * 30 s cadence through the hosted relay's Cloudflare edge). Two readers: the
 * forced-redial and close lines name the ping age, which tells a dead path
 * (pings stopped too) from a silent phone on a live one; and BridgeSession
 * reads `relayPingAgeMs` to judge a parked socket, where silence from the
 * relay is the only liveness evidence there is (see its ping watchdog).
 * Chromium answers pings inside its network service, so a `net.WebSocket`
 * socket never appears here, and its sessions keep the rekey-tick path.
 */
const lastRelayPingAtBySocket = new WeakMap<object, number>();
let relayPingTrackingStarted = false;

function startRelayPingTracking(): void {
  if (relayPingTrackingStarted) return;
  relayPingTrackingStarted = true;
  diagnosticsChannel.subscribe('undici:websocket:ping', (message) => {
    if (typeof message !== 'object' || message === null || !('websocket' in message)) return;
    const websocket = message.websocket;
    if (typeof websocket === 'object' && websocket !== null) lastRelayPingAtBySocket.set(websocket, Date.now());
  });
}

/** The stack name for Node's global `WebSocket`, the only one whose pings are visible. */
const NODE_STACK = 'node';

export interface RelayClientOptions {
  relayUrl: string;
  slotId: string;
  /** Per-session byte cap (defense-in-depth against a runaway loop on either end). */
  maxBytesPerSession?: number;
  /**
   * Short tag for this client's log lines: a truncated device id for a roster
   * session, 'pairing' for the ceremony. Never the slot id, which is the most
   * logged part of a URL already and must not gain a second home.
   */
  logLabel?: string;
  /**
   * The primary WebSocket to dial with, injected by tests. Omitted, the client
   * reads Node's global `WebSocket` at each dial, and the app passes
   * Electron's `net.WebSocket` as `fallbackWebSocket` instead (see
   * chooseWebSocket()).
   */
  webSocketConstructor?: RelayWebSocketConstructor;
  /**
   * Which network stack `webSocketConstructor` runs on ('chromium' for
   * Electron's `net.WebSocket`), named on every dial-outcome line so a log
   * read across a stack change stays comparable. Without an injected
   * constructor the dial uses Node's global and the line says 'node'.
   */
  webSocketStack?: string;
  /** A second stack for networks the primary cannot cross; see RelayWebSocketFallback. */
  fallbackWebSocket?: RelayWebSocketFallback;
  /**
   * Told how a dial attempt ended: it opened, failed before opening (a close
   * or a constructor throw), or timed out. A dial this client ended itself
   * (close(), a forced redial) is not an outcome and is not reported. The app
   * records it as a Sentry breadcrumb (transport-factory.ts), which this file
   * cannot import. Not called at dial start, so a parked slot's once-a-minute
   * recycle costs one entry in the breadcrumb ring rather than two.
   */
  onDialOutcome?: (outcome: RelayDialOutcome) => void;
}

/** How one dial attempt ended, keyed by its dial id. Fixed values only. */
export interface RelayDialOutcome {
  dialId: string;
  stack: string;
  outcome: 'opened' | 'failed' | 'timed_out';
}

/**
 * A Transport that names its current dial attempt, so a Sentry report raised
 * for its session can carry `relay_dial_id`. Local to the desktop for the same
 * reason as RedialableTransport. Several clients are live at once (one per
 * paired device, plus a pairing ceremony), so the id rides on each report
 * rather than on Sentry's global scope, where the last dial would overwrite it.
 */
export interface DialIdentifiedTransport extends Transport {
  /** The most recent attempt's id: the open socket's while connected, the one that just ended while in backoff. Null before the first dial. */
  readonly currentDialId: string | null;
}

export function isDialIdentifiedTransport(transport: Transport): transport is DialIdentifiedTransport {
  return 'currentDialId' in transport;
}

/**
 * A Transport that can say how long ago the relay last pinged its open socket.
 * Local to the desktop for the same reason as RedialableTransport. Every test
 * double stays a plain Transport, which the guard below rejects, so a session
 * on one keeps the rekey-tick path.
 */
export interface RelayPingObservableTransport extends Transport {
  /**
   * Milliseconds since the relay last pinged the open socket, or null when
   * nothing can be said: not connected, a stack whose pings JavaScript never
   * sees, or no ping has arrived on this socket yet. Null is never evidence
   * that the socket is dead.
   */
  readonly relayPingAgeMs: number | null;
}

export function isRelayPingObservableTransport(transport: Transport): transport is RelayPingObservableTransport {
  return 'relayPingAgeMs' in transport;
}

/**
 * A dial id: 8 random bytes as lowercase hex, `/^[0-9a-f]{16}$/`. The format is
 * pinned with the relay and the phone; sentry-breadcrumbs.ts checks it.
 */
function mintDialId(): string {
  return randomBytes(8).toString('hex');
}

/** Clears every handler a dial installed, so the socket can no longer act on this client. */
function detachSocketHandlers(socket: WebSocket): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
}

export interface RedialOptions {
  /**
   * Abandon a socket that exists, open or mid-dial, and dial afresh. For a
   * caller that has PROVEN the socket dead or spent: BridgeSession's spent
   * presence budget, which wrote two initiations into it and got nothing back,
   * a system resume with no phone attached, and this client's own per-socket
   * byte cap. A
   * socket can read open and carry nothing indefinitely (a network stall the
   * OS never reports), and only the application layer can tell.
   */
  force?: boolean;
  /** Why the caller is redialing, for the log line. */
  reason?: string;
}

/**
 * A Transport that can be told to abandon its reconnect backoff and dial at
 * once. Deliberately an extension local to the desktop rather than a member
 * of the protocol package's Transport, mirroring the phone's own
 * RedialableTransport (kangentic-mobile's relayTransport.ts): every existing
 * test double stays a plain Transport that the guard below rejects, and no
 * cross-repo protocol release rides on a desktop-only fix.
 */
export interface RedialableTransport extends Transport {
  redialNow(options?: RedialOptions): void;
}

export function isRedialableTransport(transport: Transport): transport is RedialableTransport {
  return typeof (transport as Partial<RedialableTransport>).redialNow === 'function';
}

/**
 * Why a dial ended before its socket opened. Every field is something the
 * client already holds and none of it is text from the wire. `stack` is the
 * dialing stack's label (`node`, `chromium` from relay-websocket.ts, or
 * `injected`), never the relay URL or the slot id. A close's `reason` is left
 * out because the relay can put any text there.
 * - `closed`: the socket closed before `open`. `errorFirst` says whether
 *   `onerror` fired first (undici always does; Chromium may not).
 * - `aborted`: close() while the dial was in flight, which is how a
 *   superseding startPairing() ends the older ceremony's dial.
 * - `timeout`: the dial watchdog gave up on a dial that reached no handler.
 * - `abandoned`: a forced redial dropped a dial still in flight.
 *
 * Nothing in production reads it. The reporter skips the error by name, and the
 * Pair dialog shows the fixed message. It keeps on the error which of the four
 * paths ended the dial, for a debugger and for the tests that pin each path,
 * because the fixed message no longer says.
 */
export type RelayDialCause =
  | { kind: 'closed'; errorFirst: boolean; closeCode: number; stack: string }
  | { kind: 'aborted'; stack: string | null }
  | { kind: 'timeout'; stack: string }
  | { kind: 'abandoned'; stack: string | null };

/**
 * A relay dial that never opened. An expected failure (`EXPECTED_FAILURE_NAMES`
 * in analytics/handled-report.ts), not a code defect: undici sends a network
 * failure and a non-101 answer from the relay through the same
 * `failWebsocketConnection(ws, 'Received network error or non-101 status code.')`
 * (undici's lib/web/websocket/connection.js), and no HTTP status reaches
 * JavaScript, so the client cannot tell the relay refusing it from the user's
 * own network. The relay service's health is watched on the relay side. Sentry
 * DESKTOP-4G was Pair a device reporting this as a defect.
 *
 * Two dial rejections stay plain errors and are reported, because neither is
 * the network: a relay URL that does not parse, and a WebSocket constructor
 * that throws. Both mean a bug in what reached the client. dial() reports each
 * where it is thrown (`relay_url`, `relay_socket_build`), since a redial and
 * the reconnect timer swallow the rejection.
 *
 * The message is the same for every cause, so the Pair dialog shows one sentence.
 * `dialCause` is deliberately not `cause`, which the expected-failure check
 * reads as a wrapped error.
 */
export class RelayDialError extends Error {
  readonly dialCause: RelayDialCause;

  constructor(dialCause: RelayDialCause) {
    super('Relay connection closed before it opened');
    this.name = 'RelayDialError';
    this.dialCause = dialCause;
  }
}

export class RelayClient implements RedialableTransport, DialIdentifiedTransport, RelayPingObservableTransport {
  private readonly relayUrl: string;
  private readonly slotId: string;
  private readonly maxBytesPerSession: number;
  private readonly logPrefix: string;
  private readonly webSocketConstructor: RelayWebSocketConstructor | undefined;
  private readonly webSocketStack: string;
  private readonly fallbackWebSocket: RelayWebSocketFallback | undefined;
  private readonly onDialOutcome: ((outcome: RelayDialOutcome) => void) | undefined;
  private readonly emitter = new EventEmitter();
  /** The most recent dial attempt's id (see DialIdentifiedTransport). */
  private lastDialId: string | null = null;
  /** Primary-stack dials that failed in a row since the last open on any stack. */
  private consecutivePrimaryFailures = 0;
  /** Until when dials keep using the fallback after it opened where the primary had failed. */
  private fallbackHeldUntilMs = 0;
  /** The stack the most recent dial used, so a failing pair alternates rather than repeating the fallback. */
  private lastDialStack: string | null = null;

  private socket: WebSocket | null = null;
  private currentState: TransportState = 'idle';
  private reconnectBackoffMs = INITIAL_BACKOFF_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private dialWatchdog: ReturnType<typeof setTimeout> | null = null;
  private bytesSentThisSession = 0;
  private explicitlyClosed = false;
  /** Reject of the in-flight dial() promise, if a connect() is still pending. */
  private pendingDialReject: ((error: Error) => void) | null = null;
  /** When the current socket opened, for the "connected for N s" part of a close line. */
  private connectedAtMs = 0;
  /**
   * The last `onerror` on the current socket, joined with the close into one
   * line at close time rather than logged as two. undici's error carries the
   * dial error (ECONNREFUSED, a TLS failure) and its close only ever carries
   * 1006; Chromium's `net.WebSocket` is the other way round, a bare `Event`
   * followed by a close whose `reason` names the failure
   * (`net::ERR_CONNECTION_REFUSED`). `message` is null when the event carried
   * no text.
   */
  private pendingError: { type: string; message: string | null } | null = null;

  constructor(options: RelayClientOptions) {
    this.relayUrl = options.relayUrl;
    this.slotId = options.slotId;
    this.maxBytesPerSession = options.maxBytesPerSession ?? 256 * 1024 * 1024;
    this.logPrefix = `[mobile-bridge/relay-client ${options.logLabel ?? 'relay'}]`;
    this.webSocketConstructor = options.webSocketConstructor;
    this.webSocketStack = options.webSocketConstructor ? (options.webSocketStack ?? 'injected') : NODE_STACK;
    this.fallbackWebSocket = options.fallbackWebSocket;
    this.onDialOutcome = options.onDialOutcome;
  }

  get state(): TransportState {
    return this.currentState;
  }

  get currentDialId(): string | null {
    return this.lastDialId;
  }

  get relayPingAgeMs(): number | null {
    if (!this.socket || this.currentState !== 'connected' || this.lastDialStack !== NODE_STACK) return null;
    const lastPingAtMs = lastRelayPingAtBySocket.get(this.socket);
    if (lastPingAtMs === undefined) return null;
    return Date.now() - lastPingAtMs;
  }

  /** The open socket's queued-but-unsent bytes (WHATWG `bufferedAmount`), or 0 with no socket. */
  get bufferedAmount(): number {
    return this.socket?.bufferedAmount ?? 0;
  }

  async connect(): Promise<void> {
    this.explicitlyClosed = false;
    return this.dial();
  }

  /**
   * Abandon the reconnect backoff and dial now. Without `force` this only
   * rescues a transport sitting in backoff: `this.socket` is assigned right
   * after construction and nulled only by `onclose`, `close()`, and
   * `abandonSocket()`, so non-null means exactly "a dial is in flight or the
   * socket is open", and a second dial on top of it is the two-live-sockets
   * hazard (the loser's onclose nulls the winner). Every production caller
   * today passes `force` (BridgeSession has proven its socket dead before it
   * gets here, and send() has spent the socket's byte budget); the non-forced
   * branch is the kick a caller with only a hint
   * would use, and the unit test pins it. With `force` the existing socket is
   * abandoned first, handlers detached, so its late close can neither null
   * the socket this dial installs nor arm a reconnect on top of it. Either
   * way the backoff ladder restarts at the floor.
   */
  redialNow(options: RedialOptions = {}): void {
    if (this.explicitlyClosed || this.currentState === 'idle' || this.currentState === 'closed') return;
    const reason = options.reason ?? 'unspecified';
    this.reconnectBackoffMs = INITIAL_BACKOFF_MS;
    if (this.socket !== null) {
      if (!options.force) {
        console.log(`${this.logPrefix} redial kick (${reason}) skipped: a dial is in flight or the socket is open`);
        return;
      }
      const relayPing = this.currentState === 'connected' && this.lastDialStack ? this.describeRelayPing(this.socket, this.lastDialStack) : '';
      console.warn(`${this.logPrefix} forced redial (${reason}) from ${this.currentState}${relayPing}`);
      this.abandonSocket(new RelayDialError({ kind: 'abandoned', stack: this.lastDialStack }));
    } else {
      console.log(`${this.logPrefix} redial kick (${reason}) from ${this.currentState}: dialing now`);
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.dial().catch(() => {
      // report-ok: dial() already scheduled the next attempt. A RelayDialError is
      // the network or the relay, and the dial's own defects (a socket that could
      // not be built) are reported in dial(), where they are thrown.
    });
  }

  private dial(): Promise<void> {
    this.setState(this.currentState === 'idle' ? 'connecting' : 'reconnecting');

    let url: URL;
    try {
      url = new URL(this.relayUrl);
    } catch (error) {
      // A malformed relayUrl is a configuration bug, not a transient network
      // hiccup - src/shared/mobile-bridge/relay.ts's resolveRelayUrl() guarantees a valid
      // URL reaches every real caller, so this should be unreachable in
      // practice. Fail the connect() immediately rather than entering the
      // 500ms->30s backoff loop against a URL that can never parse.
      this.setState('closed');
      const failure = error instanceof Error ? error : new Error(`Invalid relay URL: ${String(error)}`);
      // Reported here, where it is known not to be the network. This device
      // never connects, and nothing downstream can tell why. The address is
      // never sent, only the error's name. An awaiter that reports (Pair a
      // device through the IPC wrap, a roster dial) skips it as already sent.
      mobileBridgeReporter.report(failure, { tags: { stage: 'relay_url' } });
      return Promise.reject(failure);
    }
    // Fresh for every attempt, the fallback stack's turns included, so the
    // relay's log can never link two of this user's dials (see the header).
    const dialId = mintDialId();
    this.lastDialId = dialId;
    url.searchParams.set('slot', this.slotId);
    url.searchParams.set('role', 'desktop');
    url.searchParams.set('dial', dialId);

    return new Promise<void>((resolve, reject) => {
      // Wrap resolve/reject so the pendingDialReject pointer is cleared once
      // this dial settles by any path. close() consults that pointer to
      // settle a dial still in flight (see close()). Identity-checked: a
      // listener that reacts to this dial's own 'reconnecting' notification
      // by calling redialNow() installs the NEXT dial's rejecter before this
      // closure runs, and an unconditional null here would orphan it.
      const settle = () => {
        if (this.pendingDialReject === rejectOnce) this.pendingDialReject = null;
      };
      const resolveOnce = () => {
        settle();
        resolve();
      };
      const rejectOnce = (error: Error) => {
        settle();
        reject(error);
      };
      this.pendingDialReject = rejectOnce;

      const dialChoice = this.chooseWebSocket();
      this.lastDialStack = dialChoice.stack;
      if (dialChoice.stack === NODE_STACK) startRelayPingTracking();
      let socket: WebSocket;
      try {
        socket = new dialChoice.webSocketConstructor(url.href);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        // A socket that could not be built is not the network. Every dial on
        // this stack fails the same way, so the device never connects while the
        // backoff keeps redialing. Reported here because the redial and the
        // reconnect timer swallow the rejection. The reporter's latch keeps the
        // repeats quiet, and an awaiter that reports skips it as already sent.
        mobileBridgeReporter.report(failure, { tags: { stage: 'relay_socket_build' } });
        this.noteDialFailed(dialChoice.stack);
        const delayMs = this.scheduleReconnect();
        // A constructor error is the one message that can quote the dial URL,
        // slot and all (undici's never does; a browser-shaped one may), and
        // the slot must not gain a second home in the log.
        const detail = (error instanceof Error ? error.message : String(error)).split(this.slotId).join('<slot>');
        console.warn(`${this.logPrefix} dial failed: ${detail}; redial in ${delayMs} ms, dial ${dialId} (via ${dialChoice.stack})`);
        this.reportDialOutcome({ dialId, stack: dialChoice.stack, outcome: 'failed' });
        rejectOnce(failure);
        return;
      }
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      this.pendingError = null;
      const dialStartedAtMs = Date.now();
      this.armDialWatchdog(socket, dialChoice.stack, dialId);

      socket.onopen = () => {
        this.clearDialWatchdog();
        this.reconnectBackoffMs = INITIAL_BACKOFF_MS;
        this.bytesSentThisSession = 0;
        this.connectedAtMs = Date.now();
        console.log(`${this.logPrefix} connected after ${this.connectedAtMs - dialStartedAtMs} ms, dial ${dialId} (via ${dialChoice.stack})`);
        this.reportDialOutcome({ dialId, stack: dialChoice.stack, outcome: 'opened' });
        this.noteDialOpened(dialChoice.stack);
        this.setState('connected');
        resolveOnce();
      };

      socket.onmessage = (event: MessageEvent) => {
        const frame = toUint8Array(event.data);
        if (frame) this.emitter.emit('frame', frame);
      };

      socket.onerror = (event: Event) => {
        // The corresponding onclose fires right after in every browser-compatible
        // WebSocket implementation; reconnect logic lives there, not here. Only
        // the error's text is kept, for the close line.
        this.pendingError = { type: event.type, message: describeErrorEvent(event) };
      };

      socket.onclose = (event: CloseEvent) => {
        this.clearDialWatchdog();
        this.socket = null;
        if (this.explicitlyClosed) {
          this.setState('closed');
          // close() already settled any pending dial synchronously; this is a
          // no-op if so. Guard against a socket closed via close() while still
          // connecting so the awaiter is never left hanging.
          rejectOnce(new RelayDialError({ kind: 'aborted', stack: dialChoice.stack }));
          return;
        }
        // Whether onerror fired before this close. Only the next dial resets it.
        const errorFirst = this.pendingError !== null;
        const wasConnected = this.currentState === 'connected';
        if (!wasConnected) this.noteDialFailed(dialChoice.stack);
        const delayMs = this.scheduleReconnect();
        this.logClose(event, wasConnected, delayMs, dialChoice.stack, dialId, this.describeRelayPing(socket, dialChoice.stack));
        // Only reject the in-flight connect() promise if we never reached 'open'.
        if (!wasConnected) {
          this.reportDialOutcome({ dialId, stack: dialChoice.stack, outcome: 'failed' });
          rejectOnce(new RelayDialError({ kind: 'closed', errorFirst, closeCode: event.code, stack: dialChoice.stack }));
        }
      };
    });
  }

  /**
   * One line per close, split by what the code says. The relay's park timeout
   * (4408) is the routine once-a-minute churn of a slot whose phone is away
   * and stays at `log`; everything else is the signal: 1006 is a keepalive
   * `terminate()` or a dead TCP peer, 4000 the phone's half leaving, 4409 a
   * third peer on the slot, 1001 the relay draining. A dial that never opened
   * folds the `onerror` text in, since its close code is always 1006.
   */
  private logClose(event: CloseEvent, wasConnected: boolean, delayMs: number, dialStack: string, dialId: string, relayPing: string): void {
    if (!wasConnected) {
      // The error's own text first (undici), then the close reason (Chromium
      // puts the net:: error there), then whatever is left. The slot is
      // redacted in case a stack ever quotes the dial URL.
      const detail =
        this.pendingError?.message ??
        (event.reason || null) ??
        (this.pendingError ? `${this.pendingError.type} event with no message` : `close code ${event.code}`);
      console.warn(`${this.logPrefix} dial failed: ${detail.split(this.slotId).join('<slot>')}; redial in ${delayMs} ms, dial ${dialId} (via ${dialStack})`);
      return;
    }
    const connectedForSeconds = Math.round((Date.now() - this.connectedAtMs) / 1000);
    if (event.code === RELAY_CLOSE_CODE_PARK_TIMEOUT) {
      console.log(`${this.logPrefix} parked slot timed out (code ${event.code}) after ${connectedForSeconds} s; redial in ${delayMs} ms`);
      return;
    }
    console.warn(
      `${this.logPrefix} closed: code=${event.code} reason="${event.reason}" clean=${event.wasClean} after ${connectedForSeconds} s connected${relayPing}; redial in ${delayMs} ms, dial ${dialId}`,
    );
  }

  /**
   * Hands one attempt's outcome to the observer. The observer records telemetry
   * and must never be able to break a dial, so its throw is swallowed.
   */
  private reportDialOutcome(outcome: RelayDialOutcome): void {
    if (!this.onDialOutcome) return;
    try {
      this.onDialOutcome(outcome);
    } catch {
      // report-ok: the observer only records a breadcrumb; losing one costs a trail entry, while a throw here would strand the dial's own handler.
    }
  }

  /**
   * `, last relay ping N s ago` for an undici socket the relay has pinged,
   * `, no relay ping seen` for one it has not, and empty for any other stack,
   * whose pings JavaScript never sees (see lastRelayPingAtBySocket).
   */
  private describeRelayPing(socket: WebSocket, dialStack: string): string {
    if (dialStack !== NODE_STACK) return '';
    const lastPingAtMs = lastRelayPingAtBySocket.get(socket);
    if (lastPingAtMs === undefined) return ', no relay ping seen';
    return `, last relay ping ${Math.round((Date.now() - lastPingAtMs) / 1000)} s ago`;
  }

  /**
   * Arms the next dial and returns the delay it armed. The timer is armed
   * BEFORE the 'reconnecting' notification: a listener that reacts by calling
   * redialNow() or close() then clears an armed timer instead of racing one
   * that has not been created yet, which is what keeps a re-entrant kick from
   * ending up with two live sockets.
   */
  private scheduleReconnect(): number {
    if (this.explicitlyClosed) return 0;
    const delayMs = this.reconnectBackoffMs;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.dial().catch(() => {
        // report-ok: dial() already scheduled the next attempt. A RelayDialError
        // is the network or the relay, and the dial's own defects (a socket that
        // could not be built) are reported in dial(), where they are thrown.
      });
    }, delayMs);
    this.reconnectTimer.unref?.();
    this.reconnectBackoffMs = Math.min(this.reconnectBackoffMs * BACKOFF_MULTIPLIER, MAX_BACKOFF_MS);
    this.setState('reconnecting');
    return delayMs;
  }

  /**
   * Bounds a dial that reaches none of its handlers. Identity-checked against
   * the socket it was armed for, so a watchdog left over from a dial that was
   * abandoned or superseded can never tear down a healthy successor.
   */
  private armDialWatchdog(socket: WebSocket, dialStack: string, dialId: string): void {
    this.clearDialWatchdog();
    this.dialWatchdog = setTimeout(() => {
      this.dialWatchdog = null;
      if (this.socket !== socket) return;
      this.abandonSocket(new RelayDialError({ kind: 'timeout', stack: dialStack }));
      this.noteDialFailed(dialStack);
      const delayMs = this.scheduleReconnect();
      console.warn(`${this.logPrefix} dial timed out after ${DIAL_TIMEOUT_MS / 1000} s; redial in ${delayMs} ms, dial ${dialId} (via ${dialStack})`);
      this.reportDialOutcome({ dialId, stack: dialStack, outcome: 'timed_out' });
    }, DIAL_TIMEOUT_MS);
    this.dialWatchdog.unref?.();
  }

  /**
   * The stack for the next dial. The primary unless the fallback is preferred
   * outright (a configured proxy), is being held after it opened where the
   * primary failed, or has its turn because the primary failed
   * PRIMARY_FAILURES_BEFORE_FALLBACK dials in a row. Past that point the two
   * alternate, so a relay that is down for both is retried on each.
   */
  private chooseWebSocket(): { webSocketConstructor: RelayWebSocketConstructor; stack: string } {
    const primary = { webSocketConstructor: this.webSocketConstructor ?? globalThis.WebSocket, stack: this.webSocketStack };
    const fallback = this.fallbackWebSocket;
    if (!fallback) return primary;
    if (fallback.isPreferred?.()) return fallback;
    if (Date.now() < this.fallbackHeldUntilMs) return fallback;
    if (this.consecutivePrimaryFailures >= PRIMARY_FAILURES_BEFORE_FALLBACK && this.lastDialStack !== fallback.stack) return fallback;
    return primary;
  }

  private noteDialFailed(dialStack: string): void {
    if (dialStack === this.webSocketStack) this.consecutivePrimaryFailures += 1;
  }

  private noteDialOpened(dialStack: string): void {
    const fallback = this.fallbackWebSocket;
    if (
      fallback &&
      dialStack === fallback.stack &&
      this.consecutivePrimaryFailures >= PRIMARY_FAILURES_BEFORE_FALLBACK &&
      !fallback.isPreferred?.()
    ) {
      this.fallbackHeldUntilMs = Date.now() + FALLBACK_HOLD_MS;
      console.warn(
        `${this.logPrefix} ${this.webSocketStack} failed ${this.consecutivePrimaryFailures} dials in a row and ${dialStack} opened; dialing via ${dialStack} for the next ${FALLBACK_HOLD_MS / 60_000} min`,
      );
    }
    this.consecutivePrimaryFailures = 0;
  }

  private clearDialWatchdog(): void {
    if (!this.dialWatchdog) return;
    clearTimeout(this.dialWatchdog);
    this.dialWatchdog = null;
  }

  /**
   * Drops the current socket without letting it schedule anything: the
   * handlers come off FIRST, so the abandoned socket's own late onclose can
   * neither null the socket a forced dial is about to install nor arm a
   * reconnect on top of it. Its dial promise, if still pending, is rejected
   * the way close() rejects one. The close itself is best-effort and never
   * awaited: on a dead TCP peer the close frame sits in the kernel's send
   * buffer until the retransmit timeout, and with the handlers gone the
   * lingering socket is inert.
   */
  private abandonSocket(rejection: Error): void {
    const abandoned = this.socket;
    if (!abandoned) return;
    this.clearDialWatchdog();
    detachSocketHandlers(abandoned);
    try {
      abandoned.close();
    } catch {
      // report-ok: the socket may already be tearing down. A close that throws changes
      // nothing, since its handlers came off above and the reference goes below.
    }
    this.socket = null;
    if (this.pendingDialReject) {
      const rejectPending = this.pendingDialReject;
      this.pendingDialReject = null;
      rejectPending(rejection);
    }
  }

  send(frame: Uint8Array): void {
    if (!this.socket || this.currentState !== 'connected') {
      throw new Error('RelayClient.send() called while not connected');
    }
    if (this.bytesSentThisSession + frame.byteLength > this.maxBytesPerSession) {
      // A fresh socket, not a throw. Throwing left this socket open with every
      // later frame over the cap too, and the session above had already sealed
      // the refused frame, so the phone's receive counter could not line up
      // again. The redial resets the budget, and the 'reconnecting' edge makes
      // the session drop its keys and re-handshake on the new socket.
      console.warn(`${this.logPrefix} per-socket byte cap (${this.maxBytesPerSession} bytes) reached; redialing`);
      this.redialNow({ force: true, reason: 'per-socket byte cap reached' });
      return;
    }
    this.bytesSentThisSession += frame.byteLength;
    // Send the underlying bytes as a plain ArrayBuffer rather than the
    // Uint8Array view directly: lib.dom's WebSocket.send() expects an
    // ArrayBufferView<ArrayBuffer>, but a Uint8Array's generic buffer type
    // is ArrayBufferLike (which also covers SharedArrayBuffer), so passing
    // the view itself does not typecheck.
    this.socket.send(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer);
  }

  close(): void {
    this.explicitlyClosed = true;
    this.clearDialWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      // Detached first, as abandonSocket() does: a late close event from this
      // socket must never run as a live close after a later connect(), where
      // it would null that dial's socket and report a dial this client ended.
      detachSocketHandlers(this.socket);
      try {
        this.socket.close();
      } catch {
        // report-ok: a socket already tearing down. Its handlers came off above and
        // the reference goes below, so a close that throws leaves nothing behind.
      }
      this.socket = null;
    }
    this.setState('closed');
    // If close() raced an in-flight connect() before it opened, settle that
    // pending dial() promise now so its awaiter (e.g. startPairing) does not
    // hang forever. A socket closed while still CONNECTING may never deliver
    // an onclose that settles the promise, so we settle it here directly.
    if (this.pendingDialReject) {
      const rejectPending = this.pendingDialReject;
      this.pendingDialReject = null;
      rejectPending(new RelayDialError({ kind: 'aborted', stack: this.lastDialStack }));
    }
  }

  onFrame(listener: (frame: Uint8Array) => void): Unsubscribe {
    this.emitter.on('frame', listener);
    return () => this.emitter.off('frame', listener);
  }

  onStateChange(listener: (state: TransportState) => void): Unsubscribe {
    this.emitter.on('state', listener);
    return () => this.emitter.off('state', listener);
  }

  private setState(state: TransportState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.emitter.emit('state', state);
  }
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * undici delivers an ErrorEvent carrying `message` and `error`; Chromium's
 * `net.WebSocket` delivers a bare `Event` with neither (measured on Electron
 * 44.5.1), and null says so. lib.dom types the handler's argument as a bare
 * Event, so both fields are read through `in` narrowing rather than a cast.
 */
function describeErrorEvent(event: Event): string | null {
  if ('message' in event && typeof event.message === 'string' && event.message.length > 0) return event.message;
  if ('error' in event && event.error instanceof Error && event.error.message.length > 0) return event.error.message;
  return null;
}
