import fs from 'node:fs';
import path from 'node:path';
import { app, ipcMain, session, webContents } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { browserPartitionForOwner } from '../../../shared/browser/browser-partition';
import {
  isDesignAgentBrowserOwner,
  parseCommandTerminalBrowserOwner,
  parseDesignAgentBrowserOwner,
} from '../../../shared/browser/browser-owner';
import { isCommandTerminalSlotId } from '../../../shared/command-terminal/command-terminal-name';
import { installCommandTerminalBrowserCleanup } from '../helpers/command-terminal-browser';
import { isRestorableAfterHostLoss } from './command-terminal-restore';
import { isCommandTerminalSlotStarting } from './transient-sessions';
import { commandTerminalBrowserStore, toCommandTerminalBrowserState } from '../../browser/command-terminal-browser-store';
import { BROWSER_PANE_VISIBILITIES } from '../../../shared/types';
import type {
  BrowserCaptureInput,
  BrowserPaneRegisterInput,
  BrowserPaneVisibility,
  BrowserViewportOverride,
} from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import { getProjectRepos, resolveProjectContext } from '../helpers/project-repos';
import { translatePasteSubmitError } from '../helpers/paste-error-message';
import { handlerStepReporter } from '../helpers/handler-step-report';
import { browserUrlStore } from '../../browser/browser-url-store';
import { browserPaneRegistry } from '../../browser/browser-pane-registry';
import { noteAgentInputArmed } from '../../browser/agent-input-signal';
import { onReported } from '../../analytics/ipc-handler-report';
import { clearBrowserPaneReason } from '../../browser/browser-pane-reason';
import { bindGuestOwner, forgetAgentControl } from '../../browser/passkey-guard';
import { setBrowserPaneOpenerHost, offscreenSurfaceUrl } from '../../browser/browser-pane-opener';
import { hasUnregisteredGuest } from '../../browser/unregistered-guest';
import { installLaneHandoff } from '../../browser/browser-lane-handoff';
import { servedBuildFor } from '../../design-serve/design-serve';
import {
  destroyLane,
  offscreenSurfaces,
  setLaneChangeListener,
  setLaneClosedItselfListener,
} from '../../browser/browser-lane-manager';
import { forgetDesignBrowser } from '../../browser/design-browser';
import { guestCrashReason, setGuestCrashChangeListener } from '../../browser/guest-crash-state';
import { browserCrashKind, type BrowserCrashKind } from '../../../shared/browser/browser-crash';
import { broadcast } from '../../pop-out/window-broadcast';
import { popOutWindowManager } from '../../pop-out/pop-out-window-manager';
import { relayLinkToPopOut } from '../../browser/pop-out-link-relay';
import { detailOwnerRegistry } from './task-detail-ownership';
import { enumerateProjectPartitions } from '../../browser/browser-partition-cleanup';
import { syncJarFromIdentity } from '../../browser/jar-seeder';
import { releaseViewportOverride } from '../../browser/viewport-override';
import {
  getViewportOverride,
  type ViewportOverrideRecord,
} from '../../browser/viewport-override-store';

import { AGENT_STARTING_REFUSAL } from '../../held-messages/send-target';
import { PasteSubmitError } from '../../pty/terminal-submit';
import { agentRegistry } from '../../agent/agent-registry';
import {
  buildAnnotationsPayload,
  buildPromptPayload,
  isValidSessionId,
  validAnnotationInputs,
} from './browser-payload';
import { pathForAgent, sessionCaptureDir } from '../helpers/session-captures';
import {
  annotationCapturePath,
  discardAnnotationDraft,
  isAnnotationCaptureId,
  loadAnnotationDraft,
  saveAnnotationCapture,
  saveAnnotationDraft,
} from '../../browser/annotation-drafts';
import { RefusalError } from '../../../shared/error-reporting/refusal';

// Embedded webview capture-and-send. Persists the composited PNG
// under the session's existing on-disk directory at
// `<projectRoot>/.kangentic/sessions/<sessionId>/captures/`, then injects
// a short text prompt referencing the screenshot via @<relative-path> into
// the task's running PTY.
//
// Why under the session dir: it's already part of Kangentic's lifecycle.
// `cleanupTaskSession` (move to To Do, backlog demote, task delete) removes
// the session directory recursively, and `pruneOrphanedDirectories` sweeps
// any stragglers on next project open. Captures inherit that for free, no
// new cleanup hook needed.
//
// Why @<relative-path>: this is the universal format. Claude Code and
// Gemini CLI auto-inject the file as multimodal input on @-mention.
// Agents without @ parsing (Aider, Codex, etc.) see it as natural prose
// with a path and reach for their Read tool. The relative path is
// computed from the agent's cwd, so worktree-cwd tasks see `../..` paths
// (Claude under bypass-permissions reads those fine; other agents inherit
// the same broad permissions in Kangentic's default config).
//
// We DO NOT send the rendered DOM as a sidecar HTML file -- the agent
// already has the codebase, and a full outerHTML dump is mostly noise
// relative to what makes elements findable in source. Instead, when the
// user uses the Inspect picker we send a small structured fingerprint
// (selector, role, testid, accessible name, ancestors, computed styles,
// the element's own outerHTML) optimized for grepping the codebase.
// Mirrors Chrome DevTools MCP's "snapshot over screenshot" guidance.

/** Whether a Command Terminal runs in `slot` of `projectId`. A lookup failure answers no. */
function isCommandTerminalSlotLive(context: IpcContext, projectId: string, slot: string): boolean {
  try {
    return context.sessionManager.findLiveCommandTerminalSession(projectId, slot) !== undefined;
  } catch (error) {
    // Nothing here is known to throw. If it does, a running Command Terminal reads as
    // gone, so its agent's page is not handed off and its pane cannot be opened.
    handlerStepReporter.report(error, { tags: { area: 'browser', step: 'terminal_slot_lookup' } });
    return false;
  }
}

export function registerBrowserHandlers(context: IpcContext): void {
  // Give the pane opener (behind kangentic_browser_open_pane / _close_pane) the
  // slice of app state it needs. Injected rather than imported so the opener -
  // and through it the MCP browser tool file - stays free of the IPC context's
  // whole dependency graph (every handler, analytics, better-sqlite3).
  setBrowserPaneOpenerHost(() => ({
    currentProjectId: context.currentProjectId,
    currentProjectPath: context.currentProjectPath,
    taskExists: (projectId, taskId) => {
      try {
        return getProjectRepos(context, projectId).tasks.getById(taskId) !== undefined;
      } catch (error) {
        // No project open is a refusal, which the reporter skips, and a database that will
        // not open was marked by the open-failure notifier. What is left is a query that
        // failed: the agent is then told its task does not exist and gets no pane.
        handlerStepReporter.report(error, { tags: { area: 'browser', step: 'task_exists_read' } });
        return false;
      }
    },
    commandTerminalLive: (projectId, slot) => isCommandTerminalSlotLive(context, projectId, slot),
    hasUnregisteredGuest: (projectId, ownerKey) => hasUnregisteredGuest(projectId, ownerKey),
    designServedUrl: (taskId) => {
      const build = servedBuildFor(taskId);
      return build?.state === 'ready' ? build.url : null;
    },
    designServeIsStarting: (taskId) => servedBuildFor(taskId)?.state === 'starting',
    browserOverrides: (projectPath) => context.configManager.loadProjectOverrides(projectPath)?.browser ?? null,
    send: (channel, ...args) => {
      if (context.mainWindow.isDestroyed()) return false;
      // `broadcast`, not a main-window send: a detached Command Terminal window
      // hosts its terminals' Browser panes and declares the open and close
      // request channels, so an agent's open_pane reaches it there.
      broadcast(context.mainWindow, channel, ...args);
      return true;
    },
    detailIsOpen: (projectId, taskId) => detailOwnerRegistry.ownerOf(projectId, taskId) !== null,
    hasDetachedWindow: (projectId, taskId) => popOutWindowManager.has('browser', { projectId, taskId }),
    closeDetachedWindow: (projectId, taskId) => {
      if (!popOutWindowManager.has('browser', { projectId, taskId })) return false;
      popOutWindowManager.close('browser', { projectId, taskId });
      return true;
    },
    forgetSavedUrl: (projectId, ownerKey) => {
      const { projectPath } = resolveProjectContext(context, projectId);
      if (projectPath) browserUrlStore.clear(projectPath, ownerKey);
    },
    savedUrl: (projectId, ownerKey) => {
      const { projectPath } = resolveProjectContext(context, projectId);
      return projectPath ? browserUrlStore.get(projectPath, ownerKey) : null;
    },
    saveUrl: (projectId, ownerKey, url) => {
      const { projectPath } = resolveProjectContext(context, projectId);
      // The store makes the folders it writes into, and a background close must not bring back a
      // project folder the user moved or deleted.
      if (projectPath && fs.existsSync(projectPath)) browserUrlStore.set(projectPath, ownerKey, url);
    },
  }));

  // A browser an agent is using belongs to the AGENT, not to a piece of UI. The
  // user must be free to close the task detail and move around the board without
  // disconnecting an agent that is midway through verifying something - but an
  // Electron <webview> guest dies the moment its DOM node unmounts, so closing
  // the window destroys it. This hands the page off to an offscreen lane
  // instead, and stands that lane down when the user's pane comes back.
  installLaneHandoff({
    hasLiveSession: (taskId) => {
      try {
        // Live (running/queued) specifically, not merely registered: a
        // suspended or exited session has no agent to keep a browser for. And
        // not a kill already in flight either: `kill()` stamps the session
        // synchronously, before the PTY actually exits, and the renderer flips
        // it to exited at the same moment - which drops a PARKED window, whose
        // pane then unregisters while the registry still says running. Handing
        // that pane off would stand a lane up for an agent that is being
        // stopped, only for session end to tear it down moments later
        // (observed live).
        //
        // A Command Terminal's surface is keyed by its owner key, which no
        // session row carries as its task id, so it asks for the slot's live
        // session instead.
        const commandTerminal = parseCommandTerminalBrowserOwner(taskId);
        if (commandTerminal) return isCommandTerminalSlotLive(context, commandTerminal.projectId, commandTerminal.slot);
        return context.sessionManager.hasLiveSessionForTask(taskId);
      } catch (error) {
        // Never let a lookup failure decide policy: no hand-off is the safe
        // answer, since a spurious one would open a browser nobody asked for.
        // The cost is an agent's page that dies with the window it was in.
        handlerStepReporter.report(error, { tags: { area: 'browser', step: 'live_session_lookup' } });
        return false;
      }
    },
  });

  // Make an offscreen surface VISIBLE in the UI.
  //
  // Not cosmetic. The card globe and the task-detail Browser pill both read
  // `browserGuestTasks`, which is written in exactly one place -
  // `BrowserPane.tsx`, on the `<webview>`'s `dom-ready` - so an offscreen
  // `BrowserWindow` set nothing and the user had no way to know their task had
  // a browser at all, let alone close it. That is what ended agent-requested
  // lanes; this push is what lets the remaining fallback stay honest.
  //
  // `broadcast` rather than `webContents.send`, and the reason is the MONITOR
  // pop-out, not a detached task detail (there is no task-detail pop-out
  // surface). `PopOutMonitorRoot` mounts `MonitorDetailLayer`, so a task detail
  // - and its Browser pill - renders in that window's own renderer, which never
  // mounts App.tsx and so has none of its subscriptions. `broadcast` reaches a
  // pop-out only if its surface declares the channel, so the monitor surface
  // lists `BROWSER_OFFSCREEN_SURFACES` and seeds the set in its own bootstrap.
  setLaneChangeListener(() => {
    broadcast(context.mainWindow, IPC.BROWSER_OFFSCREEN_SURFACES, offscreenSurfaces());
  });

  // A Designer's page that closed itself is not opened again at that address,
  // for decision 49's reason: loading it can rebuild a form the page sent.
  setLaneClosedItselfListener((ownerKey) => {
    const designedTaskId = parseDesignAgentBrowserOwner(ownerKey);
    if (designedTaskId !== null) forgetDesignBrowser(designedTaskId);
  });

  // Which owners' pages have stopped, sent to every window on each change (task
  // #1226). Main is the one writer because a page can stop where no renderer of
  // the window showing the badge runs: an offscreen lane, or a pane in a Browser
  // pop-out. The same surfaces that hear the offscreen set declare this channel.
  //
  // The map joins two sources, so it is re-read when either changes: a crash
  // or its clear, and the registry's membership. A guest that stopped before
  // its pane registered, or a guest re-registered under another owner, changes
  // the map with no crash event. Sent only when the map differs from the last
  // one sent, because every pane and lane register is a membership change. The
  // handler lives as long as the app, so the subscription is never released.
  // Nothing has crashed when the handlers register, so the last map sent is empty.
  let lastCrashedSurfacesKey = crashedSurfacesKey({});
  const pushCrashedSurfaces = (): void => {
    const surfaces = crashedSurfaces();
    const nextKey = crashedSurfacesKey(surfaces);
    if (nextKey === lastCrashedSurfacesKey) return;
    lastCrashedSurfacesKey = nextKey;
    broadcast(context.mainWindow, IPC.BROWSER_CRASHED_SURFACES, surfaces);
  };
  setGuestCrashChangeListener(pushCrashedSurfaces);
  browserPaneRegistry.onMembershipChange(pushCrashedSurfaces);

  // A Command Terminal's Browser pane, offscreen page, pop-out and saved URL
  // end with the terminal, which has no `sessions` row for the task path's
  // cleanup to run off.
  // A terminal the crash restore brings back did not end, so it keeps its page,
  // and a respawn keeps it while the slot's next start runs.
  installCommandTerminalBrowserCleanup(context, {
    willRestore: (session) => isRestorableAfterHostLoss(context, session),
    isSlotStarting: isCommandTerminalSlotStarting,
  });

  ipcMain.handle(IPC.BROWSER_CAPTURE_SEND, async (_event, input: BrowserCaptureInput) => {
    if (!input.sessionId) throw new Error('captureAndSend requires a sessionId');
    if (!input.pngBase64) throw new Error('captureAndSend requires pngBase64');
    if (!input.cwd) throw new Error('captureAndSend requires cwd');

    // Defensive: sessionId is interpolated into a filesystem path. Reject
    // anything that isn't a UUID so a malformed IPC payload can't escape
    // the session directory via path traversal.
    if (!isValidSessionId(input.sessionId)) {
      throw new Error('captureAndSend received malformed sessionId');
    }

    // The shell takes input before the agent in it does, so a paste now would be lost. The message names
    // files a held one cannot carry, so it is refused, and the pane keeps the notes to send again.
    if (context.sessionManager.agentStartPending(input.sessionId)) throw new RefusalError(AGENT_STARTING_REFUSAL);

    // Always anchor at the project root so this directory lines up with
    // the session dir that resource-cleanup / cleanupTaskSession already
    // manage. The pane's TASK project wins over the open one, so a pane in a
    // backgrounded project writes into its own. Falls back to cwd when no
    // project is open (transient case).
    const projectRoot = resolveProjectContext(context, input.projectId).projectPath ?? input.cwd;
    const captureDir = sessionCaptureDir(projectRoot, input.sessionId);
    await fs.promises.mkdir(captureDir, { recursive: true });

    const stamp = Date.now();
    const filename = `capture-${stamp}.png`;
    const absolutePngPath = path.join(captureDir, filename);
    // Async write so libuv's worker pool handles flush + close before we
    // hand the path to the agent. On Windows, this gives AV scanners a
    // moment to finish their open-on-create scan, avoiding sharing
    // violations when the agent's Read tool opens the file immediately
    // after Send. On Unix it's a no-op cost difference.
    await fs.promises.writeFile(absolutePngPath, Buffer.from(input.pngBase64, 'base64'));

    // Path the agent sees in the prompt is relative to its cwd. For
    // worktree-cwd tasks this starts with `..` (the captures dir lives
    // under the project root, not the worktree); buildPromptPayload
    // POSIX-ifies the separators before emitting the @-mention.
    //
    // The cwd is main's own record of where the agent works. The pane's value is
    // only the fallback for a session main does not know, because a pane computes
    // it from the board's task row, which can be stale: a row with no
    // `worktree_path` yet gave a path from the project root, the agent running in
    // the worktree found no file, and the drawing never reached it.
    const agentCwd = context.sessionManager.getSessionCommandCwd(input.sessionId) ?? input.cwd;
    // A capture on another drive than the agent's folder keeps its absolute
    // path; the agent's @-mention parser takes either form.
    const agentRelative = (absolutePath: string): string => pathForAgent(agentCwd, absolutePath);
    const relativePngPath = agentRelative(absolutePngPath);
    if (relativePngPath === absolutePngPath) {
      console.warn(`[browser] capture path crosses drives (cwd=${agentCwd}); using absolute path`);
    }

    let payload: string;
    // From the renderer: a malformed annotation never reaches a file name or the prompt.
    const annotations = validAnnotationInputs(input.annotations);
    if (annotations.length === 0) {
      payload = buildPromptPayload(input, relativePngPath);
    } else {
      // An annotation out of the screenshot goes with the capture taken while
      // it was made. Copy each one the paste names next to the screenshot, so
      // it lives and dies with the session like every other capture.
      const captures = new Map<string, string>();
      for (const annotation of annotations) {
        const captureId = annotation.captureId;
        if (annotation.inViewport || !isAnnotationCaptureId(captureId) || captures.has(captureId)) continue;
        const target = path.join(captureDir, `annotation-${annotation.number}-${stamp}.png`);
        try {
          await fs.promises.copyFile(annotationCapturePath(projectRoot, input.taskId, captureId), target);
          captures.set(captureId, agentRelative(target));
        } catch (caught) {
          // The Send goes out without this annotation's page capture, so the agent gets
          // the note with no picture of what it points at.
          handlerStepReporter.report(caught, { tags: { area: 'browser', step: 'annotation_capture_copy' } });
          console.warn(`[browser] annotation ${annotation.number} capture missing`, caught);
        }
      }
      const detailsPath = path.join(captureDir, `annotations-${stamp}.xml`);
      const built = buildAnnotationsPayload({ ...input, annotations }, {
        screenshot: relativePngPath,
        captures,
        details: agentRelative(detailsPath),
      });
      if (built.detailsXml) await fs.promises.writeFile(detailsPath, built.detailsXml, 'utf-8');
      payload = built.payload;
    }

    // Look up the session's adapter to get the submission verifier for paste confirmation.
    const agentName = context.sessionManager.getSessionAgentName(input.sessionId);
    const adapter = agentName ? agentRegistry.get(agentName) : undefined;
    const verifier = adapter?.getSubmissionVerifier?.('paste') ?? undefined;

    // TerminalSubmit.submitContent handles bracketed-paste wrap, drain,
    // paste-to-Enter gap, and atomic submit. Translate engine errors to
    // renderer-facing toasts.
    try {
      await context.terminalSubmit.submitContent(input.sessionId, payload, {
        bracketed: true,
        source: 'browser-capture',
        // A person's Send of their own notes on the page (#1078).
        origin: 'person',
        verifier,
      });
    } catch (caught) {
      if (caught instanceof PasteSubmitError) {
        // refusal-wrap-ok: classified as the paste engine's own refusal just above.
        throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
      }
      throw caught;
    }

    return { filePath: absolutePngPath };
  });

  // === Annotation drafts ===
  // Saved per task as the user annotates, so a restart or crash in the middle
  // of a long review loses nothing. Each carries the TASK's project for the
  // reason the URL calls below do. With no project, there is no draft to read
  // or remove, but a write has nowhere to go and says so.
  const draftProjectPath = (projectId?: string | null): string | null =>
    resolveProjectContext(context, projectId).projectPath;
  const writableDraftProjectPath = (projectId?: string | null): string => {
    const projectPath = draftProjectPath(projectId);
    if (!projectPath) throw new RefusalError('No project open');
    return projectPath;
  };
  ipcMain.handle(IPC.BROWSER_ANNOTATIONS_LOAD, (_event, taskId: string, projectId?: string | null) => {
    const projectPath = draftProjectPath(projectId);
    return projectPath ? loadAnnotationDraft(projectPath, taskId) : null;
  });
  ipcMain.handle(IPC.BROWSER_ANNOTATIONS_SAVE, (_event, taskId: string, draft: unknown, projectId?: string | null) =>
    saveAnnotationDraft(writableDraftProjectPath(projectId), taskId, draft));
  ipcMain.handle(IPC.BROWSER_ANNOTATIONS_SAVE_CAPTURE, (_event, taskId: string, pngBase64: unknown, projectId?: string | null) =>
    saveAnnotationCapture(writableDraftProjectPath(projectId), taskId, pngBase64));
  ipcMain.handle(IPC.BROWSER_ANNOTATIONS_DISCARD, (_event, taskId: string, projectId?: string | null) => {
    const projectPath = draftProjectPath(projectId);
    return projectPath ? discardAnnotationDraft(projectPath, taskId) : undefined;
  });

  // === URL persistence ===
  // These carry an explicit projectId (see .claude/rules/project-scoped-ipc.md).
  // The pane that owns a task URL is not always in the foreground project: a
  // popped-out pane outlives a project switch, and a navigation there resolved
  // against the ambient current project wrote that task's URL into the OTHER
  // project's browser-urls.json. Nothing surfaced the mix-up; the task just
  // reopened on a page from a different project.
  ipcMain.handle(IPC.BROWSER_URL_GET, (_event, taskId: string, projectId?: string | null) => {
    const { projectId: resolvedProjectId, projectPath } = resolveProjectContext(context, projectId);
    if (!projectPath || !resolvedProjectId) return { projectDefault: null, taskOverride: null };
    const overrides = context.configManager.loadProjectOverrides(projectPath);
    const projectDefault = overrides?.browser?.defaultUrl ?? null;
    // An OFFSCREEN surface's live URL outranks the saved one, and this is what
    // makes the reclaim land on the right page.
    //
    // A pane asking for its URL while the task's surface is offscreen is a pane
    // about to REPLACE that surface: the registration it is heading for
    // destroys it (`browser-lane-handoff.ts`). So the honest answer to "what
    // was this task last looking at" is where the agent left the offscreen
    // surface, which the sidecar cannot know - it is written by the PANE on its
    // own `did-navigate`, and an offscreen surface has no renderer to write it.
    const taskOverride =
      offscreenSurfaceUrl(taskId, resolvedProjectId) ?? browserUrlStore.get(projectPath, taskId);
    // Deliberately does NOT report a reserved dev-server port. A reservation is
    // not evidence anything is serving there - the project decides its own ports
    // - so pointing the pane at one renders a blank page for a server nobody
    // started. See useBrowserUrl's resolution comment.
    return { projectDefault, taskOverride };
  });

  ipcMain.handle(IPC.BROWSER_URL_SET_TASK, (_event, taskId: string, url: string, projectId?: string | null) => {
    const { projectPath } = resolveProjectContext(context, projectId);
    if (!projectPath) throw new RefusalError('No project open');
    if (!url) throw new RefusalError('URL is required');
    browserUrlStore.set(projectPath, taskId, url);
  });

  ipcMain.handle(IPC.BROWSER_URL_CLEAR_TASK, (_event, taskId: string, projectId?: string | null) => {
    const { projectPath } = resolveProjectContext(context, projectId);
    if (!projectPath) return;
    browserUrlStore.clear(projectPath, taskId);
  });

  // Wipe the embedded browser's persistent partitions. Cookies, localStorage,
  // IndexedDB, service workers, and HTTP/auth caches all go. Per-task URL
  // overrides and the project default URL live elsewhere (browser-urls.json,
  // AppConfig.browser.defaultUrl) and are intentionally left alone. Those
  // are workflow state, not browsing identity.
  //
  // Per-task isolation means a project has one jar per task, so clear
  // them all: the legacy shared jar (data left from before the upgrade, plus
  // no-project panes), the project's identity jar, and every task jar the project
  // owns on disk (`kng-<projectId>-*`). Enumerated by prefix from the Partitions
  // directory, so no DB is touched.
  ipcMain.handle(IPC.BROWSER_CLEAR_STORAGE, async () => {
    const partitions = enumerateProjectPartitions(context.currentProjectId, app.getPath('userData'));
    // Clear the partitions concurrently: they are independent session stores, so
    // the three-call sequence per partition stays ordered while the (legacy +
    // identity + N task) jars clear in parallel rather than serially.
    await Promise.all(
      partitions.map(async (partition) => {
        const browserSession = session.fromPartition(partition);
        await browserSession.clearStorageData({
          storages: ['cookies', 'localstorage', 'indexdb', 'shadercache', 'cachestorage', 'serviceworkers'],
        });
        await browserSession.clearCache();
        await browserSession.clearAuthCache();
      }),
    );
  });

  // Sync a task's jar with the project identity jar before its guest attaches, so
  // the pane opens already signed into shared non-localhost (IdP) sessions. A
  // load-boundary hook: runs on every pane mount, never rejects (a failed or slow
  // sync must never wedge the pane; the renderer also caps it with a timeout).
  // See jar-seeder.ts for the share-identity / isolate-localhost model.
  ipcMain.handle(IPC.BROWSER_JAR_ENSURE, async (_event, taskId: string, projectId?: string | null) => {
    try {
      // No ambient-project fallback on purpose: the pane computes its partition
      // from its OWN projectId prop (legacy shared jar when null), so seeding
      // `kng-<currentProject>-<task>` here would sync a jar the guest never
      // binds. A null projectId means the pane bound the legacy jar, which is a
      // hub partition and needs no seeding.
      if (!projectId || !taskId) return;
      const partition = browserPartitionForOwner(projectId, taskId);
      await syncJarFromIdentity(partition, projectId);
    } catch (error) {
      // The pane opens without the project's shared sign-ins, so the user is signed out
      // of sites they were signed in to.
      handlerStepReporter.report(error, { tags: { area: 'browser', step: 'jar_seed' } });
      console.warn('[browser-pane] ensureJar failed:', error);
    }
  });

  // === Pane registry: track an open Browser pane's guest webContents so the
  // kangentic_browser_* MCP tools can target it. Registry bookkeeping (not a
  // task-state mutation), so projectId rides in the payload rather than as a
  // trailing argument.
  ipcMain.handle(IPC.BROWSER_PANE_REGISTER, (_event, input: BrowserPaneRegisterInput) => {
    if (!input || !isValidSessionId(input.sessionId)) {
      throw new Error('registerPane received a malformed sessionId');
    }
    if (!Number.isInteger(input.webContentsId) || input.webContentsId <= 0) {
      throw new Error('registerPane received an invalid webContentsId');
    }
    // A guest that is already gone is never bound. The renderer can still hold
    // the id of a guest that destroyed itself (a page calling `window.close()`)
    // and re-send it on an identity change. Binding it minted a handle no tool
    // could drive, and its arrival reclaimed the agent's live offscreen surface.
    // Refused quietly, not thrown: this is a race the renderer loses, not a defect.
    const guest = webContents.fromId(input.webContentsId);
    if (!guest || guest.isDestroyed()) {
      console.log(
        `[browser-pane] refused register wc=${input.webContentsId} task=${input.taskId.slice(0, 8)} (guest gone)`,
      );
      return;
    }
    // The session registry is the authoritative owner of a session's project:
    // it is stamped at spawn and cannot drift. The renderer's value is ambient
    // (`currentProject`), which a pop-out window's separate store holds stale
    // across a project switch, so it is only a fallback for a session the
    // registry does not know. Getting this wrong is not cosmetic: resolveTarget
    // refuses cross-project targets by comparing against this field.
    const resolvedProjectId =
      context.sessionManager.getSessionProjectId(input.sessionId) ?? input.projectId ?? null;
    // The registry mints (or, for a guest it already knows, keeps) the surface
    // handle; the renderer's `sessionId` is the agent session that OWNS the pane.
    const entry = browserPaneRegistry.register({
      ownerSessionId: input.sessionId,
      taskId: input.taskId,
      projectId: resolvedProjectId,
      webContentsId: input.webContentsId,
      url: input.url ?? null,
      visibility: isPaneVisibility(input.visibility) ? input.visibility : undefined,
    });
    // The registry entry's project is what a drive marks its control under, so the guest answers
    // to the same one. Otherwise a page the agent controls would read as the person's.
    if (resolvedProjectId) bindGuestOwner(guest, { projectId: resolvedProjectId, ownerKey: input.taskId });

    // Diagnostic (main-side, beside the lane's own line in
    // browser-lane-manager.ts): record the jar this pane bound. Derived from the pane's
    // OWN projectId (the value its partition was computed from), NOT the
    // registry-resolved one above, so the trace names the jar the guest actually
    // attached to even if the two ever diverge. The jar is keyed by task
    // identity now, so the path-change logout it used to guard against cannot
    // occur; this stays only as a lightweight "which jar did it bind" trace.
    if (input.projectId) {
      console.log(
        `[browser-pane] pane bound partition=${browserPartitionForOwner(input.projectId, input.taskId)} `
          + `task=${input.taskId.slice(0, 8)} owner=${input.sessionId.slice(0, 8)} handle=${entry.sessionId} wc=${input.webContentsId}`,
      );
    }
  });

  ipcMain.handle(IPC.BROWSER_PANE_UNREGISTER, (_event, webContentsId: number) => {
    // The renderer unregisters the exact guest it registered, never a session:
    // an out-of-order unmount across the in-app pane and its pop-out can then
    // only remove its own guest, and a newer registration for the same task
    // (a different guest) is untouched. A malformed id is a harmless no-op.
    if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId) || webContentsId <= 0) return;
    browserPaneRegistry.unregisterByWebContentsId(webContentsId, 'renderer-unmount');
  });

  // The user's Close control. The renderer sends this BEFORE it unmounts the
  // pane, so the handle retires with `user-closed` (the hand-off allowlist does
  // not include it, so no lane is stood up - the user closed it to get the
  // memory back) and the agent's next call is told who closed it. The unmount
  // that follows unregisters a guest this registry no longer knows: a no-op.
  ipcMain.handle(IPC.BROWSER_PANE_USER_CLOSE, (_event, webContentsId: number) => {
    if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId) || webContentsId <= 0) return;
    // The agent's reason goes with the browser the user closed.
    const closedPane = browserPaneRegistry.getByWebContentsId(webContentsId);
    const ownerKey = closedPane?.taskId ?? null;
    if (ownerKey) {
      clearBrowserPaneReason(ownerKey);
      // Closing it is taking it back: the next pane this owner opens starts as the person's.
      forgetAgentControl(closedPane?.projectId, ownerKey);
    }
    browserPaneRegistry.unregisterByWebContentsId(webContentsId, 'user-closed');
    // Two windows can hold flags for one Command Terminal's pane: the main window
    // keeps its own while the panel is in a window of its own. A close in one left
    // the other's, and the pane came back when that window closed.
    const commandTerminal = ownerKey ? parseCommandTerminalBrowserOwner(ownerKey) : null;
    if (commandTerminal) {
      broadcast(context.mainWindow, IPC.BROWSER_PANE_CLOSE_REQUEST, commandTerminal.projectId, [ownerKey]);
    }
  });

  // Where a registered pane is on the user's screen, for list_panes. Validated
  // against the shared enum: an unknown value is dropped rather than stored,
  // since it would be echoed verbatim to every agent that lists panes.
  ipcMain.handle(IPC.BROWSER_PANE_VISIBILITY, (_event, webContentsId: number, visibility: unknown) => {
    if (typeof webContentsId !== 'number' || !Number.isInteger(webContentsId) || webContentsId <= 0) return;
    if (!isPaneVisibility(visibility)) return;
    browserPaneRegistry.setVisibility(webContentsId, visibility);
  });

  // The pane element's own size, which only the renderer can measure. Fitting
  // a requested viewport needs it; see BrowserPaneEntry.widgetSize.
  ipcMain.handle(
    IPC.BROWSER_PANE_WIDGET_SIZE,
    (_event, webContentsId: number, width: unknown, height: unknown) => {
      if (!isGuestId(webContentsId)) return;
      if (typeof width !== 'number' || typeof height !== 'number') return;
      if (!Number.isFinite(width) || !Number.isFinite(height)) return;
      browserPaneRegistry.setWidgetSize(webContentsId, width, height);
    },
  );

  // What override this guest is already under. A pane that mounts after one was
  // set (a pop-out window, or a re-register) never saw the push, so it asks
  // once rather than showing nothing while the page renders at a width the user
  // cannot account for.
  ipcMain.handle(IPC.BROWSER_VIEWPORT_GET, (_event, webContentsId: number) => {
    if (!isGuestId(webContentsId)) return null;
    const record = getViewportOverride(webContentsId);
    if (!record) return null;
    return toRendererOverride(record);
  });

  // The user taking their pane back, from the chip in the pane's own toolbar.
  //
  // Deliberately NOT routed through the agent's `withGuest` chokepoint: that
  // path gates on the automation capability config and serializes behind
  // whatever drive currently holds the guest, and neither may stand between a
  // user and undoing something an agent did to their screen. The automatic
  // counterpart runs when the agent's session ends, which can be hours away.
  ipcMain.handle(IPC.BROWSER_VIEWPORT_CLEAR, async (_event, webContentsId: number) => {
    if (!isGuestId(webContentsId)) return false;
    const guest = webContents.fromId(webContentsId);
    if (!guest) return false;
    await releaseViewportOverride(guest);
    return true;
  });

  // The window hosting a guest has taken a drive's opening edge, so the drive may
  // send its input (see `beginAgentInput`).
  onReported(ipcMain, IPC.BROWSER_AGENT_INPUT_ARMED, (_event, webContentsId: unknown) => {
    if (isGuestId(webContentsId)) noteAgentInputArmed(webContentsId);
  });

  // Which tasks hold their one browser surface offscreen, asked for on mount
  // and after an HMR update. The push keeps it current from there; this is the
  // initial read, because a surface can sit unchanged for a whole session and
  // a reloaded renderer would otherwise show no browser for a task that has
  // one.
  ipcMain.handle(IPC.BROWSER_OFFSCREEN_SURFACES_GET, () => offscreenSurfaces());

  // The stopped-page map, asked for on mount and after an HMR update, since a
  // page can stay stopped across a reload of the window showing its badge.
  ipcMain.handle(IPC.BROWSER_CRASHED_SURFACES_GET, () => crashedSurfaces());

  // A Command Terminal slot's saved Browser layout. Routed by the explicit
  // project id, never the ambient one: the detached Command Terminal window and
  // a backgrounded project's slot both ask for a project that may not be open.
  // A slot is one of the `slot-N` ids main allocates, never any string the
  // renderer sends, so nothing else becomes a key in the project's file.
  const toSlotRequest = (projectId: unknown, slot: unknown): { projectId: string; slot: string } | null =>
    typeof projectId === 'string' && projectId !== '' && typeof slot === 'string' && isCommandTerminalSlotId(slot)
      ? { projectId, slot }
      : null;

  ipcMain.handle(IPC.BROWSER_COMMAND_TERMINAL_STATE_GET, (_event, projectId: unknown, slot: unknown) => {
    const request = toSlotRequest(projectId, slot);
    if (!request) return null;
    const { projectPath } = resolveProjectContext(context, request.projectId);
    if (!projectPath) return null;
    return commandTerminalBrowserStore.get(projectPath, request.slot);
  });

  ipcMain.handle(IPC.BROWSER_COMMAND_TERMINAL_STATE_SET, (_event, projectId: unknown, slot: unknown, state: unknown) => {
    const request = toSlotRequest(projectId, slot);
    const narrowed = toCommandTerminalBrowserState(state);
    if (!request || !narrowed) return;
    // Only a slot with a terminal saves. The renderer may hear the close a
    // terminal's end pushes before it hears the removal, and save `open: false`
    // with the old split after the end cleared the slot's entry, which the
    // slot's next terminal would then inherit.
    if (!isCommandTerminalSlotLive(context, request.projectId, request.slot)) return;
    const { projectPath } = resolveProjectContext(context, request.projectId);
    if (!projectPath) return;
    commandTerminalBrowserStore.set(projectPath, request.slot, narrowed);
  });

  // The user's Close on a task whose surface is offscreen.
  //
  // `closeBrowserForTask`'s ordinary path retires a guest id and clears the
  // pane's open flag, and an offscreen surface has neither - so without this
  // the kebab's "Close browser" was a control that said Close and did nothing.
  // Scoped through `getByTaskId(taskId, projectId)` rather than by task id
  // alone, per `.claude/rules/project-scoped-ipc.md`.
  ipcMain.handle(IPC.BROWSER_OFFSCREEN_CLOSE, (_event, taskId: string, projectId?: string | null) => {
    const { projectId: resolvedProjectId } = resolveProjectContext(context, projectId);
    if (!resolvedProjectId) return false;
    let closed = false;
    for (const entry of browserPaneRegistry.getByTaskId(taskId, resolvedProjectId)) {
      if (entry.kind !== 'lane') continue;
      if (destroyLane(entry.sessionId)) closed = true;
    }
    // The user closed the surface the agent's reason described, so the reason goes too.
    if (closed) {
      clearBrowserPaneReason(taskId);
      forgetAgentControl(resolvedProjectId, taskId);
    }
    return closed;
  });

  // A user's link click for a pane in a Browser window of its own: relayed to
  // that window's renderer, which keeps its own store (pop-out-link-relay.ts).
  ipcMain.handle(IPC.BROWSER_POP_OUT_NAVIGATE, (_event, projectId: unknown, ownerKey: unknown, url: unknown) =>
    relayLinkToPopOut(popOutWindowManager, projectId, ownerKey, url));
}

/**
 * Which browser owners' pages have stopped, by owner key, with why (task #1226).
 * Read off the surfaces the registry holds, so a page is reported under the task
 * or Command Terminal it belongs to, whichever window or lane it runs in. A
 * Design agent's hidden page is left out: no window shows it, so no badge can.
 */
export function crashedSurfaces(): Record<string, BrowserCrashKind> {
  const surfaces: Record<string, BrowserCrashKind> = {};
  for (const entry of browserPaneRegistry.list()) {
    if (isDesignAgentBrowserOwner(entry.taskId)) continue;
    const reason = guestCrashReason(entry.webContentsId);
    if (reason !== null) surfaces[entry.taskId] = browserCrashKind(reason);
  }
  return surfaces;
}

/** A crashed-surfaces map as one comparable string, independent of the registry's order. */
function crashedSurfacesKey(surfaces: Record<string, BrowserCrashKind>): string {
  return Object.entries(surfaces)
    .map(([ownerKey, kind]) => `${ownerKey}=${kind}`)
    .sort()
    .join('\n');
}

function isGuestId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** The main-side record minus the bookkeeping the renderer has no use for
 *  (which session owns it), so the chip cannot accidentally render an id. */
function toRendererOverride(record: ViewportOverrideRecord): BrowserViewportOverride {
  return {
    mechanism: record.mechanism,
    requested: record.requested,
    measured: record.measured,
    deviceScaleFactor: record.deviceScaleFactor,
    appliedAt: record.appliedAt,
  };
}

function isPaneVisibility(value: unknown): value is BrowserPaneVisibility {
  return typeof value === 'string' && (BROWSER_PANE_VISIBILITIES as readonly string[]).includes(value);
}
