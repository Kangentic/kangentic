/**
 * The host-side half of #913: the unchanged `PtyHostCore` behind a framed, resumable link.
 * The daemon (`helper-entry.ts`) hands every accepted socket to `accept`. One link owns the
 * helper at a time, and what it started keeps running when its connection drops.
 *
 * - The core keeps its own PTY ids. A wire id is the link's, mapped here, so a link that
 *   restarts and counts from 1 again cannot route an old exit to a new handle. A reconnect
 *   from the same link process keeps its ids; a new `bootId` clears them and the link rebinds
 *   what it adopts after reading a `snapshot`.
 * - Terminal output leaves the core through a renderer port, not through `emit`, so the server
 *   gives the core a framed port while a link is attached and forgets it when the link goes. Output
 *   while nobody is attached is not queued: the core's ring keeps it and the link's replay reads it.
 * - One live PTY per task. A spawn beside a live PTY for the same task is refused here, so the
 *   invariant holds even if the link is wrong about what it started.
 * - Another installation is turned away while this one owns a session or a connection. Only a
 *   helper with nothing running changes hands.
 *
 * Imports nothing of electron or better-sqlite3 (`tests/unit/remote-helper-boundary.test.ts`).
 */

import { lstatSync, promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { isFishShell, isNushellShell } from '../../../shared/utils/shell-quote';
import { hostHeldSentence } from '../../../shared/remote/host-held';
import { FileTail, type StreamRange } from './file-tail';
import { runHostCommand } from './host-command';
import { readListeningPorts } from './listening-ports';
import { HookWatcher } from './hook-watcher';
import { patchJsonFile, type JsonPatchRequest, type JsonPatchResult } from './json-patch';
import { listInstalledVersions, pruneOldVersions } from './program-versions';
import { PtyHostCore, type PtyHostCoreDeps } from '../../pty/host/pty-host-core';
import { FISH_START_ARGS } from '../../pty/spawn/fish-start-args';
import {
  toPtyHostError,
  type PtyHostCommand,
  type PtyHostEvent,
  type PtyHostMethod,
  type PtyHostRequestMap,
  type PtyHostSpawnParams,
  type PtyHostSpawnResult,
  type RendererPort,
} from '../../pty/host/protocol';
import type { FromPtyHostPortMessage, ToPtyHostPortMessage } from '../../../shared/pty/pty-port-protocol';
import type { ExitSequenceStep } from '../../../shared/types';
import { writeExitSteps } from '../../pty/shutdown/exit-sequence';
import { ResumeEndpoint, type GapInfo, type PeerHello, type ResumeEndpointOptions } from '../protocol/resume-endpoint';
import { FrameTooLargeError } from '../protocol/frame-codec';
import { HostReplyTooLargeError } from '../protocol/host-reply-too-large-error';
import { JOINS_PARTS_IDENTITY_KEY, MAX_SPLIT_MESSAGE_BYTES, packedMessageBytes, splitMessage } from '../protocol/message-parts';
import {
  HOST_LOGIN_SHELL,
  joinPortMessage,
  parseLinkMessage,
  SPAWN_REFUSED_LIVE_CODE,
  SPAWN_REFUSED_RETIRING_CODE,
  splitPortMessage,
  type HelperMethod,
  type HelperRequestMap,
  type HelperSessionRecord,
  type HostCommandRequest,
  type HostCommandResult,
  type HostFileWrite,
  type HostInfo,
  type HostProgramInfo,
  type HostWriteResult,
  type HelperSnapshot,
  type HelperToLinkMessage,
  type PortBody,
  type SuspendAllParams,
} from '../protocol/messages';

/** The one renderer the core sees: the link stands in for every renderer on this computer. */
const LINK_RENDERER_ID = 1;

export const HELPER_PROTOCOL = { min: 1, max: 1 } as const;

/** Variables that describe the ssh session that happened to start the daemon. A PTY has no use for them. */
const SESSION_ENV_PREFIXES = ['SSH_'] as const;
const SESSION_ENV_NAMES = new Set(['NODE_OPTIONS', 'NODE_PATH', '_']);
const MAX_READ_BYTES = 1_000_000;

/** Whether `candidate` is `folder` or lies beneath it. A child named `..cache` does not climb out. */
function isBeneath(folder: string, candidate: string): boolean {
  const relative = path.relative(folder, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** What a file holds right now, or null when it is not there. Synchronous so a check and the call after it share one turn. */
function readCurrentText(target: string): string | null {
  try {
    return readFileSync(target, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The codes `link` fails with on a file system that has no hard links. */
const HARD_LINK_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** Whether anything is at `target`, a dangling symlink included. Synchronous, as `readCurrentText` is. */
function hasEntry(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * What each login shell is started with, as `resolveShellArgs` starts it on this computer:
 * bash and zsh take --login, and sh, dash and ksh take only -l (dash rejects --login outright).
 * fish and nushell take no login flag, since they read their startup files anyway. fish is started
 * with its terminal query off, or it runs nothing for 10 s when no terminal on screen answers
 * (`FISH_START_ARGS`).
 */
function loginShellArgsFor(shellPath: string): string[] {
  const name = path.basename(shellPath).toLowerCase();
  if (isFishShell(name)) return [...FISH_START_ARGS];
  if (isNushellShell(name)) return [];
  if (name === 'bash' || name === 'zsh') return ['--login'];
  return ['-l'];
}

export interface HelperServerOptions {
  /** The user's home on the host. Files are written, read and checked only beneath it. Defaults to the daemon's. */
  homeDirectory?: string;
  /** The environment every PTY starts from, before the spawn's own variables. Defaults to the daemon's. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Where the kernel's tables are read from. Defaults to `/proc`; a test points it at fixture text. */
  procDirectory?: string;
  /** This program's own folder on the host (`~/.kangentic/host/<version>`). Absent in a run that is not from an install. */
  programDirectory?: string;
  /** Everything the core needs but `emit`, which the server owns. */
  coreDeps: Omit<PtyHostCoreDeps, 'emit'>;
  /** Timers and limits for the link's endpoint, which tests shorten. */
  endpoint?: Partial<ResumeEndpointOptions>;
  log?: (line: string) => void;
  /**
   * End this program once `retireIfIdle` found it holding nothing, after its answer is sent. The daemon
   * records the exit and leaves; a test records the call. Absent: the answer is sent and nothing exits.
   */
  retire?: () => void;
  /** This process's pid, as `snapshot` reports it and `retireIfIdle` checks it. Defaults to `process.pid`. */
  processId?: number;
  /** The largest message sent in parts. Defaults to `MAX_SPLIT_MESSAGE_BYTES`; a test lowers it to reach the cap. */
  maxSplitMessageBytes?: number;
}

/**
 * The most unacknowledged bytes beside which another piece of a transcript is sent. With one more piece on top,
 * about 450 KB can be ahead of an answer, which a 2 Mbit link clears in about 2 seconds.
 */
export const TAIL_ROOM_BYTES = 256 * 1024;

/** How long a retiring program waits after its answer before it exits, so the frame leaves the socket first. */
const RETIRE_EXIT_DELAY_MS = 250;

interface LedgerEntry {
  sessionId: string;
  taskId: string | null;
  projectId: string;
  corePtyId: number;
  pid: number;
  alive: boolean;
  exitCode: number | null;
  /** The adapter's keys, from the spawn, for a quit that names no plan for this session. */
  exitSequence: ExitSequenceStep[];
  /**
   * The app removed this session while its PTY was still alive. It stays in the ledger, so the one-PTY-per-task
   * guard and the snapshot still see it, and leaves at its exit (Sentry DESKTOP-6M).
   */
  removed: boolean;
}

/** How long an agent that is typed into gets, after its keys, before it is killed. The young-session grace. */
const EXIT_GRACE_MS = 1_500;

/** A spawn sent to the core and not answered yet. A kill or a quit can arrive for it before its answer. */
interface PendingSpawn {
  sessionId: string;
  taskId: string | null;
  /** A kill or a quit named it while it started: it is ended the moment it exists, and never kept alive. */
  ended: boolean;
}

/** What answers each helper request. A method added to `HelperRequestMap` with no handler here fails `tsc`. */
type HelperRequestHandlers = {
  [M in HelperMethod]: (params: HelperRequestMap[M]['params'], raw: Buffer) => HelperRequestMap[M]['result'] | Promise<HelperRequestMap[M]['result']>;
};

/** The core's renderer port, over whichever link is attached. */
class FramedPort implements RendererPort {
  private messageListener: ((messageEvent: { data: unknown }) => void) | null = null;
  private closeListener: (() => void) | null = null;
  private closed = false;

  constructor(private readonly sendToLink: (message: FromPtyHostPortMessage) => void) {}

  postMessage(message: FromPtyHostPortMessage): void {
    if (!this.closed) this.sendToLink(message);
  }

  on(event: 'message', listener: (messageEvent: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'message' | 'close', listener: ((messageEvent: { data: unknown }) => void) | (() => void)): unknown {
    if (event === 'message') this.messageListener = listener as (messageEvent: { data: unknown }) => void;
    else this.closeListener = listener as () => void;
    return this;
  }

  start(): void {
    // A frame is delivered as it is decoded.
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }

  deliver(message: ToPtyHostPortMessage): void {
    if (!this.closed) this.messageListener?.({ data: message });
  }
}

export class HelperServer {
  readonly core: PtyHostCore;
  private readonly endpoint: ResumeEndpoint;
  private readonly ledger = new Map<string, LedgerEntry>();
  private readonly wireToCore = new Map<number, number>();
  private readonly coreToWire = new Map<number, number>();
  /** Spawns awaiting the core, by wire PTY id. */
  private readonly pendingSpawns = new Map<number, PendingSpawn>();
  private readonly startedAt = new Date().toISOString();
  private nextCorePtyId = 1;
  /** Keeps two writes to one target from sharing a staging file. */
  private nextStagingSuffix = 1;
  private ownerInstallId: string | null = null;
  private ownerBootId: string | null = null;
  /** The app process that was attached when the last attached link dropped, so its return is told from another process's. */
  private detachedFromBootId: string | null = null;
  /** The part of the stream the link could not be sent again, from the gap until the attach that follows. */
  private lostRange: StreamRange | null = null;
  /** Requests being run, so a link that lost their answers can tell a lost one from one still to come. */
  private runningRequests = new Set<number>();
  private ownerLabel = 'unknown';
  private ownerEpoch = 0;
  private port: FramedPort | null = null;
  /** The owning link said it joins a message sent in parts. An older one drops them, so it is never sent any. */
  private linkJoinsParts = false;
  private nextSplitId = 1;
  /** Set while a `retireIfIdle` is deciding, and for good once it retired: every spawn is refused. */
  private retiring = false;
  /** Sends each session's hook files across the link (`hook-watcher.ts`). */
  private readonly hookWatcher = new HookWatcher({
    emit: (event) => this.endpoint.send({ t: 'event', event: { type: 'hookFile', ...event } } satisfies HelperToLinkMessage),
  });

  /** Sends each session's transcript across the link as it grows (`file-tail.ts`). */
  private readonly fileTail = new FileTail({
    emit: (event) => this.endpoint.send({ t: 'event', event: { type: 'fileChunk', ...event } } satisfies HelperToLinkMessage),
    maySend: () => this.endpoint.connected && this.endpoint.stats.retainedBytes < TAIL_ROOM_BYTES,
    streamOffset: () => this.endpoint.stats.sendOffset,
  });

  constructor(private readonly options: HelperServerOptions) {
    this.core = new PtyHostCore({ ...options.coreDeps, emit: (event) => this.onCoreEvent(event) });
    this.endpoint = new ResumeEndpoint(
      {
        onMessage: (json, raw) => this.onLinkMessage(json, raw),
        onAttached: () => this.onAttached(),
        onDetached: (reason, info) => this.onDetached(reason, info.wasActive),
        onGap: (info) => this.onGap(info),
        vetPeer: (peer) => this.vetPeer(peer),
        onError: (error) => this.log(`a handler threw: ${String(error)}`),
      },
      { role: 'helper', protocol: HELPER_PROTOCOL, identity: { startedAt: this.startedAt }, ...options.endpoint },
    );
  }

  /** A new connection from a link. It takes over from the current owner only if its handshake passes. */
  accept(stream: Duplex): void {
    this.endpoint.attach(stream);
  }

  get connected(): boolean {
    return this.endpoint.connected;
  }

  get liveSessionCount(): number {
    return [...this.ledger.values()].filter((entry) => entry.alive).length;
  }

  snapshot(): HelperSnapshot {
    const altScreen = new Map(this.core.getDiagnostics().dimensions.map((entry) => [entry.sessionId, entry.inAltScreen]));
    const sessions: HelperSessionRecord[] = [...this.ledger.values()].map((entry) => ({
      sessionId: entry.sessionId,
      taskId: entry.taskId,
      projectId: entry.projectId,
      pid: entry.pid,
      alive: entry.alive,
      exitCode: entry.exitCode,
      wirePtyId: this.coreToWire.get(entry.corePtyId) ?? null,
      inAltScreen: altScreen.get(entry.sessionId) ?? false,
    }));
    return { ownerEpoch: this.ownerEpoch, daemonPid: this.options.processId ?? process.pid, daemonStartedAt: this.startedAt, sessions, running: [...this.runningRequests] };
  }

  /** Drop the connection and let go of the core's port. PTYs keep running. */
  dispose(): void {
    this.hookWatcher.dispose();
    this.fileTail.dispose();
    this.endpoint.detach('the helper is shutting down');
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  private vetPeer(peer: PeerHello): string | null {
    if (peer.role !== 'link') return 'This helper only talks to a Kangentic link.';
    const installId = String(peer.identity.installId ?? '');
    if (!installId) return 'The link did not say which Kangentic installation it is.';
    if (this.ownerInstallId !== null && installId !== this.ownerInstallId && (this.endpoint.connected || this.liveSessionCount > 0)) {
      // HostStatusBook reads this sentence as unreachable at once, and the board translates it.
      return hostHeldSentence(this.ownerLabel);
    }
    // Accepted, and the endpoint replays right after this returns, so the owner is recorded now.
    this.adoptOwner(installId, String(peer.identity.bootId ?? ''), String(peer.identity.label ?? 'another computer'));
    this.linkJoinsParts = peer.identity[JOINS_PARTS_IDENTITY_KEY] === 1;
    return null;
  }

  /**
   * The link asked for bytes this side no longer keeps. Only noted here: this runs before what is still kept
   * has been sent, so anything sent from here would reach the link ahead of it. `onAttached` answers it.
   */
  private onGap(info: GapInfo): void {
    this.log(`gap ${info.direction} ${info.cause} ${info.lostFrom} to ${info.lostTo}`);
    if (info.direction !== 'outgoing') return;
    // A peer that is ahead counts in a stream from before this process, so of this one it lacks all that is no longer kept.
    const lost = info.cause === 'retention' ? { from: info.lostFrom, to: info.lostTo } : { from: 0, to: info.lostFrom };
    // A connection that died before its attach left its own.
    this.lostRange = this.lostRange ? { from: Math.min(this.lostRange.from, lost.from), to: Math.max(this.lostRange.to, lost.to) } : lost;
  }

  private onAttached(): void {
    this.ownerEpoch += 1;
    this.port = new FramedPort((message) => this.sendPort(message));
    this.core.attachRendererPort(LINK_RENDERER_ID, this.port);
    this.hookWatcher.setHeld(false);
    // The same app process back after a drop goes on from where its transcripts stopped. Another one
    // (a quit, then a launch) never saw those bytes, and starts them over when it asks for its files.
    // What the drop lost is sent again: each transcript from its start, and the hook records the app never stored.
    const lostRange = this.lostRange;
    this.lostRange = null;
    if (this.ownerBootId !== null && this.ownerBootId === this.detachedFromBootId) {
      this.fileTail.resumeDetached(lostRange);
      if (lostRange !== null) this.hookWatcher.resendUnclaimed();
    }
    this.log(`link attached, owner epoch ${this.ownerEpoch}`);
  }

  private onDetached(reason: string, wasActive: boolean): void {
    this.log(`connection ended: ${reason}`);
    if (!wasActive) return;
    // The agent's hook files wait on disk until a link is attached again (see HookWatcher.setHeld).
    this.hookWatcher.setHeld(true);
    // The transcript tail stops at its offset. A new app process never saw those bytes, so the next
    // watch starts each file from byte 0 (`FileTail.markDetached`). The same process coming back
    // resumes instead (`onAttached`).
    this.fileTail.markDetached();
    this.detachedFromBootId = this.ownerBootId;
    // A drop keeps every agent running. What the link had on screen is gone with it: stop sending
    // to a port nobody reads and let the PTYs run free instead of pausing on output no one acks.
    this.core.handleCommand({ type: 'forgetRenderer', rendererId: LINK_RENDERER_ID });
    this.core.handleCommand({ type: 'releaseBackpressure', sessionIds: [...this.ledger.keys()] });
    this.port = null;
  }

  private adoptOwner(installId: string, bootId: string, label: string): void {
    if (this.ownerBootId !== null && bootId !== this.ownerBootId) {
      // A link that restarted counts its PTY ids from 1 again, so the old ones mean nothing, and
      // neither do the offsets or frames kept for the process that is gone. A new stream at 0
      // keeps the leftover receive offset from becoming a resume point inside the new peer's frames.
      this.wireToCore.clear();
      this.coreToWire.clear();
      // A new set, so a request of the old app that ends later cannot take the same id out of this one.
      this.runningRequests = new Set();
      this.endpoint.beginNewStream();
      // The hook files it was handed and never stored are still on disk, and nothing else will send them.
      this.hookWatcher.resendUnclaimed();
    }
    this.ownerInstallId = installId;
    this.ownerBootId = bootId;
    this.ownerLabel = label;
  }

  private sendPort(message: FromPtyHostPortMessage): void {
    const { body, raw } = splitPortMessage(message);
    // A replay past the raw cap (a long TUI session's scrollback) crosses in parts. Only a replay, which a
    // request posts, outgrows a frame: over the cap, the throw unwinds that request, whose reply carries the
    // named error. A `data` post from the output flush is one chunk, far under the raw cap.
    this.sendToLink({ t: 'port', message: body } satisfies HelperToLinkMessage, raw, message.type);
  }

  /**
   * Send one message, in parts when it is too large for a frame (Sentry DESKTOP-6X). The frame codec measures
   * it, so a message that fits costs nothing more. A link that does not join parts, or a message past the cap,
   * gets `HostReplyTooLargeError` instead, named for `label` (a method or a port message type).
   */
  private sendToLink(message: HelperToLinkMessage, raw: Uint8Array | undefined, label: string): void {
    try {
      this.endpoint.send(message, raw);
      return;
    } catch (error) {
      // report-ok: runs on the host, which cannot report. A message too large for a frame goes in parts;
      // anything else, and one past the cap, is thrown on to the request that sent it, whose reply names it.
      if (!(error instanceof FrameTooLargeError)) throw error;
      const byteCount = packedMessageBytes(error.jsonBytes, error.rawBytes);
      if (!this.linkJoinsParts || byteCount > (this.options.maxSplitMessageBytes ?? MAX_SPLIT_MESSAGE_BYTES)) {
        throw new HostReplyTooLargeError(label, byteCount, { cause: error });
      }
      const splitId = this.nextSplitId++;
      for (const part of splitMessage(splitId, message, raw)) this.endpoint.send(part.json satisfies HelperToLinkMessage, part.raw);
    }
  }

  private onCoreEvent(hostEvent: PtyHostEvent): void {
    if (hostEvent.type === 'exit') {
      const entry = this.ledger.get(hostEvent.sessionId);
      if (entry && entry.corePtyId === hostEvent.ptyId) {
        entry.alive = false;
        entry.exitCode = hostEvent.exitCode;
        if (entry.removed) this.ledger.delete(hostEvent.sessionId);
      }
      // The agent's last hook records (a SessionEnd published as it exited) go first: the app flushes
      // the session's events file on the exit, so they must have reached it by then.
      if (this.hookWatcher.isWatching(hostEvent.sessionId)) {
        void this.hookWatcher.unwatch(hostEvent.sessionId).finally(() => this.deliverCoreEvent(hostEvent));
        return;
      }
    }
    this.deliverCoreEvent(hostEvent);
  }

  private deliverCoreEvent(hostEvent: PtyHostEvent): void {
    if ('ptyId' in hostEvent) {
      const wirePtyId = this.coreToWire.get(hostEvent.ptyId);
      if (wirePtyId === undefined) return;
      this.endpoint.send({ t: 'event', event: { ...hostEvent, ptyId: wirePtyId } } satisfies HelperToLinkMessage);
      return;
    }
    this.endpoint.send({ t: 'event', event: hostEvent } satisfies HelperToLinkMessage);
  }

  private onLinkMessage(json: unknown, raw: Buffer): void {
    const message = parseLinkMessage(json);
    if (!message) return;
    if (message.t === 'command') {
      this.handleCommand(message.command);
    } else if (message.t === 'request') {
      void this.answerRequest(message.id, message.method, message.params, raw);
    } else if (message.t === 'port') {
      this.port?.deliver(joinPortMessage<ToPtyHostPortMessage>(message.message as PortBody, raw));
    }
  }

  private handleCommand(command: PtyHostCommand): void {
    if ('ptyId' in command) {
      const corePtyId = this.wireToCore.get(command.ptyId);
      if (corePtyId === undefined) {
        // The link gave up on a spawn still starting here (it timed out or dropped) and killed it.
        const pending = this.pendingSpawns.get(command.ptyId);
        if (pending && command.type === 'kill') pending.ended = true;
        return;
      }
      this.core.handleCommand({ ...command, ptyId: corePtyId });
      return;
    }
    if (command.type === 'removeSession') this.forgetSession(command.sessionId);
    this.core.handleCommand(command);
  }

  /**
   * The app is done with a session. One whose PTY has exited leaves the ledger now. One still alive stays until
   * its exit: a start the host refused drains its siblings' rows too, and deleting a live entry there disarmed
   * the one-PTY-per-task guard, so the next start ran a second agent beside it (Sentry DESKTOP-6M).
   */
  private forgetSession(sessionId: string): void {
    const entry = this.ledger.get(sessionId);
    if (entry?.alive) {
      entry.removed = true;
      return;
    }
    this.ledger.delete(sessionId);
  }

  private async answerRequest(id: number, method: string, params: unknown, raw: Buffer): Promise<void> {
    const running = this.runningRequests;
    running.add(id);
    // A new app counts its ids from 1 again (`adoptOwner`), so an answer for the one that is gone would end
    // whichever request of the new one has the same id.
    const isForThisApp = (): boolean => running === this.runningRequests;
    try {
      const result = await this.runRequest(method, params, raw);
      if (!isForThisApp()) return;
      if (typeof result === 'string' && this.linkJoinsParts) {
        // A string (a scrollback ring) rides as UTF-8: escaped in JSON, each ESC would cost six bytes.
        this.sendToLink({ t: 'reply', id, ok: true, rawResult: true } satisfies HelperToLinkMessage, Buffer.from(result, 'utf8'), method);
      } else {
        this.sendToLink({ t: 'reply', id, ok: true, result } satisfies HelperToLinkMessage, undefined, method);
      }
    } catch (error) {
      // report-ok: runs on the host, which cannot report; the reply carries the failure to main: a failed
      // run, or an answer too large to send, which `sendToLink` throws as HostReplyTooLargeError.
      if (isForThisApp()) this.endpoint.send({ t: 'reply', id, ok: false, error: toPtyHostError(error) } satisfies HelperToLinkMessage);
    } finally {
      running.delete(id);
    }
  }

  private readonly helperHandlers: HelperRequestHandlers = {
    hostInfo: () => this.hostInfo(),
    rebind: ({ sessionId, ptyId }) => this.rebind(sessionId, ptyId),
    snapshot: () => this.snapshot(),
    suspendAll: (params) => this.suspendAll(params),
    writeFiles: (params) => this.writeFiles(params),
    writeFileRaw: (params, raw) => this.writeFiles({ files: [{ path: params.path, content: raw.toString('utf8'), ...(params.mode === undefined ? {} : { mode: params.mode }) }] }),
    jsonPatch: (params) => this.jsonPatch(params),
    watchHooks: (params) => {
      this.hookWatcher.watch(params.sessionId, this.homePath(params.directory), params.statusFile ? this.homePath(params.statusFile) : null);
      return { watching: true };
    },
    unwatchHooks: (params) => this.hookWatcher.unwatch(params.sessionId).then(() => ({ watching: false as const })),
    watchFiles: async (params) => {
      this.fileTail.watch(
        params.sessionId,
        params.files.map((file) => ({ key: file.key, path: this.homePath(file.path) })),
        (params.searches ?? []).map((search) => ({ ...search, directory: this.homePath(search.directory) })),
      );
      return { watching: true, sizes: await this.fileTail.sizes(params.sessionId), searching: true, restarts: true };
    },
    unwatchFiles: (params) => this.fileTail.unwatch(params.sessionId).then(() => ({ watching: false as const })),
    readFile: (params) => this.readFile(params),
    pathPresence: (params) => this.pathPresence(params.paths),
    removeFiles: (params) => this.removeFiles(params.paths, params.expect),
    removeEmptyDirectories: (params) => this.removeEmptyDirectories(params.paths),
    runCommand: (params) => this.runCommand(params),
    listeningPorts: async () => ({ ports: await readListeningPorts(this.options.procDirectory) }),
    programInfo: () => this.programInfo(),
    pruneVersions: (params) => this.pruneVersions(params),
    retireIfIdle: (params) => this.retireIfIdle(params.daemonPid),
  };

  /**
   * Leave, but only holding nothing, and only when the ask names this process. The refusal of spawns starts
   * before the count, so a spawn arriving from any connection cannot land between the check and the exit. One
   * still starting counts as held. An ask for another pid is a resent frame meant for the program before this
   * one, and changes nothing.
   */
  private retireIfIdle(daemonPid: number): { retired: boolean; liveSessions: number } {
    const liveSessions = this.liveSessionCount + [...this.pendingSpawns.values()].filter((pending) => !pending.ended).length;
    if (daemonPid !== (this.options.processId ?? process.pid)) {
      this.log(`ignored a retireIfIdle for pid ${daemonPid}`);
      return { retired: false, liveSessions };
    }
    this.retiring = true;
    if (liveSessions > 0) {
      this.retiring = false;
      return { retired: false, liveSessions };
    }
    this.log('retiring: the app asked, and no terminal is running');
    const retire = this.options.retire;
    if (retire) setTimeout(retire, RETIRE_EXIT_DELAY_MS).unref?.();
    return { retired: true, liveSessions: 0 };
  }

  private runRequest(method: string, params: unknown, raw: Buffer): Promise<unknown> | unknown {
    if (method === 'spawn') return this.spawnSession(params as PtyHostSpawnParams);
    if (method === 'drainWrites') {
      const wirePtyId = (params as PtyHostRequestMap['drainWrites']['params']).ptyId;
      const corePtyId = this.wireToCore.get(wirePtyId);
      if (corePtyId === undefined) throw new Error(`no PTY is bound to wire id ${wirePtyId}`);
      return this.core.handleRequest('drainWrites', { ptyId: corePtyId });
    }
    if (Object.prototype.hasOwnProperty.call(this.helperHandlers, method)) {
      const handler = this.helperHandlers[method as HelperMethod] as (params: unknown, raw: Buffer) => unknown;
      return handler(params, raw);
    }
    return this.core.handleRequest(method as PtyHostMethod, params as PtyHostRequestMap[PtyHostMethod]['params']);
  }

  private async spawnSession(params: PtyHostSpawnParams): Promise<PtyHostSpawnResult> {
    if (this.retiring) {
      return {
        ok: false,
        error: { message: 'refused: this program is exiting so the app can start its own version', code: SPAWN_REFUSED_RETIRING_CODE },
        previousScrollback: '',
      };
    }
    const live = params.taskId
      ? [...this.ledger.values()].find((entry) => entry.alive && entry.taskId === params.taskId && entry.sessionId !== params.sessionId)
      : undefined;
    // A spawn for the same task still starting counts too: two that arrive together must not both pass.
    const starting = params.taskId
      ? [...this.pendingSpawns.values()].find((pending) => !pending.ended && pending.taskId === params.taskId && pending.sessionId !== params.sessionId)
      : undefined;
    if (live || starting) {
      return {
        ok: false,
        error: {
          message: live
            ? `refused: task ${params.taskId} already has a live PTY here (pid ${live.pid})`
            : `refused: task ${params.taskId} already has a PTY starting here`,
          code: SPAWN_REFUSED_LIVE_CODE,
        },
        previousScrollback: '',
      };
    }
    const corePtyId = this.nextCorePtyId++;
    const pending: PendingSpawn = { sessionId: params.sessionId, taskId: params.taskId ?? null, ended: false };
    this.pendingSpawns.set(params.ptyId, pending);
    let result: PtyHostSpawnResult;
    try {
      result = await this.core.handleRequest('spawn', { ...this.prepareSpawn(params), ptyId: corePtyId });
    } finally {
      this.pendingSpawns.delete(params.ptyId);
    }
    if (result.ok && pending.ended) {
      // Killed, or a quit came, while it started. No one holds it, so it ends now and is never ledgered alive.
      this.core.handleCommand({ type: 'kill', ptyId: corePtyId });
      return result;
    }
    if (result.ok) {
      this.wireToCore.set(params.ptyId, corePtyId);
      this.coreToWire.set(corePtyId, params.ptyId);
      this.ledger.set(params.sessionId, {
        sessionId: params.sessionId,
        taskId: params.taskId ?? null,
        projectId: params.projectId,
        corePtyId,
        pid: result.pid,
        alive: true,
        exitCode: null,
        exitSequence: params.exitSequence ?? [],
        removed: false,
      });
    }
    return result;
  }

  /**
   * Quit: end every live session the way its adapter ends it, without waiting for the link. An agent
   * whose console close is its graceful exit is hung up and nothing is typed into it. Any other gets
   * its exit keys, with their pauses, and a kill once the keys and the grace have had their time.
   */
  private suspendAll(params: SuspendAllParams): { suspended: number; ignored: boolean } {
    if (params.ownerEpoch !== this.ownerEpoch) {
      this.log(`ignored a suspendAll for epoch ${params.ownerEpoch}, the owner epoch is ${this.ownerEpoch}`);
      return { suspended: 0, ignored: true };
    }
    const plans = new Map(params.sessions.map((plan) => [plan.sessionId, plan]));
    let suspended = 0;
    // A spawn still starting has no ledger entry yet: it is ended the moment it exists.
    for (const pending of this.pendingSpawns.values()) {
      if (pending.ended) continue;
      pending.ended = true;
      suspended += 1;
    }
    for (const entry of this.ledger.values()) {
      if (!entry.alive) continue;
      suspended += 1;
      const plan = plans.get(entry.sessionId);
      const steps = plan?.exitSequence ?? entry.exitSequence;
      const kill = (): void => {
        if (entry.alive) this.core.handleCommand({ type: 'kill', ptyId: entry.corePtyId });
      };
      if (plan?.consoleCloseIsGraceful === true || steps.length === 0) {
        kill();
        continue;
      }
      writeExitSteps((data) => this.core.handleCommand({ type: 'write', ptyId: entry.corePtyId, data }), steps);
      const pauses = steps.reduce<number>((total, step) => total + (typeof step === 'string' ? 0 : step.delayMs), 0);
      setTimeout(kill, pauses + EXIT_GRACE_MS).unref?.();
    }
    return { suspended, ignored: false };
  }

  /**
   * A spawn's shell and environment as this host should have them. The app cannot know either: main's
   * environment is another machine's and never reaches a host, so a PTY starts from the daemon's own
   * (minus the ssh session that started it), with the spawn's variables on top.
   */
  private prepareSpawn(params: PtyHostSpawnParams): PtyHostSpawnParams {
    const baseEnv = this.options.baseEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(baseEnv)) {
      if (value === undefined) continue;
      if (SESSION_ENV_NAMES.has(name) || SESSION_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      env[name] = value;
    }
    const wantsLoginShell = params.file === HOST_LOGIN_SHELL;
    const shell = this.hostInfo().shellPath;
    return {
      ...params,
      file: wantsLoginShell ? shell : params.file,
      args: wantsLoginShell ? [...loginShellArgsFor(shell), ...params.args] : params.args,
      env: { ...env, ...params.env },
    };
  }

  /** The folder holding every installed version (`~/.kangentic/host`), or null when this run is not from one. */
  private versionsRoot(): string | null {
    return this.options.programDirectory ? path.dirname(path.resolve(this.options.programDirectory)) : null;
  }

  private runningVersion(): string | null {
    return this.options.programDirectory ? path.basename(path.resolve(this.options.programDirectory)) : null;
  }

  private async programInfo(): Promise<HostProgramInfo> {
    const root = this.versionsRoot();
    return {
      version: this.runningVersion(),
      startedAt: this.startedAt,
      liveSessions: [...this.ledger.values()].filter((entry) => entry.alive).length + [...this.pendingSpawns.values()].filter((pending) => !pending.ended).length,
      installedVersions: root ? (await listInstalledVersions(root)).map((installed) => installed.version) : [],
    };
  }

  private async pruneVersions(params: { keep: string[]; olderThanDays: number }): Promise<{ removed: string[] }> {
    const root = this.versionsRoot();
    const running = this.runningVersion();
    if (!root || !running) return { removed: [] };
    const removed = await pruneOldVersions({
      root,
      keep: new Set([...params.keep, running]),
      olderThanDays: params.olderThanDays,
      nowMs: Date.now(),
    });
    if (removed.length > 0) this.log(`pruned program versions: ${removed.join(', ')}`);
    return { removed };
  }

  private hostInfo(): HostInfo {
    const shellPath = (this.options.baseEnv ?? process.env).SHELL || '/bin/sh';
    return {
      home: path.resolve(this.options.homeDirectory ?? os.homedir()),
      shellPath,
      shellName: path.basename(shellPath).toLowerCase(),
    };
  }

  /** A path the app named, resolved and held beneath the user's home. Anything outside it is refused. */
  private homePath(requested: string): string {
    const home = path.resolve(this.options.homeDirectory ?? os.homedir());
    const resolved = path.resolve(requested);
    if (!path.isAbsolute(requested) || !isBeneath(home, resolved)) {
      throw new Error(`${requested} is not inside the home folder of this host, so it was not touched`);
    }
    return resolved;
  }

  private async jsonPatch(request: JsonPatchRequest): Promise<JsonPatchResult> {
    return patchJsonFile({
      path: this.homePath(request.path),
      ops: request.ops,
      ...(request.lockDirectory ? { lockDirectory: this.homePath(request.lockDirectory) } : {}),
    });
  }

  private async writeFiles(request: { files: HostFileWrite[]; directories?: string[] }): Promise<HostWriteResult> {
    const { files } = request;
    // Checked before anything is made, so a refused path touches nothing.
    const requestedTargets = files.map((file) => this.homePath(file.path));
    const directories = (request.directories ?? []).map((directory) => this.homePath(directory));
    for (const directory of directories) await fs.mkdir(directory, { recursive: true });
    const conflicts: string[] = [];
    let written = 0;
    for (const [index, file] of files.entries()) {
      // A symlink to a file in a dotfiles repo stays a symlink: the new text goes to the file it points at,
      // when that is still beneath the home, so the link is never replaced by a plain copy.
      const target = file.expect === null ? requestedTargets[index] : await this.followLinkWithinHome(requestedTargets[index]);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const mode = await this.modeToWrite(target, file);
      // Beside the file, then renamed in: a reader never sees half a settings file.
      const staging = `${target}.${process.pid}.${this.nextStagingSuffix++}.tmp`;
      try {
        await fs.writeFile(staging, file.content, { encoding: 'utf8', mode });
        await fs.chmod(staging, mode);
        if (file.expect === null) {
          // Linking the completed file publishes it only while the destination has no entry.
          try {
            await fs.link(staging, target);
            written += 1;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST') {
              conflicts.push(file.path);
            } else if (code !== undefined && HARD_LINK_UNSUPPORTED_CODES.has(code)) {
              // A home on a file system with no hard links (some FUSE and SMB mounts) gets the rename this
              // method always used: a reader still never sees half a file, and only the gap between the last
              // look and the rename lets another entry land first.
              if (hasEntry(target)) {
                conflicts.push(file.path);
              } else {
                await fs.rename(staging, target);
                written += 1;
              }
            } else {
              throw error;
            }
          } finally {
            // report-ok: a staging file left behind does not invalidate an already-published file.
            await fs.rm(staging, { force: true }).catch(() => undefined);
          }
          continue;
        }
        // The last look before the swap, with nothing awaited between it and the rename call, so a write
        // from another session or the user can only land in the gap of a few microseconds.
        if (file.expect !== undefined && readCurrentText(target) !== file.expect) {
          conflicts.push(file.path);
          // report-ok: runs on the host, which cannot report; a staging file that will not go
          // stays on the host's disk, and the conflict still goes back in the reply.
          await fs.rm(staging, { force: true }).catch(() => undefined);
          continue;
        }
        await fs.rename(staging, target);
        written += 1;
      } catch (error) {
        // A failed rename (the target is a folder, the disk is full) leaves no copy of a settings file behind.
        // report-ok: runs on the host, which cannot report; the write's own error is thrown next
        // and reaches main in the reply, and a staging file that will not go stays on the host.
        await fs.rm(staging, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    return conflicts.length > 0 ? { written, conflicts } : { written };
  }

  /** The file a symlink at `target` points at when that lies beneath the home; otherwise `target` itself. */
  private async followLinkWithinHome(target: string): Promise<string> {
    try {
      const stat = await fs.lstat(target);
      if (!stat.isSymbolicLink()) return target;
      const real = await fs.realpath(target);
      // Against the home's own real path: on a host whose /home is itself a link, every real path lies
      // outside the home as it was named, and the link would be replaced by a plain copy.
      const home = await fs.realpath(path.resolve(this.options.homeDirectory ?? os.homedir()));
      return isBeneath(home, real) ? real : target;
    } catch {
      // report-ok: runs on the host, which cannot report; not there or a dangling link, so the path
      // as named is used, and the write that follows carries any real failure in its reply.
      return target;
    }
  }

  private async modeToWrite(target: string, file: HostFileWrite): Promise<number> {
    const requested = file.mode ?? 0o600;
    if (!file.keepExistingMode) return requested;
    try {
      return (await fs.stat(target)).mode & 0o777;
    } catch {
      // report-ok: runs on the host, which cannot report; a file that is not there yet has no mode
      // to keep, so the requested one is used.
      return requested;
    }
  }

  private async readFile(request: { path: string; maxBytes?: number }): Promise<{ exists: boolean; content: string | null }> {
    const target = this.homePath(request.path);
    try {
      const buffer = await fs.readFile(target);
      return { exists: true, content: buffer.subarray(0, Math.min(request.maxBytes ?? MAX_READ_BYTES, MAX_READ_BYTES)).toString('utf8') };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, content: null };
      throw error;
    }
  }

  /**
   * Remove files, each checked first to lie beneath the home and not to be a folder, so a refused path removes
   * nothing. A folder is refused, not emptied. A path `expect` names goes only while it holds that text: the same
   * last look a write takes before its swap, with nothing awaited between it and the unlink.
   */
  private async removeFiles(paths: string[], expect?: Record<string, string>): Promise<{ removed: number; conflicts?: string[] }> {
    const targets = paths.map((requested) => this.homePath(requested));
    for (const target of targets) {
      const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat?.isDirectory()) throw new Error(`${target} is a folder, and only files are removed here`);
    }
    const conflicts: string[] = [];
    let removed = 0;
    for (const [index, target] of targets.entries()) {
      try {
        const expected = expect?.[paths[index]];
        if (expected !== undefined && readCurrentText(target) !== expected) {
          conflicts.push(paths[index]);
          continue;
        }
        await fs.unlink(target);
        removed += 1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
    }
    return conflicts.length > 0 ? { removed, conflicts } : { removed };
  }

  /** Remove folders with nothing in them, in the order given. Anything else (not empty, not there) is left as it is. */
  private async removeEmptyDirectories(paths: string[]): Promise<{ removed: number }> {
    const targets = paths.map((requested) => this.homePath(requested));
    let removed = 0;
    for (const target of targets) {
      try {
        await fs.rmdir(target);
        removed += 1;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') continue;
        throw error;
      }
    }
    return { removed };
  }

  private async runCommand(request: HostCommandRequest): Promise<HostCommandResult> {
    const home = this.hostInfo().home;
    // Checked before anything starts: a folder outside the home is refused, not run in.
    const cwd = request.cwd ? this.homePath(request.cwd) : home;
    const baseEnv: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(this.options.baseEnv ?? process.env)) {
      if (SESSION_ENV_NAMES.has(name) || SESSION_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      baseEnv[name] = value;
    }
    return runHostCommand(request, { shellPath: this.hostInfo().shellPath, cwd, baseEnv });
  }

  private async pathPresence(paths: string[]): Promise<Array<'present' | 'absent'>> {
    return Promise.all(paths.map(async (requested) => {
      try {
        await fs.access(this.homePath(requested));
        return 'present' as const;
      } catch (error) {
        // A refusal to look is not an answer: only a path that is not there is absent.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent' as const;
        throw error;
      }
    }));
  }

  private rebind(sessionId: string, wirePtyId: number): { ok: boolean } {
    const entry = this.ledger.get(sessionId);
    if (!entry) return { ok: false };
    const previousWire = this.coreToWire.get(entry.corePtyId);
    if (previousWire !== undefined) this.wireToCore.delete(previousWire);
    this.wireToCore.set(wirePtyId, entry.corePtyId);
    this.coreToWire.set(entry.corePtyId, wirePtyId);
    return { ok: true };
  }
}
