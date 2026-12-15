/**
 * The pty host's front door when it also holds SSH links (#913). One renderer port serves every
 * terminal, local and remote (a `MessagePortMain` belongs to one process), so the link hub runs in
 * the pty host process beside the core and this router sends each command and request where its
 * PTY or session lives:
 *
 * - A spawn that names a host, and everything that follows its PTY or session, goes to the hub.
 * - Focus and tap commands go to both: every host needs to hear what a renderer shows.
 * - A remote session's activity goes to its host, and to the core's App Nap hold. This process carries
 *   that agent's terminal, so macOS must not nap it while the agent works (Sentry DESKTOP-43).
 * - Everything else is the core's, exactly as before. A local-only deployment never builds a router.
 *
 * The core and the hub stay unaware of each other. Imports nothing of electron.
 */

import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { ActivityState } from '../../shared/types';
import type { PtyHostCommand, PtyHostEvent, PtyHostMethod, PtyHostRequestMap, RendererPort } from '../pty/host/protocol';
import { HostHandledErrors } from '../pty/host/host-handled-error';
import type { PtyHostRequestOptions } from '../pty/host/pty-host-client';
import { commandRoute } from './host-routes';
import { HOST_NOT_CONNECTED_SENTENCE, HostUnreachableError, LinkHub } from './link/link-hub';
import { PortForwarder, type PortForwarderOptions } from './link/port-forward';
import { openSshStream } from './link/ssh-connection';
import type { HelperMethod, RemoteHostConnection, RemoteHostRequest, RemoteRequestParams } from './protocol/messages';

/** What the router needs of the local core. `PtyHostCore` has all of it. */
export interface RoutedCore {
  handleCommand(command: PtyHostCommand): void;
  handleRequest<M extends PtyHostMethod>(method: M, params: PtyHostRequestMap[M]['params']): PtyHostRequestMap[M]['result'] | Promise<PtyHostRequestMap[M]['result']>;
  attachRendererPort(rendererId: number, port: RendererPort): void;
  /** An agent on a host changed activity; this process holds its App Nap activity for it as for a local one. */
  noteRemoteActivity(sessionId: string, activity: ActivityState): void;
  /** That agent ended, or its session is no longer reached from here. */
  noteRemoteSessionEnded(sessionId: string): void;
  readonly liveChildCount: number;
}

export interface HostRouterOptions {
  core: RoutedCore;
  /** Where the hub's events go: the same channel as the core's. */
  emit: (event: PtyHostEvent) => void;
  /** Dials a host. A test swaps it for an in-memory stream. */
  connectTo?: (connection: RemoteHostConnection) => () => Promise<Duplex>;
  log?: (line: string) => void;
  /** Overrides how soon a lost link redials, for a test. */
  reconnect?: { initialDelayMs?: number; maxDelayMs?: number };
  /** Overrides how forwards start and are probed, for a test. */
  forwarding?: Partial<Omit<PortForwarderOptions, 'requestListening'>>;
}

function sshConnectionFor(connection: RemoteHostConnection): () => Promise<Duplex> {
  return async () => openSshStream({ sshPath: connection.sshPath, args: connection.args, remoteCommand: connection.remoteCommand });
}

export class HostRouter {
  readonly hub = new LinkHub();
  /** Carries a host's dev-server ports to this computer; started beside the links, ended with them. */
  readonly forwarder: PortForwarder;
  private readonly core: RoutedCore;
  private readonly connectTo: (connection: RemoteHostConnection) => () => Promise<Duplex>;
  /** One per process start, so a restarted host's PTY ids are never mistaken for the last run's. */
  private readonly bootId = randomUUID();

  constructor(private readonly options: HostRouterOptions) {
    this.core = options.core;
    this.connectTo = options.connectTo ?? sshConnectionFor;
    this.forwarder = new PortForwarder({
      requestListening: async (hostId) => {
        const link = this.hub.linkOf(hostId);
        if (!link) throw new HostUnreachableError(hostId, HOST_NOT_CONNECTED_SENTENCE);
        return (await link.requestHelper('listeningPorts', {})).ports;
      },
      log: (line) => options.log?.(`[forward] ${line}`),
      // This process cannot report, so a poll that failed for a reason other than a drop
      // goes to main as a fixed code, on the channel the core's own relay uses.
      handledErrors: new HostHandledErrors(options.emit),
      ...options.forwarding,
    });
    this.hub.setEventListener((event) => {
      if (event.type === 'remoteLink') this.forwarder.linkState(event.hostId, event.state);
      options.emit(event);
    });
    this.hub.setSessionEndedListener((sessionId) => this.core.noteRemoteSessionEnded(sessionId));
  }

  /** The PTYs the core still runs. A link has nothing to finish at a quit: it lets go and the host's agents stay. */
  get liveChildCount(): number {
    return this.core.liveChildCount;
  }

  attachRendererPort(rendererId: number, port: RendererPort): void {
    this.core.attachRendererPort(rendererId, port);
    this.hub.attachRendererPort(rendererId, port);
  }

  handleCommand(command: PtyHostCommand): void {
    const route = commandRoute(command);
    if (route === 'every-host' || route === 'core-and-session') {
      this.core.handleCommand(command);
      this.hub.post(command);
      return;
    }
    if (this.hub.ownsCommand(command)) {
      this.hub.post(command);
      // Only while its PTY lives. Activity main reads out of a dead agent's last hook records would
      // otherwise begin a hold that nothing ends.
      if (command.type === 'setActivity' && this.hub.hasLivePty(command.sessionId)) {
        this.core.noteRemoteActivity(command.sessionId, command.activity);
      }
      return;
    }
    this.core.handleCommand(command);
  }

  handleRequest<M extends PtyHostMethod>(method: M, params: PtyHostRequestMap[M]['params'], options?: PtyHostRequestOptions<PtyHostRequestMap[M]['result']>): Promise<PtyHostRequestMap[M]['result']> {
    if (method === 'remote') return this.handleRemote(params as RemoteHostRequest) as Promise<PtyHostRequestMap[M]['result']>;
    if (this.hub.ownsRequest(method, params)) return this.hub.request(method, params, options);
    return Promise.resolve(this.core.handleRequest(method, params));
  }

  /**
   * The app is quitting. The core is told to shut down and each link lets go of its host, whose agents
   * keep running there. The host process stays up until the core's PTYs are done, or the bound passes.
   */
  beginShutdown(): void {
    this.core.handleCommand({ type: 'shutdown' });
    this.hub.shutdown();
    this.forwarder.dispose();
  }

  private async handleRemote(request: RemoteHostRequest): Promise<unknown> {
    switch (request.op) {
      case 'addHost':
        this.hub.addHost(request.hostId, {
          identity: { installId: request.connection.installId, bootId: this.bootId, label: request.connection.label },
          connect: this.connectTo(request.connection),
          reconnect: this.options.reconnect,
          log: (line) => this.options.log?.(`[ssh ${request.hostId.slice(0, 8)}] ${line}`),
        }, request.sessions ?? []);
        this.forwarder.addHost(request.hostId, request.connection);
        return { ok: true };
      case 'removeHost':
        this.forwarder.removeHost(request.hostId);
        this.hub.removeHost(request.hostId);
        return { ok: true };
      case 'adopt':
        return this.hub.adopt(request.hostId, request.sessions);
      case 'setForwards':
        this.forwarder.setPorts(request.hostId, request.ports);
        return { ok: true };
      case 'listForwards':
        return this.forwarder.list(request.hostId);
      case 'helper': {
        const link = this.hub.linkOf(request.hostId);
        if (!link) throw new HostUnreachableError(request.hostId, HOST_NOT_CONNECTED_SENTENCE);
        const params = request.params as RemoteRequestParams<HelperMethod>;
        return request.raw
          ? link.requestHelperRaw(request.method as HelperMethod, params, Buffer.from(request.raw), request.timeoutMs)
          : link.requestHelper(request.method as HelperMethod, params, request.timeoutMs);
      }
      default: {
        const unknownOperation: never = request;
        throw new Error(`unknown remote operation: ${JSON.stringify(unknownOperation)}`);
      }
    }
  }
}
