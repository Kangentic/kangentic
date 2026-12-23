import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { app, type BrowserWindow } from 'electron';
import { Terminal } from '@xterm/headless';
import { activateUnicode11 } from '../../shared/terminal/xterm-unicode11';
import { ScreenshotNotComposited } from '../../main/browser/cdp/cdp';
import { PageNotAnsweringError } from '../../main/browser/cdp/page-read';
import {
  clickAtCenterOfSelector,
  dispatchKeyEvent,
  dispatchKeypress,
  pressAndRelease,
  dragFromTo,
  dropFilesOnSelector,
  getAccessibilityTree,
  getBoundingBox,
  getBoundingBoxByNodeId,
  getComputedStyle,
  getConsoleEntries,
  getLayoutMetrics,
  getOuterHtml,
  getOuterHtmlByNodeId,
  isDebuggerAttached,
  queryAllElements,
  resolveSelectorPublic,
  runtimeEvaluate,
  typeText,
  type ClickButton,
} from './cdp';
import {
  closeNativeContextMenu,
  currentNativeContextMenu,
  type NativeContextMenuKind,
} from '../../main/native-context-menu';
import {
  captureElementClip,
  captureScreenshotWithBudget,
  configureScreenshotProjectRoot,
  type ScreenshotCaptureOptions,
} from './screenshot';
// `commandHandlers` and `buildCommandContextForProject` are loaded lazily
// inside respondCommand. Eagerly importing them at module top would pull
// the full agent/analytics import graph into every consumer of this
// file, including unit tests that transitively load
// `notifyDevtoolsRefresh` via applyRuntimeConfig and would then have to mock
// everything that graph reaches. The cost of the lazy import is one
// microtask per /command call.
import type { IpcContext } from '../../main/ipc/ipc-context';
import { getProcessMetrics } from '../../main/diagnostics/process-metrics';
import { getEventLoopLagReport } from '../../main/diagnostics/event-loop-lag';
import { measureHostMemoryCensus } from '../../main/diagnostics/host-memory-census';
import { getWorkflowEngine } from '../../main/workflows/workflow-engine-host';
import { retrievalClient } from '../../main/retrieval/retrieval-client';
import { captureCpuProfile, getStallProfiles, isStallProfilerRunning, stallProfileDirectory } from './stall-profiler';
import { evaluateDiagnosticsBudget } from './diagnostics-budget';
import { getLagJournalLocation } from './lag-journal-host';
import { listLaunches, readLaunch, resolveLaunchId } from './lag-journal-reader';
import { ROTATED_FILE_SUFFIX } from '../../main/diagnostics/async-file-queue';
import type { SessionManager } from '../../main/pty/session-manager';
import { readTerminalTrace } from '../../main/pty/terminal-trace';
import {
  measureComposedCols,
  composedMatchesPty,
  type ComposedWidthMeasurement,
} from './composed-width';
import { detailOwnerRegistry } from '../../main/ipc/handlers/task-detail-ownership';
import { respondCookieJar } from './cookie-jar-routes';

/**
 * Localhost-only HTTP inspection bridge. Bound to a random port via
 * `.listen(0)` so multiple preview instances on the same machine never
 * collide. The port is published into the per-worktree lockfile so
 * external tools can discover it.
 *
 * No auth: localhost-bound is the boundary. Production builds drop this
 * entire module via `__KANGENTIC_DEV__` dead-code elimination, so the
 * server cannot be enabled in shipped binaries.
 *
 * Endpoint dispatch is a flat `if/else` ladder rather than a router
 * library - the surface is small enough that the explicit form is
 * easier to grep than a registration DSL.
 */

interface InspectionServerOptions {
  getMainWindow: () => BrowserWindow | null;
  getEvalEnabled: () => boolean;
  getSessionManager: () => SessionManager | null;
  getProjectRoot: () => string | null;
  getIpcContext: () => IpcContext | null;
  getProjectId: () => string | null;
}

let server: http.Server | null = null;
let boundPort: number | null = null;
let activeOptions: InspectionServerOptions | null = null;

export async function startInspectionServer(
  options: InspectionServerOptions,
): Promise<number | null> {
  if (server !== null) return boundPort;
  activeOptions = options;
  configureScreenshotProjectRoot(() => options.getProjectRoot());

  const httpServer = http.createServer((request, response) => {
    handleRequest(request, response).catch((error) => {
      respondError(response, 500, 'internal-error', error instanceof Error ? error.message : String(error));
    });
  });

  return new Promise((resolve) => {
    httpServer.on('error', () => {
      server = null;
      boundPort = null;
      resolve(null);
    });
    httpServer.listen(0, '127.0.0.1', () => {
      const address = httpServer.address();
      if (typeof address === 'object' && address !== null && 'port' in address) {
        server = httpServer;
        boundPort = address.port;
        resolve(boundPort);
      } else {
        resolve(null);
      }
    });
  });
}

export function stopInspectionServer(): void {
  if (server) {
    closeInspectionServerSafely(server);
    server = null;
    boundPort = null;
    activeOptions = null;
  }
}

/**
 * Synchronous, best-effort shutdown for the inspection server. See
 * `closeMcpHttpServerSafely` in mcp-http-server.ts for the full
 * keep-alive-zombie rationale -- the contract is identical.
 *
 * Exported so unit tests can verify the call ordering without booting
 * the full inspection-server module (it transitively pulls in CDP,
 * screenshot, and the agent commands map).
 */
export function closeInspectionServerSafely(httpServer: Pick<http.Server, 'closeAllConnections' | 'close'>): void {
  try {
    httpServer.closeAllConnections();
    httpServer.close();
  } catch {
    // best-effort
  }
}

async function handleRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const options = activeOptions;
  if (!options) {
    return respondError(response, 503, 'not-installed', 'Inspection server is not active.');
  }
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const method = request.method ?? 'GET';
  const route = `${method} ${url.pathname}`;

  if (route === 'GET /info') {
    return respondJson(response, 200, buildInfo(options));
  }

  if (route === 'GET /process-metrics') {
    return respondJson(response, 200, getProcessMetrics());
  }

  if (route === 'GET /event-loop-lag') {
    const launch = url.searchParams.get('launch');
    if (launch) return respondLagJournal(launch, url, response);
    return respondEventLoopLag(options, response);
  }

  if (route === 'GET /pty-pipeline') {
    return respondPtyPipeline(options, response);
  }

  if (route === 'GET /memory-census') {
    return respondMemoryCensus(response);
  }

  if (route === 'GET /terminal-state') {
    return respondTerminalState(options, response);
  }

  if (route === 'GET /terminal-forensics') {
    return respondTerminalForensics(options, url, response);
  }

  if (route === 'GET /logs') {
    return respondLogs(options, url, response);
  }

  if (route === 'GET /crashes') {
    return respondCrashes(options, url, response);
  }

  if (route === 'GET /ipc-log') {
    return respondIpcLog(options, url, response);
  }

  if (route === 'GET /engine-state') {
    return respondEngineState(options, url, response);
  }

  if (route === 'GET /renderer-state') {
    return respondRendererState(options, response);
  }

  if (route === 'GET /store-state') {
    return respondStoreState(options, url, response);
  }

  if (route === 'GET /console') {
    return respondConsole(options, url, response);
  }

  // Cookie-jar rig. Dispatched HERE, before the CDP-attached gate below, because
  // reading/copying a partition's cookies needs no CDP at all - gating it behind
  // the debugger would make it fail with `cdp-not-attached` whenever the user has
  // DevTools open. Behind Allow Unsafe Operations, like /eval: cookie values are
  // credentials.
  if (route === 'POST /cookie-jar-list' || route === 'POST /cookie-jar-copy') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates the cookie-jar rig; cookie values are credentials).',
      );
    }
    const body = await readJsonBody(request);
    if (body === null) {
      return respondError(response, 400, 'invalid-json', 'Request body must be valid JSON.');
    }
    return respondCookieJar(route, body, {
      json: (statusCode, payload) => respondJson(response, statusCode, payload),
      error: (statusCode, kind, detail) => respondError(response, statusCode, kind, detail),
    });
  }

  // What a workflow's own agent would start with, for the demo capture rig
  // (scripts/lib/demo-mcp-capture.mjs). No CDP needed. Behind Allow Unsafe
  // Operations, like /eval: the answer carries the MCP server's token. Loaded
  // on use for the reason `commandHandlers` is: the prompt builder reaches the
  // project database.
  if (route === 'POST /workflow-agent-launch') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates the workflow agent launch; it carries the MCP token).',
      );
    }
    const body = await readJsonBody(request);
    if (body === null) {
      return respondError(response, 400, 'invalid-json', 'Request body must be valid JSON.');
    }
    const { respondWorkflowAgentLaunch } = await import('./workflow-agent-launch-route');
    return respondWorkflowAgentLaunch(body, options.getIpcContext(), {
      json: (statusCode, payload) => respondJson(response, statusCode, payload),
      error: (statusCode, kind, detail) => respondError(response, statusCode, kind, detail),
    });
  }

  // One board of a saved version as Copy image draws it, for the demo capture rig
  // (scripts/capture-demo-sessions.mjs). Answered as a PNG instead of written to
  // the clipboard. Behind Allow Unsafe Operations, like /eval: it reads any
  // project's artifacts. Loaded on use, since the still page reaches Electron.
  if (route === 'POST /artifact-picture') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates the artifact picture; it reads any project).',
      );
    }
    const body = await readJsonBody(request);
    if (body === null) {
      return respondError(response, 400, 'invalid-json', 'Request body must be valid JSON.');
    }
    const { respondArtifactPicture } = await import('./artifact-picture-route');
    return respondArtifactPicture(body, options.getIpcContext(), {
      json: (statusCode, payload) => respondJson(response, statusCode, payload),
      error: (statusCode, kind, detail) => respondError(response, statusCode, kind, detail),
    });
  }

  // Graceful quit for tooling. scripts/dev.js posts here when a stop file asks
  // it to shut a preview down, so Electron runs its real quit path (before-quit,
  // the synchronous cleanup, the PTY exit-callback drain) instead of being
  // force-killed with its PTY children orphaned, its session records left
  // 'running', and the run reading as abrupt on the next launch. No CDP needed,
  // so it sits above the attach gate. Responds first and quits on the next
  // tick, so the caller has its acknowledgement before before-quit tears this
  // server down.
  if (route === 'POST /quit') {
    respondJson(response, 200, { ok: true });
    setImmediate(() => app.quit());
    return;
  }

  // A whole-window CPU profile of main, for scenarios whose cost is spread
  // over many short spans. Body: `{ "durationMs": 15000 }`. No CDP needed.
  if (route === 'POST /cpu-profile') {
    const body = await readJsonBody(request);
    const requested = typeof body === 'object' && body !== null ? (body as { durationMs?: unknown }).durationMs : undefined;
    const durationMs = typeof requested === 'number' ? requested : 10_000;
    const result = await captureCpuProfile(stallProfileDirectory(app.getPath('userData')), durationMs);
    return respondJson(response, 200, result);
  }

  // Hold main's thread on purpose, so the stall profiler's save can be
  // exercised on demand instead of waiting for a real stall. Body:
  // `{ "ms": 150 }`. Behind Allow Unsafe Operations: it freezes the app for
  // as long as it is told to, up to `MAX_BLOCK_MAIN_MS`.
  if (route === 'POST /block-main') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates /block-main; it freezes the main process).',
      );
    }
    const body = await readJsonBody(request);
    const requested = typeof body === 'object' && body !== null ? (body as { ms?: unknown }).ms : undefined;
    const blockMs = Math.max(1, Math.min(MAX_BLOCK_MAIN_MS, typeof requested === 'number' ? Math.round(requested) : 150));
    const blockedMs = blockMainForDiagnostics(blockMs);
    return respondJson(response, 200, { requestedMs: blockMs, blockedMs });
  }

  // CDP-backed endpoints from this point on need a main window AND an
  // attached debugger. The debugger can be externally detached at any
  // time (most commonly: the user opened DevTools, which steals the
  // connection). Fail fast with an actionable error instead of letting
  // each endpoint reject with a generic "not attached" message.
  const window = options.getMainWindow();
  if (!window) {
    return respondError(response, 503, 'no-main-window', 'Main window is not available yet.');
  }
  if (!isDebuggerAttached(window)) {
    return respondError(
      response,
      503,
      'cdp-not-attached',
      'Chrome DevTools Protocol is not currently attached to the main window. Close DevTools (if open) and toggle Settings -> Developer -> Preview Inspection Server off and on to re-attach.',
    );
  }

  if (route === 'GET /screenshot') {
    return respondScreenshot(window, url, response);
  }

  // Wheel-to-paint timing for a fullscreen agent's terminal (see
  // scroll-latency-route.ts). Needs CDP to drive the wheel and read the
  // renderer's ring, and the session manager to reach the pty host's.
  if (route === 'POST /scroll-latency') {
    const sessionManager = options.getSessionManager();
    if (!sessionManager) {
      return respondError(response, 503, 'no-session-manager', 'Session manager is not available.');
    }
    const body = await readJsonBody(request);
    const { respondScrollLatency } = await import('./scroll-latency-route');
    return respondScrollLatency(body, window, sessionManager, stallProfileDirectory(app.getPath('userData')), {
      json: (statusCode, payload) => respondJson(response, statusCode, payload),
      error: (statusCode, kind, detail) => respondError(response, statusCode, kind, detail),
    });
  }

  if (route === 'GET /screenshot-element') {
    return respondScreenshotElement(window, url, response);
  }

  if (route === 'GET /dom') {
    return respondDom(window, url, response);
  }

  if (route === 'GET /computed-style') {
    return respondComputedStyle(window, url, response);
  }

  if (route === 'GET /bounding-box') {
    return respondBoundingBox(window, url, response);
  }

  if (route === 'GET /query-all') {
    return respondQueryAll(window, url, response);
  }

  if (route === 'GET /bounding-box-all') {
    return respondBoundingBoxAll(window, url, response);
  }

  if (route === 'GET /accessibility-tree') {
    const tree = await getAccessibilityTree(window);
    return respondJson(response, 200, tree ?? { nodes: [] });
  }

  if (route === 'GET /react-component') {
    return respondReactComponent(window, url, response);
  }

  if (route === 'GET /react-tree') {
    return respondReactTree(window, url, response);
  }

  if (route === 'GET /react-recent-renders') {
    return respondReactRecentRenders(window, url, response);
  }

  if (route === 'GET /mutations') {
    return respondMutations(window, url, response);
  }

  if (method === 'POST') {
    return handlePostRequest(route, options, window, request, response);
  }

  return respondError(response, 404, 'unknown-route', route);
}

async function handlePostRequest(
  route: string,
  options: InspectionServerOptions,
  window: BrowserWindow,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const body = await readJsonBody(request);
  if (body === null) {
    return respondError(response, 400, 'invalid-json', 'Request body must be valid JSON.');
  }

  if (route === 'POST /click') {
    return respondClick(window, body, response);
  }

  if (route === 'POST /type') {
    return respondType(window, body, response);
  }

  if (route === 'POST /keypress') {
    return respondKeypress(window, body, response);
  }

  if (route === 'POST /drag') {
    return respondDrag(window, body, response);
  }

  if (route === 'POST /drop-files') {
    return respondDropFiles(window, body, response);
  }

  if (route === 'POST /wait') {
    return respondWait(window, body, response);
  }

  if (route === 'POST /script') {
    return respondScript(options, window, body, response);
  }

  if (route === 'POST /command') {
    return respondCommand(options, body, response);
  }

  if (route === 'POST /pty-input') {
    return respondPtyInput(options, body, response);
  }

  if (route === 'POST /eval') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates kangentic_devtools_eval; the Kangentic browser has its own Allow eval under Browser automation).',
      );
    }
    return respondEval(window, body, response);
  }

  if (route === 'POST /inject-session-event') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Settings → Developer → Allow Unsafe Operations is off (gates session-event injection).',
      );
    }
    return respondInjectSessionEvent(options, body, response);
  }

  if (route === 'POST /capture-trace') {
    return respondCaptureTrace(options, body, response);
  }

  return respondError(response, 404, 'unknown-route', route);
}

// ---------------------------------------------------------------------------
// /info
// ---------------------------------------------------------------------------

function buildInfo(options: InspectionServerOptions): Record<string, unknown> {
  const sessionManager = options.getSessionManager();
  const sessionIds = sessionManager
    ? sessionManager.listSessions().map((session) => session.id)
    : [];
  return {
    pid: process.pid,
    port: boundPort ?? 0,
    sessionIds,
    ts: new Date().toISOString(),
    evalEnabled: options.getEvalEnabled(),
    mainWindowAttached: options.getMainWindow() !== null,
    kangenticVersion: app.getVersion(),
    worktreePath: options.getProjectRoot() ?? null,
  };
}

// ---------------------------------------------------------------------------
// Product diagnostics passthroughs
// ---------------------------------------------------------------------------

interface JsonLineFilter {
  since?: string;
  level?: string;
  source?: string;
  channel?: string;
  limit: number;
}

function respondLogs(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): void {
  const projectRoot = options.getProjectRoot();
  if (!projectRoot) {
    return respondJson(response, 200, []);
  }
  const date = url.searchParams.get('date') ?? today();
  const filter: JsonLineFilter = {
    since: url.searchParams.get('since') ?? undefined,
    level: url.searchParams.get('level') ?? undefined,
    source: url.searchParams.get('source') ?? undefined,
    limit: clampLimit(url.searchParams.get('limit'), 200, 2000),
  };
  const file = path.join(projectRoot, '.kangentic', 'logs', `${date}.log`);
  const entries = readJsonLines<Record<string, unknown>>(file);
  const filtered = entries.filter((entry) => {
    if (filter.since && typeof entry.ts === 'string' && entry.ts < filter.since) return false;
    if (filter.level && entry.level !== filter.level) return false;
    if (filter.source && entry.source !== filter.source) return false;
    return true;
  });
  respondJson(response, 200, filtered.slice(-filter.limit));
}

function respondCrashes(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): void {
  const projectRoot = options.getProjectRoot();
  if (!projectRoot) return respondJson(response, 200, []);
  const directory = path.join(projectRoot, '.kangentic', 'logs', 'crashes');
  let files: string[];
  try {
    files = fs.readdirSync(directory).filter((name) => name.endsWith('.json'));
  } catch {
    return respondJson(response, 200, []);
  }
  files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const since = url.searchParams.get('since') ?? undefined;
  const limit = clampLimit(url.searchParams.get('limit'), 10, 50);
  const records: unknown[] = [];
  for (const name of files) {
    if (records.length >= limit) break;
    try {
      const raw = fs.readFileSync(path.join(directory, name), 'utf-8');
      const record = JSON.parse(raw) as { ts?: string };
      if (since && record.ts && record.ts < since) continue;
      records.push(record);
    } catch {
      // Skip corrupt file
    }
  }
  respondJson(response, 200, records);
}

function respondIpcLog(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): void {
  const projectRoot = options.getProjectRoot();
  if (!projectRoot) return respondJson(response, 200, []);
  const date = url.searchParams.get('date') ?? today();
  const filter: JsonLineFilter = {
    since: url.searchParams.get('since') ?? undefined,
    channel: url.searchParams.get('channel') ?? undefined,
    limit: clampLimit(url.searchParams.get('limit'), 200, 2000),
  };
  const file = path.join(projectRoot, '.kangentic', 'logs', `ipc-${date}.jsonl`);
  // Read the rotated copy (older) before the primary (newer) so a fresh
  // rotation doesn't blank recent-traffic queries; both are chronological.
  const entries = [
    ...readJsonLines<Record<string, unknown>>(file + ROTATED_FILE_SUFFIX),
    ...readJsonLines<Record<string, unknown>>(file),
  ];
  const filtered = entries.filter((entry) => {
    if (filter.since && typeof entry.ts === 'string' && entry.ts < filter.since) return false;
    if (filter.channel && entry.channel !== filter.channel) return false;
    return true;
  });
  respondJson(response, 200, filtered.slice(-filter.limit));
}

// ---------------------------------------------------------------------------
// Engine state (live, in-memory)
// ---------------------------------------------------------------------------

function respondEngineState(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): void {
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'SessionManager is not available.');
  }
  // SessionManager exposes the active engine via session-manager + telemetry
  // accessors. We surface the per-session ActivityStatsSnapshot through the
  // existing IPC channels (session:getActivityStats); reuse the same code
  // path here by reaching into the telemetry directly. Defensive null
  // checks keep this resilient to API drift.
  type EngineHolder = {
    telemetry?: { activityEngine?: { getStatsSnapshot(id: string): unknown } };
  };
  const holder = sessionManager as unknown as EngineHolder;
  const engine = holder.telemetry?.activityEngine;
  if (!engine || typeof engine.getStatsSnapshot !== 'function') {
    return respondError(response, 503, 'no-engine', 'Activity engine is not exposed.');
  }
  const sessionIdParam = url.searchParams.get('sessionId');
  if (sessionIdParam) {
    return respondJson(response, 200, engine.getStatsSnapshot(sessionIdParam));
  }
  const out: Record<string, unknown> = {};
  for (const session of sessionManager.listSessions()) {
    out[session.id] = engine.getStatsSnapshot(session.id);
  }
  respondJson(response, 200, out);
}

// ---------------------------------------------------------------------------
// Performance diagnostics (freeze flight recorder + terminal pipeline)
// ---------------------------------------------------------------------------

/**
 * Event-loop lag for BOTH processes: the main-process report is always
 * available (in-process); the renderer report is a best-effort CDP read of the
 * `window.__kangenticLagReport` global, returning an `unavailable` marker when
 * the debugger is not attached or the recorder is not installed. Together they
 * are a retroactive freeze log - recorded stalls with timestamps + durations.
 * The renderer report separates real freezes (`spikeCount` / `maxLagMs` /
 * `recentSpikes`) from background-throttle artifacts, which land in
 * `hiddenSpikeCount` / `maxHiddenLagMs` so a hidden window's ~900ms throttled
 * ticks do not pollute freeze diagnosis.
 */
async function respondEventLoopLag(
  options: InspectionServerOptions,
  response: http.ServerResponse,
): Promise<void> {
  const main = getEventLoopLagReport();
  let renderer: unknown = { unavailable: 'cdp-not-attached' };
  const window = options.getMainWindow();
  if (window && isDebuggerAttached(window)) {
    try {
      const result = await runtimeEvaluate(
        window,
        `(() => {
          const report = window.__kangenticLagReport;
          return typeof report === 'function' ? report() : null;
        })()`,
      );
      if (result.error) {
        renderer = { error: result.error };
      } else {
        renderer = result.value ?? { unavailable: 'recorder-not-installed' };
      }
    } catch (error) {
      renderer = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const stallProfiler = {
    running: isStallProfilerRunning(),
    profiles: getStallProfiles(),
  };
  // What the diagnostics themselves cost main, against their budget. Every
  // read of this report is the check (see diagnostics-budget.ts).
  const diagnostics = evaluateDiagnosticsBudget(main, stallProfiler.profiles);
  // The launches whose records are on disk, newest first. Pass one's id (or
  // `previous`) as `?launch=` to read it back after a restart.
  let launches: unknown = { unavailable: 'journal-not-started' };
  const journalLocation = getLagJournalLocation();
  if (journalLocation) {
    try {
      launches = await listLaunches(journalLocation.directory, journalLocation.launchId);
    } catch (error) {
      launches = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  // The retrieval worker's own counters, every span per label (main's
  // `worker:` labels are only the spans relayed at 16 ms and over). Never
  // forks a worker to ask.
  let worker: unknown = { unavailable: 'not-running' };
  if (retrievalClient.running) {
    try {
      worker = { syncWorkByLabel: await retrievalClient.call('dev.syncWork', {}) };
    } catch (error) {
      worker = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  // The workflow engine's evaluations (the synchronous read and plan of every
  // running workflow), against its 2 ms p95 budget. Its own spans, since one
  // evaluation is far below the 16 ms floor `recentSlowSyncWork` records.
  const engine = getWorkflowEngine();
  const workflowEngine = engine ? { budgetMs: 2, ...engine.stats() } : { unavailable: 'not-registered' };
  // The pty host's own report: its stalls, delay windows, GC, and every span
  // per label (main's `pty-host:` labels are only the spans of 16 ms and over).
  let ptyHost: unknown = { unavailable: 'no-session-manager' };
  const sessionManager = options.getSessionManager();
  if (sessionManager) {
    try {
      ptyHost = await sessionManager.requestPtyHostDiagnostic('devLagReport', {});
    } catch (error) {
      ptyHost = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  respondJson(response, 200, {
    ts: new Date().toISOString(),
    diagnostics,
    launches,
    main,
    ptyHost,
    worker,
    workflowEngine,
    stallProfiler,
    renderer,
  });
}

/**
 * One launch's lag journal, read back from disk: the launch header and
 * startup timeline, then the stalls, spikes, slow spans, delay windows and
 * renderer long frames it recorded, for main, the pty host and the renderer.
 * `launch` is `previous`, `current`, or an id from the live report's
 * `launches`. `since` and `until` (UTC ISO) narrow the range, and `limit`
 * caps each list at its newest entries.
 */
async function respondLagJournal(
  launch: string,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const journalLocation = getLagJournalLocation();
  if (!journalLocation) {
    return respondError(response, 503, 'journal-not-started', 'The lag journal has not started yet.');
  }
  const launchId = await resolveLaunchId(journalLocation.directory, launch, journalLocation.launchId);
  if (!launchId) {
    const known = await listLaunches(journalLocation.directory, journalLocation.launchId);
    return respondError(
      response,
      404,
      'launch-not-found',
      `No journal for launch "${launch}". Use "previous", "current", or one of: ${known.map((entry) => entry.id).join(', ') || '(none)'}.`,
    );
  }
  const limit = Number(url.searchParams.get('limit'));
  const report = await readLaunch(journalLocation.directory, launchId, {
    since: url.searchParams.get('since') ?? undefined,
    until: url.searchParams.get('until') ?? undefined,
    maxRecords: Number.isInteger(limit) && limit > 0 ? limit : undefined,
  });
  respondJson(response, 200, report);
}

/** The longest `/block-main` will hold main, so a typo cannot freeze the app for minutes. */
const MAX_BLOCK_MAIN_MS = 5_000;

/** Busy-wait on main's thread for `blockMs`. Named so a stall profile shows it as the heaviest function. */
function blockMainForDiagnostics(blockMs: number): number {
  const startedAt = performance.now();
  while (performance.now() - startedAt < blockMs) {
    // Spin. Holding the thread is the whole job.
  }
  return Math.round(performance.now() - startedAt);
}

/** Per-session terminal output-pipeline stats (in-process). Diagnoses
 *  terminal-driven lag: a paused session with high in-flight bytes or a
 *  ballooning pending buffer points at a flooding agent. */
async function respondPtyPipeline(
  options: InspectionServerOptions,
  response: http.ServerResponse,
): Promise<void> {
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'Session manager is not available.');
  }
  respondJson(response, 200, {
    ts: new Date().toISOString(),
    sessions: await sessionManager.getPipelineStats(),
  });
}

/**
 * One low-memory census now (`host-memory-census.ts`), without a low spell:
 * the buckets an event would carry and the local detail lines, also written
 * to the log. Reported nowhere. A host that does not answer rejects into the
 * server's 500.
 */
async function respondMemoryCensus(response: http.ServerResponse): Promise<void> {
  const reading = await measureHostMemoryCensus();
  if (!reading) {
    return respondError(response, 503, 'census-unavailable', 'No census could start: not Windows, no pty host yet, or a census is already running.');
  }
  respondJson(response, 200, { ts: new Date().toISOString(), ...reading });
}

// ---------------------------------------------------------------------------
// Renderer state (Runtime.evaluate'd window globals)
// ---------------------------------------------------------------------------

/**
 * Terminal state: every layer's idea of a terminal's size, joined into one
 * answer, plus the invariants that follow from comparing them.
 *
 * This exists because the interesting terminal failures live in the GAP between
 * the processes. Main knows the PTY's grid; the renderer knows its xterm's grid;
 * neither compares them, and when they drift nothing recovers (xterm re-sends
 * dimensions only when its own size changes, so a mismatch has no path back and
 * the terminal stays wrapped or clipped until resized by hand). Diagnosing it
 * from one side meant reading `.xterm-screen` pixel widths off screenshots.
 *
 * Deliberately one route rather than several narrow ones: new terminal
 * diagnostics extend this payload instead of adding endpoints and tools.
 */
async function respondTerminalState(
  options: InspectionServerOptions,
  response: http.ServerResponse,
): Promise<void> {
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'Session manager is not available.');
  }
  const window = options.getMainWindow();
  if (!window) {
    return respondError(response, 503, 'no-main-window', 'Main window is not available yet.');
  }

  const main = await sessionManager.getTerminalDimensions();
  // The third layer beside the pty-vs-grid invariants: the width the child TUI
  // is actually composing at, read from its own byte stream. Gated on
  // alt-screen because outside it raw pass-through content fakes widths (see
  // composed-width.ts); non-alt-screen sessions report null rather than lie.
  const composedBySession = new Map<string, ComposedWidthMeasurement>();
  for (const dimensionRow of main) {
    if (!dimensionRow.inAltScreen) continue;
    // The live grid rides along as the fold's tie-breaker only (see
    // resolveBaseWidth); it cannot manufacture agreement.
    composedBySession.set(
      dimensionRow.sessionId,
      measureComposedCols(await sessionManager.getRawScrollback(dimensionRow.sessionId), dimensionRow.ptyCols),
    );
  }
  const composedFields = (
    sessionId: string | null,
    ptyCols: number | null,
  ): {
    composedCols: number | null;
    composedColsSampleCount: number;
    composedMatchesPty: boolean | null;
  } => {
    const measurement = sessionId ? composedBySession.get(sessionId) : undefined;
    if (!measurement) {
      return { composedCols: null, composedColsSampleCount: 0, composedMatchesPty: null };
    }
    return {
      composedCols: measurement.composedCols,
      composedColsSampleCount: measurement.sampleCount,
      composedMatchesPty: composedMatchesPty(measurement.composedCols, ptyCols),
    };
  };
  const evaluated = await runtimeEvaluate(
    window,
    `(() => {
      const readGrids = window.__kangenticTerminalGrids;
      const readTrace = window.__kangenticTerminalTrace;
      if (typeof readGrids !== 'function') return null;
      try {
        return {
          grids: readGrids(),
          trace: typeof readTrace === 'function' ? readTrace() : [],
        };
      } catch (error) { return { error: String(error) }; }
    })()`,
  );
  if (evaluated.error) {
    return respondError(response, 500, 'evaluate-failed', evaluated.error);
  }
  const evaluatedValue = (evaluated.value ?? {}) as { grids?: unknown; trace?: unknown };
  const grids = Array.isArray(evaluatedValue.grids) ? evaluatedValue.grids : [];
  const rendererTrace = Array.isArray(evaluatedValue.trace) ? evaluatedValue.trace : [];

  // Join on sessionId and derive the comparisons that matter. `ptyMatchesGrid`
  // false with `gridOverflowPx` 0 is the unrecoverable divergence: the renderer's
  // fit agrees with its container, so xterm will never re-send, so the PTY stays
  // at the wrong width forever.
  const terminals = grids.map((grid) => {
    const row = grid as Record<string, unknown>;
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId : null;
    const mainRow = sessionId ? main.find((candidate) => candidate.sessionId === sessionId) : undefined;
    const gridCols = typeof row.cols === 'number' ? row.cols : null;
    return {
      ...row,
      pty: mainRow ?? null,
      ptyMatchesGrid:
        mainRow && gridCols !== null && mainRow.ptyCols !== null ? mainRow.ptyCols === gridCols : null,
      colsDrift:
        mainRow && gridCols !== null && mainRow.ptyCols !== null ? mainRow.ptyCols - gridCols : null,
      // `composedMatchesPty: false` with `ptyMatchesGrid: true` is the verdict
      // the two-layer invariants structurally cannot reach: every Kangentic
      // layer agrees, and the CHILD missed the geometry.
      ...composedFields(sessionId, mainRow?.ptyCols ?? null),
    };
  });

  respondJson(response, 200, {
    ts: new Date().toISOString(),
    terminals,
    // Sessions main knows about that no mounted xterm is showing. Expected for a
    // background session; suspicious for one the user is looking at. They carry
    // the composed-width fields too: a background session stuck composing at
    // its spawn width is diagnosable without mounting it.
    unmountedSessions: main
      .filter((row) => !grids.some((grid) => (grid as Record<string, unknown>).sessionId === row.sessionId))
      .map((row) => ({ ...row, ...composedFields(row.sessionId, row.ptyCols) })),
    pipeline: await sessionManager.getPipelineStats(),
    // Both processes' lifecycle events on ONE timeline. The terminal bugs worth
    // debugging are orderings - which of resize / repaint / sample / replay-write
    // happened first - and that is only visible merged.
    trace: [...readTerminalTrace(), ...rendererTrace]
      .sort((first, second) => {
        const firstTs = (first as { ts?: number }).ts ?? 0;
        const secondTs = (second as { ts?: number }).ts ?? 0;
        return firstTs - secondTs;
      }),
  });
}

/** Bytes of raw ring returned by default, and the ceiling a caller may ask for. */
const FORENSIC_RAW_TAIL_BYTES = 48 * 1024;
const FORENSIC_RAW_TAIL_MAX_BYTES = 256 * 1024;

/**
 * Render control bytes readable so a tool result can be reasoned about as text.
 * ESC becomes a literal `\x1b` rather than being stripped, because the whole
 * point of reading the raw ring is to see the sequences.
 */
function escapeControlBytes(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, (character) => {
    if (character === '\n') return '\\n';
    if (character === '\r') return '\\r';
    if (character === '\t') return '\\t';
    if (character === '\x1b') return '\\x1b';
    return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

/**
 * Session-scoped terminal forensics: the renderer's grid, main's parsed grid,
 * and the raw bytes that fed both, row by row and side by side.
 *
 * This exists for one question that `/terminal-state` structurally cannot
 * answer. That route reports HOW MANY rows have content (`nonEmptyLines`), which
 * is enough for "the grid collapsed" but not for "rows 17 through 27 are blank
 * and everything around them is correct". Diagnosing a hole needs to know WHICH
 * rows, in all three layers at once:
 *
 * - rows absent from the raw ring: the agent never sent them (upstream).
 * - rows in the ring and in main's parsed grid but not the renderer's xterm:
 *   lost between the two, in the IPC / queue / write path.
 * - rows present in both grids while the pixels are blank: a paint bug, which a
 *   same-instant screenshot of `.xterm-screen` confirms.
 *
 * A separate route rather than more fields on `/terminal-state`, despite that
 * route's own "extend this payload" note: the note is about always-on summary
 * fields, and this payload is per-row text plus a byte dump for ONE session.
 * `/terminal-state` already returns well over 100KB for a busy machine, and
 * folding this in would break it for every caller that just wants dimensions.
 */
async function respondTerminalForensics(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'Session manager is not available.');
  }
  const window = options.getMainWindow();
  if (!window) {
    return respondError(response, 503, 'no-main-window', 'Main window is not available yet.');
  }
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) {
    return respondError(response, 400, 'missing-session-id', 'sessionId is required.');
  }
  const rawTailBytes = clampLimit(
    url.searchParams.get('rawTailBytes'),
    FORENSIC_RAW_TAIL_BYTES,
    FORENSIC_RAW_TAIL_MAX_BYTES,
  );

  const dimensions = (await sessionManager.getTerminalDimensions())
    .find((row) => row.sessionId === sessionId) ?? null;

  // Main's parsed grid, reconstructed by replaying its own serialized frame
  // through a throwaway parser. Going through the public getSerializedFrame
  // keeps this out of PtyBufferManager's internals, at one known cost: that
  // frame is a bare serialize with no tail fold, so it can trail the newest
  // chunk by a macrotask. Harmless when the TUI is idle (the state worth
  // capturing), but a capture taken MID-STREAM can show a legitimate
  // main-vs-renderer difference that is not loss. `serializedAt` is stamped so
  // that ambiguity is visible rather than assumed away.
  let mainGrid: { rows: string[]; error?: string };
  let serializedFrameBytes = 0;
  try {
    const frame = await sessionManager.getSerializedFrame(sessionId);
    serializedFrameBytes = frame.length;
    mainGrid = {
      rows: await renderFrameToRows(
        frame,
        dimensions?.ptyCols ?? 80,
        dimensions?.ptyRows ?? 24,
      ),
    };
  } catch (error) {
    mainGrid = { rows: [], error: String(error) };
  }

  const evaluated = await runtimeEvaluate(
    window,
    `(() => {
      const readRows = window.__kangenticTerminalGridRows;
      if (typeof readRows !== 'function') return null;
      try { return { dumps: readRows(${JSON.stringify(sessionId)}) }; }
      catch (error) { return { error: String(error) }; }
    })()`,
  );
  if (evaluated.error) {
    return respondError(response, 500, 'evaluate-failed', evaluated.error);
  }
  const evaluatedValue = (evaluated.value ?? {}) as { dumps?: unknown };
  const rendererGrids = Array.isArray(evaluatedValue.dumps) ? evaluatedValue.dumps : [];

  const raw = await sessionManager.getRawScrollback(sessionId);
  const tail = sliceTailOnCharacterBoundary(raw, rawTailBytes);

  respondJson(response, 200, {
    ts: new Date().toISOString(),
    sessionId,
    pty: dimensions,
    /** One entry per mounted xterm showing this session (normally one). */
    rendererGrids,
    mainGrid: { ...mainGrid, serializedFrameBytes },
    raw: {
      totalBytes: raw.length,
      tailBytes: tail.length,
      /** Control bytes escaped; search this for a missing row's text. */
      tail: escapeControlBytes(tail),
    },
    trace: readTerminalTrace(sessionId),
  });
}

/**
 * Take the last `length` UTF-16 units of `raw`, nudged forward off a split
 * surrogate pair.
 *
 * A plain `slice(-n)` can land between the halves of an astral character (an
 * emoji in agent output is the realistic case), and a lone surrogate does not
 * survive the JSON response: it degrades to U+FFFD, which reads as corruption in
 * the one capture that is supposed to be trustworthy. Dropping the orphaned half
 * costs one character and keeps the tail honest.
 */
function sliceTailOnCharacterBoundary(raw: string, length: number): string {
  if (raw.length <= length) return raw;
  let start = raw.length - length;
  const code = raw.charCodeAt(start);
  // A low surrogate here means its high half is the character before `start`.
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return raw.slice(start);
}

/**
 * Re-parse a serialized frame into plain viewport rows.
 *
 * A throwaway headless parser rather than a regex over the escape stream: the
 * frame positions cells with absolute and relative cursor moves, so the only
 * faithful way to learn what row N holds is to let a real VT parser lay it out,
 * which is exactly what both the renderer and main already do with these bytes.
 */
async function renderFrameToRows(frame: string, cols: number, rows: number): Promise<string[]> {
  const terminal = new Terminal({
    cols: Math.max(1, cols),
    rows: Math.max(1, rows),
    allowProposedApi: true,
  });
  // Unicode 11 widths, matching the parsers this dump is used to diagnose; a
  // V6 re-parse here would manufacture phantom row mismatches on emoji frames.
  activateUnicode11(terminal);
  try {
    await new Promise<void>((resolve) => {
      terminal.write(frame, () => resolve());
    });
    const buffer = terminal.buffer.active;
    const dumped: string[] = [];
    for (let offset = 0; offset < terminal.rows; offset++) {
      const line = buffer.getLine(buffer.viewportY + offset);
      dumped.push(line ? line.translateToString(true).replace(/\s+$/, '') : '');
    }
    return dumped;
  } finally {
    terminal.dispose();
  }
}

async function respondRendererState(
  options: InspectionServerOptions,
  response: http.ServerResponse,
): Promise<void> {
  const window = options.getMainWindow();
  if (!window) {
    return respondError(response, 503, 'no-main-window', 'Main window is not available yet.');
  }
  const result = await runtimeEvaluate(
    window,
    `(() => {
      const builder = window.__kangenticPreviewSnapshot;
      if (typeof builder !== 'function') return null;
      try {
        return builder();
      } catch (error) {
        return { error: String(error) };
      }
    })()`,
  );
  if (result.error) {
    return respondError(response, 500, 'evaluate-failed', result.error);
  }
  if (result.value === null) {
    return respondError(
      response,
      503,
      'mirror-not-installed',
      'window.__kangenticPreviewSnapshot is not installed yet.',
    );
  }
  respondJson(response, 200, result.value);
}

/**
 * Read a renderer Zustand store (optionally at `path`) via the dev-only
 * `window.__kangenticPreviewStoreState` reader. Mirrors
 * `respondRendererState`. An unknown store / missing path is reported as a
 * 200 whose body carries `error` + the `available` store list, so the
 * agent can self-correct (a 4xx would strip the extra fields at the MCP
 * bridge layer).
 */
async function respondStoreState(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const store = url.searchParams.get('store');
  if (!store) {
    return respondError(response, 400, 'missing-store', 'store query parameter is required.');
  }

  // MAIN-side namespaces, answered without touching the renderer.
  //
  // Not every piece of state a bug lives in is a Zustand store. Task-detail
  // ownership is arbitrated in main and was observable ONLY by calling
  // `resolveOpen` through its IPC handler - which focuses a window and can mount
  // one, so looking at it changed it. Exposed through this same abstract reader
  // (rather than a new tool) so `store_state` stays the one way to read state by
  // name.
  if (store === 'detailOwners') {
    return respondJson(response, 200, { store, value: detailOwnerRegistry.snapshot() });
  }

  const requestedPath = url.searchParams.get('path') ?? '';
  const window = options.getMainWindow();
  if (!window) {
    return respondError(response, 503, 'no-main-window', 'Main window is not available yet.');
  }
  const expression = `(() => {
      const reader = window.__kangenticPreviewStoreState;
      if (typeof reader !== 'function') return null;
      try {
        return reader(${JSON.stringify(store)}, ${JSON.stringify(requestedPath)});
      } catch (error) {
        return { __error: String(error) };
      }
    })()`;
  const result = await runtimeEvaluate<{ __error?: string } | Record<string, unknown> | null>(
    window,
    expression,
  );
  if (result.error) {
    return respondError(response, 500, 'evaluate-failed', result.error);
  }
  if (result.value === null) {
    return respondError(
      response,
      503,
      'mirror-not-installed',
      'window.__kangenticPreviewStoreState is not installed yet.',
    );
  }
  if (typeof result.value === 'object' && result.value !== null && '__error' in result.value) {
    return respondError(response, 500, 'store-read-failed', String(result.value.__error));
  }
  respondJson(response, 200, result.value);
}

function respondConsole(
  options: InspectionServerOptions,
  url: URL,
  response: http.ServerResponse,
): void {
  const window = options.getMainWindow();
  if (!window) return respondJson(response, 200, []);
  const since = url.searchParams.get('since') ?? undefined;
  const level = url.searchParams.get('level') ?? undefined;
  const limit = clampLimit(url.searchParams.get('limit'), 100, 500);
  const entries = getConsoleEntries(window).filter((entry) => {
    if (since && entry.ts < since) return false;
    if (level && level !== 'all' && entry.level !== level) return false;
    return true;
  });
  respondJson(response, 200, entries.slice(-limit));
}

// ---------------------------------------------------------------------------
// CDP-backed endpoints
// ---------------------------------------------------------------------------

/**
 * A background preview's window is minimized (#1302). Measured on Windows: a
 * capture of it in the first seconds of boot missed the 5 s bound on three
 * launches of five, and the next capture, right after the miss, returned in
 * under 100 ms both times it was tried. One taken 20 s in did not miss. So a miss on a
 * minimized window gets one more try. A visible window keeps the single attempt.
 * A renderer busy booting can also miss the limit on the reads before a capture,
 * so that counts as a miss too.
 */
async function captureOwnWindow<Captured>(
  window: BrowserWindow,
  capture: () => Promise<Captured>,
): Promise<Captured> {
  try {
    return await capture();
  } catch (error) {
    const missed = error instanceof ScreenshotNotComposited || error instanceof PageNotAnsweringError;
    if (!missed || window.isDestroyed() || !window.isMinimized()) throw error;
    return capture();
  }
}

async function respondScreenshot(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const fullPage = url.searchParams.get('fullPage') === 'true';
  const formatParam = url.searchParams.get('format') as 'png' | 'jpeg' | null;
  const format = formatParam ?? (fullPage ? 'jpeg' : 'jpeg');
  const qualityParam = url.searchParams.get('quality');
  const defaultQuality = format === 'jpeg' ? (fullPage ? 75 : 80) : undefined;
  const quality = qualityParam ? Number.parseInt(qualityParam, 10) : defaultQuality;
  const maxBytesParam = url.searchParams.get('maxBytes') ?? url.searchParams.get('maxKb');
  const maxBytes = parseMaxBytes(maxBytesParam, url.searchParams.get('maxKb') !== null);
  const captureOptions: ScreenshotCaptureOptions = {
    format,
    quality,
    fullPage,
    maxBytes,
    // Kangentic's own window, not a <webview> guest: Chromium can grow its
    // view for a capture, so nothing bounds it.
    surface: null,
  };
  const result = await captureOwnWindow(window, () => captureScreenshotWithBudget(window, captureOptions));
  if (!result) {
    return respondError(response, 500, 'screenshot-failed', 'Page.captureScreenshot returned no data.');
  }
  respondJson(response, 200, result);
}

async function respondScreenshotElement(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const selector = url.searchParams.get('selector');
  if (!selector) {
    return respondError(response, 400, 'missing-selector', 'selector query parameter is required.');
  }
  const formatParam = url.searchParams.get('format') as 'png' | 'jpeg' | null;
  const qualityParam = url.searchParams.get('quality');
  const maxBytesParam = url.searchParams.get('maxBytes') ?? url.searchParams.get('maxKb');
  const maxBytes = parseMaxBytes(maxBytesParam, url.searchParams.get('maxKb') !== null);
  const result = await captureOwnWindow(window, () => captureElementClip(window, selector, {
    format: formatParam ?? 'png',
    quality: qualityParam ? Number.parseInt(qualityParam, 10) : undefined,
    maxBytes,
    surface: null,
  }));
  if (!result) {
    return respondError(response, 500, 'screenshot-failed', 'Element clip capture returned no data.');
  }
  if ('error' in result) {
    return respondError(response, 404, 'selector-not-found', `No element matched ${selector}.`);
  }
  respondJson(response, 200, result);
}

function parseMaxBytes(rawValue: string | null, isKb: boolean): number | undefined {
  if (!rawValue) return undefined;
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return isKb ? parsed * 1024 : parsed;
}

async function respondDom(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const selector = url.searchParams.get('selector') ?? 'html';
  const includeBox = url.searchParams.get('includeBox') === 'true';
  // Resolve the selector once so getOuterHTML and (optionally)
  // getBoxModel can target the same nodeId without paying for a second
  // DOM.getDocument + DOM.querySelector roundtrip.
  const nodeId = await resolveSelectorPublic(window, selector);
  if (!nodeId) {
    return respondError(response, 404, 'selector-not-found', `No element matched ${selector}.`);
  }
  const html = await getOuterHtmlByNodeId(window, nodeId);
  if (html === null) {
    return respondError(response, 404, 'selector-not-found', `No element matched ${selector}.`);
  }
  if (!includeBox) {
    return respondJson(response, 200, { selector, outerHTML: html });
  }
  const box = await getBoundingBoxByNodeId(window, nodeId);
  if (!box || !Array.isArray(box.content) || box.content.length < 8) {
    return respondJson(response, 200, { selector, outerHTML: html, box: null });
  }
  // Reduce the box quad to the {x,y,width,height} the agent actually
  // wants for click/screenshot follow-ups. The full quad is still
  // available via /bounding-box for callers that need the raw shape.
  const cornerXs = [box.content[0], box.content[2], box.content[4], box.content[6]];
  const cornerYs = [box.content[1], box.content[3], box.content[5], box.content[7]];
  const minX = Math.min(...cornerXs);
  const minY = Math.min(...cornerYs);
  const maxX = Math.max(...cornerXs);
  const maxY = Math.max(...cornerYs);
  respondJson(response, 200, {
    selector,
    outerHTML: html,
    box: {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    },
  });
}

async function respondComputedStyle(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const selector = url.searchParams.get('selector');
  if (!selector) {
    return respondError(response, 400, 'missing-selector', 'selector query parameter is required.');
  }
  const styles = await getComputedStyle(window, selector);
  if (!styles) {
    return respondError(response, 404, 'selector-not-found', `No element matched ${selector}.`);
  }
  respondJson(response, 200, { selector, computedStyle: styles });
}

async function respondBoundingBox(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const selector = url.searchParams.get('selector');
  if (!selector) {
    return respondError(response, 400, 'missing-selector', 'selector query parameter is required.');
  }
  const box = await getBoundingBox(window, selector);
  if (!box) {
    return respondError(response, 404, 'selector-not-found', `No element matched ${selector}.`);
  }
  respondJson(response, 200, { selector, ...box });
}

async function respondQueryAll(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  return respondQueryAllVariant(window, url, response, {
    includeHtml: url.searchParams.get('includeHtml') === 'true',
    includeAttributes: true,
    htmlMaxChars: 1024,
  });
}

async function respondBoundingBoxAll(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  return respondQueryAllVariant(window, url, response, {
    includeHtml: false,
    includeAttributes: false,
    htmlMaxChars: 0,
  });
}

/**
 * Shared body for `/query-all` (rich: attributes, optional HTML) and
 * `/bounding-box-all` (lean: box + tag only). Both validate the selector,
 * clamp the limit, and measure every matching element in one round-trip;
 * they differ only in which per-element fields are collected.
 */
async function respondQueryAllVariant(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
  fields: { includeHtml: boolean; includeAttributes: boolean; htmlMaxChars: number },
): Promise<void> {
  const selector = url.searchParams.get('selector');
  if (!selector) {
    return respondError(response, 400, 'missing-selector', 'selector query parameter is required.');
  }
  const limit = clampLimit(url.searchParams.get('limit'), 100, 1000);
  const result = await queryAllElements(window, selector, { ...fields, limit });
  if (result.error) {
    return respondError(response, 500, 'evaluate-failed', result.error);
  }
  if (!result.value) {
    return respondError(response, 500, 'query-failed', 'query-all returned no result.');
  }
  respondJson(response, 200, result.value);
}

async function respondReactComponent(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const selector = url.searchParams.get('selector');
  if (!selector) {
    return respondError(response, 400, 'missing-selector', 'selector query parameter is required.');
  }
  const result = await runtimeEvaluate(
    window,
    `(() => {
      const bridge = window.__kangenticPreviewReact;
      if (!bridge || typeof bridge.query !== 'function') return null;
      try {
        return bridge.query(${JSON.stringify(selector)});
      } catch (error) {
        return { error: String(error) };
      }
    })()`,
  );
  if (result.error) return respondError(response, 500, 'evaluate-failed', result.error);
  if (result.value === null) {
    return respondError(
      response,
      503,
      'react-bridge-not-installed',
      'window.__kangenticPreviewReact is not installed yet.',
    );
  }
  respondJson(response, 200, result.value);
}

async function respondReactTree(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const rootSelector = url.searchParams.get('rootSelector') ?? 'body';
  const maxDepth = clampLimit(url.searchParams.get('maxDepth'), 6, 20);
  const result = await runtimeEvaluate(
    window,
    `(() => {
      const bridge = window.__kangenticPreviewReact;
      if (!bridge || typeof bridge.tree !== 'function') return null;
      return bridge.tree(${JSON.stringify(rootSelector)}, ${maxDepth});
    })()`,
  );
  if (result.error) return respondError(response, 500, 'evaluate-failed', result.error);
  respondJson(response, 200, result.value ?? null);
}

async function respondReactRecentRenders(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const limit = clampLimit(url.searchParams.get('limit'), 50, 100);
  const result = await runtimeEvaluate(
    window,
    `(() => {
      const bridge = window.__kangenticPreviewReact;
      if (!bridge || typeof bridge.recentRenders !== 'function') return [];
      return bridge.recentRenders(${limit});
    })()`,
  );
  if (result.error) return respondError(response, 500, 'evaluate-failed', result.error);
  respondJson(response, 200, result.value ?? []);
}

async function respondMutations(
  window: BrowserWindow,
  url: URL,
  response: http.ServerResponse,
): Promise<void> {
  const sinceMs = Number.parseInt(url.searchParams.get('sinceMs') ?? '5000', 10);
  const result = await runtimeEvaluate(
    window,
    `(() => {
      const bridge = window.__kangenticPreviewMutations;
      if (typeof bridge !== 'function') return [];
      return bridge(${Number.isFinite(sinceMs) ? sinceMs : 5000});
    })()`,
  );
  if (result.error) return respondError(response, 500, 'evaluate-failed', result.error);
  respondJson(response, 200, result.value ?? []);
}

// ---------------------------------------------------------------------------
// Interaction (POST /click /type /keypress /drag /wait /script)
// ---------------------------------------------------------------------------

/**
 * The script step types that send mouse or keyboard input. A script step of one
 * of these types carries the hidden-page note its route of the same name gives.
 */
const INPUT_STEP_TYPES: ReadonlySet<string> = new Set(['click', 'type', 'keypress', 'drag']);

/**
 * What the caller should know about input sent to a hidden page, or null when
 * the page is visible or its state cannot be read.
 *
 * A preview window that is minimized or fully covered reads `hidden`. Its input
 * still lands: `scripts/probe-hidden-input.js` measured CDP clicks, typing,
 * keypresses and a pointer drag arriving as trusted events in a covered and in
 * a minimized window on Electron 45.6.1, on Windows 11, macOS 26 and Linux X11,
 * and a real preview completed a dnd-kit reorder while minimized. These routes
 * refused a hidden page with 409 `window-hidden` until then, on a reading taken
 * with Electron 45.3.3 that did not reproduce (task #1371). Re-run the probe on
 * an Electron upgrade.
 *
 * What a hidden page does stop is painting, so the input is sent and the caller
 * is told what that means for checking its effect. A locked screen, a display
 * that is off and a page hidden past five minutes were not measured; the note
 * stays true for them, since it tells the caller to check the DOM either way.
 */
async function hiddenPageNote(window: BrowserWindow): Promise<string | null> {
  const visibility = await runtimeEvaluate(window, 'document.visibilityState');
  if (visibility.error !== null || visibility.value !== 'hidden') return null;
  return 'Sent. The preview window is hidden (minimized, or fully covered by another window), so the page is not painting: '
    + 'animations, requestAnimationFrame, ResizeObserver and screenshots wait until it is shown, and each drag step takes about 100 ms. '
    + 'Check the result with a DOM or store query, not a screenshot.';
}

/**
 * The `note` field an input's success answer spreads in: the hidden-page note,
 * or nothing. Read once the input is sent, so a request or step that fails
 * pays no extra page round trip and carries no note.
 */
async function hiddenNoteFields(window: BrowserWindow): Promise<{ note?: string }> {
  const note = await hiddenPageNote(window);
  return note === null ? {} : { note };
}

interface ClickBody {
  selector?: string;
  x?: number;
  y?: number;
  coordSpace?: 'viewport' | 'image';
  button?: ClickButton;
}

const CLICK_BUTTONS: readonly ClickButton[] = ['left', 'right', 'middle'];

/** A body's `button`, left when absent, null when it names no button. */
function parseClickButton(value: unknown): ClickButton | null {
  if (value === undefined) return 'left';
  return CLICK_BUTTONS.find((button) => button === value) ?? null;
}

/**
 * How long a right press waits for main's `context-menu` event. It arrives
 * after the press has been acknowledged: Chromium fires `contextmenu` on the
 * release on Windows, the page runs its handlers, and only then does main hear
 * that the page left the menu to it. A press with no native menu waits all of
 * this, so it stays short. Measured on Windows (Electron 45, a minimized
 * preview): the image menu and the edit menu each opened 3 to 4 ms after the
 * press started, so 250 ms leaves room for a loaded machine. The window opens
 * once the release is acknowledged, so a slow selector resolve or a hover in a
 * hidden window cannot spend it before the menu has had its chance.
 */
const NATIVE_MENU_SETTLE_MS = 250;
const NATIVE_MENU_POLL_MS = 10;

type NativeMenuReport =
  | { opened: false }
  /** `afterMs` counts from the start of the click call, selector resolve included. */
  | { opened: true; kind: NativeContextMenuKind; items: string[]; closed: boolean; afterMs: number };

/**
 * Whether a right press opened one of main's native context menus, and if it
 * did, close it. A native popup left open sits on the screen behind the dev
 * tool's back and takes the next click, and a page capture never shows it, so
 * the call reports it in words and leaves nothing behind. Called once the
 * release is acknowledged. `pressedAt` is taken before the click call starts,
 * so a menu that was already open before it is never reported or closed.
 */
async function nativeMenuAfterRightPress(pressedAt: number): Promise<NativeMenuReport> {
  const deadline = Date.now() + NATIVE_MENU_SETTLE_MS;
  for (;;) {
    const record = currentNativeContextMenu();
    if (record && record.openedAt >= pressedAt) {
      return {
        opened: true,
        kind: record.kind,
        items: record.labels,
        closed: closeNativeContextMenu(),
        afterMs: record.openedAt - pressedAt,
      };
    }
    if (Date.now() >= deadline) return { opened: false };
    await new Promise((resolve) => setTimeout(resolve, NATIVE_MENU_POLL_MS));
  }
}

/** The fields a non-left click adds to its answer. */
async function buttonFields(
  button: ClickButton,
  pressedAt: number,
): Promise<{ button?: ClickButton; nativeMenu?: NativeMenuReport }> {
  if (button === 'left') return {};
  if (button === 'middle') return { button };
  return { button, nativeMenu: await nativeMenuAfterRightPress(pressedAt) };
}

async function respondClick(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const click = body as ClickBody;
  const button = parseClickButton(click.button);
  if (button === null) {
    return respondError(response, 400, 'invalid-button', '`button` must be left, right or middle.');
  }
  if (typeof click.selector === 'string') {
    const pressedAt = Date.now();
    const ok = await clickAtCenterOfSelector(window, click.selector, {}, button);
    if (!ok) {
      return respondError(response, 404, 'selector-not-found', `No element matched ${click.selector}.`);
    }
    return respondJson(response, 200, {
      ok: true,
      ...(await buttonFields(button, pressedAt)),
      ...(await hiddenNoteFields(window)),
    });
  }
  if (typeof click.x === 'number' && typeof click.y === 'number') {
    const mapped = await mapClickCoordsToViewport(
      window,
      { x: click.x, y: click.y },
      click.coordSpace ?? 'viewport',
    );
    if (!mapped) {
      return respondError(
        response,
        500,
        'coord-mapping-failed',
        'Could not read deviceScaleFactor for image-space coordinate mapping.',
      );
    }
    const pressedAt = Date.now();
    await pressAndRelease(window, mapped, button);
    return respondJson(response, 200, {
      ok: true,
      coordSpace: click.coordSpace ?? 'viewport',
      dispatched: { x: mapped.x, y: mapped.y },
      ...(await buttonFields(button, pressedAt)),
      ...(await hiddenNoteFields(window)),
    });
  }
  return respondError(response, 400, 'missing-target', 'Provide either `selector` or both `x` and `y`.');
}

async function mapClickCoordsToViewport(
  window: BrowserWindow,
  point: { x: number; y: number },
  coordSpace: 'viewport' | 'image',
): Promise<{ x: number; y: number } | null> {
  if (coordSpace === 'viewport') return point;
  const layout = await getLayoutMetrics(window);
  if (!layout) return null;
  return {
    x: point.x / layout.deviceScaleFactor,
    y: point.y / layout.deviceScaleFactor,
  };
}

interface TypeBody {
  selector?: string;
  text: string;
  clearFirst?: boolean;
}

async function respondType(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as TypeBody;
  if (typeof params.text !== 'string') {
    return respondError(response, 400, 'missing-text', '`text` is required.');
  }
  if (typeof params.selector === 'string') {
    const ok = await clickAtCenterOfSelector(window, params.selector);
    if (!ok) {
      return respondError(response, 404, 'selector-not-found', `No element matched ${params.selector}.`);
    }
    if (params.clearFirst) {
      await dispatchKeypress(window, 'Ctrl+a');
      await dispatchKeyEvent(window, { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await dispatchKeyEvent(window, { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
    }
  }
  await typeText(window, params.text);
  respondJson(response, 200, { ok: true, ...(await hiddenNoteFields(window)) });
}

interface KeypressBody {
  keys: string;
}

async function respondKeypress(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as KeypressBody;
  if (typeof params.keys !== 'string') {
    return respondError(response, 400, 'missing-keys', '`keys` is required.');
  }
  const ok = await dispatchKeypress(window, params.keys);
  if (!ok) {
    return respondError(response, 400, 'unknown-key', `Could not parse key combo: ${params.keys}.`);
  }
  respondJson(response, 200, { ok: true, ...(await hiddenNoteFields(window)) });
}

interface DragBody {
  fromSelector: string;
  toSelector: string;
  steps?: number;
}

async function respondDrag(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as DragBody;
  if (typeof params.fromSelector !== 'string' || typeof params.toSelector !== 'string') {
    return respondError(
      response,
      400,
      'missing-selectors',
      '`fromSelector` and `toSelector` are required.',
    );
  }
  const ok = await dragFromTo(window, params.fromSelector, params.toSelector, {
    steps: params.steps,
  });
  if (!ok) {
    return respondError(response, 404, 'selector-not-found', 'Drag source or target selector did not match.');
  }
  respondJson(response, 200, { ok: true, ...(await hiddenNoteFields(window)) });
}

interface DropFilesBody {
  selector: string;
  paths: string[];
}

async function respondDropFiles(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as DropFilesBody;
  if (typeof params.selector !== 'string') {
    return respondError(response, 400, 'missing-selector', '`selector` is required.');
  }
  if (!Array.isArray(params.paths) || params.paths.length === 0
    || params.paths.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    return respondError(response, 400, 'missing-paths', '`paths` must be a non-empty list of file paths.');
  }
  // Absolute and existing, checked here rather than left to the page: Chromium
  // silently drops a `files` entry it cannot stat, and the page would then see
  // a drop with fewer files than asked for, reported as success. Both halves
  // are needed: on Windows `path.isAbsolute` accepts a bare `/mnt/c/shot.png`
  // (a leading separator is drive-relative there), so `existsSync` is what
  // rejects a WSL-shaped path on a Windows host.
  const missing = params.paths.filter((entry) => !path.isAbsolute(entry) || !fs.existsSync(entry));
  if (missing.length > 0) {
    return respondError(
      response,
      400,
      'path-not-found',
      `Every path must be absolute and exist on disk. Not found: ${missing.join(', ')}`,
    );
  }
  const ok = await dropFilesOnSelector(window, params.selector, params.paths);
  if (!ok) {
    return respondError(response, 404, 'selector-not-found', 'Drop target selector did not match.');
  }
  respondJson(response, 200, { ok: true, dropped: params.paths.length });
}

interface WaitBody {
  selector?: string;
  domText?: string;
  timeoutMs?: number;
  intervalMs?: number;
}

async function respondWait(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as WaitBody;
  const timeoutMs = clampNumber(params.timeoutMs, 30000, 60000);
  const intervalMs = clampNumber(params.intervalMs, 100, 1000);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (params.selector) {
      const html = await getOuterHtml(window, params.selector);
      if (html !== null) {
        if (!params.domText || html.includes(params.domText)) {
          return respondJson(response, 200, { ok: true, matchedAt: new Date().toISOString() });
        }
      }
    } else if (params.domText) {
      const html = await getOuterHtml(window, 'body');
      if (html !== null && html.includes(params.domText)) {
        return respondJson(response, 200, { ok: true, matchedAt: new Date().toISOString() });
      }
    } else {
      return respondError(response, 400, 'missing-condition', 'Provide either `selector` or `domText`.');
    }
    await sleep(intervalMs);
  }
  respondError(response, 408, 'timeout', `Condition not met within ${timeoutMs}ms.`);
}

interface ScriptStep {
  type: 'click' | 'type' | 'keypress' | 'drag' | 'wait' | 'screenshot' | 'eval';
  [key: string]: unknown;
}

interface ScriptStepTrace {
  index: number;
  type: string;
  ok: boolean;
  durationMs: number;
  error?: string;
  screenshotPath?: string;
  screenshotUri?: string;
  /** Serialized return value of an `eval` step (undefined for other steps). */
  value?: unknown;
  /** An input step's hidden-page note (see `hiddenPageNote`). */
  note?: string;
}

async function respondScript(
  options: InspectionServerOptions,
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as { steps?: ScriptStep[]; abortOnError?: boolean };
  if (!Array.isArray(params.steps)) {
    return respondError(response, 400, 'missing-steps', '`steps` array is required.');
  }
  const trace: ScriptStepTrace[] = [];
  for (let stepIndex = 0; stepIndex < params.steps.length; stepIndex++) {
    const step = params.steps[stepIndex];
    const stepStart = performance.now();
    try {
      const stepOutput = await runScriptStep(options, window, step);
      const noteFields = INPUT_STEP_TYPES.has(step.type) ? await hiddenNoteFields(window) : {};
      trace.push({
        index: stepIndex,
        type: step.type,
        ok: true,
        durationMs: performance.now() - stepStart,
        ...(stepOutput ?? {}),
        ...noteFields,
      });
    } catch (error) {
      trace.push({
        index: stepIndex,
        type: step.type,
        ok: false,
        durationMs: performance.now() - stepStart,
        error: error instanceof Error ? error.message : String(error),
      });
      if (params.abortOnError !== false) break;
    }
  }
  respondJson(response, 200, { trace });
}

interface ScriptStepOutput {
  screenshotPath?: string;
  screenshotUri?: string;
  value?: unknown;
}

async function runScriptStep(
  options: InspectionServerOptions,
  window: BrowserWindow,
  step: ScriptStep,
): Promise<ScriptStepOutput | void> {
  switch (step.type) {
    case 'click': {
      const selector = step.selector as string | undefined;
      if (!selector) throw new Error('click step requires `selector`.');
      const button = parseClickButton(step.button);
      if (button === null) throw new Error('click step `button` must be left, right or middle.');
      const pressedAt = Date.now();
      const ok = await clickAtCenterOfSelector(window, selector, {}, button);
      if (!ok) throw new Error(`No element matched ${selector}.`);
      // A right press reports and closes any native menu, as the click tool does,
      // so the script's next step is not aimed at a page under an open popup.
      if (button === 'right') return { value: { nativeMenu: await nativeMenuAfterRightPress(pressedAt) } };
      return;
    }
    case 'type': {
      const text = step.text as string | undefined;
      if (typeof text !== 'string') throw new Error('type step requires `text`.');
      const selector = step.selector as string | undefined;
      if (selector) {
        const focused = await clickAtCenterOfSelector(window, selector);
        if (!focused) throw new Error(`No element matched ${selector}.`);
      }
      await typeText(window, text);
      return;
    }
    case 'keypress': {
      const keys = step.keys as string | undefined;
      if (!keys) throw new Error('keypress step requires `keys`.');
      const ok = await dispatchKeypress(window, keys);
      if (!ok) throw new Error(`Unknown key combo: ${keys}.`);
      return;
    }
    case 'drag': {
      const fromSelector = step.fromSelector as string | undefined;
      const toSelector = step.toSelector as string | undefined;
      if (!fromSelector || !toSelector) throw new Error('drag step requires `fromSelector` + `toSelector`.');
      const ok = await dragFromTo(window, fromSelector, toSelector);
      if (!ok) throw new Error('drag selectors did not match.');
      return;
    }
    case 'wait': {
      const ms = clampNumber(step.ms as number | undefined, 250, 30000);
      await sleep(ms);
      return;
    }
    case 'screenshot': {
      // Always persist screenshots taken during a script to disk so the
      // trace stays small. The agent reads the resulting file via Read
      // (the path is included in the per-step trace entry). This keeps
      // a 50-step script trace from ballooning even if the agent
      // requests a screenshot every step.
      const captured = await captureOwnWindow(window, () => captureScreenshotWithBudget(window, {
        format: 'jpeg',
        quality: 75,
        // Force file mode by setting a tight inline ceiling.
        inlineCeiling: 1,
        surface: null,
      }));
      if (!captured || captured.mode !== 'file') return;
      return { screenshotPath: captured.filePath, screenshotUri: captured.fileUri };
    }
    case 'eval': {
      if (!options.getEvalEnabled()) throw new Error('eval step requires `previewEvalEnabled`.');
      const expression = step.expression as string | undefined;
      if (typeof expression !== 'string') throw new Error('eval step requires `expression`.');
      const result = await runtimeEvaluate(window, expression);
      if (result.error) throw new Error(result.error);
      return { value: result.value };
    }
    default:
      throw new Error(`Unknown step type: ${step.type}.`);
  }
}

interface CommandBody {
  command: string;
  params?: Record<string, unknown>;
  projectId?: string;
}

/**
 * Proxy that runs a product MCP command (`commandHandlers`) inside the
 * preview process. Solves the "ephemeral preview projects can't be
 * targeted by project tools" gap: an outer agent can call
 * kangentic_devtools_run_command with `instanceId` to operate on the
 * preview's actual DB, since the preview holds the only live IpcContext
 * for its data dir.
 *
 * Optional `projectId` lets the caller target a specific project the
 * preview knows about (rare). Default uses whatever project the preview
 * has open right now.
 */
async function respondCommand(
  options: InspectionServerOptions,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as CommandBody;
  if (typeof params.command !== 'string') {
    return respondError(response, 400, 'missing-command', '`command` is required.');
  }
  const ipcContext = options.getIpcContext();
  if (!ipcContext) {
    return respondError(response, 503, 'no-ipc-context', 'IPC context is not available yet.');
  }
  const targetProjectId = params.projectId ?? options.getProjectId();
  if (!targetProjectId) {
    return respondError(
      response,
      503,
      'no-project',
      'Preview has no project open and no projectId was provided.',
    );
  }
  const { commandHandlers } = await import('../../main/agent/commands');
  const { buildCommandContextForProject } = await import('../../main/agent/mcp-project-context');
  const commandContext = buildCommandContextForProject(ipcContext, targetProjectId);
  if (!commandContext) {
    return respondError(
      response,
      404,
      'unknown-project',
      `Project ${targetProjectId} is not registered in this preview.`,
    );
  }
  const handler = (commandHandlers as Record<string, unknown>)[params.command];
  if (typeof handler !== 'function') {
    return respondError(response, 400, 'unknown-command', `Unknown command: ${params.command}.`);
  }
  try {
    const handlerFn = handler as (
      params: Record<string, unknown>,
      context: typeof commandContext,
    ) => Promise<unknown> | unknown;
    const result = await Promise.resolve(handlerFn(params.params ?? {}, commandContext));
    respondJson(response, 200, result);
  } catch (error) {
    respondJson(response, 200, {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface PtyInputBody {
  sessionId: string;
  keys?: string;
  bytes?: string;
}

async function respondPtyInput(
  options: InspectionServerOptions,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as PtyInputBody;
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'SessionManager is not available.');
  }
  if (typeof params.sessionId !== 'string') {
    return respondError(response, 400, 'missing-sessionId', '`sessionId` is required.');
  }
  let toWrite: string | null;
  if (typeof params.keys === 'string') {
    toWrite = mapKeysToBytes(params.keys);
  } else if (typeof params.bytes === 'string') {
    if (!options.getEvalEnabled()) {
      return respondError(
        response,
        403,
        'eval-disabled',
        'Raw `bytes` form requires Settings → Developer → Allow Unsafe Operations.',
      );
    }
    toWrite = Buffer.from(params.bytes, 'base64').toString('utf-8');
  } else {
    return respondError(response, 400, 'missing-input', 'Provide `keys` or `bytes`.');
  }
  if (toWrite === null) {
    return respondError(response, 400, 'unknown-keys', `Could not map keys: ${params.keys}.`);
  }
  type SessionWriter = { write(sessionId: string, data: string): void | boolean };
  const writer = sessionManager as unknown as SessionWriter;
  if (typeof writer.write !== 'function') {
    return respondError(response, 503, 'no-writer', 'SessionManager.write is not exposed.');
  }
  writer.write(params.sessionId, toWrite);
  respondJson(response, 200, { ok: true });
}

function mapKeysToBytes(keys: string): string | null {
  const map: Record<string, string> = {
    Enter: '\r',
    Escape: '\x1b',
    Tab: '\t',
    Backspace: '\x7f',
    'Ctrl+C': '\x03',
    'Ctrl+D': '\x04',
    Up: '\x1b[A',
    Down: '\x1b[B',
    Left: '\x1b[D',
    Right: '\x1b[C',
  };
  if (map[keys]) return map[keys];
  // Unknown chord: treat as literal text (the caller probably wants that).
  return keys;
}

interface EvalBody {
  expression: string;
}

async function respondEval(
  window: BrowserWindow,
  body: unknown,
  response: http.ServerResponse,
): Promise<void> {
  const params = body as EvalBody;
  if (typeof params.expression !== 'string') {
    return respondError(response, 400, 'missing-expression', '`expression` is required.');
  }
  const result = await runtimeEvaluate(window, params.expression);
  if (result.error) return respondError(response, 500, 'evaluate-failed', result.error);
  respondJson(response, 200, { value: result.value });
}

interface InjectSessionEventBody {
  sessionId: string;
  event: unknown;
}

function respondInjectSessionEvent(
  options: InspectionServerOptions,
  body: unknown,
  response: http.ServerResponse,
): void {
  const params = body as InjectSessionEventBody;
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'SessionManager is not available.');
  }
  type EventInjector = {
    telemetry?: { ingestEvents(sessionId: string, events: unknown[]): void };
  };
  const injector = sessionManager as unknown as EventInjector;
  if (typeof injector.telemetry?.ingestEvents !== 'function') {
    return respondError(response, 503, 'no-injector', 'telemetry.ingestEvents is not exposed.');
  }
  if (typeof params.sessionId !== 'string' || params.event === undefined) {
    return respondError(response, 400, 'missing-fields', '`sessionId` and `event` are required.');
  }
  injector.telemetry.ingestEvents(params.sessionId, [params.event]);
  respondJson(response, 200, { ok: true });
}

interface CaptureTraceBody {
  sessionId: string;
}

/**
 * Bundle a session's full input stream into a portable replay fixture.
 *
 * Reads four passively-recorded streams from `.kangentic/sessions/<id>/`
 * (events.jsonl, status-deltas.jsonl, pty-chunks.jsonl), snapshots the
 * engine's recent transitions ring, and writes them all into
 * `.kangentic/traces/<isoTs>-<id>/` along with a meta.json. The
 * resulting directory can be copied straight into
 * `tests/fixtures/replay/` to pin the engine's behavior on this trace.
 *
 * Pre-condition: passive recording has been active during the session
 * (always-on in dev builds via trace-recorder.ts). Missing input files
 * are skipped silently. For rotatable files (status-deltas / pty-chunks)
 * the rotated `.1` copy is concatenated before the live primary so the
 * bundle is a single chronological file representing the recorder's
 * full retained stream.
 */
function respondCaptureTrace(
  options: InspectionServerOptions,
  body: unknown,
  response: http.ServerResponse,
): void {
  const params = body as CaptureTraceBody;
  if (typeof params.sessionId !== 'string' || !params.sessionId) {
    return respondError(response, 400, 'missing-sessionId', '`sessionId` is required.');
  }
  // Defense in depth: the inspection bridge is localhost-only and
  // dev-only, but the sessionId flows directly into path.join below.
  // Rejecting traversal-shaped values prevents an MCP caller from
  // mkdir'ing outside .kangentic/traces/.
  if (/[/\\\0]/.test(params.sessionId) || params.sessionId.includes('..')) {
    return respondError(response, 400, 'invalid-sessionId', '`sessionId` contains illegal characters.');
  }
  const projectRoot = options.getProjectRoot();
  if (!projectRoot) {
    return respondError(response, 503, 'no-project', 'Preview has no project open.');
  }
  const sessionManager = options.getSessionManager();
  if (!sessionManager) {
    return respondError(response, 503, 'no-session-manager', 'SessionManager is not available.');
  }
  type EngineHolder = {
    telemetry?: { activityEngine?: { getStatsSnapshot(id: string): unknown } };
  };
  const holder = sessionManager as unknown as EngineHolder;
  const engine = holder.telemetry?.activityEngine;

  const sessionDir = path.join(projectRoot, '.kangentic', 'sessions', params.sessionId);
  if (!fs.existsSync(sessionDir)) {
    return respondError(response, 404, 'no-session-dir', `No session directory at ${sessionDir}.`);
  }

  const isoTs = new Date().toISOString().replace(/[:.]/g, '-');
  const traceDir = path.join(projectRoot, '.kangentic', 'traces', `${isoTs}-${params.sessionId}`);
  try {
    fs.mkdirSync(traceDir, { recursive: true });
  } catch (error) {
    return respondError(
      response,
      500,
      'mkdir-failed',
      error instanceof Error ? error.message : String(error),
    );
  }

  // Files the trace recorder writes (and may have rotated). For these,
  // bundle the rotated copy + the live primary concatenated in
  // chronological order so the resulting bundle is a single file
  // representing the recorder's full retained stream. events.jsonl is
  // not in this set because the agent's hook writes it directly and
  // never rotates it.
  const ROTATABLE_FILES = new Set(['status-deltas.jsonl', 'pty-chunks.jsonl']);
  const copied: string[] = [];
  const skipped: string[] = [];
  for (const name of ['events.jsonl', 'status-deltas.jsonl', 'pty-chunks.jsonl']) {
    const sourcePath = path.join(sessionDir, name);
    const rotatedPath = sourcePath + '.1';
    const destPath = path.join(traceDir, name);
    const parts: Buffer[] = [];
    if (ROTATABLE_FILES.has(name) && fs.existsSync(rotatedPath)) {
      try {
        parts.push(fs.readFileSync(rotatedPath));
      } catch {
        // Rotated copy unreadable - fall through and keep just the
        // primary so the bundle is partial rather than missing.
      }
    }
    if (fs.existsSync(sourcePath)) {
      try {
        parts.push(fs.readFileSync(sourcePath));
      } catch {
        // Primary unreadable - bundle whatever we already collected.
      }
    }
    if (parts.length === 0) {
      skipped.push(name);
      continue;
    }
    try {
      fs.writeFileSync(destPath, parts.length === 1 ? parts[0] : Buffer.concat(parts));
      copied.push(name);
    } catch {
      skipped.push(name);
    }
  }

  // Save the full ActivityStatsSnapshot (counters, recentTransitions
  // ring, compensation tallies) so the trace bundle is self-contained
  // for human inspection. The replay harness only consumes the JSONL
  // streams; this file is for "what was the engine seeing at capture
  // time" diagnostics.
  const engineSnapshot = engine ? engine.getStatsSnapshot(params.sessionId) : null;
  fs.writeFileSync(
    path.join(traceDir, 'transitions.json'),
    JSON.stringify(engineSnapshot, null, 2),
  );

  const meta = {
    capturedAt: new Date().toISOString(),
    sessionId: params.sessionId,
    kangenticVersion: app.getVersion(),
    copied,
    skipped,
    note: 'Bundled by kangentic_devtools_capture_trace. Replay via tests/unit/activity-engine-trace-replay.test.ts:replayBundle.',
  };
  fs.writeFileSync(path.join(traceDir, 'meta.json'), JSON.stringify(meta, null, 2));

  respondJson(response, 200, { path: traceDir, copied, skipped });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readJsonBody(request: http.IncomingMessage): Promise<unknown | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
    request.on('error', () => resolve(null));
  });
}

function readJsonLines<T>(filePath: string): T[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // skip corrupt
    }
  }
  return out;
}

function respondJson(
  response: http.ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
}

function respondError(
  response: http.ServerResponse,
  statusCode: number,
  kind: string,
  detail: string,
): void {
  respondJson(response, statusCode, { ok: false, error: { kind, detail } });
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function clampLimit(value: string | null, defaultValue: number, max: number): number {
  if (!value) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultValue;
  return Math.min(parsed, max);
}

function clampNumber(value: number | undefined, defaultValue: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return defaultValue;
  return Math.min(value, max);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
