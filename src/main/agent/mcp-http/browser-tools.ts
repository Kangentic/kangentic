import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WebContents } from 'electron';
import { z } from 'zod/v4';
import {
  withGuest,
  validateNavigationUrl,
  navigateGuest,
  type BrowserCapability,
  type DriverResult,
} from '../../browser/browser-pane-driver';
import {
  browserPaneRegistry,
  type BrowserPaneEntry,
  type ResolveTargetSelector,
} from '../../browser/browser-pane-registry';
import { openPaneForCallerTask, closePanes } from '../../browser/browser-pane-opener';
import { callerMayReachSurface, surfaceIsListedFor } from '../../browser/surface-reach';
import { browserEngine } from '../../browser/browser-engine';
import { popOutPaneForCallerTask, dockPaneForCallerTask } from '../../browser/browser-pane-detach';
import type { ResolvedBrowserAutomationConfig } from '../../browser/browser-automation-config';
import { GUEST_DRIVE_WAIT_TIMEOUT_MS } from '../../browser/guest-drive-queue';
import { detectDevServerError, describeDevServerError, type DevServerError } from '../../browser/dev-server-error';
import { answeredBefore, answerOrNullBefore, pageReadDeadline } from '../../browser/cdp/page-read';
import {
  clickAtCenterOfSelector,
  pressAndRelease,
  dispatchKeyEvent,
  dispatchKeypress,
  dragFromTo,
  dropFilesOnSelector,
  getDialogEntries,
  getNetworkEntries,
  getOuterHtml,
  getBoundingBox,
  getConsoleEntries,
  getLayoutMetrics,
  hoverSelector,
  queryAllElements,
  scrollBy,
  selectOptionOnSelector,
  setDialogResponse,
  typeText,
} from '../../browser/cdp/cdp';
import type { ClickButton } from '../../browser/cdp/cdp';
import { boundedEvaluate } from '../../browser/cdp/bounded-evaluate';
import { parseKeyCombo } from '../../browser/cdp/key-combo';
import {
  captureScreenshotWithBudget,
  captureElementClip,
  describeViewportCapture,
  type ScreenshotResponse,
} from '../../browser/cdp/screenshot';
import {
  browserCaptureDirectory,
  captureFileFields,
  CAPTURE_COPY_DESCRIPTION,
  copyScreenshotForCaller,
  deliverLocally,
  evaluatedValueText,
  saveScreenshotToFile,
  writeBrowserCaptureFile,
  type CaptureDelivery,
} from './browser-capture-file';
import {
  applyViewport,
  captureSurfaceAtCaptureTime,
  clearViewport,
  MAX_VIEWPORT_DIMENSION,
  MIN_VIEWPORT_DIMENSION,
  WINDOW_ANCHORS,
  type ApplyViewportOutcome,
} from '../../browser/viewport-override';
import {
  applyThrottle,
  clearThrottle,
  describeThrottle,
  MAX_CPU_SLOWDOWN,
  MAX_NETWORK_KBPS,
  MAX_NETWORK_LATENCY_MS,
  MAX_REQUEST_HOLD_MS,
  MAX_REQUEST_HOLD_RULES,
  NETWORK_PRESETS,
  type ThrottleOutcome,
} from '../../browser/throttle';
import { driverToolResult, screenshotToolResult, errorToolResult, type McpToolResult } from './tool-result';
import { noteOf } from '../../browser/driver-note';
import { READ_ONLY_ANNOTATIONS, MUTATING_ANNOTATIONS } from './annotations';
import { BROWSER_PANE_OPEN_PURPOSES, BROWSER_PANE_REASON_MAX_LENGTH } from '../../../shared/types';

/**
 * The user-facing `kangentic_browser_*` MCP tool family. Drives the embedded
 * Browser pane (an Electron `<webview>` guest) via the in-process CDP driver -
 * no HTTP bridge, no lockfile. Unlike the dev-only `kangentic_devtools_*`
 * tools (which target the app's own window over HTTP), these ship in
 * production and target the dev server the USER has loaded in a task's pane.
 *
 * Every tool routes through `withGuest`, which gates the call against the
 * global automation policy, resolves the target pane, attaches CDP, and shapes
 * a `{ kind, detail }` error envelope. Capability tiers: observe (screenshot,
 * query, console, wait), interact (click/type/keypress/drag), navigate, eval.
 *
 * Every target is scoped to the connection's own project (the `<projectId>`
 * segment of the MCP URL). This family deliberately takes NO `project`
 * argument and is deliberately NOT handed the `RequestResolver`, so "there is
 * no path to another project's pane" is a type-level guarantee rather than a
 * convention. See `.claude/rules/browser-automation-driver.md`.
 */

const SESSION_DESC =
  'Surface handle (pane_… or lane_…) from kangentic_browser_open_pane or kangentic_browser_list_panes, in your own project. It names one tab; a gone tab fails with surface-gone. Omit to use your own surface. Not an agent session id.';
const TASK_DESC =
  'A taskId in your own project whose Browser surface to target, instead of sessionId. Omit both for your own surface.';

const TARGET_SHAPE = {
  sessionId: z.string().optional().describe(SESSION_DESC),
  taskId: z.string().optional().describe(TASK_DESC),
};

/**
 * Why a throttle request cannot be sent, or null when it can. The schema checks
 * the same bounds; this is the second check `set_viewport` also makes, for a
 * value that reaches the body as NaN or out of range.
 */
export function invalidThrottleInput(input: {
  latencyMs?: number;
  downloadKbps?: number;
  uploadKbps?: number;
  cpuSlowdown?: number;
  delays?: { urlContains: string; delayMs: number }[];
}): string | null {
  const inRange = (value: number, minimum: number, maximum: number): boolean =>
    Number.isFinite(value) && value >= minimum && value <= maximum;
  if (input.latencyMs !== undefined && !inRange(input.latencyMs, 0, MAX_NETWORK_LATENCY_MS)) {
    return `latencyMs must be between 0 and ${MAX_NETWORK_LATENCY_MS}. Got ${String(input.latencyMs)}.`;
  }
  for (const [name, value] of [['downloadKbps', input.downloadKbps], ['uploadKbps', input.uploadKbps]] as const) {
    if (value !== undefined && !(inRange(value, 0, MAX_NETWORK_KBPS) && value > 0)) {
      return `${name} must be above 0 and at most ${MAX_NETWORK_KBPS}. Got ${String(value)}. Pass network: "none" to lift the limit.`;
    }
  }
  if (input.cpuSlowdown !== undefined && !inRange(input.cpuSlowdown, 1, MAX_CPU_SLOWDOWN)) {
    return `cpuSlowdown must be between 1 and ${MAX_CPU_SLOWDOWN}. Got ${String(input.cpuSlowdown)}.`;
  }
  if (input.delays !== undefined) {
    if (input.delays.length > MAX_REQUEST_HOLD_RULES) {
      return `delays takes at most ${MAX_REQUEST_HOLD_RULES} entries. Got ${input.delays.length}.`;
    }
    for (const delay of input.delays) {
      if (delay.urlContains.length === 0) return 'Each delay needs a non-empty urlContains.';
      if (!Number.isInteger(delay.delayMs) || !inRange(delay.delayMs, 1, MAX_REQUEST_HOLD_MS)) {
        return `delayMs must be a whole number of ms between 1 and ${MAX_REQUEST_HOLD_MS}. Got ${String(delay.delayMs)}.`;
      }
    }
  }
  return null;
}

/**
 * What `kangentic_browser_open_pane` answers when the agent leaves out why it
 * is opening the pane (decision 46, option 2C). The MCP SDK returns a schema
 * failure to the agent as a tool error carrying these messages, so the call
 * opens nothing and the agent is told exactly what to send on its retry.
 */
const OPEN_PANE_PURPOSE_REQUIRED =
  'Say why you are opening the Browser pane: pass purpose "for-user" if the user should look at the page, or "own-work" if you are using it for your own work. Nothing was opened.';
const OPEN_PANE_REASON_REQUIRED =
  `Pass reason: one line up to ${BROWSER_PANE_REASON_MAX_LENGTH} characters that follows "Agent is", for example "measuring canvas board heights". Nothing was opened.`;

/**
 * Why a passkey sign-in fails for the agent, on the two tools that load a page.
 * The behavior is `src/main/browser/passkey-guard.ts`; the numbers were measured
 * on Electron 45 (decision 47 in the embedded-browser decision log).
 */
const PASSKEY_NOTE =
  'Passkeys: while you drive a surface, its passkey (WebAuthn) requests go to an empty virtual authenticator, so no OS passkey dialog opens and a passkey sign-in fails at once with NotAllowedError or OperationError. Sign in another way, or ask the user to sign in in the pane and then make only calls that do not lock it (kangentic_browser_wait notices when they are done) until they say they are finished. A passkey a page creates while you drive works when the page asks for it by credential id, until the user takes the pane back.';

/**
 * Whether a tool takes the pane from the user, on every `kangentic_browser_*`
 * description (task #1290). A call at a tier that takes the pane
 * (`capabilityTakesPane`) veils it, swallows the user's clicks, routes their keys
 * to the terminal and puts passkeys on the virtual authenticator, for the call
 * and about 5 s after. An observe call does none of that. An agent that asked the
 * user to act in the pane needs to know which is which, or it polls a lock over
 * the very sign-in it is waiting for. `mcp-tool-list-parity.test.ts` checks each
 * tool carries the note its tier earns.
 */
export const PANE_LOCK_NOTE =
  " Locks the pane: while this runs and for about 5 s after, the user's clicks and keys do not reach the page.";
export const PANE_FREE_NOTE =
  " Does not lock the pane: the user's clicks and keys keep reaching the page while this runs.";

/** The longest `kangentic_browser_wait`, under the MCP client's own call timeout (measured, see the tool). */
const WAIT_MAX_TIMEOUT_MS = 45_000;

type TargetArgs = { sessionId?: string; taskId?: string };

/**
 * Strict selector matching (GitHub #820), on every tool that acts on ONE
 * element named by a selector. Default true, as a Playwright Locator is: a
 * selector that names two visible elements is refused with
 * `ambiguous-selector` and its candidates, instead of acting on whichever came
 * first. `strict: false` is the old first-match reading.
 */
const STRICT_SHAPE = {
  strict: z.boolean().optional().describe('Default true: when the selector matches more than one visible element, nothing is done and the call fails with ambiguous-selector, listing the matches with a unique selector for each. Hidden matches do not count. Pass false to act on the first match in document order.'),
};

/** The strictness a tool body passes down: on unless the agent turned it off. */
function strictness(strict: boolean | undefined): { strict: boolean } {
  return { strict: strict ?? true };
}

/**
 * Said when x/y arrive without `coordSpace`. The click still runs in viewport
 * space, as it always has; the warning exists because image pixels read as
 * viewport pixels land somewhere else whenever a screenshot holds more than one
 * pixel per CSS pixel, and a click on a modal's backdrop closes the modal.
 */
const IMPLICIT_COORD_SPACE_WARNING =
  'x and y were read as viewport CSS pixels because coordSpace was not passed. '
  + 'If they came from a kangentic_browser_screenshot, pass coordSpace: "image" when that screenshot reported scale 1, '
  + 'or divide them by its pixelsPerCssPixel and pass viewport coordinates when its scale was below 1. '
  + 'Pass coordSpace: "viewport" to say these are viewport coordinates and silence this warning.';

type ClickOutcome =
  | { ok: true; button?: ClickButton; dispatched?: { x: number; y: number }; warning?: string }
  | { error: 'selector-not-found' | 'coord-mapping-failed' | 'missing-target' };

/** Reads the live automation policy once per call so a Settings flip applies immediately. */
export type AutomationConfigReader = () => ResolvedBrowserAutomationConfig;

/**
 * The `SessionManager` lookup these tools need to find the caller's own task.
 * Declared narrowly here rather than imported from `steering-tools.ts` so the
 * browser family carries no dependency on the steering family; `SessionManager`
 * satisfies it structurally.
 */
export interface BrowserSessionLookup {
  getSessionTaskId(sessionId: string): string | undefined;
  /**
   * The session's Command Terminal slot, or undefined when it is not a
   * Command Terminal. Asked FIRST by `resolveMcpCaller`: a Command Terminal's
   * registry row carries a synthetic task id that names no task. Optional for
   * a lookup that sees no Command Terminals (a test's fake); `SessionManager`
   * always has it.
   */
  getCommandTerminalSlot?(sessionId: string): string | undefined;
  /** The name a project's live Command Terminal in a slot shows, for `list_panes`. */
  getCommandTerminalName?(projectId: string, slot: string): string | undefined;
  /**
   * The task a Design agent session draws for, or undefined for any other
   * session. `resolveMcpCaller` reads it to give the Designer a browser of its
   * own (#1517).
   */
  getDesignAgentFor?(sessionId: string): string | undefined;
}

export interface BrowserToolDependencies {
  /**
   * The project this connection is bound to, from the MCP URL path. Always
   * present: `buildContext(projectId)` 404s an unknown project before any tool
   * is registered.
   */
  projectId: string;
  /**
   * The caller's session id, from the MCP URL path
   * (`/mcp/<projectId>/<callerSessionId>`). Undefined for a human-driven
   * client and the two-segment `.kangentic/mcp-config.json` URL. Never
   * required: it only sharpens the implicit default.
   */
  callerSessionId?: string;
  /**
   * Session lookup used to map `callerSessionId` to the caller's own task.
   * Null before the IPC context exists (the MCP server starts ahead of
   * `createWindow`), which degrades the default rather than refusing.
   */
  sessions?: BrowserSessionLookup | null;
  /**
   * The folder `saveToFile` writes this caller's captures to
   * (`browserCaptureDirectory`): a `.kangentic/` folder inside its working
   * directory. Absent, a save goes to a temp folder. A getter, not a resolver:
   * the family still has no path to another project.
   */
  captureDirectory?: () => string;
  /**
   * Where every screenshot is also written, so the agent copies it from
   * inside its working directory and never from Claude Code's tool-results
   * folder (`copyScreenshotForCaller`, task #1136). Null, or absent, for no
   * copy: a remote project, or a caller with no folder of its own.
   */
  captureCopyDirectory?: () => string | null;
  /**
   * Puts a saved capture where the caller's agent reads it. Absent, it stays here. Bound to the URL's project, like
   * `captureDirectory`, so the family still has no path to another project.
   */
  deliverCapture?: CaptureDelivery;
  /** Brings files an agent names on its host to this computer, or null for a project here. */
  fetchDroppedFiles?: (paths: readonly string[], directory: string) => Promise<{ localPaths: string[]; failures: string[] } | null>;
}

const SAVE_TO_FILE_DESC =
  'Write the result to a file in a Kangentic captures folder inside your working directory and return its path and size instead of the inline result. Use it for large output you will read, copy or build on, such as page HTML or a full-quality screenshot for an artifact.';

/**
 * A capture's byte budget: the caller's `maxBytes` inline, or none when the
 * capture goes to a file, which keeps its full quality. It is still planned
 * to the pane's own pixels.
 */
function captureBudget(saveToFile: boolean | undefined, maxBytes: number | undefined): { inlineCeiling: number } | { maxBytes: number | undefined } {
  return saveToFile === true ? { inlineCeiling: Number.MAX_SAFE_INTEGER } : { maxBytes };
}

/**
 * A result that names the pane's URLs. The pane is on this computer wherever the agent runs, so on a remote project
 * `localhost` in one of these is the user's computer, not the agent's host.
 */
function paneUrlResult<Data extends object>(result: DriverResult<Data>): McpToolResult {
  return driverToolResult(result.ok ? { ...result, data: { ...result.data, location: 'local' } } : result);
}

/** A saveToFile write that failed, as the tool's error result. `drive` is the call that read it, for its note. */
function saveFailedResult(subject: string, error: unknown, drive: DriverResult<unknown>): McpToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return errorToolResult({ kind: 'save-failed', detail: `${subject} could not be written: ${message}` }, noteOf(drive).note);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function clampNumber(value: number | undefined, defaultValue: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return defaultValue;
  return Math.min(value, max);
}

/** How long a history move waits for its navigation to commit before the URL
 *  is read anyway. A same-document back (a hash change) fires no
 *  `did-navigate` at all, so this bound is the normal path there, not an
 *  error case. */
const HISTORY_NAVIGATE_TIMEOUT_MS = 3_000;

export function registerBrowserTools(
  server: McpServer,
  getAutomationConfig: AutomationConfigReader,
  dependencies: BrowserToolDependencies,
  // From `callerBrowserOwner` (caller-task.ts), passed in so one request
  // looks it up once. It is the caller's task id, or its Command Terminal's
  // owner key (`src/shared/browser/browser-owner.ts`): the browser pipeline keys a
  // surface by that one string, so it rides the `callerTaskId` fields below.
  callerTaskId: string | undefined,
): void {
  const { projectId, callerSessionId } = dependencies;
  const captureDirectory = (): string =>
    dependencies.captureDirectory?.()
      ?? browserCaptureDirectory({ projectPath: null, callerSessionId: undefined, sessionCwd: null, projectId });
  const deliver = dependencies.deliverCapture ?? deliverLocally;

  // Caller scope is stamped here, not taken from tool arguments, so no tool can
  // opt out of it. This is the single point that scopes the 20 tools driving
  // through `drive()` below. The two lifecycle tools (open_pane / close_pane)
  // build their own equivalent selector in `browser-pane-opener.ts`, from the
  // same caller identity - see .claude/rules/browser-automation-driver.md.
  const selectorFrom = (args: TargetArgs): ResolveTargetSelector => ({
    sessionId: args.sessionId,
    taskId: args.taskId,
    projectId,
    callerSessionId,
    callerTaskId,
  });

  // Helper: run a capability-gated CDP operation against the target pane.
  const drive = <Result>(
    capability: BrowserCapability,
    target: TargetArgs,
    fn: (webContents: WebContents, entry: BrowserPaneEntry) => Promise<Result>,
    configOverride?: ResolvedBrowserAutomationConfig,
    lockWaitMs?: number,
  ): Promise<DriverResult<Result>> =>
    withGuest<Result>(
      { selector: selectorFrom(target), capability, config: configOverride ?? getAutomationConfig(), lockWaitMs },
      fn,
    );

  /**
   * A screenshot as the tool returns it. Written to a file when the caller
   * asked. Otherwise with a copy in the caller's copies folder, which the
   * result names: an inline image's bytes, or the file a capture past the
   * inline ceiling wrote under the inspected checkout. With no copy folder, or
   * a copy that fails, the result is the capture's own.
   */
  const screenshotResult = async (
    shot: ScreenshotResponse,
    save: boolean,
    prefix: 'screenshot' | 'element',
    // The drive that took it, for its note.
    drive: DriverResult<unknown>,
  ): Promise<McpToolResult> => {
    if (shot.mode === 'file' || !save) {
      const copyDirectory = dependencies.captureCopyDirectory?.() ?? null;
      const copy = copyDirectory ? await copyScreenshotForCaller(copyDirectory, prefix, shot) : null;
      if (shot.mode === 'inline') return screenshotToolResult({ ok: true, data: shot, ...noteOf(drive) }, copy);
      return screenshotToolResult({ ok: true, data: copy ? { ...shot, filePath: copy.filePath, fileUri: copy.fileUri } : shot, ...noteOf(drive) });
    }
    try {
      return screenshotToolResult({ ok: true, data: await saveScreenshotToFile(captureDirectory(), prefix, shot, deliver), ...noteOf(drive) });
    } catch (error) {
      return saveFailedResult('The screenshot', error, drive);
    }
  };

  // ── Discovery ─────────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_list_panes',
    {
      description:
        'List the embedded Browser surfaces open in your project - at most one per task, and a Design agent\'s own hidden page is listed only to that Design agent: each entry carries its surface handle (`sessionId`, pass it back as sessionId), `ownerSessionId` (the agent session it serves), taskId, kind (`pane` = a visible pane, `lane` = the offscreen form of the same surface, used when no pane can mount, and the only form a Design agent\'s page takes), `visibility` (showing = the user can see it; hidden = the user hid it behind the terminal; parked = its task window is closed; offscreen = a lane; every value is still driveable), current URL, and whether it is alive / debugger-attached. A pane the user CLOSED is not listed: its handle answers `surface-gone` saying the user closed the browser, and kangentic_browser_open_pane opens a fresh one. Use this to discover a handle or taskId to pass to the other kangentic_browser_* tools, or to confirm the user has a dev server loaded. Panes in other projects are excluded by default and cannot be driven from this connection; pass includeOtherProjects to see them too. Returns an empty list when no pane is open. `engine` names the pane\'s Chromium version, which can trail Chrome stable, and `engine.note` says what to do when a result depends on recent browser behavior.' + PANE_FREE_NOTE,
      inputSchema: z.object({
        includeOtherProjects: z
          .boolean()
          .optional()
          .describe(
            'Also list Browser panes in other projects. They are listed for visibility only and cannot be driven from this connection. Default false.',
          ),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args: { includeOtherProjects?: boolean }) => {
      const config = getAutomationConfig();
      const scoped = browserPaneRegistry.listForProject(projectId, callerTaskId);
      // `driveable` tracks `sameProject` today and is reported separately so a
      // future liveness or policy gate has somewhere to live without the agent
      // having to re-derive what it may act on.
      // A Design agent's hidden page is listed to that Designer alone, and a
      // Designer drives nothing but it (`surface-reach.ts`, #1517).
      const listed = (args.includeOtherProjects ? browserPaneRegistry.list() : scoped.panes)
        .filter((pane) => surfaceIsListedFor(callerTaskId, pane.taskId));
      const panes = listed.map(
        (pane) => ({
          ...pane,
          // A Command Terminal's pane names its terminal as its header does, so an
          // agent can tell the user which terminal's browser it means.
          commandTerminalName: pane.commandTerminalSlot && pane.projectId
            ? dependencies.sessions?.getCommandTerminalName?.(pane.projectId, pane.commandTerminalSlot) ?? null
            : null,
          sameProject: pane.projectId === projectId,
          driveable: pane.projectId === projectId && callerMayReachSurface(callerTaskId, pane.taskId),
        }),
      );
      const payload = {
        automationEnabled: config.enabled,
        projectId,
        location: 'local',
        panes,
        otherProjectPaneCount: scoped.otherProjectPaneCount,
        unknownProjectPaneCount: scoped.unknownProjectPaneCount,
        engine: browserEngine(),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: { ...payload, items: panes },
      };
    },
  );

  // ── Lifecycle (open / close a pane) ───────────────────────────────────
  server.registerTool(
    'kangentic_browser_open_pane',
    {
      description:
        "Open the embedded Browser pane for YOUR OWN task and load a URL, so you can drive it with the other kangentic_browser_* tools. Say why with `purpose` and `reason`. \"for-user\": a page the user should look at; the pane opens beside the terminal, and a pane the user hid is shown again. \"own-work\": a page you use yourself; the pane opens behind the terminal, where the user can open it to watch, and a pane already showing stays as it is. While you drive the page, its label reads \"Agent is <reason>\". It never opens, raises or focuses a window: with the task's window closed the pane runs out of sight, fully driveable, and `pane.visibility` says so. Returns the surface once it is registered and driveable; `pane.sessionId` is its handle, and `engine` names the pane's Chromium version, which can trail Chrome stable; `engine.note` says what to do when a result depends on recent browser behavior. A task has exactly ONE browser surface: calling again with a different url navigates it, and there is no way to open one for another task or project. If your project is not the one open in Kangentic, the surface comes up OFFSCREEN (`offscreen: true`), fully driveable, and becomes a visible pane by itself once one can mount. A Design agent's browser is always a hidden page of its own. " + PASSKEY_NOTE + PANE_LOCK_NOTE,
      inputSchema: z.object({
        url: z
          .string()
          .optional()
          .describe(
            "Absolute http(s) URL to load, e.g. http://localhost:5173. Omit to reuse the task's saved Browser URL, or the project default. If neither exists, pass one - a pane with no URL registers nothing and cannot be driven.",
          ),
        purpose: z
          .enum(BROWSER_PANE_OPEN_PURPOSES, { error: OPEN_PANE_PURPOSE_REQUIRED })
          .describe(
            '"for-user" if the user should look at the page (it opens beside the terminal); "own-work" if you are using it yourself, to measure, capture or check your own files (it opens behind the terminal).',
          ),
        reason: z
          .string({ error: OPEN_PANE_REASON_REQUIRED })
          .trim()
          .min(1, { error: OPEN_PANE_REASON_REQUIRED })
          .max(BROWSER_PANE_REASON_MAX_LENGTH, { error: OPEN_PANE_REASON_REQUIRED })
          .describe(
            `What you are doing, one line up to ${BROWSER_PANE_REASON_MAX_LENGTH} characters, written to follow "Agent is". For example "measuring canvas board heights" or "showing you the Priority column in the Backlog list".`,
          ),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ url, purpose, reason }) => {
      const result = await openPaneForCallerTask({
        projectId,
        callerSessionId,
        callerTaskId,
        url,
        purpose,
        reason,
        // Opening always loads a URL, so this is a navigation-tier action:
        // "Allow navigation" off in Settings disables this tool too.
        capability: 'navigate',
        config: getAutomationConfig(),
      });
      // Only an opened surface names the engine; a refusal passes through as it came.
      const resultWithEngine = result.ok ? { ...result, data: { ...result.data, engine: browserEngine() } } : result;
      return paneUrlResult(resultWithEngine);
    },
  );

  server.registerTool(
    'kangentic_browser_close_pane',
    {
      description:
        "Close embedded Browser panes, putting them away exactly as the user's Browser pill does. The task's detail window stays open. With no arguments this closes your own task's pane, and your own detached Browser window (from kangentic_browser_pop_out) if one is open, even when no pane is registered in it; pass all to close every pane in your project; a lane named by its handle is destroyed. A Design agent closes only its own hidden page, whatever it passes. A pane in a detached window is closed by closing that window. A pane you close this way is not handed off to a lane. Panes in other projects are left alone and reported as a count unless you pass includeOtherProjects. The response lists the surfaces actually closed and, as closedWindows, the detached windows it closed, so a partial close is never reported as complete." + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        all: z
          .boolean()
          .optional()
          .describe(
            'Close every pane in scope instead of a single target. Use this for "close all browsers". Takes precedence over sessionId and taskId, which are ignored when this is set.',
          ),
        includeOtherProjects: z
          .boolean()
          .optional()
          .describe(
            'Also close Browser panes belonging to other projects. Off by default, because another project may have an agent mid-verification in its pane. Only pass this when the user asked for every browser everywhere.',
          ),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, all, includeOtherProjects }) => {
      const result = await closePanes({
        projectId,
        callerSessionId,
        callerTaskId,
        sessionId,
        taskId,
        all,
        includeOtherProjects,
        config: getAutomationConfig(),
      });
      return driverToolResult(result);
    },
  );

  // ── Navigate (adopt a URL) ────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_navigate',
    {
      description:
        "Point the task's embedded Browser pane at a URL (e.g. http://localhost:4200) so you can drive and verify a dev server. This navigates the in-app pane the user has open, not a general web browser. The pane's URL bar and per-task saved URL update automatically. http(s) only. " + PASSKEY_NOTE + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        url: z.string().describe('Absolute http(s) URL to load, e.g. http://localhost:4200.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, url }) => {
      // Read the policy once and reuse it for both the URL/host validation and
      // the capability gate, so a mid-call Settings flip cannot let a URL pass
      // validation against one snapshot and gate against another.
      const config = getAutomationConfig();
      const validated = validateNavigationUrl(url, config);
      if (!validated.ok) return errorToolResult(validated.error);
      const result = await drive<{ ok: true; url: string }>('navigate', { sessionId, taskId }, async (webContents) => {
        // Bounded: an unbounded load holds the guest's drive lock against every
        // other caller if the dev server accepts the connection and then stalls.
        await navigateGuest(webContents, validated.url);
        return { ok: true, url: validated.url };
      }, config);
      return paneUrlResult(result);
    },
  );

  // ── Observe: screenshot ───────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_screenshot',
    {
      description:
        "Capture a screenshot of the task's Browser pane (the loaded dev server). Returns an inline image. Defaults to JPEG; the response includes viewport + scale metadata for mapping image coordinates back to the page: divide an image coordinate by `pixelsPerCssPixel` for the CSS one. A pane's screenshot can hold no more pixels than the pane itself, so a viewport wider than the pane comes back scaled down to fit, and `note` says so." + CAPTURE_COPY_DESCRIPTION + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        fullPage: z.boolean().optional().describe('Capture the full scrollable page instead of just the viewport. On a pane this is scaled down to fit the pane\'s own pixels, so a long page comes back small; scroll and take viewport screenshots for detail.'),
        format: z.enum(['png', 'jpeg']).optional().describe('Image format. Default jpeg.'),
        quality: z.number().int().min(1).max(100).optional().describe('JPEG quality 1-100 (ignored for png).'),
        maxBytes: z.number().int().positive().optional().describe('Soft cap on decoded image bytes; the capture downscales/recompresses to fit. Ignored with saveToFile.'),
        saveToFile: z.boolean().optional().describe(SAVE_TO_FILE_DESC),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, fullPage, format, quality, maxBytes, saveToFile }) => {
      // Probe for a build-error overlay in the SAME drive as the capture, so the
      // two cannot disagree about what was on screen. Returning a picture of a
      // full-screen error overlay is technically correct and practically
      // useless: the agent spends a turn identifying the red rectangle, and
      // when several agents share one dev server the one that sees the overlay
      // usually is not the one who broke the build.
      type ScreenshotOutcome =
        | { blocked: DevServerError }
        | { blocked: null; shot: Awaited<ReturnType<typeof captureScreenshotWithBudget>> };

      const result = await drive<ScreenshotOutcome>('observe', { sessionId, taskId }, async (webContents, entry) => {
        // Limited here, not in the probe, which must answer "nothing detected"
        // rather than fail: a page that cannot answer this cannot be captured.
        const devServerError = await answeredBefore(pageReadDeadline(), detectDevServerError(webContents));
        if (devServerError) return { blocked: devServerError };
        return {
          blocked: null,
          shot: await captureScreenshotWithBudget(webContents, {
            format: format ?? 'jpeg',
            quality: quality ?? (format === 'png' ? undefined : 80),
            fullPage: fullPage === true,
            ...captureBudget(saveToFile, maxBytes),
            surface: await captureSurfaceAtCaptureTime(webContents, entry),
          }),
        };
      });
      if (!result.ok) return errorToolResult(result.error);
      if (result.data.blocked) {
        return errorToolResult({ kind: 'dev-server-error', detail: describeDevServerError(result.data.blocked) }, result.note);
      }
      if (!result.data.shot) return errorToolResult({ kind: 'screenshot-failed', detail: 'Page.captureScreenshot returned no data.' }, result.note);
      return screenshotResult(result.data.shot, saveToFile === true, 'screenshot', result);
    },
  );

  server.registerTool(
    'kangentic_browser_screenshot_element',
    {
      description: "Capture a screenshot clipped to a single element in the task's Browser pane, at up to 1:1 (one image pixel per CSS pixel, or the page's own devicePixelRatio if higher) even when the page is zoomed out to fit a wide viewport. The right tool for reading detail in a desktop-width layout. An element too large for the pane at 1:1 comes back scaled to fit, and `note` says so." + CAPTURE_COPY_DESCRIPTION + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector (or text=/aria= form) of the element to capture.'),
        format: z.enum(['png', 'jpeg']).optional().describe('Image format. Default png.'),
        quality: z.number().int().min(1).max(100).optional(),
        maxBytes: z.number().int().positive().optional().describe('Soft cap on decoded image bytes. Ignored with saveToFile.'),
        saveToFile: z.boolean().optional().describe(SAVE_TO_FILE_DESC),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, format, quality, maxBytes, saveToFile }) => {
      const result = await drive('observe', { sessionId, taskId }, async (webContents, entry) =>
        captureElementClip(webContents, selector, {
          format: format ?? 'png',
          quality,
          ...captureBudget(saveToFile, maxBytes),
          surface: await captureSurfaceAtCaptureTime(webContents, entry),
        }),
      );
      if (!result.ok) return errorToolResult(result.error);
      if (!result.data) return errorToolResult({ kind: 'screenshot-failed', detail: 'Element clip capture returned no data.' }, result.note);
      if ('error' in result.data) return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      return screenshotResult(result.data, saveToFile === true, 'element', result);
    },
  );

  // ── Observe: DOM ──────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_query_dom',
    {
      description: "Get the outerHTML (and optionally bounding box) of the first element matching a selector in the task's Browser pane." + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector (or text=/aria= form). Defaults to "html".').default('html'),
        includeBox: z.boolean().optional().describe('Also return the element\'s {x,y,width,height} viewport box.'),
        saveToFile: z.boolean().optional().describe(`${SAVE_TO_FILE_DESC} The outerHTML is written as an .html file.`),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, includeBox, saveToFile }) => {
      const result = await drive('observe', { sessionId, taskId }, async (webContents) => {
        const html = await getOuterHtml(webContents, selector);
        if (html === null) return { error: 'selector-not-found' as const };
        if (!includeBox) return { selector, outerHTML: html };
        const box = await getBoundingBox(webContents, selector);
        if (!box || !Array.isArray(box.content) || box.content.length < 8) {
          return { selector, outerHTML: html, box: null };
        }
        const xs = [box.content[0], box.content[2], box.content[4], box.content[6]];
        const ys = [box.content[1], box.content[3], box.content[5], box.content[7]];
        const minX = Math.min(...xs);
        const minY = Math.min(...ys);
        return {
          selector,
          outerHTML: html,
          box: { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY },
        };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      // A page's HTML, written to a file at the observe tier, so capturing a
      // DOM for an artifact needs neither eval nor another browser (task #977).
      if (result.ok && saveToFile === true && !('error' in result.data)) {
        const { outerHTML, ...rest } = result.data;
        try {
          const delivered = await deliver(await writeBrowserCaptureFile(captureDirectory(), 'dom', 'html', outerHTML));
          return driverToolResult({ ok: true, data: { ...rest, ...captureFileFields(delivered) }, ...noteOf(result) });
        } catch (error) {
          return saveFailedResult('The HTML', error, result);
        }
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_query_all',
    {
      description: "Measure every element matching a selector in the task's Browser pane in one round-trip (tag, box, optionally attributes/outerHTML)." + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector (or text=/aria= form).'),
        includeHtml: z.boolean().optional().describe('Include each element\'s outerHTML (clipped).'),
        limit: z.number().int().positive().max(1000).optional().describe('Max elements to return (default 100).'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, includeHtml, limit }) => {
      const result = await drive('observe', { sessionId, taskId }, (webContents) =>
        queryAllElements(webContents, selector, {
          includeHtml: includeHtml === true,
          includeAttributes: true,
          limit: clampNumber(limit, 100, 1000),
          htmlMaxChars: 1024,
        }),
      );
      if (result.ok && result.data.error) {
        return errorToolResult({ kind: 'evaluate-failed', detail: result.data.error }, result.note);
      }
      if (result.ok && !result.data.value) {
        return errorToolResult({ kind: 'query-failed', detail: 'query-all returned no result.' }, result.note);
      }
      if (result.ok) return driverToolResult({ ok: true, data: result.data.value, ...noteOf(result) });
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_bounding_box',
    {
      // The coordinate-space warning is load-bearing, not pedantry: these quads
      // are PAGE space, while kangentic_browser_click takes VIEWPORT
      // coordinates. Feeding a box from here straight into click as x/y is
      // correct only at scroll position zero, and silently clicks the wrong
      // place otherwise. Clicking by selector needs none of this - it scrolls
      // and measures for itself.
      description: "Get the raw CDP box-model (content/padding/border/margin quads) of an element in the task's Browser pane. Coordinates are PAGE space and do not account for scroll, so do not pass them to kangentic_browser_click as x/y - click by selector instead, which scrolls the element into view and measures it there." + PANE_FREE_NOTE,
      inputSchema: z.object({ ...TARGET_SHAPE, selector: z.string().describe('CSS selector of the element.') }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector }) => {
      const result = await drive('observe', { sessionId, taskId }, async (webContents) => {
        const box = await getBoundingBox(webContents, selector);
        return box ? { selector, ...box } : { error: 'selector-not-found' as const };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_console',
    {
      description: "Read the recent console messages (log/warn/error/info) captured from the task's Browser pane." + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        since: z.string().optional().describe('ISO timestamp; only return entries at or after this time.'),
        level: z.enum(['log', 'warn', 'error', 'info', 'debug', 'verbose', 'all']).optional().describe('Filter by level. Default all.'),
        limit: z.number().int().positive().max(500).optional().describe('Max entries (default 100, newest last).'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, since, level, limit }) => {
      const result = await drive('observe', { sessionId, taskId }, async (webContents) => {
        const entries = getConsoleEntries(webContents).filter((entry) => {
          if (since && entry.ts < since) return false;
          if (level && level !== 'all' && entry.level !== level) return false;
          return true;
        });
        return entries.slice(-clampNumber(limit, 100, 500));
      });
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_wait',
    {
      description: `Wait until an element appears (and optionally contains text) in the task's Browser pane, or a string appears anywhere in the body. Polls until the timeout, at most ${WAIT_MAX_TIMEOUT_MS / 1000} s per call: call it again to keep waiting. This is the way to notice the user finishing something you asked them to do in the pane, such as signing in.` + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().optional().describe('CSS selector to wait for.'),
        domText: z.string().optional().describe('Text to wait for (within the selector if given, else anywhere in body).'),
        timeoutMs: z.number().int().positive().max(WAIT_MAX_TIMEOUT_MS).optional().describe(`Max wait in ms (default 30000, at most ${WAIT_MAX_TIMEOUT_MS}).`),
        intervalMs: z.number().int().positive().max(5000).optional().describe('Poll interval in ms (default 250).'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, domText, timeoutMs, intervalMs }) => {
      if (!selector && !domText) {
        return errorToolResult({ kind: 'missing-condition', detail: 'Provide a selector or domText to wait for.' });
      }
      // Capped under the MCP client's own call timeout. Measured from Claude Code
      // against a live pane (task #1290): a 60 s wait came back as the client's
      // "The operation timed out." instead of this tool's answer, and a 55 s one
      // returned `timedOutAfterMs`. Each poll queues for the guest no longer
      // than what is left of the timeout, so the whole call stays near 45 s.
      const timeout = clampNumber(timeoutMs, 30000, WAIT_MAX_TIMEOUT_MS);
      const interval = clampNumber(intervalMs, 250, 5000);
      const deadline = Date.now() + timeout;

      // Each POLL takes the guest, not the whole wait.
      //
      // This body used to sit inside one `drive()` for up to 60 seconds. Once
      // drives are serialized per guest, that would make `wait` a 60-second
      // denial of service on the pane: any other caller's click or screenshot
      // would queue behind it and most would hit the acquisition bound. A poll
      // is a single DOM read, so acquiring per poll costs one extra lock
      // round-trip and lets other work interleave between polls, which is the
      // correct granularity - the waiting is not driving.
      //
      // The sleep happens OUTSIDE the lock deliberately, so other work on the
      // guest interleaves between polls. A poll is an observe-tier drive, so it
      // takes no lock from the user either (`capabilityTakesPane`): an agent
      // that asked the user to sign in waits here while they type into the page.
      // Each poll used to raise the agent-input signal, and at 250 ms the burst
      // never closed, which held the user out of the pane for the whole wait.
      let result: DriverResult<{ matched: boolean; matchedAt?: string; timedOutAfterMs?: number }>;
      // The driver says once per detach that the user has the page, and any poll can be the one it tells.
      let note: { note?: string } = {};
      for (;;) {
        // Queued no longer than the time left, so a poll stuck behind a slow
        // call on the same guest cannot carry the wait past its deadline.
        const pollRequestedAt = Date.now();
        const lockWaitMs = Math.min(GUEST_DRIVE_WAIT_TIMEOUT_MS, Math.max(1, deadline - pollRequestedAt));
        const pollDeadline = pollRequestedAt + lockWaitMs;
        let pollStarted = false;
        result = await drive('observe', { sessionId, taskId }, async (webContents) => {
          pollStarted = true;
          const target = selector ?? 'body';
          // Bounded, because a page busy in its own code answers no read until it
          // is done. By this poll's own bound and not the wait's, which can be 15 s
          // later: a read still held then would keep the next poll queued.
          const html = await answerOrNullBefore(pollDeadline, getOuterHtml(webContents, target));
          const hit = selector
            ? html !== null && (!domText || html.includes(domText))
            : html !== null && !!domText && html.includes(domText);
          return hit
            ? { matched: true, matchedAt: new Date().toISOString() }
            : { matched: false };
        }, undefined, lockWaitMs);
        note = { ...note, ...noteOf(result) };

        // The guest's queue times the poll it is running as well as one still
        // queued, so at the poll's bound it can answer `pane-busy` for this wait's
        // own read. A poll that had started was not queued: the page did not
        // answer it, so it is an unmatched poll, and the wait goes on while it
        // has time left. `page-not-answering` is the same thing one step earlier:
        // the page was too busy to be made ready for the read.
        const pageDidNotAnswer = !result.ok
          && (result.error.kind === 'page-not-answering' || (result.error.kind === 'pane-busy' && pollStarted));
        if (pageDidNotAnswer) {
          result = { ok: true, data: { matched: false } };
        }
        // Any other refusal (pane gone, busy, policy) ends the wait immediately
        // rather than being retried until the deadline: re-polling a pane that has
        // been destroyed just burns the full timeout to report the same thing.
        if (!result.ok) break;
        if (result.data.matched) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          result = { ok: true, data: { matched: false, timedOutAfterMs: timeout } };
          break;
        }
        // Never sleep past the deadline: a full interval there overran the
        // timeout by up to 5 s, and the timeout is held under the client's own.
        await sleep(Math.min(interval, remaining));
      }
      return result.ok ? driverToolResult({ ...result, ...note }) : errorToolResult(result.error, note.note);
    },
  );

  // ── Interact ──────────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_click',
    {
      description: "Click an element (by selector) or a point (by x/y) in the task's Browser pane. A selector must name exactly one visible element unless strict is false. Pass coordSpace with x/y: a point read off a screenshot is in image pixels, not viewport pixels. Pass button: \"right\" to open the page's own context menu." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().optional().describe('CSS selector (or text=/aria= form, or CSS ending in :has-text("...")) to click at its center.'),
        x: z.number().optional().describe('X, in viewport CSS pixels unless coordSpace is "image". Use with y instead of selector.'),
        y: z.number().optional().describe('Y, in viewport CSS pixels unless coordSpace is "image".'),
        coordSpace: z.enum(['viewport', 'image']).optional().describe('Coordinate space for x/y. Read as viewport when omitted, with a warning in the result. "image" maps pixels of a full-viewport kangentic_browser_screenshot back to the page, through the `pixelsPerCssPixel` that screenshot reported when its `scale` is 1. If the screenshot shrank to fit maxBytes (`scale` below 1), divide by its `pixelsPerCssPixel` yourself and pass viewport coordinates.'),
        button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button to press, default left. A right press fires the page\'s own contextmenu event; the pane shows no native menu. A middle press on a link opens no window.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, x, y, coordSpace, button, strict }) => {
      const clickButton = button ?? 'left';
      // Named in the result only when it is not the default, so a left click reads as it always did.
      const buttonField = clickButton === 'left' ? {} : { button: clickButton };
      const result = await drive<ClickOutcome>('interact', { sessionId, taskId }, async (webContents, entry) => {
        if (typeof selector === 'string') {
          const ok = await clickAtCenterOfSelector(webContents, selector, strictness(strict), clickButton);
          if (!ok) return { error: 'selector-not-found' as const };
          return { ok: true, ...buttonField };
        }
        if (typeof x === 'number' && typeof y === 'number') {
          let targetX = x;
          let targetY = y;
          if (coordSpace === 'image') {
            // The density the screenshot was TAKEN at, not the page's ratio:
            // a pane scales a wide viewport down to fit its pixels, and a
            // point read off that image divided by the page's ratio lands
            // somewhere else. The same planner answers both, for a screenshot
            // with no byte-budget downscale; this call cannot know about one.
            // Through the same surface a screenshot takes, so under an override
            // both read the pane as it is now rather than the trailing record.
            const capture = await describeViewportCapture(webContents, await captureSurfaceAtCaptureTime(webContents, entry));
            const density = capture?.pixelsPerCssPixel ?? (await getLayoutMetrics(webContents))?.deviceScaleFactor;
            if (!density) return { error: 'coord-mapping-failed' as const };
            targetX = x / density;
            targetY = y / density;
          }
          await pressAndRelease(webContents, { x: targetX, y: targetY }, clickButton);
          return {
            ok: true,
            ...buttonField,
            dispatched: { x: targetX, y: targetY },
            ...(coordSpace === undefined ? { warning: IMPLICIT_COORD_SPACE_WARNING } : {}),
          };
        }
        return { error: 'missing-target' as const };
      });
      if (result.ok && 'error' in result.data) {
        const kind = result.data.error;
        const detail = kind === 'selector-not-found'
          ? `No element matched ${selector}.`
          : kind === 'coord-mapping-failed'
            ? 'Could not read the screenshot density for image-space coordinate mapping.'
            : 'Provide either selector or both x and y.';
        return errorToolResult({ kind, detail }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_type',
    {
      description: "Type text into the task's Browser pane. With a selector, the element is focused (clicked) first; clearFirst selects-all and deletes before typing. Without a selector the text goes to whatever the page has focused, and the call fails with pane-not-focused unless the pane itself holds keyboard focus. It usually does not, because the user's focus returns to their terminal between calls. Pass a selector." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        text: z.string().describe('Text to type.'),
        selector: z.string().optional().describe('CSS selector to focus before typing.'),
        clearFirst: z.boolean().optional().describe('Select-all + delete before typing.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, text, selector, clearFirst, strict }) => {
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        if (typeof selector === 'string') {
          const focused = await clickAtCenterOfSelector(webContents, selector, strictness(strict));
          if (!focused) return { error: 'selector-not-found' as const };
          if (clearFirst) {
            // Select-all is Cmd+A on macOS; Ctrl+A there is the emacs
            // beginning-of-line binding, so the clear silently selected nothing
            // and the new text appended to the old value instead of replacing
            // it. The guest is Chromium on this same OS, so the host platform is
            // the right thing to branch on.
            await dispatchKeypress(webContents, process.platform === 'darwin' ? 'Meta+a' : 'Ctrl+a');
            await dispatchKeyEvent(webContents, { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
            await dispatchKeyEvent(webContents, { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          }
        }
        await typeText(webContents, text);
        return { ok: true };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_keypress',
    {
      description: "Send ONE key or chord to the task's Browser pane. Single printable characters are typed. Named keys: Enter, Escape, Tab, Backspace, Delete, Space, Home, End, PageUp, PageDown, ArrowUp, ArrowDown, ArrowLeft, ArrowRight - anything else named is refused with unknown-key rather than guessed. Modifiers are joined with +, e.g. Ctrl+a or Ctrl+Shift+P. This takes a SINGLE combo, not a sequence: \"ArrowDown ArrowDown\" is not valid, so call it again for each press. Pass selector to click the element that should receive the key first, in the same call; an <iframe> selector works too, since the click lands inside the frame. Without a selector the call fails with pane-not-focused unless the pane already holds keyboard focus, which it usually does not, because the user's focus returns to their terminal between calls. Enter carries its text, so it submits a form or starts a new line the way a real Enter does. The navigation keys are DELIVERED to the page without the browser default action: PageDown and End reach a page that handles them itself and do NOT scroll the document. Use kangentic_browser_scroll to scroll." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        keys: z.string().describe('One key or chord, e.g. "Enter", "PageDown", "Ctrl+Shift+P". Not a sequence - one press per call.'),
        selector: z.string().optional().describe('CSS selector of the element to click before pressing, so it holds keyboard focus.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, keys, selector, strict }) => {
      // Before the drive, so a typo in `keys` never costs the page a click.
      if (!parseKeyCombo(keys)) {
        return errorToolResult({ kind: 'unknown-key', detail: `Could not parse key combo: ${keys}.` });
      }
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        if (typeof selector === 'string') {
          const focused = await clickAtCenterOfSelector(webContents, selector, strictness(strict));
          if (!focused) return { error: 'selector-not-found' as const };
        }
        const ok = await dispatchKeypress(webContents, keys);
        return ok ? { ok: true } : { error: 'unknown-key' as const };
      });
      if (result.ok && 'error' in result.data) {
        return result.data.error === 'selector-not-found'
          ? errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note)
          : errorToolResult({ kind: 'unknown-key', detail: `Could not parse key combo: ${keys}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_drag',
    {
      description: "Drag from one element to another in the task's Browser pane (mouse press, move in steps, release)." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        fromSelector: z.string().describe('CSS selector of the drag source.'),
        toSelector: z.string().describe('CSS selector of the drop target.'),
        steps: z.number().int().positive().max(60).optional().describe('Intermediate move steps (default 10).'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, fromSelector, toSelector, steps, strict }) => {
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        const ok = await dragFromTo(webContents, fromSelector, toSelector, { steps, ...strictness(strict) });
        return ok ? { ok: true } : { error: 'selector-not-found' as const };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: 'Drag source or target selector did not match.' }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_hover',
    {
      description:
        "Move the pointer over an element in the task's Browser pane, without clicking. Use this to open a hover menu, show a tooltip, or reveal a control that only appears on hover, then screenshot or query what appeared. kangentic_browser_click already hovers before it presses, so this is for VERIFYING hover state rather than a step before clicking." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector of the element to hover. Scrolled into view first.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, strict }) => {
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        const ok = await hoverSelector(webContents, selector, strictness(strict));
        return ok ? { ok: true } : { error: 'selector-not-found' as const };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_scroll',
    {
      description:
        "Scroll the page in the task's Browser pane by a wheel delta, the way a real scroll wheel does. Positive deltaY scrolls DOWN. Pass a selector to scroll a specific scrollable element (a panel, a list) instead of the page behind it. This is the way to reach content below the fold: keypress only moves a line at a time, and kangentic_browser_eval is usually turned off." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        deltaY: z.number().int().min(-50000).max(50000).optional().describe('Vertical scroll in CSS pixels. Positive scrolls down. Default 0.'),
        deltaX: z.number().int().min(-50000).max(50000).optional().describe('Horizontal scroll in CSS pixels. Positive scrolls right. Default 0.'),
        selector: z.string().optional().describe('CSS selector of a scrollable element to scroll. Omit to scroll the page.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, deltaX, deltaY, selector, strict }) => {
      if (!deltaX && !deltaY) {
        return errorToolResult({
          kind: 'invalid-scroll',
          detail: 'Pass deltaY (or deltaX) - a scroll of zero would do nothing. Positive deltaY scrolls down.',
        });
      }
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        const ok = await scrollBy(webContents, { selector, deltaX, deltaY, ...strictness(strict) });
        if (!ok) return { error: 'selector-not-found' as const };
        // Report where the page ended up, not what was asked for: a scroll
        // past the end of the document silently does less than requested, and
        // an agent that believes it moved 5000px reads the wrong element next.
        const metrics = await getLayoutMetrics(webContents);
        return { ok: true, viewport: metrics ? { width: metrics.viewportWidth, height: metrics.viewportHeight } : null };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_select_option',
    {
      description:
        "Choose an option in a native <select> dropdown in the task's Browser pane. Clicking cannot do this: the list a <select> opens is drawn by the operating system outside the page, so a synthesized click reaches the control and has nothing to aim at. Identify the option by value, by its visible label, or by index. Fires input and change, so framework bindings react exactly as they do for a real choice." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector of the <select> element.'),
        value: z.string().optional().describe('The option\'s value attribute.'),
        label: z.string().optional().describe('The option\'s visible text, matched after trimming.'),
        index: z.number().int().min(0).optional().describe('Zero-based option index.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, value, label, index, strict }) => {
      if (value === undefined && label === undefined && index === undefined) {
        return errorToolResult({
          kind: 'missing-target',
          detail: 'Pass one of value, label or index to say which option to choose.',
        });
      }
      const result = await drive('interact', { sessionId, taskId }, async (webContents) =>
        selectOptionOnSelector(webContents, selector, { value, label, index }, strictness(strict)));
      if (result.ok && !result.data.ok) {
        const reason = result.data.reason;
        return errorToolResult({
          kind: reason === 'not-a-select' ? 'not-a-select' : reason === 'no-match' ? 'no-match' : 'selector-not-found',
          detail:
            reason === 'not-a-select'
              ? `${selector} matched an element that is not a <select>. A custom dropdown built from divs is ordinary UI - use kangentic_browser_click on the control and then on the option.`
              : reason === 'no-match'
                ? `${selector} is a <select>, but no option matched. Read its options with kangentic_browser_query_all on "${selector} option" and pass one of their values.`
                : `No element matched ${selector}.`,
        }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_drop_files',
    {
      description:
        "Drop real files onto an element in the task's Browser pane, exactly as dragging them out of the file manager would. The paths are absolute paths where you run, and the page receives genuine File objects through dataTransfer.files. On a remote project they are paths on the host, under your home folder, and Kangentic carries them to the pane on the user's computer. This is the one thing page script cannot fake, so it is the only way to test a drop zone or a file input end to end." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        selector: z.string().describe('CSS selector of the drop target.'),
        paths: z.array(z.string()).min(1).max(20).describe('Absolute file paths where you run.'),
        ...STRICT_SHAPE,
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, selector, paths, strict }) => {
      // Before the drive: a host's files take a while, and the drive holds the guest.
      const fetched = await dependencies.fetchDroppedFiles?.(paths, captureDirectory()) ?? null;
      if (fetched && fetched.failures.length > 0) {
        return errorToolResult({ kind: 'drop-files-unavailable', detail: `Nothing was dropped. ${fetched.failures.join('; ')}` });
      }
      const localPaths = fetched?.localPaths ?? paths;
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        const ok = await dropFilesOnSelector(webContents, selector, localPaths, strictness(strict));
        return ok ? { ok: true, dropped: localPaths.length } : { error: 'selector-not-found' as const };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({ kind: 'selector-not-found', detail: `No element matched ${selector}.` }, result.note);
      }
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_history',
    {
      description:
        "Go back or forward in the task's Browser pane history, the way the pane's own arrows do. Returns the URL it landed on. Refuses when there is nothing to go back or forward to, rather than silently doing nothing." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        direction: z.enum(['back', 'forward']).describe('Which way to move through history.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, direction }) => {
      const result = await drive('navigate', { sessionId, taskId }, async (webContents) => {
        const history = webContents.navigationHistory;
        const canMove = direction === 'back' ? history.canGoBack() : history.canGoForward();
        if (!canMove) return { error: 'no-history' as const };
        if (direction === 'back') history.goBack();
        else history.goForward();
        // The navigation is asynchronous, so the URL is read after it commits
        // rather than immediately - reporting the pre-navigation URL would be
        // the echoed-not-measured mistake the viewport work exists to avoid.
        await new Promise((resolve) => {
          const done = (): void => { webContents.off('did-navigate', done); resolve(null); };
          webContents.once('did-navigate', done);
          setTimeout(done, HISTORY_NAVIGATE_TIMEOUT_MS);
        });
        return { ok: true, url: webContents.getURL() };
      });
      if (result.ok && 'error' in result.data) {
        return errorToolResult({
          kind: 'no-history',
          detail: `There is nothing to go ${direction} to in this pane's history.`,
        }, result.note);
      }
      return paneUrlResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_network',
    {
      description:
        "List the network requests the task's Browser pane has made, newest last: method, URL, resource type, HTTP status, failure text and duration. Use it to answer whether an API call actually fired and what it returned - the console only shows what the page chose to log. A request still in flight is listed with a null status rather than hidden, because a dev server that accepted the connection and went quiet is usually the answer you are looking for." + PANE_FREE_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        limit: z.number().int().positive().max(300).optional().describe('Most recent N requests (default 50).'),
        urlContains: z.string().optional().describe('Only requests whose URL contains this substring, e.g. "/api/".'),
        failedOnly: z.boolean().optional().describe('Only requests that failed or returned status >= 400.'),
      }),
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ sessionId, taskId, limit, urlContains, failedOnly }) => {
      const result = await drive('observe', { sessionId, taskId }, async (webContents) => {
        let entries = getNetworkEntries(webContents);
        if (urlContains) entries = entries.filter((entry) => entry.url.includes(urlContains));
        if (failedOnly) {
          entries = entries.filter((entry) => entry.errorText !== null || (entry.status ?? 0) >= 400);
        }
        const tail = entries.slice(-(limit ?? 50));
        // Said here as well as by the throttle tool, because a duration read
        // under a throttle the agent forgot about is a wrong conclusion.
        const throttle = describeThrottle(webContents);
        return { requests: tail, returned: tail.length, total: entries.length, ...(throttle ? { throttle } : {}) };
      });
      return paneUrlResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_handle_dialog',
    {
      description:
        "Decide how the page's JavaScript dialogs (alert, confirm, prompt, beforeunload) are answered, and read the ones already seen. Arm this BEFORE the action that triggers the dialog - a dialog blocks the page while it is open, so there is no moment afterwards in which a tool call could answer it. By default every dialog is DISMISSED (Cancel) and recorded, so a confirm() can never wedge your pane; call this with accept true to get through one. Note that prompt() is not implemented in this runtime - it throws in the page instead of opening a dialog - so promptText only matters for a page that reaches one some other way. The response lists the dialogs this pane has raised, with the text they showed." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        accept: z.boolean().optional().describe('True to press OK, false to Cancel. Default false.'),
        promptText: z.string().optional().describe('Text to enter for a prompt(). Only used when accept is true.'),
        persist: z.boolean().optional().describe('True to answer every later dialog this way, until the user clicks or types in the page. Default false: the arm is consumed by the next dialog, then reverts to dismiss.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, accept, promptText, persist }) => {
      const result = await drive('interact', { sessionId, taskId }, async (webContents) => {
        const armed = { accept: accept === true, promptText, once: persist !== true };
        setDialogResponse(webContents, armed);
        return { armed, seen: getDialogEntries(webContents) };
      });
      return driverToolResult(result);
    },
  );

  // ── Viewport ──────────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_set_viewport',
    {
      description:
        "Set the viewport the task's Browser surface lays out against, so you can verify a responsive layout at a real desktop width instead of guessing from CSS. A docked pane is only as wide as the task window leaves it, which is usually below every desktop breakpoint. To test a breakpoint, pass width only: on a docked pane the height is then chosen to fill the pane. The response reports the viewport you actually GOT, measured from the page. `exact` tolerates 2px, so a requested 1080 reported as 1079 with `exact: true` is a correct result, not a clamp. `exact: false` means a real shortfall, and `note` says what caused it. On an offscreen lane or a popped-out window this resizes the real surface, un-maximizing it first if it has to. On a docked pane it overrides the viewport in place, which is the option that KEEPS YOUR PAGE: no reload, sessionStorage and in-memory state survive, and your surface handle stays valid. The override is what the USER sees in their pane: it is zoomed out to fit the size you asked for, so a short height draws a thin strip and leaves the rest of their pane blank. `paneHeightFill` reports the share of the pane's height the layout covers. A screenshot can hold no more pixels than the pane has, so a 1600-wide layout in a 740px pane comes back about 740 wide; `note` gives the exact size. For readable detail, kangentic_browser_screenshot_element captures a region at up to 1:1, and kangentic_browser_pop_out gives a real window whose viewport screenshots are 1:1. Do not set a viewport to measure an element: read its box with kangentic_browser_bounding_box or kangentic_browser_query_dom, or, when eval is enabled, size your own iframe in kangentic_browser_eval. An override survives navigation and lasts until you reset it, your session ends, or the user clears it from the pane, so pass `reset: true` after a one-off check to give the user their pane back." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        width: z
          .number()
          .int()
          .min(MIN_VIEWPORT_DIMENSION)
          .max(MAX_VIEWPORT_DIMENSION)
          .optional()
          .describe('Viewport width in CSS pixels, e.g. 1920. Omit to keep the current width.'),
        height: z
          .number()
          .int()
          .min(MIN_VIEWPORT_DIMENSION)
          .max(MAX_VIEWPORT_DIMENSION)
          .optional()
          .describe('Viewport height in CSS pixels, e.g. 1080. Omit on a docked pane to fill the user\'s pane at this width; on a detached window or a lane, omit to keep the current height.'),
        deviceScaleFactor: z
          .number()
          .min(0)
          .max(4)
          .optional()
          .describe(
            'The devicePixelRatio the page sees, for testing hidpi assets; the response reports the ratio measured from the page. 0 (the default) keeps the display\'s own, scaled by the zoom like any zoomed page. Docked panes only. It changes what the page loads; a screenshot follows it only as far as the pane\'s pixels allow, so a fitted desktop layout still comes back at the pane\'s resolution. Leave it out otherwise: an emulated ratio can make canvases sized from device pixels draw blank (xterm\'s WebGL renderer does).',
          ),
        zoom: z
          .number()
          .min(0.25)
          .max(5)
          .optional()
          .describe(
            'Page zoom factor, the same one the pane\'s zoom pill shows. Omit it and a docked pane is zoomed to FIT the width and height above, which is almost always what you want. Pass 1 to show the USER a 1:1 crop of a wide layout instead. Your screenshots are the whole viewport either way. The width and height mean the same thing either way: the layout is always the size you asked for.',
          ),
        position: z
          .enum(WINDOW_ANCHORS)
          .optional()
          .describe(
            'Where to put a DETACHED window on its display, as a nine-point anchor: top-left, top, top-right, left, center, right, bottom-left, bottom, bottom-right. Use this with width and height for a window snap: half the display width plus `left` docks it to the left half of the monitor the window is on. Ignored with an explanation on a docked pane (it has no position of its own - pop it out first) and on a lane (offscreen).',
          ),
        reset: z
          .boolean()
          .optional()
          .describe('Drop the viewport override and return the surface to its natural size. Ignores width and height.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, width, height, deviceScaleFactor, zoom, position, reset }) => {
      // Validated here as well as in zod, because a value that reaches the
      // guest as NaN or a fraction becomes a compositor surface rather than an
      // error, and the failure then looks like a broken page.
      for (const [name, value] of [['width', width], ['height', height]] as const) {
        if (value === undefined) continue;
        if (!Number.isFinite(value) || value < MIN_VIEWPORT_DIMENSION || value > MAX_VIEWPORT_DIMENSION) {
          return errorToolResult({
            kind: 'invalid-viewport',
            detail: `${name} must be a whole number of CSS pixels between ${MIN_VIEWPORT_DIMENSION} and ${MAX_VIEWPORT_DIMENSION}. Got ${String(value)}.`,
          });
        }
      }

      const result = await drive<ApplyViewportOutcome>(
        'interact',
        { sessionId, taskId },
        (webContents, entry) =>
          reset === true
            ? clearViewport(webContents, entry)
            : applyViewport(
                webContents,
                entry,
                { width, height, deviceScaleFactor, zoom, position },
                callerSessionId ?? null,
              ),
      );
      return driverToolResult(result);
    },
  );

  // ── Throttling ────────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_throttle',
    {
      description:
        "Slow the task's Browser surface down the way a slow visitor's machine would, to reproduce a bug that only shows when a page loads late: a race between two parts of the page, a spinner that never ends, a layout that measures too early. Three axes, each lasting until you lift it, and any mix of them: `network` (DevTools' presets, or a custom latency and throughput), `cpuSlowdown` (4 and 6 are DevTools' choices), and `delays`, which hold every request whose URL contains a given text for a fixed time before it is sent. A delay is the sharpest of the three for a race: it makes ONE side late, where a slow network makes everything late. Each axis you omit keeps what is in force, so call it twice to stack them, and call it with no arguments to read the state. Every response reports what is in force and how many requests are being held. Throttling survives navigation and reloads, and ends on `reset: true`, when your session ends, when the page moves to a new surface (kangentic_browser_pop_out and kangentic_browser_dock start one with none), or when the user clicks or types in the page. It reaches the page and its iframes, cross-site ones included (an embedded demo or widget on another origin), and while it is in force kangentic_browser_network and kangentic_browser_console list the iframes' requests and messages too; a worker's own fetches are not held. A delay on the page's own URL delays its load too, so kangentic_browser_navigate may time out waiting for it. The user sees their pane slowed as well, so pass `reset: true` when you are done." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        network: z
          .enum(NETWORK_PRESETS)
          .optional()
          .describe('A DevTools network preset: fast-4g, slow-4g, 3g, offline, or none to lift network throttling. latencyMs, downloadKbps and uploadKbps adjust it.'),
        latencyMs: z
          .number()
          .min(0)
          .max(MAX_NETWORK_LATENCY_MS)
          .optional()
          .describe('Added round trip per request, in ms. Starts from the named preset, or from what is in force when none is named.'),
        downloadKbps: z
          .number()
          .positive()
          .max(MAX_NETWORK_KBPS)
          .optional()
          .describe('Download limit in kilobits per second, e.g. 1440 for Slow 4G.'),
        uploadKbps: z
          .number()
          .positive()
          .max(MAX_NETWORK_KBPS)
          .optional()
          .describe('Upload limit in kilobits per second.'),
        cpuSlowdown: z
          .number()
          .min(1)
          .max(MAX_CPU_SLOWDOWN)
          .optional()
          .describe('How many times slower the page\'s renderer runs, e.g. 4 or 6. 1 lifts it.'),
        delays: z
          .array(
            z.object({
              urlContains: z.string().min(1).describe('Hold requests whose URL contains this text, e.g. "/api/" or "/kangentic/a/".'),
              delayMs: z.number().int().min(1).max(MAX_REQUEST_HOLD_MS).describe('How long to hold each one before it is sent, in ms.'),
            }),
          )
          .max(MAX_REQUEST_HOLD_RULES)
          .optional()
          .describe('Requests to hold. Replaces the list in force; the first matching entry wins. [] lifts every hold and sends any held request on at once.'),
        reset: z
          .boolean()
          .optional()
          .describe('Lift every throttle on this surface. Ignores the other fields.'),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, network, latencyMs, downloadKbps, uploadKbps, cpuSlowdown, delays, reset }) => {
      // Validated here as well as in zod, because a NaN that reaches Chromium
      // becomes a throttle nobody can read back rather than an error.
      const invalid = invalidThrottleInput({ latencyMs, downloadKbps, uploadKbps, cpuSlowdown, delays });
      if (invalid) return errorToolResult({ kind: 'invalid-throttle', detail: invalid });

      const result = await drive<ThrottleOutcome>(
        'interact',
        { sessionId, taskId },
        (webContents) =>
          reset === true
            ? clearThrottle(webContents)
            : applyThrottle(
                webContents,
                { network, latencyMs, downloadKbps, uploadKbps, cpuSlowdown, delays },
                callerSessionId ?? null,
              ),
      );
      return driverToolResult(result);
    },
  );

  // ── Detach / dock ─────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_pop_out',
    {
      description:
        "Detach YOUR OWN task's Browser pane into its own OS window, optionally at a given size and position, so you can test against a real desktop viewport with no emulation: 1:1 coordinates and screenshots that are the thing itself. The response carries `display`, the usable size of the monitor the window landed on, so sizing relative to the screen (half the width, full height) takes no extra call. Pass width and height in CSS pixels, or maximized. IMPORTANT: this MOVES the page, which RELOADS it - sessionStorage and in-memory state are lost and your current surface handle dies, so use the sessionId this returns from now on. Cookies and localStorage carry over. If you are midway through a signed-in flow, use kangentic_browser_set_viewport instead; it changes the viewport in place and keeps the page. Returns only once the new window's pane is driveable. If the window cannot bring the pane up, it is closed again and the error names the surface your task has now, usually the pane back in the task window; use that handle. Does not take the user's keyboard focus. Put it back with kangentic_browser_dock." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        width: z
          .number()
          .int()
          .min(MIN_VIEWPORT_DIMENSION)
          .max(MAX_VIEWPORT_DIMENSION)
          .optional()
          .describe('Requested viewport width in CSS pixels. The window is capped by the physical display, and the response reports what the page actually got.'),
        height: z
          .number()
          .int()
          .min(MIN_VIEWPORT_DIMENSION)
          .max(MAX_VIEWPORT_DIMENSION)
          .optional()
          .describe('Requested viewport height in CSS pixels. Same capping and reporting as width.'),
        maximized: z.boolean().optional().describe('Open the window maximized instead of at a given size.'),
        position: z
          .enum(WINDOW_ANCHORS)
          .optional()
          .describe(
            'Where to place the window on its display: top-left, top, top-right, left, center, right, bottom-left, bottom, bottom-right. Combine with width and height for a snap, e.g. half the display width plus `left`.',
          ),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ width, height, maximized, position }) => {
      const result = await popOutPaneForCallerTask({
        projectId,
        callerSessionId,
        callerTaskId,
        width,
        height,
        maximized,
        position,
        // Detaching reloads the page at its URL, so it is a navigation-tier
        // action for the same reason opening a pane is: "Allow navigation" off
        // disables this tool too.
        capability: 'navigate',
        config: getAutomationConfig(),
      });
      return driverToolResult(result);
    },
  );

  server.registerTool(
    'kangentic_browser_dock',
    {
      description:
        "Put YOUR OWN task's detached Browser window back into the task, undoing kangentic_browser_pop_out. Like detaching, this MOVES the page and therefore RELOADS it: sessionStorage and in-memory state are lost and the detached window's handle dies, so use the sessionId this returns from now on. Returns only once the docked pane is driveable again. Fails with not-detached when the pane is already in the task window." + PANE_LOCK_NOTE,
      inputSchema: z.object({}),
      annotations: MUTATING_ANNOTATIONS,
    },
    async () => {
      const result = await dockPaneForCallerTask({
        projectId,
        callerSessionId,
        callerTaskId,
        capability: 'navigate',
        config: getAutomationConfig(),
      });
      return driverToolResult(result);
    },
  );

  // ── Eval (gated) ──────────────────────────────────────────────────────
  server.registerTool(
    'kangentic_browser_eval',
    {
      description: "Evaluate a JavaScript expression in the task's Browser pane (the loaded page's origin) and return its value. Off by default - enable in Settings -> Browser automation -> Allow eval. With saveToFile, a string value (page HTML, CSS) is written as it is and anything else as JSON." + PANE_LOCK_NOTE,
      inputSchema: z.object({
        ...TARGET_SHAPE,
        expression: z.string().describe('JavaScript expression to evaluate. The resolved value is returned.'),
        saveToFile: z.boolean().optional().describe(SAVE_TO_FILE_DESC),
      }),
      annotations: MUTATING_ANNOTATIONS,
    },
    async ({ sessionId, taskId, expression, saveToFile }) => {
      const result = await drive('eval', { sessionId, taskId }, (webContents) =>
        // Bounded, because this is the one body that runs CALLER-AUTHORED page
        // JavaScript and `runtimeEvaluate` defaults to `awaitPromise: true`. An
        // expression that never settles (`new Promise(() => {})`, an await on an
        // unreachable host) holds the guest's drive lock forever: the drive lock
        // bounds ACQUISITION only, so once the body starts it runs to
        // completion, and every later call on that guest then fails with
        // GuestBusyError until the app restarts. The other `runtimeEvaluate`
        // callers pass fixed, short probes, so the bound lives here rather than
        // in the shared CDP driver, which the dev inspection bridge also uses.
        boundedEvaluate(webContents, expression),
      );
      if (result.ok && result.data.error) {
        return errorToolResult({ kind: 'evaluate-failed', detail: result.data.error }, result.note);
      }
      if (result.ok && saveToFile === true) {
        const { text, extension } = evaluatedValueText(result.data.value);
        try {
          const delivered = await deliver(await writeBrowserCaptureFile(captureDirectory(), 'eval', extension, text));
          return driverToolResult({ ok: true, data: captureFileFields(delivered), ...noteOf(result) });
        } catch (error) {
          return saveFailedResult('The value', error, result);
        }
      }
      if (result.ok) return driverToolResult({ ok: true, data: { value: result.data.value }, ...noteOf(result) });
      return driverToolResult(result);
    },
  );
}
