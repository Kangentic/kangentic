import path from 'node:path';
import { app } from 'electron';
import * as Sentry from '@sentry/electron/main';
import type { ErrorEvent, EventHint } from '@sentry/electron/main';
import { telemetryOnByDefault } from './build-origin';
import { crashNoticeHolder } from './crash-notice';
import { isUserConfigurationError } from '../../shared/error-reporting/user-configuration-error';
import { BENIGN_RENDERER_ERRORS } from '../../shared/error-reporting/benign-renderer-errors';
import { IPC_REJECTION_DUPLICATE_PATTERN } from '../../shared/error-reporting/ipc-rejection';
import type { HostMemorySample } from '../../shared/types';
import {
  correctNativeCrashEvent,
  isGuestPageCrashEvent,
  readMinidumpIdentity,
  restoreOwnRendererProcessTag,
  toGuestPageCrashWarning,
  type NativeCrashContext,
} from './native-crash-event';
import {
  filterBreadcrumb,
  keepPowerMonitorBreadcrumb,
  RELAY_DIAL_BREADCRUMB_CATEGORY,
} from '../../shared/error-reporting/sentry-breadcrumbs';
import type { RelayDialOutcome } from '../mobile-bridge/transport/relay-client';
import { SENTRY_DATA_COLLECTION } from '../../shared/error-reporting/sentry-data-collection';
import { redactEventPaths } from './redact-event-paths';
import { rendererNameForReporting } from './renderer-classification';
import type { PreviousRun } from './run-uptime';
import { runStateTags } from './run-state-tags';
import { isShuttingDown } from '../shutdown-state';
import { getDescriptorKindsContext, getDescriptorTableContext, type DescriptorTableTags } from '../diagnostics/descriptor-table';
import { SQLITE_BUSY_REPORT_DELAY_MS } from '../diagnostics/sqlite-busy-holders';

/**
 * Sentry DSN for the Kangentic desktop project (kangentic.sentry.io, project
 * `desktop`). A DSN is a public routing identifier by design (like
 * UMAMI_DESKTOP_WEBSITE_ID in umami.ts), not a secret. An empty string would make
 * initErrorReporting() a no-op and keep the renderer flag off, so the wiring
 * ships inert if this is ever cleared.
 */
const SENTRY_DSN =
  'https://6368bfbd74782d122cb321b26799bddd@o4511808143556608.ingest.us.sentry.io/4511996066660352';

let active = false;

/**
 * The run before this one, as its record read at module scope in index.ts,
 * before initRunUptimeTracking overwrote it with this run's. The SDK's startup
 * scan can send a dump before or after that overwrite, so it is never re-read
 * here: after it, the file says `exit: null`, which reads as `abrupt`.
 */
let previousRunForCrashReports: PreviousRun | null = null;

/**
 * Decide whether Sentry error reporting should be enabled, as a pure function
 * of the two env switches and what this build does when neither is set.
 *
 * The contract (docs/telemetry/error-reporting.md):
 * - KANGENTIC_TELEMETRY=0/false is the superset kill switch: it disables ALL
 *   telemetry egress, usage analytics and Sentry both. Users who set it were
 *   promised "disables analytics entirely" before Sentry existed; that promise holds.
 * - KANGENTIC_ERROR_REPORTING=0/false disables Sentry alone (usage analytics unaffected).
 * - KANGENTIC_ERROR_REPORTING=1/true force-enables Sentry in any build, unless
 *   the superset kill switch is set.
 * - Unset inherits the analytics default: KANGENTIC_TELEMETRY=1/true forces on,
 *   otherwise `onByDefault`, which is telemetryOnByDefault (build-origin.ts):
 *   on in packaged official builds only.
 */
export function resolveErrorReportingEnabled(
  telemetryValue: string | undefined,
  errorReportingValue: string | undefined,
  onByDefault: boolean
): boolean {
  if (telemetryValue === '0' || telemetryValue === 'false') return false;
  if (errorReportingValue === '0' || errorReportingValue === 'false') return false;
  if (errorReportingValue === '1' || errorReportingValue === 'true') return true;
  if (telemetryValue === '1' || telemetryValue === 'true') return true;
  return onByDefault;
}

/**
 * Whether Sentry actually initialized this run. Read by createWindow to pass
 * the --kangentic-error-reporting flag to the renderer, which gates the
 * renderer-side Sentry.init() on the same single decision made here.
 */
export function isErrorReportingActive(): boolean {
  return active;
}

/**
 * Attach the anonymous, non-reversible install id (the same clientId
 * analytics attaches to app_launch - see analytics/client-id.ts) as the
 * Sentry user id. This is what makes the per-issue "Users" count real
 * (how many installs an issue affects), with no new data class: the id is
 * already disclosed in docs/telemetry/error-reporting.md and contains no personal data.
 */
export function setErrorReportingUser(clientId: string): void {
  if (!active) return;
  try {
    Sentry.setUser({ id: clientId });
  } catch {
    // Never disrupt startup for telemetry
  }
}

/**
 * Forward a HANDLED error to Sentry with its real stack. The SDK's global
 * handlers only see UNCAUGHT errors, so the deliberate catch sites that today
 * emit only a sanitized app_error count (updater structural failures, PTY
 * spawn failures, the silent agent-spawn catches) would stay invisible as
 * diagnosable issues - exactly the "hidden issue" class error reporting
 * exists for. Tags are for grouping/filtering; never put content in them.
 * Content (a captured stderr tail, say) goes in `contexts`, which Sentry shows
 * as named blocks on the event and never uses for grouping.
 *
 * User-configuration errors are the one class deliberately excluded. A missing
 * agent CLI (AgentCliNotFoundError) is the user's environment, not a defect we
 * can ship a fix for, so it is un-actionable as an issue: it is surfaced in the
 * app instead, and its usage analytics counter still fires so the volume view ("how
 * often are users hitting this") survives. The check lives HERE rather than at
 * each catch site because such an error must skip only the Sentry half, whereas
 * the neighbouring isAbortError guards must skip the analytics counter too.
 * Every current and future call site inherits the exclusion.
 */
export type ErrorReportContexts = Record<string, Record<string, unknown>>;

/**
 * The level a handled report goes out at. Sentry sets a new issue's priority from
 * it: `error` is high, which the alert emails, and `warning` is medium, which only
 * the `/sentry` sweep reads. `error` when the user saw it fail (a toast, a button
 * that did nothing, a lost change, a failed start). `warning` when the app
 * recovered or the user saw nothing, said at the call site with
 * `// report-warning: <reason>` (`.claude/rules/error-reporting.md`).
 */
export type HandledReportLevel = 'error' | 'warning';

/**
 * A report of a failure that ran out of file descriptors also says how full
 * main's table was and had been (Sentry DESKTOP-59): the probe's latest and
 * peak readings, a fresh one, the uptime and whether the pty host runs in main,
 * all as buckets (`src/main/diagnostics/descriptor-table.ts`). Keyed on the
 * `errno` tag, which `sendHandledFailure` and `reportSyncWriteFailure` both set,
 * so every handled route gets it. Only these reports: on every event it would
 * also need pruning from a crash a later run uploads.
 */
function withEnvironmentContexts(tags: Record<string, string>, contexts: ErrorReportContexts): ErrorReportContexts {
  if (tags.errno === 'EMFILE') {
    const kinds = getDescriptorKindsContext();
    return {
      ...contexts,
      descriptor_table: getDescriptorTableContext(),
      ...(kinds ? { descriptor_kinds: kinds } : {}),
    };
  }
  if (isSqliteBusyReport(tags)) {
    const holders = readSqliteBusyContext();
    return holders ? { ...contexts, sqlite_busy: holders } : contexts;
  }
  return contexts;
}

function isSqliteBusyReport(tags: Record<string, string>): boolean {
  return tags.errno === 'SQLITE_BUSY';
}

/**
 * A busy report sent late, so its holder context can name a hold that was
 * still open (`SQLITE_BUSY_REPORT_DELAY_MS`). Not one about the global
 * database: no other process writes it, so the context has nothing to wait
 * for, and its Retry or Quit dialog can end the app before the timer fires.
 */
function isDelayedSqliteBusyReport(tags: Record<string, string>): boolean {
  return isSqliteBusyReport(tags) && tags.database !== 'global';
}

/**
 * A `SQLITE_BUSY` report also says who else may have held the lock (Sentry
 * DESKTOP-5V): buckets and yes/no only, from `sqlite-busy-holders.ts`. The
 * source is set where the pty host transport exists (`register-all.ts`), so
 * this module imports neither the retrieval client nor the pty host.
 */
let sqliteBusyContextSource: (() => Record<string, string>) | null = null;

export function setSqliteBusyContextSource(source: (() => Record<string, string>) | null): void {
  sqliteBusyContextSource = source;
}

function readSqliteBusyContext(): Record<string, string> | null {
  try {
    return sqliteBusyContextSource?.() ?? null;
  } catch {
    // report-ok: the context is an extra on a report already going out; the report still sends without it
    return null;
  }
}

function captureHandledError(
  error: unknown,
  tags: Record<string, string>,
  contexts: ErrorReportContexts,
  fingerprint: string[] | undefined,
  level: HandledReportLevel,
): void {
  const allContexts = withEnvironmentContexts(tags, contexts);
  Sentry.withScope((scope) => {
    scope.setLevel(level);
    for (const [tagKey, tagValue] of Object.entries(tags)) scope.setTag(tagKey, tagValue);
    for (const [contextName, contextValue] of Object.entries(allContexts)) {
      scope.setContext(contextName, contextValue);
    }
    // Sentry groups by type and in-app frames, so one cause reported from two
    // call paths would open two issues. A fingerprint names the issue instead.
    if (fingerprint) scope.setFingerprint(fingerprint);
    Sentry.captureException(error instanceof Error ? error : new Error(String(error)));
  });
}

/**
 * Returns true when the report was handed to Sentry, false when it was skipped
 * (error reporting off, a user-configuration error, or a throw inside the SDK
 * call). A failure toast says it was reported only on true
 * (`wasSentToErrorReporting` in `handled-report.ts`).
 *
 * A `SQLITE_BUSY` report is sent `SQLITE_BUSY_REPORT_DELAY_MS` later, so its
 * `sqlite_busy` context can name a retrieval hold that was still open when the
 * wait ended (Sentry DESKTOP-5V). It returns true at once, and an SDK throw at
 * the send can no longer turn that to false. The run-state tags are read now
 * and put on the event, which `tagRunState` keeps over its own later read; the
 * event's timestamp and breadcrumbs are the send's. One still waiting when the
 * app quits is dropped: the quit path sends nothing (`synchronous-shutdown.md`).
 * A report tagged `database: global` goes at once (`isDelayedSqliteBusyReport`).
 */
export function reportHandledError(
  error: unknown,
  tags: Record<string, string> = {},
  contexts: ErrorReportContexts = {},
  fingerprint?: string[],
  level: HandledReportLevel = 'error',
): boolean {
  if (!active) return false;
  if (isUserConfigurationError(error)) return false;
  try {
    if (isDelayedSqliteBusyReport(tags)) {
      const tagsAtFailure = { ...runStateTags(), ...tags };
      const timer = setTimeout(() => {
        try {
          captureHandledError(error, tagsAtFailure, contexts, fingerprint, level);
        } catch {
          // report-ok: an SDK throw at the delayed send has no caller left to tell, and reporting it would go through the same SDK; only this one report is lost
        }
      }, SQLITE_BUSY_REPORT_DELAY_MS);
      timer.unref?.();
      return true;
    }
    captureHandledError(error, tags, contexts, fingerprint, level);
    return true;
  } catch {
    // report-ok: error reporting must never cascade into the failing path itself; false says nothing was sent
    return false;
  }
}

/**
 * Report something that is not an error but that we want to hear about: a
 * count of installs that met a case the app does not handle yet. An `info`
 * event grouped by its fingerprint, so it never reads as a failure. Tags only,
 * and only values that identify no user, project or content. True when it was
 * handed to Sentry.
 */
export function reportHandledMessage(
  message: string,
  tags: Record<string, string> = {},
  fingerprint?: string[],
  contexts: ErrorReportContexts = {},
): boolean {
  if (!active) return false;
  try {
    Sentry.withScope((scope) => {
      scope.setLevel('info');
      for (const [tagKey, tagValue] of Object.entries(tags)) scope.setTag(tagKey, tagValue);
      for (const [contextName, contextValue] of Object.entries(contexts)) scope.setContext(contextName, contextValue);
      if (fingerprint) scope.setFingerprint(fingerprint);
      Sentry.captureMessage(message);
    });
    return true;
  } catch {
    // Reporting must never cascade into the path that called it
    return false;
  }
}

/**
 * The one report a run sends when main's descriptor table crosses the probe's
 * high mark (Sentry DESKTOP-59, `src/main/diagnostics/descriptor-table.ts`): a
 * fixed `info` message grouped by its own fingerprint, tagged with the probe's
 * buckets only. The probe calls it at most once per run. On macOS and Linux it
 * also carries the `descriptor_kinds` context (Sentry DESKTOP-5W), so the
 * report says whether sockets, pipes or files filled the table.
 */
export function reportDescriptorTableHigh(tags: DescriptorTableTags): void {
  if (!active) return;
  const kinds = getDescriptorKindsContext();
  reportHandledMessage('Main process descriptor table high', tags, ['descriptor-table-high'], kinds ? { descriptor_kinds: kinds } : {});
}

/**
 * The report a low-memory census sends on Windows: who held the commit charge
 * as a spell started (Sentry DESKTOP-5C, 5D, 5E, 5F, 5P;
 * `src/main/diagnostics/host-memory-census.ts`), at most once per 7 days per
 * install (Sentry DESKTOP-62). A fixed `info` message grouped by its own
 * fingerprint, tagged with buckets only, never a pid, a name or a task id.
 * True when it was handed to Sentry, so the 7 days start only then.
 */
export function reportHostMemoryCensus(tags: Record<string, string>): boolean {
  if (!active) return false;
  return reportHandledMessage('Host memory census at low commit', tags, ['host-memory-census']);
}

/**
 * Every census's buckets, sent or not, on the ambient scope as
 * `host_memory_census`, so the next crash carries the latest one.
 */
export function setHostMemoryCensusContext(tags: Record<string, string>): void {
  if (!active) return;
  try {
    Sentry.setContext('host_memory_census', { ...tags });
  } catch {
    // report-ok: the context rides later events only, and a throw here must not reach the sampler
  }
}

/**
 * Attach the latest host memory sample (Sentry DESKTOP-16) to the persisted
 * Sentry scope, so whatever event fires next - including a native crash,
 * which has no other route into `contexts` - carries it. Deliberately not a
 * `beforeSend` hook: `beforeSend` is already `beforeSendEvent`
 * (below), and tracing/replay are off (see `initErrorReporting`'s doc
 * comment), so there is no transaction for `setMeasurement` to hang on.
 * `setContext` on the ambient scope is the plain route. Composes with
 * `correctNativeCrashEvent`'s stale-dump correction in
 * `native-crash-event.ts`, which prunes this context the same way it prunes
 * `app_memory`/`free_memory` when a startup-found dump's app context turns
 * out to describe the uploading run rather than the crashed one.
 */
export function setHostMemoryContext(sample: HostMemorySample): void {
  if (!active) return;
  try {
    Sentry.setContext('host_memory', { ...sample });
  } catch {
    // Never disrupt the sampler for telemetry
  }
}

/**
 * Record how one mobile relay dial ended, as a breadcrumb keyed by its dial id
 * (relay-client.ts mints it and sends it to the relay as `&dial=`). Any event
 * that follows then names the recent dials, so an investigator can find each
 * one in the relay's own log (the /sentry skill's join step). A breadcrumb and
 * not a scope tag, because several relay clients are live at once and a tag on
 * the global scope would keep only the last dial. Fixed values only; the
 * `mobile-bridge.relay-dial` case in sentry-breadcrumbs.ts drops anything else
 * and writes the crumb's message, so this sends none.
 */
export function addRelayDialBreadcrumb(dial: RelayDialOutcome): void {
  if (!active) return;
  try {
    Sentry.addBreadcrumb({
      category: RELAY_DIAL_BREADCRUMB_CATEGORY,
      level: dial.outcome === 'opened' ? 'info' : 'warning',
      data: { relay_dial_id: dial.dialId, stack: dial.stack, outcome: dial.outcome },
    });
  } catch {
    // report-ok: this is the Sentry SDK failing; a lost breadcrumb costs one trail entry, and a relay dial must never fail for telemetry.
  }
}

/** The attachment type `@sentry/electron` gives the raw crash dump it uploads. */
const MINIDUMP_ATTACHMENT_TYPE = 'event.minidump';

/**
 * Where a healthy install's images live, and which build is doing the reporting.
 * Resolved from the running app rather than hardcoded, and resolved lazily (only
 * once an event actually carries a dump) so a missing Electron API can never
 * take initErrorReporting() down with it.
 */
function resolveNativeCrashContext(): NativeCrashContext {
  const executablePath = app.getPath('exe');
  return {
    // On macOS the executable sits at Contents/MacOS/<name>; going up one level
    // to Contents/ also covers Frameworks/, the helper bundles, and
    // Resources/app.asar.unpacked. Elsewhere every image sits beside the exe.
    installRoot:
      process.platform === 'darwin'
        ? path.resolve(path.dirname(executablePath), '..')
        : path.dirname(executablePath),
    // Unpackaged, the executable is `Electron` inside `Electron.app`. Every dev
    // Electron app shares both names, so matching on them would keep any dev
    // Electron app's crash (DESKTOP-1D's class). Blank, it switches off both
    // relocation fallbacks and leaves the install root, which covers the
    // checkout's own dev Electron, as the only test.
    appExecutableName: app.isPackaged ? path.basename(executablePath) : '',
    appVersion: app.getVersion(),
    caseInsensitivePaths: process.platform === 'win32',
    previousRun: previousRunForCrashReports,
    shuttingDown: isShuttingDown(),
  };
}

/**
 * The `beforeSend` body, for native crash events only. A crash in a process that
 * is not ours becomes one grouped warning with its dump removed; a crash that is
 * ours gets its release tag and scope corrected. Everything else passes through
 * untouched, including renderer events (the SDK re-captures those through
 * main's client, so they reach this hook too).
 *
 * A foreign crash still reaches Sentry because it is still our defect: our
 * Crashpad port leaked into a process we started (see native-crash-event.ts).
 * Its dump never does. It holds another program's memory, and the SDK builds
 * the envelope from `hint.attachments` only after this hook returns, reading the
 * same hint object (`sendEvent` in @sentry/core's client), so removing the dump
 * here is what keeps it on the machine.
 * tests/unit/foreign-crash-real-client.test.ts pins that against the real client.
 *
 * The whole thing fails OPEN. A `beforeSend` that throws makes the SDK drop the
 * event, so a bug in the minidump reader would silently delete every native
 * crash rather than one. Any doubt at all and the event goes through unchanged.
 * Failing open keeps the dump, so the foreign rewrite and the removal below must
 * never throw: they are plain property writes and an array filter.
 */
export function filterNativeCrashEvent(event: ErrorEvent, hint: EventHint): ErrorEvent {
  try {
    // A Browser pane page's crash is reduced before anything reads its dump:
    // the dump is the page's memory, and the event names the page
    // (toGuestPageCrashWarning). With the dump stripped, nothing below runs.
    if (isGuestPageCrashEvent(event)) {
      hint.attachments = hint.attachments?.filter(
        (attachment) => attachment.attachmentType !== MINIDUMP_ATTACHMENT_TYPE
      );
      return toGuestPageCrashWarning(event);
    }
    restoreOwnRendererProcessTag(event);

    const minidump = hint.attachments?.find(
      (attachment) => attachment.attachmentType === MINIDUMP_ATTACHMENT_TYPE
    );
    if (!minidump || !(minidump.data instanceof Uint8Array)) return event;

    const identity = readMinidumpIdentity(minidump.data);
    const decision = correctNativeCrashEvent(event, identity, resolveNativeCrashContext());
    if (decision.action === 'foreign') {
      // Every dump, not only the one read above, and nothing else: a renderer's
      // scope attachments ride in the same array.
      hint.attachments = hint.attachments?.filter(
        (attachment) => attachment.attachmentType !== MINIDUMP_ATTACHMENT_TYPE
      );
    }
    return decision.event;
  } catch {
    return event;
  }
}

/**
 * The number of stack frames the Sentry SDK keeps. Both halves of the cap are
 * this number: `@sentry/browser`'s globalHandlers integration sets
 * `Error.stackTraceLimit = 50` when it installs, and `@sentry/core`'s
 * `createStackParser` stops parsing at 50 frames and slices to 50 again.
 */
export const SENTRY_STACK_FRAME_LIMIT = 50;

/**
 * Tag an event whose stack hit the SDK's frame cap.
 *
 * The parser reads a V8 stack INNERMOST-first and stops at the limit, so the
 * frames it discards are the OUTER ones: the app code that called into the
 * library, and the timer or handler the whole thing ran under. An event capped
 * at exactly 50 therefore reads as a self-contained third-party failure with
 * `in_app: false` on every frame, when in fact the app frames were cut off.
 *
 * That is not hypothetical. Every event on DESKTOP-19 ("Illegal value for
 * lineNumber") carried exactly 50 monaco-editor frames and no in-app frame,
 * which is what made it look like a pure upstream bug (docs/telemetry/error-reporting.md says
 * which frames were cut and where they now arrive). This tag makes the
 * difference between "no app frames" and "no app frames survived" visible in
 * the issue stream instead of leaving it to be rediscovered by hand.
 *
 * Mutates and returns the event; never drops one.
 */
export function tagTruncatedStack(event: ErrorEvent): ErrorEvent {
  const exceptionValues = event.exception?.values;
  if (!exceptionValues) return event;
  const hitFrameCap = exceptionValues.some(
    (exceptionValue) => exceptionValue.stacktrace?.frames?.length === SENTRY_STACK_FRAME_LIMIT
  );
  if (!hitFrameCap) return event;
  event.tags = { ...event.tags, stack_truncated: 'true' };
  return event;
}

/**
 * The message the SDK's childProcessIntegration captures for a GPU process that
 * failed to launch. Built from the SDK's own template and Electron's `GPU`
 * process type. tests/unit/error-reporting-switch.test.ts pins the template and
 * the captured reasons against the installed package, not the process type.
 */
const GPU_LAUNCH_FAILED_MESSAGE = "'GPU' process exited with 'launch-failed'";

/**
 * Whether this is the SDK's GPU `launch-failed` message from a run that has
 * begun quitting (DESKTOP-2Q). At shutdown the GPU process dies with the
 * session, Chromium relaunches it, the launch fails, and Chromium aborts the
 * browser for it (DESKTOP-W). The message then only duplicates that native
 * fatal, and gpu-health.ts's `isGpuFaultDeath` counts a GPU death after the
 * quit began as no fault (DESKTOP-4T). Mid-run it is still the backstop #725
 * kept, so it stays then.
 */
function isQuitTimeGpuLaunchFailure(event: ErrorEvent, shuttingDown: boolean): boolean {
  return shuttingDown && event.message === GPU_LAUNCH_FAILED_MESSAGE;
}

/**
 * The actual `beforeSend`. Drops the one event shutdown makes a duplicate
 * (`isQuitTimeGpuLaunchFailure`). Otherwise it tags a frame-capped stack, runs
 * the native crash split, then rewrites every known project root to
 * `[project]` and this machine's home directory to `~` in whatever event is
 * left (`redactEventPaths`). None of those three ever drops an event.
 *
 * Fails OPEN for the same reason `filterNativeCrashEvent` does: a throwing
 * `beforeSend` makes the SDK drop the event, so a bug in the tagging must never
 * be able to delete telemetry.
 */
export function beforeSendEvent(event: ErrorEvent, hint: EventHint): ErrorEvent | null {
  if (isQuitTimeGpuLaunchFailure(event, isShuttingDown())) return null;
  try {
    tagTruncatedStack(event);
  } catch {
    // Tagging is diagnostic only; never let it cost us the event.
  }
  try {
    tagRunState(event, hint);
  } catch {
    // report-ok: tagging is diagnostic only, and a throw here would make the SDK drop the event.
  }
  return redactEventPaths(filterNativeCrashEvent(event, hint));
}

/**
 * Put the run-state tags (`run-state-tags.ts`) on an event: how long ago the
 * machine woke, the CPU speed limit, this run's uptime, the main window's state
 * and whether the app is focused. A renderer event gets them too, since the SDK
 * re-captures it through main's client.
 *
 * A native crash event gets none. Its dump can be one the next launch found, so
 * the state read now would describe the uploading run, not the crashed one
 * (the same trap `correctNativeCrashEvent` corrects for the release tag).
 *
 * The event's own tags win: a reporter that read the state itself, at the moment
 * its failure happened (`browser_driver`'s `since_wake`), keeps its value.
 */
export function tagRunState(event: ErrorEvent, hint: EventHint): ErrorEvent {
  const carriesDump = hint.attachments?.some(
    (attachment) => attachment.attachmentType === MINIDUMP_ATTACHMENT_TYPE
  );
  if (carriesDump || isGuestPageCrashEvent(event)) return event;
  event.tags = { ...runStateTags(), ...event.tags };
  return event;
}

/**
 * Initialize Sentry error reporting. Must be called BEFORE app.whenReady(),
 * next to initAnalytics() (the SDK wires its renderer IPC/protocol transport
 * during init).
 *
 * SCRUBBING is mostly Sentry's job, not ours: the SDK's default
 * normalizePathsIntegration rewrites stack-frame paths and URLs relative to
 * the app root (so the user's home directory never reaches Sentry through an
 * app stack frame), `dataCollection` turns off everything the SDK would collect
 * on its own (src/shared/error-reporting/sentry-data-collection.ts: IP address, cookies, HTTP
 * headers and bodies, local variables), and Sentry's server-side data
 * scrubbing is on by default. Further rules belong in the Sentry UI (Advanced
 * Data Scrubbing), with one exception here: `beforeSendEvent` rewrites every
 * known project root to `[project]` and this machine's home directory to `~` in
 * every event string (src/main/analytics/redact-event-paths.ts). An exception
 * message is free text, normalizePathsIntegration never touches it, an OS
 * username is often a real name, and a project's folder name can name a client.
 * A project on another drive is out of the home rewrite's reach, which is how
 * DESKTOP-21's spawn error sent one whole. A native crash's module paths and
 * stack are built on Sentry's servers from the dump, so they stay a Sentry-side
 * rule. Its Crashpad
 * annotations do not: the SDK copies them into `contexts.electron` on this
 * machine, so the rewrite above reaches them too.
 *
 * BREADCRUMBS are an exception to that stance, filtered on the machine by
 * `beforeBreadcrumb` (src/shared/error-reporting/sentry-breadcrumbs.ts). normalizePathsIntegration never touches
 * them, and no server-side rule can recognize a task title or a column prompt
 * inside a console line, so the policy runs before a crumb enters the ring.
 *
 * FILTERING is a separate concern and does live here, in `ignoreErrors`:
 * deciding that a whole class of event is un-actionable and should never become
 * an issue is a product judgement about our own code, not a data-privacy rule.
 * See the annotated entries below.
 *
 * NATIVE CRASH EVENTS are an exception to the no-beforeSend stance above, next to the
 * path rewrite.
 * `ignoreErrors` is the `eventFiltersIntegration`, which matches only an event's
 * message and its exception type and value. A minidump event has none of those,
 * so the matcher sees an empty candidate list and the filter is a no-op on it.
 * The thing that says whether the crash was even ours lives in the attached
 * dump, not on the event, and Sentry derives the stack and the image list from
 * that dump only AFTER upload. So this one class is split in `beforeSend`
 * (filterNativeCrashEvent, reached through beforeSendEvent, above), which is the
 * only hook that can see the attachment. A foreign crash becomes one grouped
 * warning, and its dump is removed from the upload. That removal is an exception
 * to the scrubbing stance, the same kind as the stderr tail's home directory
 * becoming `~`: the dump is another program's memory, and no Sentry-side rule
 * can scrub a file it has already received.
 *
 * `beforeSend` also does three other things. beforeSendEvent TAGS a frame-capped
 * stack (tagTruncatedStack, above), which is annotation on an event we keep. It
 * rewrites project roots and this machine's home directory in the event that
 * is left, last, so a foreign-crash rewrite is covered too. And it drops the
 * GPU `launch-failed` message once shutdown has begun
 * (isQuitTimeGpuLaunchFailure, above), which `ignoreErrors` cannot do because
 * it cannot see whether the app is quitting.
 *
 * Errors only: release-health session tracking (the MainProcessSession
 * integration, on by default) is filtered out, and tracing/replay are never
 * enabled. The Electron breadcrumbs integration is replaced by a copy that
 * skips `powerMonitor.speed-limit-change` (see the `integrations` option).
 *
 * The usage analytics app_error stays as the coarse error-rate pulse on the product
 * dashboard; Sentry is the diagnostic tool.
 */
export function initErrorReporting(options: { previousRun?: PreviousRun | null } = {}): void {
  previousRunForCrashReports = options.previousRun ?? null;
  if (!SENTRY_DSN) return;
  const onByDefault = telemetryOnByDefault(app.isPackaged);
  if (
    !resolveErrorReportingEnabled(
      process.env.KANGENTIC_TELEMETRY,
      process.env.KANGENTIC_ERROR_REPORTING,
      onByDefault
    )
  ) {
    return;
  }

  try {
    Sentry.init({
      dsn: SENTRY_DSN,
      // The SDK's own default is `production` for anything packaged, which put
      // a copy built from source beside our releases. Renderer events take this
      // value too: main drops the renderer's before it sends. A crash found at
      // startup keeps the one stored by the run that crashed.
      environment: onByDefault ? 'production' : 'development',
      // Every field spelled out and off: Sentry 8 collects whatever is left
      // out (src/shared/error-reporting/sentry-data-collection.ts).
      dataCollection: SENTRY_DATA_COLLECTION,
      // Sentry 8 turned this on by default. The SDK's own childProcessIntegration
      // reports every GPU and renderer exit through captureMessage, and a
      // synthetic stack on those groups them by the SDK's handler instead of by
      // their message, so distinct exit reasons would fold into one issue and
      // every existing process-exit issue would start over under a new one.
      attachStacktrace: false,
      // MainProcessSession is release health, which we do not collect. The
      // default ElectronBreadcrumbs is swapped for one that skips
      // `powerMonitor.speed-limit-change`, which flooded main's ring on a
      // throttled CPU (keepPowerMonitorBreadcrumb, src/shared/error-reporting/sentry-breadcrumbs.ts).
      // Removed by name and appended, rather than left to the SDK's dedupe.
      // Built here, not at module load, so a test that never calls this
      // callback needs no mock for it.
      integrations: (defaultIntegrations) => [
        ...defaultIntegrations.filter(
          (integration) =>
            integration.name !== 'MainProcessSession' && integration.name !== 'ElectronBreadcrumbs'
        ),
        Sentry.electronBreadcrumbsIntegration({ powerMonitor: keepPowerMonitorBreadcrumb }),
      ],
      // Tags a frame-capped stack, splits native crash events into ours and
      // foreign ones, then rewrites project roots and the home directory in
      // what is left; see the NATIVE CRASH EVENTS note above for why that one
      // class cannot go in ignoreErrors below.
      beforeSend: beforeSendEvent,
      // Names a Browser pane page's renderer 'browser-guest' (a <webview> guest,
      // a popup it opened, or an offscreen lane) and the Artifacts viewer's
      // 'artifact-viewer', so beforeSend can reduce either one's crash to a
      // warning without the page's URL, JavaScript stack, or memory.
      // Our own windows return undefined. The SDK's live native-crash path turns
      // that into 'unknown' rather than 'renderer', and beforeSend puts
      // 'renderer' back (restoreOwnRendererProcessTag).
      getRendererName: rendererNameForReporting,
      // Noise filtering, which is a different concern from the scrubbing above:
      // these are real events we deliberately do not want as issues, not data
      // we need removed from events we do keep.
      ignoreErrors: [
        // The known-benign Windows `npm start` TTY write artifacts that
        // index.ts's isSuppressibleUncaughtError filters for usage analytics. Sentry's
        // own global handlers would otherwise report them as crashes.
        //
        // Two different message shapes carry the same benign EPIPE/EAGAIN:
        // Node's `errnoException` (an async socket, the dev TTY case above)
        // reads `write EPIPE`, while `uvException` (a packaged Windows GUI
        // build's synchronous stdio pipe, DESKTOP-10/11/12) reads
        // `EPIPE: broken pipe, write`. Neither literal below matches the
        // other shape, so both are listed. The log-mirror echo guard
        // (log-mirror.ts) is the actual fix for the packaged case; this is
        // defense-in-depth for any other main-process stdout write.
        'write EAGAIN',
        'write EPIPE',
        /EPIPE: .*, write/,
        /EAGAIN: .*, write/,
        // The SDK's own childProcessIntegration captures every utility-process
        // exit as `'Utility' process exited with '<reason>'`, tagged only with
        // the process TYPE - it attaches serviceName/name/exitCode to a
        // breadcrumb AFTER the capture, so the event can never say WHICH
        // process died and no beforeSend can recover it. Electron's own
        // utility processes (network, audio, storage) are un-actionable for us,
        // and ours (kangentic-embeddings, kangentic-line-count,
        // kangentic-worktree-copy, kangentic-dictation, kangentic-retrieval) report
        // themselves from their own exit handlers, where the service name,
        // exit code, and crash count are all known. Scoped to 'Utility'
        // deliberately: the same SDK integration reports renderer crashes as
        // `'renderer' process exited with ...` through the same code path, and
        // those must keep reporting. The breadcrumb survives this filter, so an
        // Electron-internal utility crash still shows as context on later events.
        /'Utility' process exited with/,
        // The SDK's own childProcessIntegration also captures every GPU
        // process exit, tagged only with the process type and reason, the
        // same un-attributable shape as the Utility case above. Scoped to
        // 'abnormal-exit' deliberately, narrower than the Utility filter:
        // Chromium's own crash-limit fallback (RecordProcessCrash) can walk
        // several GPU launch failures before it gives up, so a 'launch-failed'
        // GPU death that Chromium survives still reaches Sentry as a real
        // backstop - the one case gpu-health.ts's own next-boot report cannot
        // be verified to cover (LOG(FATAL) kills the process before that
        // report's async POST would complete). Through Electron 41 no
        // 'launch-failed' GPU event could arrive here at all, because Electron
        // did not forward launch failures; Electron 44 does. It is kept
        // mid-run only: once shutdown has begun, beforeSendEvent drops it
        // (isQuitTimeGpuLaunchFailure), because there it only duplicates the
        // native fatal (DESKTOP-2Q beside DESKTOP-W). 'abnormal-exit'
        // alone is what DESKTOP-15 is: the reason Chromium's own recovery
        // (a lone crash it relaunches past) fires this integration at all.
        /'GPU' process exited with 'abnormal-exit'/,
        // A Browser pane page's renderer exiting abnormally (getRendererName
        // above names it 'browser-guest', or 'artifact-viewer' for the Artifacts
        // viewer). It holds the user's page or an artifact, not our UI, and the
        // message carries nothing that could say why. One that actually CRASHES
        // still arrives, as the reduced native warning beforeSend builds; the
        // breadcrumb survives this filter too.
        /'(?:browser-guest|artifact-viewer)' process exited with/,
        // The renderer's copy of a rejected `ipcMain.handle` handler. Main's wrap
        // (ipc-handler-report.ts) sees every one of those and reports the defects
        // itself, with main's stack, so the renderer copy is a duplicate, or a
        // refusal main skipped on purpose. Two rejections never reach a handler
        // and so never reach the wrap: `No handler registered for` (a preload
        // and main out of step) and `An object could not be cloned` (a handler
        // that returned something IPC cannot carry). Both keep reporting.
        IPC_REJECTION_DUPLICATE_PATTERN,
        // Renderer errors that are known-benign and outside our control. Shared
        // with the monaco error funnel (monacoConfig.ts) and the UI-test
        // collector (tests/ui/helpers.ts) so one registry drives all three.
        // Renderer events reach this filter: the SDK re-captures them through
        // main's client (@sentry/electron/main/ipc.js captureEventFromRenderer),
        // so main's event processors run on them.
        ...BENIGN_RENDERER_ERRORS,
      ],
      // Drops or rewrites every breadcrumb main records, before it takes a
      // slot in the ring (src/shared/error-reporting/sentry-breadcrumbs.ts). Renderer crumbs
      // skip this hook, so the renderer installs the same policy itself.
      beforeBreadcrumb: filterBreadcrumb,
    });
    active = true;
  } catch (error) {
    console.error('[ANALYTICS] Failed to initialize error reporting:', error);
    active = false;
  }
  if (active) subscribeCrashNotice();
}

/**
 * The crash notice is earned by a crash report the transport accepted, never by
 * the previous run's exit alone (crash-notice.ts). Kept apart from the init's
 * try: a client without the hook must cost the notice, never error reporting.
 */
function subscribeCrashNotice(): void {
  try {
    Sentry.getClient?.()?.on?.('afterSendEvent', (event, response) => {
      crashNoticeHolder.onSentEvent(event, response);
    });
  } catch (error) {
    // report-ok: reporting is up; without the hook only the crash notice is lost, and a report of the hook's own failure would ride every launch
    console.warn('[ANALYTICS] Could not watch sent crash reports:', error);
  }
}
