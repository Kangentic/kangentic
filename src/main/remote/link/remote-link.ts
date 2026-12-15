/**
 * The link-side half of #913: one connection manager per host, speaking the pty host's own
 * `PtyHostTransport` so `PtyHostClient` can sit on it unchanged. It dials through an injected
 * `connect()` (an `ssh` child's pipes in production, an in-memory pair in tests), keeps the
 * session going across drops, and rebuilds what a drop lost.
 *
 * - A drop is a link state, never an exit. Every agent keeps running on the host. The link
 *   redials with backoff, and the resume layer (`resume-endpoint.ts`) replays what was in flight.
 * - After every attach the link reads the helper's `snapshot` and reconciles: a session the
 *   helper says exited while the link was away gets its exit event, a session the helper no
 *   longer holds is reported lost, and a session the helper holds under no id of this link's is
 *   rebound. Events replace what a gap in the stream lost, so nothing depends on every frame
 *   surviving.
 * - A drop can lose answers: more of the stream went unacknowledged than the host kept. The snapshot that
 *   follows shows which, and each request that lost one is asked again or fails at once (`repairRequests`),
 *   rather than wait out its 30 s on a link that is back up.
 * - Terminal output arrives as port messages for one stand-in renderer. The link hands each to
 *   every real renderer port whose visible set holds the session, and routes a scrollback answer
 *   to the renderer that asked.
 *
 * Imports nothing of electron. It runs in the pty host process, built and routed by `LinkHub` behind `HostRouter`.
 */

import type { Duplex } from 'node:stream';
import {
  fromPtyHostError,
  type PtyHostCommand,
  type PtyHostError,
  type PtyHostEvent,
  type PtyHostMethod,
  type PtyHostRequestMap,
  type RendererPort,
} from '../../pty/host/protocol';
import type { PtyHostRequestOptions, PtyHostTransport } from '../../pty/host/pty-host-client';
import { HostHandledErrors } from '../../pty/host/host-handled-error';
import type { FromPtyHostPortMessage, ToPtyHostPortMessage } from '../../../shared/pty/pty-port-protocol';
import { FRAME_OVERFLOW_MESSAGE, MAX_FRAME_JSON_BYTES, MAX_FRAME_RAW_BYTES } from '../protocol/frame-codec';
import { ResumeEndpoint, type GapInfo, type PeerHello, type ResumeEndpointOptions } from '../protocol/resume-endpoint';
import { HostReplyTooLargeError } from '../protocol/host-reply-too-large-error';
import { JOINS_PARTS_IDENTITY_KEY, MessagePartJoiner } from '../protocol/message-parts';
import { HOST_REQUEST_UNANSWERED_ERROR_NAME, HostRequestUnansweredError } from './host-request-unanswered-error';
import { HOST_UNREACHABLE_ERROR_NAME } from './host-unreachable-error';
import {
  joinPortMessage,
  parseHelperMessage,
  splitPortMessage,
  type HelperMethod,
  type HelperSessionRecord,
  type HelperSnapshot,
  type LinkToHelperMessage,
  type PortBody,
  type RemoteMethod,
  type RemoteRequestParams,
  type RemoteRequestResult,
} from '../protocol/messages';
import { LINK_REQUEST_TIMEOUT_MS } from './link-request-timeout';
import { isRepeatSafeRequest } from './repeat-safe-request';

/** The one renderer id the helper's core knows. Real renderers are mapped onto it here. */
const HELPER_RENDERER_ID = 1;
const LINK_PROTOCOL = { min: 1, max: 1 } as const;
const DEFAULT_REQUEST_TIMEOUT_MS = LINK_REQUEST_TIMEOUT_MS;

export type RemoteLinkState = 'connecting' | 'connected' | 'reconnecting' | 'stopped';

export interface RemoteLinkIdentity {
  /** One per Kangentic installation on this computer. */
  installId: string;
  /** One per run of this link. A new one tells the helper every PTY id this link used before is void. */
  bootId: string;
  /** Shown to another installation that is turned away. */
  label: string;
}

export interface RemoteLinkHandlers {
  onStateChanged?(state: RemoteLinkState, detail: string | null): void;
  onGap?(info: GapInfo): void;
  /** Sessions this link believed alive that the helper no longer holds. */
  onSessionsLost?(sessionIds: string[]): void;
  /** Sessions the helper holds alive that this link knows nothing about. */
  onAdoptable?(records: HelperSessionRecord[]): void;
  onSnapshot?(snapshot: HelperSnapshot): void;
}

export interface RemoteLinkOptions {
  identity: RemoteLinkIdentity;
  connect(): Promise<Duplex>;
  endpoint?: Partial<ResumeEndpointOptions>;
  reconnect?: { initialDelayMs?: number; maxDelayMs?: number };
  requestTimeoutMs?: number;
  log?: (line: string) => void;
}

interface PendingRequest {
  method: RemoteMethod;
  params: unknown;
  raw: Buffer | undefined;
  /** Where the request's frame ends in this side's stream: the host has it once it acknowledged that far. */
  endOffset: number;
  /** The host had the request when a later connection began, so nothing replays it. */
  takenBeforeAttach: boolean;
  /** A drop lost part of the host's stream while this request waited. */
  sawGap: boolean;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  /** When the link last left `connected` during this request's wait, or null while it is connected. */
  downSinceMs: number | null;
  /** How long the link was down during the wait, not counting the span still open at `downSinceMs`. */
  downMs: number;
}

interface LinkSession {
  ptyId: number;
  alive: boolean;
}

/**
 * Whether a failed request is the link being down or slow, which is a state and never a failure
 * (`.claude/rules/ssh-remote.md`). Read by name: an error that crossed a transport keeps only that.
 * A drop must never be relayed. The relay sends each code once per run, so a drop relayed first
 * would use the code up and hide the defect that came after it.
 */
export function isLinkDrop(error: unknown): boolean {
  return error instanceof Error
    && (error.name === HOST_REQUEST_UNANSWERED_ERROR_NAME || error.name === HOST_UNREACHABLE_ERROR_NAME);
}

/**
 * The error a failed reply stands for. A helper from before parts (0.68.0 and earlier) answers a reply too large
 * for one frame with the codec's `RangeError` (`FRAME_OVERFLOW_MESSAGE`), which named nothing (Sentry
 * DESKTOP-6X), so that one becomes `HostReplyTooLargeError` for `method`, as a helper that knows parts sends
 * it. Anything else is rebuilt as the helper sent it.
 */
export function fromHelperReplyError(method: string, wire: PtyHostError): Error {
  const overflow = wire.name === 'RangeError' ? FRAME_OVERFLOW_MESSAGE.exec(wire.message) : null;
  if (overflow) return new HostReplyTooLargeError(method, Number(overflow[1]));
  return fromPtyHostError(wire);
}

export class RemoteLink implements PtyHostTransport {
  readonly hostPid = null;
  private readonly endpoint: ResumeEndpoint;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly sessions = new Map<string, LinkSession>();
  private readonly rendererPorts = new Map<number, RendererPort>();
  private readonly rendererFocus = new Map<number, string[]>();
  private tapped: string[] = [];
  /** A scrollback request made on the helper's behalf: its id here, the renderer and the id that asked. */
  private readonly scrollbackRoutes = new Map<number, { rendererId: number; requestId: number }>();
  private eventListener: ((event: PtyHostEvent) => void) | null = null;
  private handlers: RemoteLinkHandlers = {};
  private nextRequestId = 1;
  private nextScrollbackId = 1;
  /** Counts the connections that attached. */
  private attachCount = 0;
  /** When the program on the host started, as its last hello said. Another value is another process. */
  private helperStartedAt: string | null = null;
  /**
   * The attach after which answers were found lost, until a snapshot asked for since then shows which, and
   * whether the program on the host restarted, which lost every answer it owed. Null when none were.
   */
  private repairOwed: { attach: number; helperRestarted: boolean } | null = null;
  /** The helper's owner epoch as the last snapshot reported it. */
  private ownerEpoch = 0;
  private currentState: RemoteLinkState = 'connecting';
  private stopped = true;
  private everConnected = false;
  private cycleWaiter: (() => void) | null = null;
  private cycleAttached = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Ends the wait between dials early, for `redialNow` and `stop`. */
  private retryWake: (() => void) | null = null;
  /** The next backoff is skipped. Set when the user asks to dial, including after a live ssh is dropped. */
  private skipNextBackoff = false;
  /** A drop the user asked for. Its reason is not shown as a failure. */
  private quietDetach = false;
  /** Counts `start` calls, so a loop a `stop` left mid-await ends when a later `start` has begun another. */
  private loopGeneration = 0;
  /**
   * Failures main should hear of, relayed by a fixed code on the link's own event stream, the way the
   * pty host's core relays its own (`host-handled-error.ts`). The link runs in the pty host, which
   * cannot load a reporter, and its events already reach main through the hub and the router.
   */
  private readonly handledErrors = new HostHandledErrors((event) => this.eventListener?.(event));
  /** A helper message too large for one frame, as its parts arrive (`message-parts.ts`). */
  private readonly partJoiner = new MessagePartJoiner();

  constructor(private readonly options: RemoteLinkOptions) {
    this.endpoint = new ResumeEndpoint(
      {
        onMessage: (json, raw) => this.onHelperMessage(json, raw),
        onAttached: ({ peer }) => this.onAttached(peer),
        onDetached: (reason) => this.onDetached(reason),
        onGap: (info) => {
          // A resume goes on where this side stopped, so a message in parts survives a drop. A gap does
          // not: bytes the helper could no longer replay are gone, and with them part of any message.
          if (info.direction === 'incoming') {
            this.partJoiner.abandon();
            // The first attach always begins with one: the host's stream is longer than a new app has heard.
            if (this.attachCount > 1) this.oweRepair(false);
          }
          this.handlers.onGap?.(info);
        },
        onError: (error) => {
          // The endpoint caught one of this link's own handlers throwing (a helper message, the
          // handshake's attach, a gap, a detach). The stream goes on, and whatever that handler
          // was doing for a terminal on the host (an exit, a reply, a reconcile) did not happen.
          if (!isLinkDrop(error)) this.handledErrors.report('remote_handler', error);
          this.log(`a handler threw: ${String(error)}`);
        },
        // The helper sent a frame that cleared its checksums and still broke the protocol. The
        // connection ends and redials, and the same frame fails again: the host stays unusable.
        onProtocolFault: (error) => this.handledErrors.report('remote_frame', error),
      },
      {
        role: 'link',
        protocol: LINK_PROTOCOL,
        identity: {
          installId: options.identity.installId,
          bootId: options.identity.bootId,
          label: options.identity.label,
          // A helper sends a message too large for a frame in parts only to a link that says it joins them.
          [JOINS_PARTS_IDENTITY_KEY]: 1,
        },
        ...options.endpoint,
      },
    );
  }

  get state(): RemoteLinkState {
    return this.currentState;
  }

  setHandlers(handlers: RemoteLinkHandlers): void {
    this.handlers = handlers;
  }

  /** Start dialing, and keep dialing until `stop`. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loopGeneration += 1;
    void this.connectLoop(this.loopGeneration);
  }

  /** Stop dialing and let go of the connection. Every agent keeps running on the host. */
  stop(): void {
    this.stopped = true;
    this.endRetryWait();
    this.endpoint.detach('the link stopped');
    this.failPending(new HostRequestUnansweredError('the link stopped', 'link_stopped'));
    this.setState('stopped', null);
  }

  /**
   * Dial now instead of after the backoff (the user asked to reconnect). A live ssh is dropped so the
   * next handshake is a real one. The link and its session routes stay, and every agent keeps running
   * on the host. With the ssh left up this did nothing. The row sat on Connecting until it said the
   * connection had not come up, while the helper still counted this computer as the owner.
   */
  redialNow(): void {
    if (this.stopped) {
      this.start();
      return;
    }
    if (this.endpoint.connected) {
      this.skipNextBackoff = true;
      // detach reports each connection it drops (a pending handshake, then the active one) before it
      // returns, so every drop in this call is the one the user asked for.
      this.quietDetach = true;
      try {
        this.endpoint.detach('reconnecting');
      } finally {
        this.quietDetach = false;
      }
    }
    this.endRetryWait();
  }

  /**
   * Take on sessions this app already holds handles for, as when the process holding the links
   * restarted. The reconcile after the next connect then rebinds each to its PTY on the host, or
   * reports it lost, instead of calling it adoptable.
   */
  adoptSessions(routes: readonly { sessionId: string; ptyId: number }[]): void {
    for (const route of routes) this.sessions.set(route.sessionId, { ptyId: route.ptyId, alive: true });
  }

  /**
   * Take on sessions the host kept running while this app was closed, as the reconcile does for the
   * ones it already knew. Each is read from a fresh snapshot, so a session that exited since is never
   * routed: it comes back `false`, and its exit is the caller's to settle from the snapshot. The ones
   * that are still alive are rebound to the PTY id the caller made, and only then routed, so no output
   * is delivered to a handle that has not been told it exists.
   */
  async rejoinSessions(routes: readonly { sessionId: string; ptyId: number }[]): Promise<Array<{ sessionId: string; rejoined: boolean }>> {
    const snapshot = await this.requestHelper('snapshot', {});
    this.ownerEpoch = snapshot.ownerEpoch;
    const held = new Map(snapshot.sessions.map((record) => [record.sessionId, record]));
    // All at once, so however many there are this takes two waits at most, which main's own wait allows for.
    return Promise.all(routes.map(async (route) => {
      const record = held.get(route.sessionId);
      if (!record || !record.alive) return { sessionId: route.sessionId, rejoined: false };
      try {
        const answer = await this.requestHelper('rebind', { sessionId: route.sessionId, ptyId: route.ptyId });
        if (answer.ok) this.sessions.set(route.sessionId, { ptyId: route.ptyId, alive: true });
        return { sessionId: route.sessionId, rejoined: answer.ok };
      } catch (error) {
        // The agent runs on and the app does not take it back: its task shows no terminal and the
        // record waits for a later attempt. A drop or a slow host is a state, and is not relayed.
        if (!isLinkDrop(error)) this.handledErrors.report('remote_rebind', error);
        this.log(`rejoin of ${route.sessionId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { sessionId: route.sessionId, rejoined: false };
      }
    }));
  }

  private endRetryWait(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const wake = this.retryWake;
    this.retryWake = null;
    wake?.();
  }

  // PtyHostTransport

  post(command: PtyHostCommand): void {
    if (command.type === 'setRendererFocus') {
      this.rendererFocus.set(command.rendererId, command.sessionIds);
      this.sendCommand({ type: 'setRendererFocus', rendererId: HELPER_RENDERER_ID, sessionIds: this.focusUnion() });
      return;
    }
    if (command.type === 'forgetRenderer') {
      this.rendererFocus.delete(command.rendererId);
      this.rendererPorts.delete(command.rendererId);
      this.sendCommand({ type: 'setRendererFocus', rendererId: HELPER_RENDERER_ID, sessionIds: this.focusUnion() });
      return;
    }
    if (command.type === 'setTapped') this.tapped = command.sessionIds;
    this.sendCommand(command);
  }

  attachRendererPort(rendererId: number, port: RendererPort): void {
    this.rendererPorts.set(rendererId, port);
    port.on('message', (messageEvent) => {
      // A removed host's link still hears the port; it must not keep every keystroke in its retention.
      if (this.stopped) return;
      const { body, raw } = splitPortMessage(messageEvent.data as ToPtyHostPortMessage);
      this.endpoint.send({ t: 'port', message: body } satisfies LinkToHelperMessage, raw);
    });
    port.on('close', () => {
      this.rendererPorts.delete(rendererId);
      this.rendererFocus.delete(rendererId);
    });
    port.start();
  }

  request<M extends PtyHostMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
    options?: PtyHostRequestOptions<PtyHostRequestMap[M]['result']>,
  ): Promise<PtyHostRequestMap[M]['result']> {
    if (method === 'getScrollbackForRenderer') return this.requestScrollback(params as PtyHostRequestMap['getScrollbackForRenderer']['params'], options?.timeoutMs) as Promise<PtyHostRequestMap[M]['result']>;
    return this.requestRemote(method, params, options?.timeoutMs).then((result) => {
      if (method === 'spawn') this.noteSpawn(params as PtyHostRequestMap['spawn']['params'], result as PtyHostRequestMap['spawn']['result']);
      return result as PtyHostRequestMap[M]['result'];
    });
  }

  setEventListener(listener: (event: PtyHostEvent) => void): void {
    this.eventListener = listener;
  }

  /**
   * The app is quitting. The link lets go and sends nothing: the agents on the host keep running, and the next
   * launch takes them back.
   */
  shutdown(): void {
    this.stop();
  }

  /** A request only the helper answers. */
  requestHelper<M extends HelperMethod>(method: M, params: RemoteRequestParams<M>, timeoutMs?: number): Promise<RemoteRequestResult<M>> {
    return this.requestRemote(method, params, timeoutMs) as Promise<RemoteRequestResult<M>>;
  }

  /** A helper request that carries bytes in the frame's raw part, for a payload too large for the JSON body. */
  requestHelperRaw<M extends HelperMethod>(method: M, params: RemoteRequestParams<M>, raw: Buffer, timeoutMs?: number): Promise<RemoteRequestResult<M>> {
    return this.requestRemote(method, params, timeoutMs, raw) as Promise<RemoteRequestResult<M>>;
  }

  // Connection

  private setState(state: RemoteLinkState, detail: string | null): void {
    if (this.currentState === state && detail === null) return;
    if (state !== this.currentState) this.noteLinkTimeOnPending(state);
    this.currentState = state;
    this.handlers.onStateChanged?.(state, detail);
  }

  /** Each pending request keeps how long the link was down during its wait (`unansweredReason`). */
  private noteLinkTimeOnPending(nextState: RemoteLinkState): void {
    const now = Date.now();
    for (const request of this.pending.values()) {
      if (nextState === 'connected') {
        if (request.downSinceMs !== null) request.downMs += now - request.downSinceMs;
        request.downSinceMs = null;
      } else if (request.downSinceMs === null) {
        request.downSinceMs = now;
      }
    }
  }

  /**
   * Why a request whose wait ran out got no answer. `link_down` when the link is not connected at the
   * end, or was down for at least half the wait: the request sat out a drop, and no host had the chance
   * to answer it, which is a state and never a defect (Sentry DESKTOP-4N on 0.69.0). `no_answer` when
   * the link was up for most of it, which may be a host too slow for the wait.
   */
  private unansweredReason(request: PendingRequest, timeoutMs: number): 'link_down' | 'no_answer' {
    if (this.currentState !== 'connected') return 'link_down';
    const downMs = request.downMs + (request.downSinceMs === null ? 0 : Date.now() - request.downSinceMs);
    return downMs * 2 >= timeoutMs ? 'link_down' : 'no_answer';
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  private async connectLoop(generation: number): Promise<void> {
    const initialDelayMs = this.options.reconnect?.initialDelayMs ?? 250;
    const maxDelayMs = this.options.reconnect?.maxDelayMs ?? 10_000;
    const superseded = (): boolean => this.stopped || generation !== this.loopGeneration;
    let failures = 0;
    while (!superseded()) {
      this.setState(this.everConnected ? 'reconnecting' : 'connecting', null);
      this.cycleAttached = false;
      try {
        const stream = await this.options.connect();
        if (superseded()) {
          stream.destroy();
          return;
        }
        const ended = new Promise<void>((resolve) => { this.cycleWaiter = resolve; });
        this.endpoint.attach(stream);
        await ended;
      } catch (error) {
        // report-ok: the dial failed (ssh would not start, the network, the host), so the state
        // shows reconnecting with the reason and the loop dials again after its backoff.
        // A dial that fails after `stop` belongs to a link that is over: nothing brings a stopped state back.
        if (superseded()) return;
        this.log(`could not connect: ${error instanceof Error ? error.message : String(error)}`);
        this.setState('reconnecting', error instanceof Error ? error.message : String(error));
      }
      failures = this.cycleAttached ? 0 : failures + 1;
      if (superseded()) return;
      const skipBackoff = this.skipNextBackoff;
      this.skipNextBackoff = false;
      const delay = skipBackoff ? 0 : Math.min(maxDelayMs, initialDelayMs * 2 ** Math.min(failures, 10));
      await new Promise<void>((resolve) => {
        this.retryWake = resolve;
        this.retryTimer = setTimeout(resolve, delay);
      });
      this.retryWake = null;
    }
  }

  private onAttached(peer: PeerHello): void {
    this.cycleAttached = true;
    this.attachCount += 1;
    for (const request of this.pending.values()) {
      if (this.hostTook(request)) request.takenBeforeAttach = true;
    }
    const startedAt = String(peer.identity.startedAt ?? '');
    if (this.helperStartedAt !== null && startedAt !== this.helperStartedAt) this.oweRepair(true);
    this.helperStartedAt = startedAt;
    this.everConnected = true;
    this.setState('connected', null);
    // What the helper's core only knows from this link: what is on screen and what a phone streams.
    this.sendCommand({ type: 'setRendererFocus', rendererId: HELPER_RENDERER_ID, sessionIds: this.focusUnion() });
    if (this.tapped.length > 0) this.sendCommand({ type: 'setTapped', sessionIds: this.tapped });
    void this.reconcile();
  }

  private onDetached(reason: string): void {
    const quiet = this.quietDetach;
    this.log(`connection ended: ${reason}`);
    // A drop is a state with its reason. So is a refusal before the link ever connected: that reason
    // is what the user is shown, in the peer's own words. A stopped link redials nothing, and `stop`
    // reports its own state, so a reconnect is never announced. A drop the user asked for carries no
    // reason: the next dial says connecting, and the word "reconnecting" is not a failure sentence.
    if (!this.stopped) {
      const detail = quiet ? null : reason;
      if (this.currentState === 'connected') this.setState('reconnecting', detail);
      else this.handlers.onStateChanged?.(this.currentState, detail);
    }
    const waiter = this.cycleWaiter;
    this.cycleWaiter = null;
    waiter?.();
  }

  /** Whether the host has said it received this request. */
  private hostTook(request: PendingRequest): boolean {
    return request.endOffset <= this.endpoint.stats.acknowledgedOffset;
  }

  private oweRepair(helperRestarted: boolean): void {
    this.repairOwed = { attach: this.attachCount, helperRestarted: helperRestarted || this.repairOwed?.helperRestarted === true };
    for (const request of this.pending.values()) request.sawGap = true;
  }

  /**
   * Settle the requests whose answers were lost. Everything the host still had to send came ahead of
   * `snapshot`, so a request it took on an earlier connection and has not answered is one it is still
   * running, or one whose answer is gone. One that is safe to run twice is asked again, under its own id,
   * so whichever answer comes first is the answer. Any other fails now, unless the host says it is running
   * it. A program that cannot say (`running` is absent) leaves it to its wait, as it always did.
   */
  private repairRequests(snapshot: HelperSnapshot, helperRestarted: boolean): void {
    for (const [id, request] of this.pending) {
      if (!request.takenBeforeAttach) continue;
      if (isRepeatSafeRequest(request.method, request.params)) {
        this.sendRequest(id, request);
        continue;
      }
      if (!helperRestarted && (snapshot.running === undefined || snapshot.running.includes(id))) continue;
      this.pending.delete(id);
      clearTimeout(request.timer);
      request.reject(new HostRequestUnansweredError(
        `the host's answer to ${request.method} was lost when the link dropped`,
        'reply_lost',
        { hostGap: 'yes', hostTookRequest: 'yes' },
      ));
    }
  }

  private async reconcile(): Promise<void> {
    const attach = this.attachCount;
    let snapshot: HelperSnapshot;
    try {
      snapshot = await this.requestHelper('snapshot', {});
    } catch (error) {
      // With no snapshot after a reconnect, a session that exited or was lost while the link was
      // away is never noticed, and its terminal stays blank. A drop is a state: the next attach
      // reconciles again.
      if (!isLinkDrop(error)) this.handledErrors.report('remote_reconcile', error);
      this.log(`snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.ownerEpoch = snapshot.ownerEpoch;
    // A snapshot asked for before the loss cannot say what the host has been running since.
    if (this.repairOwed && attach >= this.repairOwed.attach) {
      const { helperRestarted } = this.repairOwed;
      this.repairOwed = null;
      this.repairRequests(snapshot, helperRestarted);
    }
    this.handlers.onSnapshot?.(snapshot);
    const held = new Map(snapshot.sessions.map((record) => [record.sessionId, record]));
    const lost: string[] = [];
    for (const [sessionId, session] of this.sessions) {
      if (!session.alive) continue;
      const record = held.get(sessionId);
      if (!record) {
        session.alive = false;
        lost.push(sessionId);
      } else if (!record.alive) {
        session.alive = false;
        // The host kept an exit code but no signal, so none is reported.
        this.eventListener?.({ type: 'exit', ptyId: session.ptyId, sessionId, exitCode: record.exitCode ?? -1, signal: null });
      } else if (record.wirePtyId !== session.ptyId) {
        void this.requestHelper('rebind', { sessionId, ptyId: session.ptyId }).catch((error: unknown) => {
          // The helper keeps sending this session's output under a PTY id nothing here holds, so
          // its terminal stays blank until the next reconcile. A drop is a state, not relayed.
          if (!isLinkDrop(error)) this.handledErrors.report('remote_rebind', error);
          this.log(`rebind failed: ${String(error)}`);
        });
      }
    }
    if (lost.length > 0) this.handlers.onSessionsLost?.(lost);
    const adoptable = snapshot.sessions.filter((record) => record.alive && !this.sessions.has(record.sessionId));
    if (adoptable.length > 0) this.handlers.onAdoptable?.(adoptable);
  }

  // Requests

  private sendCommand(command: PtyHostCommand): void {
    this.endpoint.send({ t: 'command', command } satisfies LinkToHelperMessage);
  }

  private requestRemote(method: RemoteMethod, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, raw?: Buffer): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // A frame over its cap ends the connection, so a request too big for one is refused here, with a
      // sentence, instead of dropping the link and being replayed into the same failure.
      const bodyBytes = Buffer.byteLength(JSON.stringify({ t: 'request', id: 0, method, params }));
      if (bodyBytes > MAX_FRAME_JSON_BYTES - 1024) {
        reject(new Error(`The ${method} request is too large to send to the host (${bodyBytes} bytes).`));
        return;
      }
      if (raw && raw.length > MAX_FRAME_RAW_BYTES) {
        reject(new Error(`The ${method} request carries too much data to send to the host (${raw.length} bytes).`));
        return;
      }
      const id = this.nextRequestId++;
      const timer = setTimeout(() => {
        const request = this.pending.get(id);
        this.pending.delete(id);
        const reason = request ? this.unansweredReason(request, timeoutMs) : 'no_answer';
        const waitedSeconds = Math.round(timeoutMs / 1000);
        reject(new HostRequestUnansweredError(
          reason === 'link_down'
            ? `the link to the host was down while ${method} waited ${waitedSeconds} s for an answer`
            : `the host did not answer ${method} within ${waitedSeconds} s`,
          reason,
          request ? { hostGap: request.sawGap ? 'yes' : 'no', hostTookRequest: this.hostTook(request) ? 'yes' : 'no' } : undefined,
        ));
      }, timeoutMs);
      const request: PendingRequest = {
        method,
        params,
        raw,
        endOffset: 0,
        takenBeforeAttach: false,
        sawGap: false,
        resolve,
        reject,
        timer,
        downSinceMs: this.currentState === 'connected' ? null : Date.now(),
        downMs: 0,
      };
      this.pending.set(id, request);
      this.sendRequest(id, request);
    });
  }

  private sendRequest(id: number, request: PendingRequest): void {
    request.takenBeforeAttach = false;
    this.endpoint.send({ t: 'request', id, method: request.method, params: request.params } satisfies LinkToHelperMessage, request.raw);
    request.endOffset = this.endpoint.stats.sendOffset;
  }

  private failPending(error: Error): void {
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
      this.pending.delete(id);
    }
  }

  private noteSpawn(params: PtyHostRequestMap['spawn']['params'], result: PtyHostRequestMap['spawn']['result']): void {
    if (result.ok) this.sessions.set(params.sessionId, { ptyId: params.ptyId, alive: true });
  }

  /** A scrollback request for a real renderer, asked of the helper as its one stand-in renderer. */
  private requestScrollback(params: PtyHostRequestMap['getScrollbackForRenderer']['params'], timeoutMs?: number): Promise<PtyHostRequestMap['getScrollbackForRenderer']['result']> {
    const helperRequestId = this.nextScrollbackId++;
    this.scrollbackRoutes.set(helperRequestId, { rendererId: params.rendererId, requestId: params.requestId });
    return this.requestRemote('getScrollbackForRenderer', { ...params, rendererId: HELPER_RENDERER_ID, requestId: helperRequestId }, timeoutMs).then(
      (result) => {
        const answered = result as PtyHostRequestMap['getScrollbackForRenderer']['result'];
        // Answered inline, with no port message to wait for.
        if (!answered.sentToPort) this.scrollbackRoutes.delete(helperRequestId);
        else if (this.scrollbackRoutes.delete(helperRequestId)) {
          // The helper posts the port answer before this reply on one ordered stream, so a route still here
          // means that answer was lost: a gap cut it, or its parts broke. The renderer waits on its port
          // with no timeout of its own, so it is told.
          this.rendererPorts.get(params.rendererId)?.postMessage({
            type: 'scrollbackFailed',
            requestId: params.requestId,
            message: 'The host sent the terminal replay, and it did not arrive.',
          });
        }
        return answered;
      },
      (error: unknown) => {
        this.scrollbackRoutes.delete(helperRequestId);
        throw error;
      },
    );
  }

  // Messages from the helper

  private onHelperMessage(json: unknown, raw: Buffer): void {
    const message = parseHelperMessage(json);
    if (!message) return;
    if (message.t === 'part') {
      let joined: { json: unknown; raw: Buffer } | null;
      try {
        joined = this.partJoiner.push(message, raw);
      } catch (error) {
        // The helper's parts broke the protocol (out of order, or past the cap): its encoder is at fault,
        // as for a frame that cleared its checksums and still broke it. The message is dropped. A reply's
        // request runs out its wait, and a replay's renderer is told when the reply after it arrives
        // (`requestScrollback`).
        this.handledErrors.report('remote_frame', error);
        this.log(`a message in parts was dropped: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (joined) this.onHelperMessage(joined.json, joined.raw);
      return;
    }
    if (message.t === 'reply') {
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (!message.ok) request.reject(fromHelperReplyError(request.method, message.error));
      else if ('rawResult' in message && message.rawResult === true) request.resolve(raw.toString('utf8'));
      else request.resolve('result' in message ? message.result : undefined);
    } else if (message.t === 'event') {
      this.onHelperEvent(message.event);
    } else {
      this.onHelperPort(joinPortMessage<FromPtyHostPortMessage>(message.message as PortBody, raw));
    }
  }

  private onHelperEvent(event: PtyHostEvent): void {
    if (event.type === 'exit') {
      const session = this.sessions.get(event.sessionId);
      // A respawned session's old PTY can exit after its new one started. That exit goes on as the old
      // PTY's and leaves the session alive, or the new PTY's own exit would read as one already seen.
      if (session?.ptyId === event.ptyId) {
        // The snapshot may already have reported this exit, or this is a replay of one already seen.
        if (!session.alive) return;
        session.alive = false;
      }
    }
    this.eventListener?.(event);
  }

  private onHelperPort(message: FromPtyHostPortMessage): void {
    if (message.type === 'data') {
      for (const [rendererId, sessionIds] of this.rendererFocus) {
        if (sessionIds.includes(message.sessionId)) this.rendererPorts.get(rendererId)?.postMessage(message);
      }
      return;
    }
    const route = this.scrollbackRoutes.get(message.requestId);
    if (!route) return;
    this.scrollbackRoutes.delete(message.requestId);
    this.rendererPorts.get(route.rendererId)?.postMessage({ ...message, requestId: route.requestId });
  }

  private focusUnion(): string[] {
    return [...new Set([...this.rendererFocus.values()].flat())];
  }
}
