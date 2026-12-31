/**
 * Kangentic in-process MCP HTTP server.
 *
 * Hosts the kangentic_* MCP tools directly inside Electron main via
 * Node's built-in `http` module + `@modelcontextprotocol/sdk` Streamable
 * HTTP transport. Tool handlers run synchronously against the project
 * DB via the `commandHandlers` map -- no subprocess, no file bridge,
 * no offset tracking.
 *
 * URL shape: http://127.0.0.1:<port>/mcp/<projectId>[/<callerSessionId>]
 *       The optional third segment identifies WHICH session is calling. It is
 *       stamped into that session's own mcp.json at spawn, so it is correct by
 *       construction and not settable through any tool parameter. It is not a
 *       cryptographic identity: the bearer token is shared per launch and the
 *       segment is not validated, so a process holding the token can dial any
 *       id (see caller-url.ts). A Command Terminal's own config carries it
 *       too (`transient-sessions.ts`). Absent for a human-driven client or the
 *       per-project `.kangentic/mcp-config.json`; steering then degrades to an
 *       unattributed caller rather than refusing.
 * Auth: random per-launch token, validated via the `X-Kangentic-Token` header
 *       or `Authorization: Bearer`
 * Bind: 127.0.0.1 by default -- loopback skips Windows Defender Firewall
 *       prompts and is unreachable from other machines. A user can widen
 *       this by hand-editing `mcpServer.bindAddress` in the global
 *       config.json (there is no Settings UI for it) to expose the server
 *       on a LAN/VPN interface; `mcpServer.callbackHost` is allowlisted
 *       alongside it so a real external request is not rejected by
 *       DNS-rebinding protection. Both are opt-in and read once at
 *       startup. `urlForProject`/`baseUrl` always stay loopback, which
 *       keeps local consumers working for the default and for a wildcard
 *       bind ('0.0.0.0' / '::' bind loopback too). A bind to one SPECIFIC
 *       non-loopback interface does NOT bind loopback, so local agents
 *       would get an unreachable URL - see docs/integrations/mcp-server/how-it-works.md's Network
 *       Access section.
 *
 * Tool registrations live under ./mcp-http/, one `register*Tools` file per
 * family - see the `register*Tools` imports below for the current set rather
 * than an enumeration here, which drifts every time a family is added.
 * `handler-helpers.ts` holds the shared runHandler/callHandler + TaskCounter
 * primitives, and `session-send.ts` the delivery coordinator behind
 * `steering-tools.ts`.
 */
import { createServer, type IncomingHttpHeaders, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { makeTaskCounter, type TaskCounter } from './mcp-http/handler-helpers';
import { registerTaskTools } from './mcp-http/task-tools';
import { registerProfileTools } from './mcp-http/profile-tools';
import { registerPromptTools } from './mcp-http/prompt-tools';
import { registerAutomationTools } from './mcp-http/automation-tools';
import { registerWorkflowTools } from './mcp-http/workflow-tools';
import { registerSessionTools } from './mcp-http/session-tools';
import { registerProjectTools } from './mcp-http/project-tools';
import { registerBoardTools } from './mcp-http/board-tools';
import { registerGroupTools } from './mcp-http/group-tools';
import { registerSearchTools } from './mcp-http/search-tools';
import { isAnswerCaller, workflowIdOfCaller } from './mcp-http/caller-url';
import { scopeServerToWorkflowAgent } from './mcp-http/workflow-agent-scope';
import { mcpRequestReporter, mcpToolCallerOf, withToolReporting } from './mcp-http/tool-reporting';
import { registerDiagnosticsTools } from './mcp-http/diagnostics-tools';
import { registerArtifactTools } from './mcp-http/artifact-tools';
import { registerUsageTools } from './mcp-http/usage-tools';
import { resolveMcpCaller, resolveCallerTaskId, callerBrowserOwner } from './mcp-http/caller-task';
import { browserCaptureDirectory, captureCopiesFolder, copiesInlineCaptures, deliverCapture, fetchFilesFromHost } from './mcp-http/browser-capture-file';
import {
  registerBrowserTools,
  type AutomationConfigReader,
  type BrowserToolDependencies,
} from './mcp-http/browser-tools';
import {
  registerSteeringTools,
  type HeldMessageHolder,
  type TaskResumer,
  type SteeringToolDependencies,
  type SteeringSessionLookup,
} from './mcp-http/steering-tools';
import { registerTurnWaitTools } from './mcp-http/turn-wait-tools';
import type { TurnWaitEngine } from './mcp-http/turn-wait';
import {
  registerBackgroundShellTools,
  type BackgroundShellServiceMarker,
  type BackgroundShellToolDependencies,
} from './mcp-http/background-shell-tools';
import { registerShellPaneTools, type ShellPaneOutputReader, type ShellPaneToolDependencies } from './mcp-http/shell-pane-tools';
import {
  createSessionSendCoordinator,
  type SessionSendCoordinator,
  type SessionSendSessionManager,
  type SessionSendTerminalSubmit,
} from './mcp-http/session-send';
import { registerDevtoolsMcpTools } from '../../devtools/mcp/register';
import { buildServerInstructions } from './mcp-http/server-instructions';
import type { DesignAgentGateway } from '../artifacts/design-agent-send';
import { designRoleOf, type DesignRole } from '../artifacts/design-roles';
import { logMcpToolArguments, createToolArgumentNotices, type ToolArgumentNotices } from './mcp-http/tool-call-logging';
import { trackFeatureUsed } from '../analytics/usage';
import type { RequestResolver } from './mcp-http/project-resolver';

const SERVER_NAME = 'kangentic';
const SERVER_VERSION = '1.0.0';

/**
 * Builds a `RequestResolver` bound to the given URL-path project. The
 * HTTP server calls this once per request -- main process owns the
 * project lifecycle and provides the factory at startup time.
 *
 * Returning null causes the server to respond 404 (unknown project, or
 * MCP server globally disabled, etc.). A non-null resolver exposes the
 * URL-path project as its default context and can also build contexts
 * for any other project on demand (used by tools that accept an
 * optional `project` argument).
 */
export type ProjectContextFactory = (projectId: string) => RequestResolver | null;

/** Network config for the MCP HTTP server, read once at startup. */
export interface McpServerNetworkConfig {
  /** Interface to bind. Default '127.0.0.1' (loopback only). */
  bindAddress: string;
  /**
   * Host allowlisted alongside `bindAddress` for DNS-rebinding protection (see
   * `buildAllowedHosts`), so a legitimate LAN/VPN request naming this host in its `Host`
   * header is not rejected. There is no delivery mechanism that reads this to build a URL
   * for an external client - the user reads their own reachable address from
   * `.kangentic/mcp-config.json` (already written for every project) and substitutes it
   * for that file's `127.0.0.1`.
   */
  callbackHost?: string;
}

export interface McpHttpServerHandle {
  /** Full URL with port substituted in. Pass to claude --mcp-config or write into mcp.json. */
  baseUrl: string;
  /** Random per-launch token. Clients must send it as `X-Kangentic-Token`. */
  token: string;
  /** Build a project-scoped URL for the given project ID. */
  urlForProject(projectId: string): string;
  /** Synchronously stop accepting new connections and close the server. */
  close(): void;
}

/**
 * The folder a session's agent works in, where a browser tool's saveToFile
 * writes (`browserCaptureDirectory`). The command's cwd, not the PTY's: a
 * shell that started in the home folder (a UNC path under cmd) moves into it.
 */
interface BrowserCaptureSessionLookup {
  getSessionCommandCwd(sessionId: string): string | undefined;
}

/**
 * Main-process singletons the steering tools need. `CommandContext` carries
 * only the project DB and board callbacks, so these are threaded in at
 * registration time instead (the `browser-tools.ts` precedent). Read lazily
 * per request because the MCP server starts before `createWindow`, so the IPC
 * context does not exist yet at `startMcpHttpServer` time.
 */
export interface McpSteeringContext {
  sessionManager: SessionSendSessionManager & SteeringSessionLookup & BackgroundShellServiceMarker & BrowserCaptureSessionLookup & ShellPaneOutputReader & TurnWaitEngine;
  terminalSubmit: SessionSendTerminalSubmit;
  /** Hold a message for a task with no running agent (src/main/held-messages). */
  holdTaskMessage: HeldMessageHolder;
  /** Resume a paused task at the owner's request (src/main/ipc/handlers/session-resume-for-agent.ts). */
  resumeTask: TaskResumer;
  /** Reach a task's Design agent, and say whether a project has one set (src/main/artifacts/design-agent-send.ts). */
  designAgent: DesignAgentGateway;
}

export type SteeringContextReader = () => McpSteeringContext | null;

/**
 * Start the HTTP server. Resolves once it's listening; the OS picks a
 * free port via `.listen(0)`.
 */
export async function startMcpHttpServer(
  buildContext: ProjectContextFactory,
  getBrowserAutomationConfig: AutomationConfigReader,
  networkConfig: McpServerNetworkConfig,
  getSteeringContext: SteeringContextReader = () => null,
): Promise<McpHttpServerHandle> {
  const token = randomBytes(32).toString('hex');
  const expectedTokenBuffer = Buffer.from(token, 'utf-8');
  const taskCounter = makeTaskCounter();

  // One coordinator per server launch (its rate-limit windows, steer-chain
  // depths and pending deferred deliveries are launch-scoped state), built on
  // first use because the IPC context does not exist yet at startup.
  let sessionSendCoordinator: SessionSendCoordinator | null = null;
  const resolveSteering = (projectId: string, callerSessionId?: string): SteeringToolDependencies | null => {
    const steeringContext = getSteeringContext();
    if (!steeringContext) return null;
    // Who draws a design here (#1449): read from the calling session and the project's setting,
    // once per request, never from an agent's name. It words the send, the artifact tools and
    // the instructions alike. A session with no task of its own (a Command Terminal, a workflow
    // agent, a client with no session) asks a task's own agent for its designs (#1501).
    const designRole = designRoleOf({
      isDesignAgent: Boolean(callerSessionId && steeringContext.sessionManager.getDesignAgentFor?.(callerSessionId)),
      designAgentSet: steeringContext.designAgent.isSet(projectId),
      hasOwnTask: resolveCallerTaskId({ callerSessionId, sessions: steeringContext.sessionManager }) !== undefined,
    });
    if (!sessionSendCoordinator) {
      sessionSendCoordinator = createSessionSendCoordinator({
        sessionManager: steeringContext.sessionManager,
        terminalSubmit: steeringContext.terminalSubmit,
      });
    }
    return {
      coordinator: sessionSendCoordinator,
      sessions: steeringContext.sessionManager,
      holdTaskMessage: steeringContext.holdTaskMessage,
      resumeTask: steeringContext.resumeTask,
      designAgent: steeringContext.designAgent,
      designRole,
      callerSessionId,
      engine: steeringContext.sessionManager,
    };
  };

  // Caller scope for the browser family. Mirrors resolveSteering: both read the
  // same parseMcpRequestPath result, so the two cannot disagree about who is
  // calling. projectId is always present (buildContext already 404'd an unknown
  // one); the session lookup is read lazily for the same reason as above.
  const resolveBrowser = (
    projectId: string,
    callerSessionId: string | undefined,
    projectPath: () => string | null,
  ): BrowserToolDependencies => {
    const sessionManager = getSteeringContext()?.sessionManager ?? null;
    // Where saveToFile writes: a Kangentic folder inside the caller's own
    // working directory, so it can Read the file back without a prompt.
    // Read only when a tool saves.
    const captureDirectory = (): string => browserCaptureDirectory({
      projectPath: projectPath(),
      callerSessionId,
      sessionCwd: callerSessionId ? sessionManager?.getSessionCommandCwd(callerSessionId) ?? null : null,
      projectId,
    });
    return {
      projectId,
      callerSessionId,
      captureDirectory,
      // Every screenshot's copy goes to a copies folder inside it, on a project on this computer.
      captureCopyDirectory: () => (copiesInlineCaptures(projectPath()) ? captureCopiesFolder(captureDirectory()) : null),
      deliverCapture: (saved) => deliverCapture(saved, projectPath()),
      fetchDroppedFiles: (paths, directory) => fetchFilesFromHost(paths, directory, projectPath()),
      // A narrow adapter over SessionManager: these tools only need to resolve
      // the caller's own task, or its Command Terminal's slot. The lane's
      // cookie jar is keyed by that owner, so no worktree path lookup is
      // needed here.
      sessions: sessionManager && {
        // A Design agent (#1370) runs under a made-up task id of its own; it acts as the task it
        // designs for, so its port defaults and workflow lock are that task's. Its browser is its
        // own hidden page (#1517), which `getDesignAgentFor` below is what tells apart.
        getSessionTaskId: (sessionId: string) =>
          sessionManager.getDesignAgentFor?.(sessionId) ?? sessionManager.getSessionTaskId(sessionId),
        getDesignAgentFor: (sessionId: string) => sessionManager.getDesignAgentFor?.(sessionId),
        getCommandTerminalSlot: (sessionId: string) => sessionManager.getCommandTerminalSlot?.(sessionId),
        getCommandTerminalName: (projectId: string, slot: string) => sessionManager.getCommandTerminalName?.(projectId, slot),
      },
    };
  };

  // Caller scope for kangentic_mark_background_service: the caller marks only
  // its own session's shells, so a connection that names no session (a client
  // outside Kangentic) is not offered the tool at all, nor is
  // a session whose agent does not report background commands (task #859),
  // since nothing would ever start a shell for a mark to act on. Null before
  // the IPC context exists, which is strictly before any agent could have
  // started a shell.
  const resolveBackgroundShells = (callerSessionId?: string): BackgroundShellToolDependencies | null => {
    if (!callerSessionId) return null;
    const sessionManager = getSteeringContext()?.sessionManager ?? null;
    if (!sessionManager) return null;
    if (!sessionManager.reportsBackgroundCommands(callerSessionId)) return null;
    return { sessions: sessionManager, callerSessionId };
  };

  // The shell pane read (#1302): the caller's own shell, found in the live
  // registry. Null before the IPC context exists, when no shell can be open.
  const resolveShellPanes = (projectId: string): ShellPaneToolDependencies | null => {
    const sessionManager = getSteeringContext()?.sessionManager ?? null;
    if (!sessionManager) return null;
    return { projectId, sessions: sessionManager };
  };

  const httpServer: Server = createServer((req, res) => {
    handleHttpRequest(req, res, expectedTokenBuffer, buildContext, taskCounter, getBrowserAutomationConfig, networkConfig, resolveSteering, resolveBrowser, resolveBackgroundShells, resolveShellPanes)
      .catch((error) => {
        console.error('[mcp-http] Request handler crashed:', error);
        // A client that disconnected (ECONNRESET, EPIPE, ERR_STREAM_*) is skipped by the reporter.
        mcpRequestReporter.report(error, { tags: { stage: 'request' } });
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end();
        } else if (!res.writableEnded) {
          res.end();
        }
      });
  });

  // Permanent error listener so any post-listen server-level errors (e.g.,
  // EMFILE under heavy load, EADDRINUSE if a stale binding lingers) get
  // logged instead of crashing main with an unhandled "error" event.
  httpServer.on('error', (error) => {
    console.error('[mcp-http] Server error:', error);
  });

  // Bind the configured interface. Default '127.0.0.1' - NOT 'localhost'
  // (which can resolve to ::1 on IPv6-preferring systems and miss the
  // 127.0.0.1 binding) and NOT '0.0.0.0' unless the user explicitly opts
  // in by hand-editing config.json (widening the bind triggers a Windows
  // Defender Firewall prompt and makes the port LAN-reachable). Loopback
  // v4 works identically on Windows, macOS, and Linux.
  const bindAddress = networkConfig.bindAddress;
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, bindAddress, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  if (!address || typeof address === 'string') {
    httpServer.close();
    throw new Error('[mcp-http] Failed to obtain HTTP server address after listen()');
  }
  // baseUrl / urlForProject stay on loopback regardless of bindAddress. That
  // holds for the default and for a wildcard bind ('0.0.0.0' / '::' bind
  // loopback too), so every locally-spawned agent still reaches the server
  // over 127.0.0.1. Known limitation: it does NOT hold for a bind to one
  // specific non-loopback interface, which leaves loopback unbound and hands
  // every local agent a URL nothing is listening on.
  const baseUrl = `http://127.0.0.1:${address.port}/mcp`;

  console.log(`[mcp-http] Listening on ${baseUrl} (bind ${bindAddress})`);

  return {
    baseUrl,
    token,
    urlForProject: (projectId: string) => `${baseUrl}/${projectId}`,
    close: () => {
      // Detach the SessionManager listeners the coordinator holds before the
      // socket teardown, so a shutdown never leaves a live 'activity'/'exit'
      // subscriber pointing at a disposed server.
      sessionSendCoordinator?.dispose();
      sessionSendCoordinator = null;
      closeMcpHttpServerSafely(httpServer);
    },
  };
}

/**
 * Synchronous, best-effort shutdown for the MCP HTTP server.
 *
 * Terminates keep-alive sockets via `closeAllConnections()` BEFORE calling
 * `close()`. Without that order, an attached agent holding an idle
 * keep-alive against the MCP endpoint keeps the underlying socket alive
 * past Electron's 6s hard-failsafe and the main process becomes a zombie.
 *
 * Only invoked from the synchronous shutdown path, so any in-flight
 * request is going to lose its connection in under 6s anyway; this just
 * makes the truncation deterministic. closeAllConnections is Node 18.2+.
 *
 * Exported for unit-test isolation -- testing the close-handle behavior
 * via startMcpHttpServer would require booting the full MCP module graph.
 */
export function closeMcpHttpServerSafely(httpServer: Pick<Server, 'closeAllConnections' | 'close'>): void {
  try {
    httpServer.closeAllConnections();
    httpServer.close();
  } catch (error) {
    console.error('[mcp-http] close() failed:', error);
  }
}

/**
 * Parse the request path into `{ projectId, callerSessionId }`. Expected shape:
 * `/mcp/<projectId>` or, when the client is a Kangentic-spawned agent,
 * `/mcp/<projectId>/<callerSessionId>`.
 *
 * `callerSessionId` (the third segment) is OPTIONAL by design and its absence
 * is never an error: a human running `claude` outside Kangentic and the
 * per-project `.kangentic/mcp-config.json` legitimately dial the two-segment
 * form. Every agent Kangentic starts gets the third segment in the config its
 * spawn writes (`appendCallerSession`), so an absent one is a client outside
 * Kangentic, and a `kangentic_move_task` from it counts as the owner's
 * (`onTaskMove`). Steering degrades gracefully to an unattributed caller
 * rather than refusing (see caller-url.ts). A fourth-and-later segment is ignored, matching the
 * behavior before this was extracted (only segments[1]/segments[2] were ever
 * read).
 *
 * Returns null when the path does not match `/mcp/<projectId>[/...]` at all.
 *
 * Exported as a pure function for unit-test isolation, mirroring
 * `buildAllowedHosts` below - testing the URL-segment contract via a real HTTP
 * request through `startMcpHttpServer` would require booting the full MCP
 * module graph just to observe string parsing.
 */
export function parseMcpRequestPath(pathname: string): { projectId: string; callerSessionId?: string } | null {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments[0] !== 'mcp') return null;
  return { projectId: segments[1], callerSessionId: segments[2] };
}

/**
 * Build the DNS-rebinding-protection allowlist for one request. Loopback and
 * `req.socket.localPort` are always allowed. Widening `bindAddress` or
 * configuring `callbackHost` expands who can legitimately dial in, so both
 * must be allowlisted too - otherwise a real LAN/VPN request would bind
 * successfully but still get rejected by DNS-rebinding protection.
 *
 * Entries are matched by the SDK against the raw `Host` header with an exact
 * string compare, so an IPv6 literal has to be stored bracketed the way a
 * client actually sends it (`Host: [2001:db8::1]:51234`, per RFC 3986 /
 * RFC 7230). Hostnames and IPv4 literals never contain a colon, so the
 * colon test below is a safe discriminator.
 *
 * Exported as a pure function for unit-test isolation - testing this via a
 * real HTTP request through startMcpHttpServer would require booting the
 * full MCP module graph.
 */
export function buildAllowedHosts(localPort: number | string, networkConfig: McpServerNetworkConfig): string[] {
  const allowedHosts = ['127.0.0.1', `127.0.0.1:${localPort}`, 'localhost', '[::1]'];
  for (const host of [networkConfig.bindAddress, networkConfig.callbackHost]) {
    if (host && host !== '127.0.0.1') {
      const hostAsSentInHeader = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
      allowedHosts.push(hostAsSentInHeader, `${hostAsSentInHeader}:${localPort}`);
    }
  }
  return allowedHosts;
}

/**
 * Build a fully-configured per-request McpServer: instructions + every tool
 * family registered. Exported so the registration and policy gating are
 * unit-testable without booting the HTTP server.
 *
 * The kangentic_browser_* family is registered (and its instructions section
 * emitted) ONLY when browser automation is enabled in settings. When it is off,
 * every CDP-driving browser tool is already blocked by the withGuest capability
 * gate, and the one non-gated tool (kangentic_browser_list_panes) could only
 * report panes the agent cannot act on, so advertising the 27 unusable tools
 * would add about 14.6k tokens of dead schema to the context of an agent that
 * loads every schema (Gemini CLI; 52,720 schema bytes on 2026-12-17, at the
 * bytes-per-token ratio measured 2026-12-04, #1069). The policy is read once here, per request, so a Settings toggle
 * takes effect on the next agent session.
 */
export function buildConfiguredMcpServer(
  resolver: RequestResolver,
  taskCounter: TaskCounter,
  getBrowserAutomationConfig: AutomationConfigReader,
  steering: SteeringToolDependencies | null | undefined,
  // Required, unlike `steering`: a browser tool family built without caller
  // scope is the cross-project pane leak this parameter exists to prevent, so
  // there is deliberately no way to omit it.
  browser: BrowserToolDependencies,
  // Filled in by logMcpToolArguments from the raw request body, which is the
  // only place that can still tell an absent `labels` from a deliberately
  // empty one. See the call site in handleHttpRequest for why passing it here,
  // before it is populated, is safe.
  toolArgumentNotices?: ToolArgumentNotices,
  // Null before the IPC context exists, like `steering`.
  backgroundShells?: BackgroundShellToolDependencies | null,
  // Null before the IPC context exists, like `steering`.
  shellPanes?: ShellPaneToolDependencies | null,
): McpServer {
  const browserAutomationEnabled = getBrowserAutomationConfig().enabled;
  // Before the IPC context exists no agent runs, and none has a Design agent to send to.
  const designRole: DesignRole = steering?.designRole ?? 'unset';
  // The calling agent's task, looked up once for the request: the browser
  // tools scope their default pane to it, and the move tool's workflow lock
  // lets a task's own agent move it while its workflow runs. Its session goes
  // with it, so a move that ends that session lets its turn finish first.
  // A Command Terminal resolves to no task here, by design: its registry row's
  // task id is synthetic. Its browser surface is keyed by its own owner key,
  // and so is a Design agent's, whose task stays the one it draws for.
  const caller = resolveMcpCaller(browser);
  const callerTaskId = caller.taskId;
  resolver.setCallerTask(callerTaskId ?? null);
  const browserOwner = callerBrowserOwner(browser.projectId, caller);
  const instructions = buildServerInstructions(resolver, { browserAutomationEnabled, designRole, browserOwner });
  const createdServer = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions },
  );
  // Every tool registered below reports a defect its callback throws, tagged
  // with who asked (tool-reporting.ts).
  const mcpServer = withToolReporting(createdServer, mcpToolCallerOf(caller));
  registerTaskTools(mcpServer, resolver, taskCounter, toolArgumentNotices, callerTaskId ?? null, browser.callerSessionId ?? null);
  registerProfileTools(mcpServer, resolver);
  registerPromptTools(mcpServer, resolver);
  registerAutomationTools(mcpServer, resolver, callerTaskId ?? null);
  registerWorkflowTools(mcpServer, resolver, { taskId: callerTaskId ?? null, sessionId: browser.callerSessionId ?? null });
  registerSessionTools(mcpServer, resolver, callerTaskId ?? null);
  registerProjectTools(mcpServer, resolver, browser.callerSessionId ?? null);
  registerBoardTools(mcpServer, resolver, browser.callerSessionId ?? null);
  registerGroupTools(mcpServer, resolver, browser.callerSessionId ?? null);
  registerSearchTools(mcpServer, resolver);
  registerUsageTools(mcpServer, resolver);
  registerDiagnosticsTools(mcpServer, resolver);
  // Full server only: a workflow agent has no task to save for, and the answer run is search alone.
  // The pane it saves an Original from is the caller's own, by the same owner key the browser tools take.
  registerArtifactTools(mcpServer, resolver, callerTaskId ?? null, browser.callerSessionId ?? null, { projectId: browser.projectId, browserOwner, getAutomationConfig: getBrowserAutomationConfig, captureDirectory: browser.captureDirectory, deliverCapture: browser.deliverCapture }, designRole);
  if (browserAutomationEnabled) {
    registerBrowserTools(mcpServer, getBrowserAutomationConfig, browser, browserOwner);
  }
  // Steering needs live main-process singletons. They are absent only before
  // the IPC context exists (the server starts ahead of createWindow), which is
  // strictly before any agent can be running to be steered.
  if (steering) {
    registerSteeringTools(mcpServer, resolver, steering);
    if (steering.engine) registerTurnWaitTools(mcpServer, resolver, { ...steering, engine: steering.engine });
  }
  if (backgroundShells) {
    registerBackgroundShellTools(mcpServer, backgroundShells);
  }
  if (shellPanes) {
    registerShellPaneTools(mcpServer, shellPanes, caller);
  }

  // Dev-only: register the kangentic_devtools_* tools that drive the localhost
  // inspection bridge. Production builds drop both the import (top of file) and
  // this call via `__KANGENTIC_DEV__` dead-code elimination.
  if (__KANGENTIC_DEV__) {
    // Its screenshots copy into the caller's own captures folder, as the browser tools' do.
    registerDevtoolsMcpTools(mcpServer, resolver, browser.captureCopyDirectory ?? (() => null));
  }

  return createdServer;
}

/**
 * The McpServer a Knowledge Graph answer run sees: `kangentic_search` and nothing
 * else, with instructions sized for one tool.
 *
 * Selected by the caller segment (`isAnswerCaller`), so it holds no matter how
 * the answering CLI handles permissions. The full server carries task, column,
 * backlog, session and browser tools that create, move and delete things, and
 * a question about the user's history must never reach any of them. Several
 * CLIs cannot be limited to one MCP tool from the outside, so this is the
 * guarantee rather than a flag.
 *
 * Exported so the tool list is unit-testable without booting the HTTP server.
 */
export function buildAnswerMcpServer(resolver: RequestResolver, callerSessionId?: string): McpServer {
  const mcpServer = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: 'Kangentic search over this project\'s tasks and past agent conversations. '
        + 'Call kangentic_search when the question needs work the prompt does not already cover.',
    },
  );
  // The caller rides along so the run's searches reach the Knowledge Graph trace.
  registerSearchTools(withToolReporting(mcpServer, 'answer_agent'), resolver, callerSessionId);
  return mcpServer;
}

/**
 * The McpServer a workflow's own agent sees: every read-only tool, and the tools
 * that shape its plan, bound to its own workflow (`workflow-agent-scope.ts`).
 *
 * Selected by the caller segment (`workflowIdOfCaller`). This is the guard the
 * CLI cannot override, whatever the agent: a tool that starts, deletes, moves or
 * creates board work is not registered for it. An agent whose adapter can launch
 * it read-only also has no edit or shell tools of its own. No browser or
 * steering tools, since it has no task and drives no other session.
 *
 * Exported so the tool list is unit-testable without booting the HTTP server.
 */
export function buildWorkflowAgentMcpServer(
  resolver: RequestResolver,
  taskCounter: TaskCounter,
  workflowId: string,
  toolArgumentNotices?: ToolArgumentNotices,
): McpServer {
  const instructions = `${buildServerInstructions(resolver, { browserAutomationEnabled: false, canStartWorkflows: false })}\n\n`
    + 'You are planning one workflow. The workflow tools here act on it, so leave out `workflow`. '
    + 'You can read the code and the board, and change only this workflow\'s plan.\n\n'
    // Named here because Claude Code defers MCP tools when there are many: the
    // agent sees a tool's name, not its description, until it searches, and a
    // small model went to the disk instead (#732, the preview journey).
    // Not "end your turn and come back readable": only an agent whose CLI can
    // widen its reads (`supportsReadableDirectories`) is restarted that way, and
    // the tool's reply says which case applies.
    + 'READING ANOTHER PROJECT: to read a registered project other than this workflow\'s own '
    + '(kangentic_list_projects names them), call kangentic_request_project_access with its name and do what '
    + 'its reply says: it tells you whether and when that checkout becomes readable. Do not search the disk '
    + 'for another project\'s folder.';
  const mcpServer = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions });
  const scoped = scopeServerToWorkflowAgent(withToolReporting(mcpServer, 'workflow_agent'), workflowId);
  registerTaskTools(scoped, resolver, taskCounter, toolArgumentNotices, null);
  registerProfileTools(scoped, resolver);
  registerAutomationTools(scoped, resolver);
  registerWorkflowTools(scoped, resolver);
  registerSessionTools(scoped, resolver);
  registerProjectTools(scoped, resolver);
  registerSearchTools(scoped, resolver);
  registerUsageTools(scoped, resolver);
  registerDiagnosticsTools(scoped, resolver);
  return mcpServer;
}

/**
 * The token a request presents: `X-Kangentic-Token`, or `Authorization: Bearer`
 * for a CLI that can read a token from its environment only as a bearer token
 * (Kimi Code's `bearerTokenEnvVar`, with no node to run its relay). The same
 * per-launch token either way.
 */
function presentedToken(headers: IncomingHttpHeaders): string | null {
  const header = headers['x-kangentic-token'];
  if (typeof header === 'string') return header;
  return headers.authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1] ?? null;
}

/** Validates the URL path and token, then dispatches to a per-request McpServer. */
async function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  expectedTokenBuffer: Buffer,
  buildContext: ProjectContextFactory,
  taskCounter: TaskCounter,
  getBrowserAutomationConfig: AutomationConfigReader,
  networkConfig: McpServerNetworkConfig,
  resolveSteering: (projectId: string, callerSessionId?: string) => SteeringToolDependencies | null,
  resolveBrowser: (projectId: string, callerSessionId: string | undefined, projectPath: () => string | null) => BrowserToolDependencies,
  resolveBackgroundShells: (callerSessionId?: string) => BackgroundShellToolDependencies | null,
  resolveShellPanes: (projectId: string) => ShellPaneToolDependencies | null,
): Promise<void> {
  // Token check first -- cheapest reject path. Constant-time compare so a
  // local timing oracle can't byte-by-byte recover the token. When bound to
  // loopback only (the default), this is pure belt-and-suspenders since the
  // attacker would need same-machine code execution to even try; it becomes
  // the primary defense once a user opts into a wider `bindAddress`.
  const headerToken = presentedToken(req.headers);
  if (headerToken === null) {
    res.statusCode = 401;
    res.end();
    return;
  }
  const headerTokenBuffer = Buffer.from(headerToken, 'utf-8');
  if (
    headerTokenBuffer.length !== expectedTokenBuffer.length ||
    !timingSafeEqual(headerTokenBuffer, expectedTokenBuffer)
  ) {
    res.statusCode = 401;
    res.end();
    return;
  }

  // Parse the URL path (see parseMcpRequestPath's doc comment for the shape
  // and the caller-segment-optional rationale). The SDK transport handles
  // JSON-RPC body parsing -- we just route.
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const parsedPath = parseMcpRequestPath(url.pathname);
  if (!parsedPath) {
    res.statusCode = 404;
    res.end();
    return;
  }
  const { projectId, callerSessionId } = parsedPath;

  const resolver = buildContext(projectId);
  if (!resolver) {
    res.statusCode = 404;
    res.end();
    return;
  }

  // Per-request McpServer + transport. Stateless mode, plain JSON responses
  // (no SSE), built-in DNS rebinding protection on top of the 127.0.0.1 bind
  // for belt-and-suspenders. The server is rebuilt per request so the
  // instructions (active-project name, registered-project list) and the
  // browser-tool gating reflect current DB / settings state (see
  // buildConfiguredMcpServer).
  // One notices record per request, handed to the tools now and filled in by
  // logMcpToolArguments below. The ordering holds because the fill happens
  // before `transport.handleRequest`, and JS runs the tool callbacks strictly
  // after that call begins: no tool can observe it empty.
  const toolArgumentNotices = createToolArgumentNotices();

  // A Knowledge Graph answer run gets one tool and nothing else (see
  // `buildAnswerMcpServer`), a workflow's agent the read-only and planning
  // tools (`buildWorkflowAgentMcpServer`); every other caller gets the full server.
  const callerWorkflowId = workflowIdOfCaller(callerSessionId);
  const mcpServer = isAnswerCaller(callerSessionId)
    ? buildAnswerMcpServer(resolver, callerSessionId)
    : callerWorkflowId !== null
      ? buildWorkflowAgentMcpServer(resolver, taskCounter, callerWorkflowId, toolArgumentNotices)
      : buildConfiguredMcpServer(
        resolver,
        taskCounter,
        getBrowserAutomationConfig,
        resolveSteering(projectId, callerSessionId),
        resolveBrowser(projectId, callerSessionId, () => {
          try {
            return resolver.defaultContextResolved().context.getProjectPath();
          } catch {
            return null;
          }
        }),
        toolArgumentNotices,
        resolveBackgroundShells(callerSessionId),
        resolveShellPanes(projectId),
      );

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    enableDnsRebindingProtection: true,
    allowedHosts: buildAllowedHosts(req.socket.localPort ?? '', networkConfig),
  });

  try {
    await mcpServer.connect(transport);
    if (req.method === 'POST') {
      // Own the POST body read instead of delegating to the SDK's Node to Web
      // Request conversion. Node-native buffering is reliable for multi-chunk
      // bodies, lets us capture the raw tool-call arguments for the labels-drop
      // diagnostic (task #229), and we hand the parsed value back to the SDK
      // via its supported `parsedBody` parameter so nothing downstream changes.
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(await readRequestBody(req));
      } catch {
        // Malformed or empty JSON body. Emit the JSON-RPC parse error
        // ourselves rather than re-reading the now-consumed stream.
        if (!res.headersSent) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
        }
        return;
      }
      // Diagnostics must never break dispatch.
      try { logMcpToolArguments(parsedBody, toolArgumentNotices); } catch { /* ignore logging failure */ }
      // Adoption signal: an `initialize` handshake means an MCP client
      // actually connected (each client sends exactly one per session).
      // Deliberately not per tool call; trackFeatureUsed dedups to once/day.
      try {
        const rpcMessages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
        if (rpcMessages.some((message) => (message as { method?: unknown } | null)?.method === 'initialize')) {
          trackFeatureUsed('mcp_server');
        }
      } catch { /* never break dispatch */ }
      await transport.handleRequest(req, res, parsedBody);
    } else {
      // GET (SSE stream) and DELETE (session teardown) carry no JSON body.
      await transport.handleRequest(req, res);
    }
  } catch (error) {
    // If connect() or handleRequest() threw before the response was
    // committed, write a 500 so the client doesn't hang waiting for a
    // body that will never arrive.
    console.error('[mcp-http] Per-request dispatch failed:', error);
    mcpRequestReporter.report(error, { tags: { stage: 'dispatch' } });
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end();
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    // Best-effort cleanup of the per-request transport. The McpServer
    // has no per-instance heavy state to release.
    try { await transport.close(); } catch { /* already closed */ }
  }
}

/**
 * Buffer the full request body as a UTF-8 string. Node-native chunk
 * assembly handles multi-chunk bodies correctly; the caller JSON.parses the
 * result and hands it to the SDK via `handleRequest(req, res, parsedBody)`.
 */
function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

