/**
 * What a user loses if these reports go quiet: a broken MCP tool or a broken Browser
 * pane drive reaches nobody but the agent that called it. The SDK turns a tool's
 * throw into an error result, `runHandler` turns a command handler's throw into
 * `{ success: false }`, and the browser driver turns a throw into an error envelope,
 * so without a report Sentry never hears of a defect in any of them.
 *
 * Each case here RUNS the real code, drives the catch with a throwing dependency and
 * asserts what reached `reportHandledError` and with which tags. It replaces the
 * source-text pins in error-reporting-chokepoints.test.ts for `runHandler`, both
 * request stages of the HTTP server, the three server builders' `withToolReporting`
 * wrap, and the browser driver's three reports. A screenshot that times out, and one
 * refused as larger than its pane, run the real capture path, so their extra tags are
 * checked where the report is sent.
 *
 * A TypeError is the defect. A RefusalError is the expected failure that must send
 * nothing, so a case with it proves the filter is in the path rather than bypassed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const { reportHandledError, trackEvent, commandFault, buildFault, transportFault, queueFault } = vi.hoisted(() => ({
  reportHandledError: vi.fn(),
  trackEvent: vi.fn(),
  commandFault: { error: null as unknown },
  buildFault: { error: null as unknown },
  transportFault: { error: null as unknown },
  queueFault: { error: null as unknown },
}));

vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

// The usage analytics count a capture the computer stopped takes instead of a report.
vi.mock('../../src/main/analytics/analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/analytics')>()),
  trackEvent,
}));

vi.mock('electron', () => ({
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  app: { getPath: () => '/tmp', isPackaged: false, commandLine: { getSwitchValue: vi.fn(() => '') } },
}));

// runHandler's dependency: the one handler throws whatever the test armed.
vi.mock('../../src/main/agent/commands', () => ({
  commandHandlers: {
    explode: () => {
      throw commandFault.error;
    },
  },
}));

// The HTTP server's tool families are replaced by two probes, so a builder can be
// run for real and a tool callback made to throw. The first family of each builder
// registers one; `buildFault` makes a builder itself throw (the "request" stage).
function registerProbe(server: McpServer, name: string): void {
  server.registerTool(
    name,
    { description: 'probe', annotations: { readOnlyHint: true } },
    async () => {
      throw commandFault.error;
    },
  );
}
vi.mock('../../src/main/agent/mcp-http/task-tools', () => ({
  registerTaskTools: (server: McpServer) => {
    if (buildFault.error) throw buildFault.error;
    registerProbe(server, 'kangentic_probe_task');
  },
}));
vi.mock('../../src/main/agent/mcp-http/search-tools', () => ({
  registerSearchTools: (server: McpServer) => registerProbe(server, 'kangentic_probe_search'),
}));
vi.mock('../../src/main/agent/mcp-http/profile-tools', () => ({ registerProfileTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/automation-tools', () => ({ registerAutomationTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/workflow-tools', () => ({ registerWorkflowTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/session-tools', () => ({ registerSessionTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/project-tools', () => ({ registerProjectTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/usage-tools', () => ({ registerUsageTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/diagnostics-tools', () => ({ registerDiagnosticsTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/browser-tools', () => ({ registerBrowserTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/steering-tools', () => ({ registerSteeringTools: vi.fn() }));
vi.mock('../../src/main/agent/mcp-http/background-shell-tools', () => ({ registerBackgroundShellTools: vi.fn() }));
vi.mock('../../src/devtools/mcp/register', () => ({ registerDevtoolsMcpTools: vi.fn() }));

// The SDK transport is real except that a test can make `handleRequest` throw, which
// is the only way to reach the "dispatch" stage of a real request.
vi.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/sdk/server/streamableHttp.js')>();
  class FaultableTransport extends actual.StreamableHTTPServerTransport {
    async handleRequest(...handleArguments: Parameters<InstanceType<typeof actual.StreamableHTTPServerTransport>['handleRequest']>): Promise<void> {
      if (transportFault.error) throw transportFault.error;
      return super.handleRequest(...handleArguments);
    }
  }
  return { ...actual, StreamableHTTPServerTransport: FaultableTransport };
});

// The browser driver's drive lock is real except that a test can make acquiring it fail.
vi.mock('../../src/main/browser/guest-drive-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/browser/guest-drive-queue')>();
  return {
    ...actual,
    withGuestDriveLock: (...lockArguments: Parameters<typeof actual.withGuestDriveLock>) => (
      queueFault.error ? Promise.reject(queueFault.error) : actual.withGuestDriveLock(...lockArguments)
    ),
  };
});

vi.mock('../../src/main/browser/cdp/cdp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/browser/cdp/cdp')>()),
  attachDebugger: vi.fn(() => true),
  isDebuggerAttached: vi.fn(() => false),
  detachDebugger: vi.fn(),
  ensureFocusEmulation: vi.fn(),
  waitForDialogInterception: vi.fn(async () => {}),
  ensureVirtualAuthenticator: vi.fn(async () => true),
  dismissedBeforeunloadSince: vi.fn(() => false),
  getDialogResponse: vi.fn(),
  // The session's record of a viewport override, which a test sets to say one is active.
  getDeviceMetrics: vi.fn(() => null),
}));

import { app, BrowserWindow, webContents } from 'electron';
import { attachDebugger, getDeviceMetrics, isDebuggerAttached, MAX_CAPTURE_RESTARTS, SCREENSHOT_TIMEOUT_MS } from '../../src/main/browser/cdp/cdp';
import { captureScreenshotWithBudget } from '../../src/main/browser/cdp/screenshot';
import { noteWake, resetWakeClockForTests } from '../../src/main/browser/wake-clock';
import { noteCpuSpeedLimit, resetCpuSpeedLimitForTests } from '../../src/main/browser/cpu-speed-limit';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { runHandler } from '../../src/main/agent/mcp-http/handler-helpers';
import type { CommandContext } from '../../src/main/agent/commands/types';
import {
  mcpCommandReporter,
  mcpRequestReporter,
  mcpToolReporter,
} from '../../src/main/agent/mcp-http/tool-reporting';
import {
  startMcpHttpServer,
  buildConfiguredMcpServer,
  buildAnswerMcpServer,
  buildWorkflowAgentMcpServer,
  type McpHttpServerHandle,
} from '../../src/main/agent/mcp-http-server';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import type { BrowserToolDependencies } from '../../src/main/agent/mcp-http/browser-tools';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { setHostSchedulingGapSource } from '../../src/main/pty/host/host-scheduling-gap';
import { setAppNapActivitySource, setRunStateSource } from '../../src/main/analytics/run-state-tags';
import {
  CAPTURE_HOST_GAP_WAIT_MS,
  browserDriverReporter,
  resetUnavailableCaptureCountForTests,
  withGuest,
  type DriverResult,
} from '../../src/main/browser/browser-pane-driver';
import { browserPaneRegistry } from '../../src/main/browser/browser-pane-registry';
import { popOutWindowManager } from '../../src/main/pop-out/pop-out-window-manager';
import { resetGuestDriveQueuesForTests } from '../../src/main/browser/guest-drive-queue';
import { setAgentInputSender, resetAgentInputSignalForTests } from '../../src/main/browser/agent-input-signal';
import type { ResolvedBrowserAutomationConfig } from '../../src/main/browser/browser-automation-config';

function reportedTags(): Record<string, string> {
  return reportHandledError.mock.calls[0]?.[1] as Record<string, string>;
}

/** Every tag a failed capture adds to its report, and no other driver error carries. */
const CAPTURE_TAG_NAMES = [
  'surface', 'host_window', 'hold', 'host_hold', 'guest_hold', 'since_wake', 'display_server', 'cpu_speed_limit',
  'document_commits', 'page_loading', 'page_answered',
] as const;

beforeEach(() => {
  reportHandledError.mockClear();
  trackEvent.mockClear();
  resetUnavailableCaptureCountForTests();
  commandFault.error = null;
  buildFault.error = null;
  transportFault.error = null;
  queueFault.error = null;
  mcpCommandReporter.reset();
  mcpRequestReporter.reset();
  mcpToolReporter.reset();
  browserDriverReporter.reset();
});

describe('runHandler reports a throwing command handler', () => {
  const context = {} as CommandContext;

  it('sends one report tagged with the handler name, and still returns the message as a failure', async () => {
    commandFault.error = new TypeError('handler defect');

    const response = await runHandler('explode' as never, {}, context);

    expect(response).toEqual({ success: false, error: 'handler defect' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_command', command: 'explode', error_name: 'TypeError' });
  });

  it('sends nothing for a refusal', async () => {
    commandFault.error = new RefusalError('not allowed here');

    const response = await runHandler('explode' as never, {}, context);

    expect(response.success).toBe(false);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

function makeResolver(): RequestResolver {
  return new RequestResolver({
    ipcContext: { projectRepo: { list: () => [] } } as unknown as IpcContext,
    defaultContext: {} as unknown as CommandContext,
    defaultProjectId: 'proj-1',
    defaultProjectName: 'Test Project',
  });
}

/** Calls one tool on a built server through the SDK's own in-memory transport. */
async function callProbe(server: McpServer, toolName: string): Promise<{ isError?: boolean }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'probe-client', version: '1.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return (await client.callTool({ name: toolName, arguments: {} })) as { isError?: boolean };
  } finally {
    await client.close();
  }
}

// The three builders each wrap the server with withToolReporting. A tool's throw
// reaches the agent as an error result either way, so the report is the only
// thing that tells the two builds apart.
describe('every MCP server builder reports a throwing tool', () => {
  const resolver = makeResolver();

  it('the configured server', async () => {
    commandFault.error = new TypeError('tool defect');
    const server = buildConfiguredMcpServer(
      resolver,
      { tryReserve: () => true, limit: () => 1 },
      () => ({ enabled: false, allowInteraction: false, allowNavigation: false, allowEval: false, restrictNavigationToLocalhost: false }),
      null,
      { projectId: 'proj-1' } as BrowserToolDependencies,
    );

    const result = await callProbe(server, 'kangentic_probe_task');

    expect(result.isError).toBe(true);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_tool', tool: 'kangentic_probe_task' });
  });

  it('the answer server', async () => {
    commandFault.error = new TypeError('tool defect');
    const server = buildAnswerMcpServer(resolver, 'answer-caller');

    const result = await callProbe(server, 'kangentic_probe_search');

    expect(result.isError).toBe(true);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_tool', tool: 'kangentic_probe_search' });
  });

  it('the workflow agent server', async () => {
    commandFault.error = new TypeError('tool defect');
    const server = buildWorkflowAgentMcpServer(resolver, { tryReserve: () => true, limit: () => 1 }, 'workflow-1');

    const result = await callProbe(server, 'kangentic_probe_task');

    expect(result.isError).toBe(true);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_tool', tool: 'kangentic_probe_task' });
  });

  it('sends nothing for a refusal thrown by a tool', async () => {
    commandFault.error = new RefusalError('not allowed here');
    const server = buildAnswerMcpServer(resolver);

    const result = await callProbe(server, 'kangentic_probe_search');

    expect(result.isError).toBe(true);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

describe('the HTTP server reports a failing request', () => {
  let handle: McpHttpServerHandle | undefined;

  afterEach(() => {
    handle?.close();
    handle = undefined;
  });

  async function postInitialize(): Promise<number> {
    const resolver = makeResolver();
    handle = await startMcpHttpServer(
      (projectId) => (projectId === 'proj-1' ? resolver : null),
      () => ({ enabled: false, allowInteraction: false, allowNavigation: false, allowEval: false, restrictNavigationToLocalhost: false }),
      { bindAddress: '127.0.0.1' },
    );
    const port = Number(new URL(handle.baseUrl).port);
    const token = handle.token;
    return new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/mcp/proj-1',
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'X-Kangentic-Token': token,
          },
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }));
    });
  }

  it('tags a failure while building the per-request server as stage "request"', async () => {
    buildFault.error = new TypeError('builder defect');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await postInitialize()).toBe(500);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_request', stage: 'request', error_name: 'TypeError' });
  });

  it('tags a failure inside the transport as stage "dispatch"', async () => {
    transportFault.error = new RangeError('transport defect');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await postInitialize()).toBe(500);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'mcp_request', stage: 'dispatch', error_name: 'RangeError' });
  });

  it('sends nothing for a client that disconnected mid-dispatch', async () => {
    transportFault.error = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await postInitialize()).toBe(500);

    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

describe('withGuest reports a driver failure', () => {
  const config: ResolvedBrowserAutomationConfig = {
    enabled: true,
    allowInteraction: true,
    allowNavigation: true,
    allowEval: false,
    restrictNavigationToLocalhost: false,
  };
  const options = { selector: { projectId: 'p' }, capability: 'interact' as const, config };

  beforeEach(() => {
    vi.mocked(attachDebugger).mockReturnValue(true);
    vi.mocked(isDebuggerAttached).mockReturnValue(false);
    resetGuestDriveQueuesForTests();
    browserPaneRegistry.detachAll();
    browserPaneRegistry.register({ handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null });
    vi.mocked(webContents.fromId).mockImplementation((requestedId: number) =>
      requestedId === 7 ? ({ id: 7, isDestroyed: () => false } as never) : (undefined as never),
    );
    resetAgentInputSignalForTests();
    setAgentInputSender(() => undefined);
  });

  afterEach(() => {
    resetAgentInputSignalForTests();
  });

  it('tags a throwing tool body kind "driver-error" with its capability', async () => {
    const result = await withGuest(options, async () => {
      throw new TypeError('body defect');
    });

    expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'browser_driver', capability: 'interact', kind: 'driver-error', error_name: 'TypeError' });
  });

  it('tags a failure to take the drive lock kind "acquire-error"', async () => {
    queueFault.error = new RangeError('queue defect');

    const result = await withGuest(options, async () => 'ran');

    expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({ source: 'browser_driver', capability: 'interact', kind: 'acquire-error', error_name: 'RangeError' });
  });

  it('tags a debugger that would not attach kind "cdp-attach-failed"', async () => {
    vi.mocked(attachDebugger).mockReturnValue(false);

    const result = await withGuest(options, async () => 'ran');

    expect(result).toMatchObject({ ok: false, error: { kind: 'cdp-attach-failed' } });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(reportedTags()).toMatchObject({
      source: 'browser_driver',
      capability: 'interact',
      kind: 'cdp-attach-failed',
      error_name: 'CdpAttachFailedError',
    });
  });

  describe('a screenshot that got no frame says what the capture found (DESKTOP-46)', () => {
    /**
     * A guest whose capture never gets a frame. Every other command answers with
     * nothing useful, which the capture path already tolerates, so the real
     * `captureScreenshotWithBudget` runs the whole way to the 5 s bound.
     */
    function uncompositedGuest(
      withHost: boolean,
      hostAnswers = true,
      guestAnswers = true,
      events?: EventEmitter,
      page: { loading?: boolean; blocksOnceCaptured?: boolean } = {},
    ) {
      let captured = false;
      const sendCommand = (method: string): Promise<unknown> => {
        if (method === 'Page.captureScreenshot') {
          captured = true;
          return new Promise(() => undefined);
        }
        return captured && page.blocksOnceCaptured ? new Promise(() => undefined) : Promise.resolve({ result: {} });
      };
      // A renderer whose compositor stopped, or that the OS did not run, never answers the hold's own calls.
      const neverAnswers = (): Promise<unknown> => new Promise(() => undefined);
      const hostCapturePage = hostAnswers ? async () => ({}) : neverAnswers;
      const host = { isDestroyed: () => false, capturePage: hostCapturePage };
      return {
        id: 7,
        isDestroyed: () => false,
        capturePage: guestAnswers ? async () => ({}) : neverAnswers,
        // A test that commits documents passes an emitter; the rest keep the no-op stubs.
        on: events ? events.on.bind(events) : () => undefined,
        off: events ? events.off.bind(events) : () => undefined,
        isLoadingMainFrame: () => page.loading === true,
        debugger: { sendCommand },
        ...(withHost ? { hostWebContents: host } : {}),
      };
    }

    async function captureUntilTimeout(): Promise<DriverResult<unknown>> {
      const pending = withGuest({ ...options, capability: 'observe' }, (guest) =>
        captureScreenshotWithBudget(guest, { surface: null }),
      );
      await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
      return pending;
    }

    /** A lane takes no hold, so its capture times out with `hold: no_host` and both sides `none`. */
    async function timeOutLaneCapture(): Promise<DriverResult<unknown>> {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'lane_s', kind: 'lane', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null,
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(false) as never);
      return captureUntilTimeout();
    }

    /** The hold stays off a host hidden outright, so its capture times out with `hold: skipped_hidden`. */
    async function timeOutHiddenHostCapture(): Promise<DriverResult<unknown>> {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true) as never);
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => false } as never);
      return captureUntilTimeout();
    }

    /** The payloads of the capture-count event alone: the first browser drive of a run also sends `feature_used`. */
    function unavailableCaptureEvents(): unknown[] {
      return trackEvent.mock.calls
        .filter((call) => call[0] === 'browser_capture_unavailable')
        .map((call) => call[1]);
    }

    /** Past the driver's wait for a late host gap line: nothing may still be pending after it. */
    const PAST_ANY_GAP_WAIT_MS = 20_000;

    beforeEach(() => {
      vi.useFakeTimers();
      resetWakeClockForTests();
      resetCpuSpeedLimitForTests();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(BrowserWindow.fromWebContents).mockImplementation(() => null);
    });

    it('tags a parked pane whose hold armed behind a visible window, 12 s after an unlock', async () => {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true) as never);
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);
      noteWake(Date.now() - 12_000);

      const result = await captureUntilTimeout();

      expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({
        source: 'browser_driver',
        capability: 'observe',
        kind: 'driver-error',
        error_name: 'ScreenshotNotComposited',
        surface: 'parked',
        host_window: 'visible',
        hold: 'armed',
        host_hold: 'settled',
        guest_hold: 'settled',
        since_wake: 'under_30s',
      });
    });

    // A page that commits documents while the capture waits: the report says how the
    // commits ended, through the real capture path and the real reporter.
    describe('names what the documents committing mid-capture did (document_commits)', () => {
      async function timeOutAfterCommits(commitCount: number): Promise<void> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'showing',
        });
        const events = new EventEmitter();
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true, true, true, events) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);
        const pending = withGuest({ ...options, capability: 'observe' }, (guest) =>
          captureScreenshotWithBudget(guest, { surface: null }),
        );
        // Let the capture start and listen before the page commits.
        await vi.advanceTimersByTimeAsync(100);
        for (let commit = 0; commit < commitCount; commit += 1) events.emit('did-navigate');
        await vi.advanceTimersByTimeAsync(SCREENSHOT_TIMEOUT_MS);
        const result = await pending;
        expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
        expect(result.ok ? '' : result.error.detail).toContain('kept loading new documents');
        expect(events.listenerCount('did-navigate')).toBe(0);
      }

      it.each([
        { label: 'one commit', commitCount: 1, expected: 'restarted' },
        { label: 'the cap, MAX_CAPTURE_RESTARTS commits', commitCount: MAX_CAPTURE_RESTARTS, expected: 'restarted' },
        { label: 'one past the cap', commitCount: MAX_CAPTURE_RESTARTS + 1, expected: 'over_cap' },
      ])('tags $expected after $label', async ({ commitCount, expected }) => {
        await timeOutAfterCommits(commitCount);

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', document_commits: expected });
      });
    });

    // DESKTOP-83 on 0.75.0: a page still loading has no frame to give, so the guest's hold never
    // answers while the host's does. The agent is told to wait, and nothing here failed.
    describe('counts a page still loading (page_loading)', () => {
      async function timeOutParkedCapture(
        page: { loading: boolean; blocksOnceCaptured?: boolean },
        sides: { hostAnswers: boolean; guestAnswers: boolean },
        window = { isMinimized: () => false, isVisible: () => true },
      ): Promise<DriverResult<unknown>> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
        });
        vi.mocked(webContents.fromId).mockReturnValue(
          uncompositedGuest(true, sides.hostAnswers, sides.guestAnswers, undefined, page) as never,
        );
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(window as never);
        return captureUntilTimeout();
      }

      it.each([
        { guestHold: 'none', guestAnswers: false },
        { guestHold: 'settled', guestAnswers: true },
      ])('counts it once per run, sends nothing, and tells the agent to wait, with the guest side $guestHold', async ({ guestAnswers }) => {
        const result = await timeOutParkedCapture({ loading: true }, { hostAnswers: true, guestAnswers });
        await timeOutParkedCapture({ loading: true }, { hostAnswers: true, guestAnswers });
        await vi.advanceTimersByTimeAsync(PAST_ANY_GAP_WAIT_MS);

        expect(result.ok ? '' : result.error.detail).toMatch(/still loading.*kangentic_browser_wait/);
        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'page_loading', surface: 'parked' }]);
      });

      it('still reports the same timeout of a page that had finished loading', async () => {
        await timeOutParkedCapture({ loading: false }, { hostAnswers: true, guestAnswers: false });

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited', surface: 'parked', host_hold: 'settled', guest_hold: 'none', page_loading: 'no',
        });
      });

      // A page cannot stop Kangentic's own window from drawing, so this is a fault in the hold.
      it('still reports a loading page whose host side never answered', async () => {
        await timeOutParkedCapture({ loading: true }, { hostAnswers: false, guestAnswers: false });

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ hold: 'armed', host_hold: 'none', page_loading: 'yes' });
      });

      // A page that answers nothing is stuck, so its loading does not explain the timeout.
      it('still reports a loading page that does not answer either, and never counts it', async () => {
        await timeOutParkedCapture({ loading: true, blocksOnceCaptured: true }, { hostAnswers: true, guestAnswers: false });
        await vi.advanceTimersByTimeAsync(PAST_ANY_GAP_WAIT_MS);

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited', host_hold: 'settled', page_loading: 'yes', page_answered: 'no',
        });
      });

      it('still reports a loading page in a host hidden outright, where no page can draw', async () => {
        await timeOutParkedCapture(
          { loading: true }, { hostAnswers: true, guestAnswers: true }, { isMinimized: () => false, isVisible: () => false },
        );

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ hold: 'skipped_hidden', page_loading: 'yes' });
      });

      it('counts a loading lane, which has no host side to answer', async () => {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'lane_s', kind: 'lane', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null,
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(false, true, true, undefined, { loading: true }) as never);

        await captureUntilTimeout();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'page_loading', surface: 'lane' }]);
      });

      it('names the machine, not the page, when the CPU was held under half speed too', async () => {
        noteCpuSpeedLimit(30);

        await timeOutParkedCapture({ loading: true }, { hostAnswers: true, guestAnswers: false });

        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'parked' }]);
      });
    });

    // DESKTOP-8A: neither the report nor the agent's answer could say what the page was doing.
    it.each([
      { label: 'a page that does not answer', page: { blocksOnceCaptured: true }, page_loading: 'no', page_answered: 'no', says: /did not answer.*kangentic_browser_wait/ },
      { label: 'an idle page', page: {}, page_loading: 'no', page_answered: 'yes', says: /^The Browser pane drew no frame/ },
    ])('tags $label, and tells the agent', async ({ page, page_loading, page_answered, says }) => {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'hidden',
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true, true, true, undefined, page) as never);
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);

      const result = await captureUntilTimeout();

      expect(result.ok ? '' : result.error.detail).toMatch(says);
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', surface: 'hidden', page_loading, page_answered });
    });

    // DESKTOP-46's 0.62.0 event ran while the OS throttled the CPU, and no report
    // said by how much. The latest speed-limit-change value rides the report.
    describe('names the CPU speed limit the OS last advertised', () => {
      async function timeOutPaneCapture(
        visibility: 'showing' | 'parked' = 'showing',
        hostWindow = { isMinimized: () => false, isVisible: () => true },
      ): Promise<DriverResult<unknown>> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility,
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(hostWindow as never);
        const result = await captureUntilTimeout();
        expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
        return result;
      }

      // Seven DESKTOP-46 events on three installs: a visible host under a limit below
      // half. Efficiency mode on Kangentic's own processes did not reproduce it
      // (decision 44), so the agent is told why and the shape is counted, not sent.
      it('counts a timeout on a visible host under a limit below half, sends nothing, and tells the agent why', async () => {
        noteCpuSpeedLimit(30);

        const result = await timeOutPaneCapture();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'pane' }]);
        expect(result.ok ? '' : result.error.detail).toContain('limiting the processor to under half its speed');
      });

      it('counts a parked pane the same way, once per surface per run however often the agent retries', async () => {
        noteCpuSpeedLimit(30);

        await timeOutPaneCapture('parked');
        await timeOutPaneCapture('parked');

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'parked' }]);
      });

      it('still reports a minimized host under the same limit, since the limit alone is not the visible shape', async () => {
        noteCpuSpeedLimit(30);

        const result = await timeOutPaneCapture('parked', { isMinimized: () => true, isVisible: () => true });

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', host_window: 'minimized', cpu_speed_limit: '<50' });
        expect(result.ok ? '' : result.error.detail).not.toContain('processor');
        expect(result.ok ? '' : result.error.detail).toContain('not being composited');
      });

      // DESKTOP-46 on 0.65.0 and 0.72.0: a lane under a limit below half. A lane has no host, so
      // its host state reads `none` and a check on a visible host alone reported both.
      it('counts a lane under a limit below half once per run, sends nothing, and tells the agent why', async () => {
        noteCpuSpeedLimit(30);

        const result = await timeOutLaneCapture();
        await timeOutLaneCapture();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'lane' }]);
        expect(result.ok ? '' : result.error.detail).toContain('limiting the processor to under half its speed');
      });

      it('still reports a lane at full speed with the app in front', async () => {
        noteCpuSpeedLimit(100);
        setRunStateSource({ mainWindow: () => null, appFocused: () => true });
        try {
          const result = await timeOutLaneCapture();

          expect(unavailableCaptureEvents()).toEqual([]);
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          expect(reportedTags()).toMatchObject({
            error_name: 'ScreenshotNotComposited', surface: 'lane', hold: 'no_host', cpu_speed_limit: '100',
          });
          expect(result.ok ? '' : result.error.detail).not.toContain('processor');
        } finally {
          setRunStateSource(null);
        }
      });

      // `host_window: none` is not only a lane: a host whose window cannot be read says it too.
      it('still reports a host whose window cannot be read under the same limit, since it is no lane', async () => {
        noteCpuSpeedLimit(30);
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);

        const result = await captureUntilTimeout();

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited', hold: 'skipped_hidden', host_window: 'none', cpu_speed_limit: '<50',
        });
        expect(result.ok ? '' : result.error.detail).not.toContain('processor');
      });

      it('tags a throttled CPU with the bucket of its latest limit', async () => {
        noteCpuSpeedLimit(40);
        noteCpuSpeedLimit(62);

        const result = await timeOutPaneCapture();

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited',
          surface: 'pane',
          host_window: 'visible',
          hold: 'armed',
          cpu_speed_limit: '50-74',
        });
        expect(result.ok ? '' : result.error.detail).not.toContain('processor');
        expect(result.ok ? '' : result.error.detail).toContain('drew no frame');
      });

      // The decision and the tag read the limit the error carried from the moment it
      // timed out, not the module's bucket at the time the driver catches it.
      describe('reads the limit carried on the error, not the module bucket', () => {

        function timeoutCarrying(cpuSpeedLimit: string): Error {
          return Object.assign(new Error('no frame'), {
            name: 'ScreenshotNotComposited',
            hold: 'armed',
            hostState: 'visible',
            hostHold: 'settled',
            guestHold: 'settled',
            cpuSpeedLimit,
            documentCommits: 'none',
            pageLoading: 'no',
            pageAnswered: 'yes',
          });
        }

        it('reports a timeout carrying 50-74 with that tag while the module bucket reads below half', async () => {
          noteCpuSpeedLimit(30);

          await withGuest(options, async () => {
            throw timeoutCarrying('50-74');
          });

          expect(unavailableCaptureEvents()).toEqual([]);
          expect(reportHandledError).toHaveBeenCalledTimes(1);
          expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', cpu_speed_limit: '50-74' });
        });

        it.each([
          { label: 'unknown', note: null },
          { label: '100', note: 100 },
        ])('counts a timeout carrying <50 and sends nothing while the module bucket reads $label', async ({ note }) => {
          if (note !== null) noteCpuSpeedLimit(note);

          await withGuest(options, async () => {
            throw timeoutCarrying('<50');
          });

          expect(reportHandledError).not.toHaveBeenCalled();
          expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'pane' }]);
        });
      });

      // The key is the shape AND the surface: a pane and a parked pane under the same
      // limit are two counts, and a repeat of either adds none.
      it('counts different surfaces separately, and a repeat of one adds nothing', async () => {
        noteCpuSpeedLimit(30);

        await timeOutPaneCapture('showing');
        await timeOutPaneCapture('parked');
        await timeOutPaneCapture('showing');

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([
          { shape: 'cpu_limited', surface: 'pane' },
          { shape: 'cpu_limited', surface: 'parked' },
        ]);
      });

      it('tags unknown when no speed-limit-change arrived this run', async () => {
        await timeOutPaneCapture();

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', cpu_speed_limit: 'unknown' });
      });
    });

    // DESKTOP-46's first macOS event (0.69.0): a parked pane, both hold sides settled, the app in
    // the background holding its App Nap activity, on the Mac whose processes went unrun for 4 to
    // 15 s at a time (DESKTOP-63). The pty host's own watchdog says when the OS did not run it, and
    // it writes that line only once it runs again, after the 5 s capture bound.
    describe('routes a timeout with a pty host gap inside it as the computer, not a defect', () => {
      let hostGap: 'yes' | 'no';
      let appFocused: boolean;
      const hostTail = {};

      async function timeOutParkedCapture(page: { loading?: boolean } = {}): Promise<DriverResult<unknown>> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true, true, true, undefined, page) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);
        return captureUntilTimeout();
      }

      beforeEach(() => {
        hostGap = 'no';
        appFocused = false;
        setHostSchedulingGapSource({ mark: () => ({ tail: hostTail, seen: 0 }), since: () => hostGap });
        setRunStateSource({ mainWindow: () => null, appFocused: () => appFocused });
        setAppNapActivitySource(() => 'held');
      });

      afterEach(() => {
        setHostSchedulingGapSource(null);
        setRunStateSource(null);
        setAppNapActivitySource(null);
      });

      it('counts it at once when the host already wrote its gap line', async () => {
        appFocused = true;
        hostGap = 'yes';

        await timeOutParkedCapture();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'parked' }]);
      });

      // The machine is named ahead of the page: a retry would meet the same machine.
      it('counts a loading page with a gap line as not_scheduled, not page_loading', async () => {
        // In front, so only the gap line can count it as not_scheduled.
        appFocused = true;
        hostGap = 'yes';

        await timeOutParkedCapture({ loading: true });

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'parked' }]);
      });

      it('counts a lane in front at once when the host already wrote its gap line', async () => {
        // In front, so the gap line is what counts it: a lane behind is counted without one.
        appFocused = true;
        hostGap = 'yes';

        await timeOutLaneCapture();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'lane' }]);
      });

      // Any armed hold and any lane in the background are counted before the wait, so the wait
      // covers what is left: the hold stays off a host hidden outright.
      // Red-green: the report was sent the moment the capture timed out, before the host's line
      // could land, so this flip after the timeout is the case a synchronous read gets wrong.
      it('counts a host hidden outright as not_scheduled when the host\'s gap line lands after the timeout', async () => {
        await timeOutHiddenHostCapture();
        expect(reportHandledError).not.toHaveBeenCalled();

        hostGap = 'yes';
        await vi.advanceTimersByTimeAsync(CAPTURE_HOST_GAP_WAIT_MS);

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'parked' }]);
      });

      it('reports a host hidden outright with host_gap=no once the wait runs out with no gap line', async () => {
        await timeOutHiddenHostCapture();
        await vi.advanceTimersByTimeAsync(CAPTURE_HOST_GAP_WAIT_MS - 1_000);
        expect(reportHandledError).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', hold: 'skipped_hidden', host_gap: 'no' });
      });

      it('reports it at once, with host_gap=no, with the app in front', async () => {
        appFocused = true;

        await timeOutParkedCapture();

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', host_gap: 'no' });
      });

      it('reports it at once, with host_gap=no, with the app behind but no App Nap activity held', async () => {
        setAppNapActivitySource(() => 'none');

        await timeOutParkedCapture();

        // No activity held, so the armed hold is not counted and the report goes out at the timeout.
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', host_gap: 'no' });
      });

      it('reports it at once, with host_gap=unknown, with no pty host stderr to read', async () => {
        appFocused = true;
        setHostSchedulingGapSource(null);

        await timeOutParkedCapture();

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', host_gap: 'unknown' });
      });
    });

    // DESKTOP-46 on 0.70.0, four events from one hidden Mac: the hold armed on a visible host, the
    // app in the background holding its App Nap activity, and the pty host's gap mark reading `no`
    // (it ran, and it is not the process that draws). One had neither hold side settled, the other
    // three had both, or only the host. A settled hold says a renderer ran, not that the compositor
    // drew while macOS treated the app as background, so any armed hold there is counted.
    describe('routes an armed or lane timeout in the background, with activity held, as not run', () => {
      let appFocused: boolean;

      async function timeOutParkedCapture(sides: { hostAnswers: boolean; guestAnswers: boolean }): Promise<DriverResult<unknown>> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true, sides.hostAnswers, sides.guestAnswers) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);
        return captureUntilTimeout();
      }

      beforeEach(() => {
        appFocused = false;
        // The pty host ran through the capture: its mark reads no gap, as on the Mac.
        setHostSchedulingGapSource({ mark: () => ({ tail: {}, seen: 0 }), since: () => 'no' });
        setRunStateSource({ mainWindow: () => null, appFocused: () => appFocused });
        setAppNapActivitySource(() => 'held');
      });

      afterEach(() => {
        setHostSchedulingGapSource(null);
        setRunStateSource(null);
        setAppNapActivitySource(null);
      });

      const SIDE_SHAPES = [
        { label: 'neither side settled', sides: { hostAnswers: false, guestAnswers: false }, hostHold: 'none', guestHold: 'none' },
        { label: 'both sides settled', sides: { hostAnswers: true, guestAnswers: true }, hostHold: 'settled', guestHold: 'settled' },
        { label: 'only the host settled', sides: { hostAnswers: true, guestAnswers: false }, hostHold: 'settled', guestHold: 'none' },
        { label: 'only the guest settled', sides: { hostAnswers: false, guestAnswers: true }, hostHold: 'none', guestHold: 'settled' },
      ];

      // Red-green: before this, a settled side waited on the pty host's gap line, which never
      // came, and reported with host_gap=no 15 s later. The advance past that wait is what shows it.
      it.each(SIDE_SHAPES)('counts it as not_scheduled at once, and sends nothing, when $label', async ({ sides }) => {
        const result = await timeOutParkedCapture(sides);
        expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
        await vi.advanceTimersByTimeAsync(PAST_ANY_GAP_WAIT_MS);

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'parked' }]);
      });

      // Red-green: a settled armed hold on a visible host under a limit below half now meets both
      // rules in the background. Checking `neededFrameWhileMacOsTreatedAppAsBackground` first counts it as not run.
      it('counts it as cpu_limited, not not_scheduled, on a visible host under a limit below half', async () => {
        noteCpuSpeedLimit(30);

        await timeOutParkedCapture({ hostAnswers: true, guestAnswers: true });

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'parked' }]);
      });

      it('counts a lane as cpu_limited, not not_scheduled, under a limit below half', async () => {
        noteCpuSpeedLimit(30);

        await timeOutLaneCapture();

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'cpu_limited', surface: 'lane' }]);
      });

      it.each(SIDE_SHAPES)('still reports with the app in front when $label', async ({ sides, hostHold, guestHold }) => {
        appFocused = true;

        await timeOutParkedCapture(sides);

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited', hold: 'armed', host_hold: hostHold, guest_hold: guestHold,
        });
      });

      // Red-green: a host hidden outright never arms, and is no lane, so it still waits on the
      // pty host's gap line. Dropping the `armed` check counts it at once, behind and held.
      it('still waits on the gap line for a host hidden outright, with the app behind and activity held', async () => {
        await timeOutHiddenHostCapture();
        await vi.advanceTimersByTimeAsync(PAST_ANY_GAP_WAIT_MS);

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ hold: 'skipped_hidden', host_gap: 'no' });
      });

      it('still reports with the app behind but no App Nap activity held', async () => {
        setAppNapActivitySource(() => 'none');

        await timeOutParkedCapture({ hostAnswers: false, guestAnswers: false });

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
      });

      // DESKTOP-46 on 0.71.0: a lane on a Mac, the app behind and holding its activity. A lane's
      // offscreen window has no host and is never minimized, so its hold reads `no_host` and the
      // armed rule never saw it: the driver waited 15 s for a gap line that did not come, then
      // reported. Red-green: before the lane rule this reported with host_gap=no.
      it('counts a lane as not_scheduled at once, and sends nothing, with the app behind and activity held', async () => {
        const result = await timeOutLaneCapture();
        expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
        await vi.advanceTimersByTimeAsync(PAST_ANY_GAP_WAIT_MS);

        expect(reportHandledError).not.toHaveBeenCalled();
        expect(unavailableCaptureEvents()).toEqual([{ shape: 'not_scheduled', surface: 'lane' }]);
      });

      it('still reports a lane at once with the app in front', async () => {
        appFocused = true;

        await timeOutLaneCapture();

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({
          error_name: 'ScreenshotNotComposited', surface: 'lane', hold: 'no_host', host_hold: 'none', guest_hold: 'none',
          // No document committed while it waited: the 0.71.0 and 0.72.0 race is restarted, so this is another cause.
          document_commits: 'none',
        });
      });

      it('still reports a lane with the app behind but no App Nap activity held', async () => {
        setAppNapActivitySource(() => 'none');

        await timeOutLaneCapture();

        expect(unavailableCaptureEvents()).toEqual([]);
        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ surface: 'lane', hold: 'no_host' });
      });
    });

    describe('names the display server Chromium draws to, from its own command line', () => {
      const realPlatform = process.platform;

      function setPlatform(platform: NodeJS.Platform): void {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      }

      async function timeOutParkedCapture(): Promise<void> {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true) as never);
        vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);
        await captureUntilTimeout();
      }

      afterEach(() => {
        setPlatform(realPlatform);
        vi.mocked(app.commandLine.getSwitchValue).mockReset();
        vi.mocked(app.commandLine.getSwitchValue).mockReturnValue('');
      });

      // `auto` and `''` are what the switch reads when Chromium did not write back its choice.
      it.each([
        { switchValue: 'x11', expected: 'x11' },
        { switchValue: 'wayland', expected: 'wayland' },
        { switchValue: 'headless', expected: 'other' },
        { switchValue: 'auto', expected: 'other' },
        { switchValue: '', expected: 'other' },
      ])('tags --ozone-platform=$switchValue on Linux as $expected', async ({ switchValue, expected }) => {
        setPlatform('linux');
        vi.mocked(app.commandLine.getSwitchValue).mockReturnValue(switchValue);

        await timeOutParkedCapture();

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', surface: 'parked', display_server: expected });
        expect(app.commandLine.getSwitchValue).toHaveBeenCalledWith('ozone-platform');
      });

      it('tags other off Linux, whatever the switch says', async () => {
        setPlatform('win32');
        vi.mocked(app.commandLine.getSwitchValue).mockReturnValue('wayland');

        await timeOutParkedCapture();

        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', display_server: 'other' });
      });
    });

    it('tags a hold whose host calls never returned, so a stopped compositor reads apart', async () => {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'showing',
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(true, false) as never);
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue({ isMinimized: () => false, isVisible: () => true } as never);

      await captureUntilTimeout();

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({
        error_name: 'ScreenshotNotComposited',
        host_window: 'visible',
        hold: 'armed',
        host_hold: 'none',
        guest_hold: 'settled',
      });
    });

    it('tags a lane, which has no host and takes no hold', async () => {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'lane_s', kind: 'lane', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null,
      });
      vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(false) as never);

      await captureUntilTimeout();

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({
        error_name: 'ScreenshotNotComposited',
        surface: 'lane',
        host_window: 'none',
        hold: 'no_host',
        host_hold: 'none',
        guest_hold: 'none',
        since_wake: 'none',
      });
    });

    // Order matters: a lane wins, then an open pop-out (even for a parked pane), then the pane's own visibility.
    it.each([
      { label: 'parked pane with an open pop-out', visibility: 'parked', popOut: true, surface: 'popout' },
      { label: 'hidden pane', visibility: 'hidden', popOut: false, surface: 'hidden' },
      { label: 'showing pane', visibility: 'showing', popOut: false, surface: 'pane' },
    ] as const)('tags a $label as $surface', async ({ visibility, popOut, surface }) => {
      const hasSpy = vi.spyOn(popOutWindowManager, 'has').mockReturnValue(popOut);
      try {
        browserPaneRegistry.detachAll();
        browserPaneRegistry.register({
          handle: 'pane_v', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility,
        });
        vi.mocked(webContents.fromId).mockReturnValue(uncompositedGuest(false) as never);

        await captureUntilTimeout();

        expect(reportHandledError).toHaveBeenCalledTimes(1);
        expect(reportedTags()).toMatchObject({ error_name: 'ScreenshotNotComposited', surface });
        expect(hasSpy).toHaveBeenCalledWith('browser', { projectId: 'p', taskId: 't' });
      } finally {
        hasSpy.mockRestore();
      }
    });

    it('adds none of these tags to any other driver error', async () => {
      await withGuest(options, async () => {
        throw new TypeError('body defect');
      });

      const tags = reportedTags();
      for (const captureTag of CAPTURE_TAG_NAMES) {
        expect(tags).not.toHaveProperty(captureTag);
      }
    });

    // The error's name is in the reported set, so it still reports. What the guard
    // decides is whether its fields may become tags. A hold settlement outside the
    // fixed set (page or user text) must never ride into a tag.
    const WELL_FORMED_TIMEOUT = { hold: 'armed', hostState: 'visible', hostHold: 'settled', guestHold: 'settled', cpuSpeedLimit: 'unknown', documentCommits: 'none', pageLoading: 'no', pageAnswered: 'yes' };
    const WRONG_TIMEOUT_SHAPES: { label: string; fields: Record<string, unknown> }[] = [
      { label: 'a cpuSpeedLimit outside its set', fields: { ...WELL_FORMED_TIMEOUT, cpuSpeedLimit: 'bogus' } },
      { label: 'a documentCommits outside its set', fields: { ...WELL_FORMED_TIMEOUT, documentCommits: 'bogus' } },
      { label: 'no documentCommits', fields: { ...WELL_FORMED_TIMEOUT, documentCommits: undefined } },
      { label: 'a pageLoading outside its set', fields: { ...WELL_FORMED_TIMEOUT, pageLoading: 'bogus' } },
      { label: 'no pageLoading', fields: { ...WELL_FORMED_TIMEOUT, pageLoading: undefined } },
      { label: 'a pageAnswered outside its set', fields: { ...WELL_FORMED_TIMEOUT, pageAnswered: 'bogus' } },
      { label: 'no pageAnswered', fields: { ...WELL_FORMED_TIMEOUT, pageAnswered: undefined } },
      { label: 'no cpuSpeedLimit', fields: { ...WELL_FORMED_TIMEOUT, cpuSpeedLimit: undefined } },
      { label: 'a hostHold outside its set', fields: { ...WELL_FORMED_TIMEOUT, hostHold: 'bogus' } },
      { label: 'a guestHold outside its set', fields: { ...WELL_FORMED_TIMEOUT, guestHold: 'bogus' } },
      { label: 'no hostHold', fields: { ...WELL_FORMED_TIMEOUT, hostHold: undefined } },
      { label: 'no guestHold', fields: { ...WELL_FORMED_TIMEOUT, guestHold: undefined } },
      { label: 'a hostHold that is an inherited property name', fields: { ...WELL_FORMED_TIMEOUT, hostHold: 'toString' } },
      { label: 'a guestHold that is an inherited property name', fields: { ...WELL_FORMED_TIMEOUT, guestHold: 'constructor' } },
    ];

    it.each(WRONG_TIMEOUT_SHAPES)('adds none of the capture tags to a ScreenshotNotComposited with $label', async ({ fields }) => {
      const wrongShaped = Object.assign(new Error('no frame'), { name: 'ScreenshotNotComposited' }, fields);

      await withGuest(options, async () => {
        throw wrongShaped;
      });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const tags = reportedTags();
      expect(tags).toMatchObject({ source: 'browser_driver', error_name: 'ScreenshotNotComposited' });
      for (const captureTag of CAPTURE_TAG_NAMES) {
        expect(tags).not.toHaveProperty(captureTag);
      }
      expect(JSON.stringify(tags)).not.toContain('bogus');
      expect(JSON.stringify(tags)).not.toContain('toString');
      expect(JSON.stringify(tags)).not.toContain('constructor');
    });

    it('does tag a well-formed ScreenshotNotComposited built the same way, so the cases above fail for their fields', async () => {
      const wellFormed = Object.assign(new Error('no frame'), { name: 'ScreenshotNotComposited' }, WELL_FORMED_TIMEOUT);

      await withGuest(options, async () => {
        throw wellFormed;
      });

      expect(reportedTags()).toMatchObject({ hold: 'armed', host_hold: 'settled', guest_hold: 'settled' });
    });

    // A capture that got no frame, or was refused as larger than its pane, failed the agent's
    // call and nothing on the user's screen, so it is a warning. Every other reported driver
    // error stays an error.
    it.each(['CaptureExceedsSurface', 'ScreenshotNotComposited'])('reports a %s at warning, under a fingerprint of its own', async (errorName) => {
      await withGuest(options, async () => {
        throw Object.assign(new Error('capture outcome'), { name: errorName });
      });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const call = reportHandledError.mock.calls[0];
      expect(call[4]).toBe('warning');
      expect(call[3] as string[]).toContain('warning');
      expect((call[3] as string[]).at(-1)).toBe('warning');
    });

    it.each([
      { label: 'a TypeError', build: () => new TypeError('body defect') },
      { label: 'a named driver error that is not a capture outcome', build: () => Object.assign(new Error('input'), { name: 'ObserveTierInputError' }) },
    ])('reports $label at error, with no warning word in its fingerprint', async ({ build }) => {
      await withGuest(options, async () => {
        throw build();
      });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const call = reportHandledError.mock.calls[0];
      expect(call[4]).toBe('error');
      expect((call[3] as string[] | undefined) ?? []).not.toContain('warning');
    });
  });

  describe('a capture refused as larger than its pane says what its request looked like (DESKTOP-48)', () => {
    const PANE = { widget: { width: 740, height: 749 }, widgetSource: 'reported', displayScale: 1 } as const;
    /** Larger than the pane on both axes. */
    const PAST_THE_PANE = { width: 1600, height: 1001 };
    /** A page 1280 wide and 3000 tall, which a full-page capture of this pane has to clip. */
    const TALL_PAGE = { width: 1280, height: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, contentWidth: 1280, contentHeight: 3000 };
    const OVERRIDE = { width: 740, height: 463, deviceScaleFactor: 0 };

    /** The first 24 bytes of a PNG, which is all the size decoder reads. */
    function pngOfSize(size: { width: number; height: number }): string {
      const header = Buffer.alloc(24);
      header.writeUInt32BE(0x89504e47, 0);
      header.writeUInt32BE(size.width, 16);
      header.writeUInt32BE(size.height, 20);
      return header.toString('base64');
    }

    /**
     * A guest whose capture answers with an image past the pane. With a `page`
     * it describes itself, so the capture is planned. Without one every other
     * command answers with nothing useful and the capture goes out unplanned.
     */
    function oversizedGuest(page: object | null) {
      const sendCommand = (method: string): Promise<unknown> => {
        if (method === 'Page.captureScreenshot') return Promise.resolve({ data: pngOfSize(PAST_THE_PANE) });
        if (method === 'Runtime.evaluate' && page) return Promise.resolve({ result: { value: page } });
        return Promise.resolve({ result: {} });
      };
      return {
        id: 7,
        isDestroyed: () => false,
        capturePage: async () => ({}),
        getZoomFactor: () => 1,
        on: () => undefined,
        off: () => undefined,
        debugger: { sendCommand },
      };
    }

    function capture(captureOptions: Partial<Parameters<typeof captureScreenshotWithBudget>[1]> = {}): Promise<DriverResult<unknown>> {
      return withGuest({ ...options, capability: 'observe' }, (guest) =>
        captureScreenshotWithBudget(guest, { format: 'png', surface: PANE, ...captureOptions }),
      );
    }

    beforeEach(() => {
      vi.mocked(getDeviceMetrics).mockReset();
      vi.mocked(getDeviceMetrics).mockReturnValue(null);
      vi.mocked(isDebuggerAttached).mockReturnValue(true);
    });

    it('tags a clipped full page on a showing pane whose size the renderer reported', async () => {
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(TALL_PAGE) as never);

      const result = await capture({ fullPage: true });

      expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({
        source: 'browser_driver',
        capability: 'observe',
        kind: 'driver-error',
        error_name: 'CaptureExceedsSurface',
        surface: 'pane',
        target: 'full_page',
        clipped: 'yes',
        emulated: 'no',
        widget_size: 'reported',
      });
      // The display server is a timeout's tag, not a refusal's.
      expect(reportedTags()).not.toHaveProperty('display_server');
    });

    it('tags a clip-free viewport under a viewport override', async () => {
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(null) as never);
      vi.mocked(getDeviceMetrics).mockReturnValue(OVERRIDE);

      await capture();

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({
        error_name: 'CaptureExceedsSurface',
        target: 'viewport',
        clipped: 'no',
        emulated: 'yes',
      });
    });

    it('tags a capture whose override could not be read, with no session attached to say', async () => {
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(null) as never);
      vi.mocked(isDebuggerAttached).mockReturnValue(false);

      await capture();

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({ target: 'viewport', clipped: 'no', emulated: 'unknown' });
    });

    it('tags a parked pane bounded by the host window, before its first size report', async () => {
      browserPaneRegistry.detachAll();
      browserPaneRegistry.register({
        handle: 'pane_s', ownerSessionId: 's', taskId: 't', projectId: 'p', webContentsId: 7, url: null, visibility: 'parked',
      });
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(TALL_PAGE) as never);

      await capture({ fullPage: true, surface: { ...PANE, widgetSource: 'fallback' } });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      expect(reportedTags()).toMatchObject({ surface: 'parked', widget_size: 'fallback' });
    });

    it('sends nothing for a capture nothing sized, and returns the image', async () => {
      // No clip and no override: Chromium returned the surface as it is, so the
      // recorded pane size was behind and the image is good.
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(null) as never);

      const result = await capture();

      expect(result).toMatchObject({ ok: true, data: PAST_THE_PANE });
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('adds none of these tags to any other driver error', async () => {
      await withGuest(options, async () => {
        throw new TypeError('body defect');
      });

      const tags = reportedTags();
      for (const refusalTag of ['surface', 'target', 'clipped', 'emulated', 'widget_size']) {
        expect(tags).not.toHaveProperty(refusalTag);
      }
    });

    // The error's name is in the reported set, so it still reports. What the
    // guard decides is whether its fields may become tags. Each field is held
    // to its own values, so a string outside its enum (page or user text) can
    // never ride into a tag.
    const WELL_FORMED = { target: 'viewport', clipped: false, emulation: 'off', widgetSource: 'reported' };
    const WRONG_SHAPES: { label: string; fields: Record<string, unknown> }[] = [
      { label: 'no emulation', fields: { ...WELL_FORMED, emulation: undefined } },
      { label: 'clipped as a string', fields: { ...WELL_FORMED, clipped: 'no' } },
      { label: 'target as a number', fields: { ...WELL_FORMED, target: 3 } },
      { label: 'a target outside its enum', fields: { ...WELL_FORMED, target: 'https://example.test/checkout' } },
      { label: 'a widgetSource outside its enum', fields: { ...WELL_FORMED, widgetSource: 'user text' } },
      { label: 'an emulation outside its enum', fields: { ...WELL_FORMED, emulation: 'selector: #pay' } },
      { label: 'an inherited property name as a field value', fields: { ...WELL_FORMED, emulation: 'toString' } },
    ];

    it.each(WRONG_SHAPES)('adds none of the refusal tags to a CaptureExceedsSurface with $label', async ({ fields }) => {
      const wrongShaped = Object.assign(new Error('refused'), { name: 'CaptureExceedsSurface' }, fields);

      await withGuest(options, async () => {
        throw wrongShaped;
      });

      expect(reportHandledError).toHaveBeenCalledTimes(1);
      const tags = reportedTags();
      expect(tags).toMatchObject({ source: 'browser_driver', error_name: 'CaptureExceedsSurface' });
      for (const refusalTag of ['surface', 'target', 'clipped', 'emulated', 'widget_size']) {
        expect(tags).not.toHaveProperty(refusalTag);
      }
      expect(JSON.stringify(tags)).not.toContain('example.test');
      expect(JSON.stringify(tags)).not.toContain('user text');
    });

    it('sends how far past the pane the image was and what a second plan did', async () => {
      vi.mocked(webContents.fromId).mockReturnValue(oversizedGuest(TALL_PAGE) as never);

      await capture({ fullPage: true });

      // 1600 over 740 is the worse axis. The page read the same twice.
      expect(reportedTags()).toMatchObject({ capture_overshoot: '1.6-3', capture_replan: 'same' });
    });

    it('reports one shape of refusal once, however far past the pane each image was', async () => {
      for (const details of [{ overshoot: '<1.1', replan: 'same' }, { overshoot: '>3', replan: 'changed' }]) {
        const refusal = Object.assign(new Error('refused'), { name: 'CaptureExceedsSurface' }, WELL_FORMED, details);
        await withGuest(options, async () => {
          throw refusal;
        });
      }

      expect(reportHandledError).toHaveBeenCalledTimes(1);
    });

    it('drops a detail outside its fixed words and keeps the five tags', async () => {
      const refusal = Object.assign(new Error('refused'), { name: 'CaptureExceedsSurface' }, WELL_FORMED, {
        overshoot: '1600x1001',
        replan: 'https://example.test/checkout',
      });

      await withGuest(options, async () => {
        throw refusal;
      });

      expect(reportedTags()).toMatchObject({ target: 'viewport', widget_size: 'reported' });
      const sent = JSON.stringify(vi.mocked(reportHandledError).mock.calls[0].slice(1));
      expect(sent).not.toContain('capture_');
      expect(sent).not.toContain('1600x1001');
      expect(sent).not.toContain('example.test');
    });

    it('does tag a well-formed CaptureExceedsSurface built the same way, so the cases above fail for their fields', async () => {
      const wellFormed = Object.assign(new Error('refused'), { name: 'CaptureExceedsSurface' }, WELL_FORMED);

      await withGuest(options, async () => {
        throw wellFormed;
      });

      expect(reportedTags()).toMatchObject({
        target: 'viewport',
        clipped: 'no',
        emulated: 'no',
        widget_size: 'reported',
      });
    });
  });

  it('sends nothing for an error the page or the agent caused', async () => {
    const result = await withGuest(options, async () => {
      throw new Error('selector matched nothing');
    });

    expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
