import { useEffect, useRef, useState } from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useBoardStore } from '../stores/board-store';
import { getSurface } from './surface-registry';
import { reloadConfig, usePopOutBootstrap } from './usePopOutBootstrap';
import { PopOutWindowFrame } from './PopOutWindowFrame';
import { readPopOutDescriptor } from './read-descriptor';
import { reportRendererFailure } from '../utils/renderer-failure';
import { POP_OUT_SURFACES, formatTaskAnchor, isGlobalPopOutKind, isProjectPopOutKind, resolveSurfaceTitle } from '../../shared/pop-out/pop-out';
import type { PopOutAdoption, PopOutChangesFileParams, PopOutDescriptor, PopOutKind, PopOutTaskParams } from '../../shared/pop-out/pop-out';
import { translateText } from '../i18n/translate';
import { useSessionStore } from '../stores/session-store';
import { parseCommandTerminalBrowserOwner } from '../../shared/browser/browser-owner';
import { commandTerminalDisplayName } from '../../shared/command-terminal/command-terminal-name';
import { findLiveCommandTerminalSession } from '../../shared/sessions/session-owner';
import './surfaces';
import { ToastContainer } from '../components/layout/ToastContainer';
import { WindowDictation } from '../components/dictation/WindowDictation';

/** A pop-out has no status bar, so its toasts sit this far above the bottom edge. */
const POP_OUT_TOAST_BOTTOM_OFFSET_PX = 12;

/**
 * Mounted by index.tsx in a WARM pop-out window: one main built hidden for a
 * kind, before any open, so the open that adopts it finds the renderer booted.
 * It draws the kind's empty frame, does the kind's `prewarm` work, and asks
 * main for a descriptor (`popOut:adopt`), which main answers when an open
 * adopts the window. Then it is an ordinary pop-out root.
 *
 * Nobody sees this window, and a hidden window that was never shown still
 * paints, so nothing here animates: no spinner, no toast stack, no dictation.
 * It follows config changes only so its theme is current when it is shown, and
 * only until it is adopted, when the surface root's own bootstrap takes over.
 *
 * Lives in this module so `surface-registry.ts` keeps one Fast Refresh boundary
 * above it, and the entry gains no import.
 */
export function PopOutWarmShell({ kind }: { kind: PopOutKind }) {
  // Seeded from the preload, which keeps the descriptor across a Fast Refresh
  // that remounts this component after the adoption. The seed is not kept
  // there: a remount starts from the surface's own read.
  const [adoption, setAdoption] = useState<PopOutAdoption | null>(() => {
    const descriptor = readPopOutDescriptor();
    return descriptor ? { descriptor } : null;
  });
  const adopted = adoption !== null;
  // StrictMode runs the effect below twice, and the work is worth doing once.
  const prewarmedRef = useRef(false);

  useEffect(() => {
    if (adopted) return undefined;
    reloadConfig();
    const offConfigChanged = window.electronAPI.config.onChanged(reloadConfig);
    if (!prewarmedRef.current) {
      prewarmedRef.current = true;
      getSurface(kind).prewarm?.();
    }
    let current = true;
    window.electronAPI.popOut.awaitAdoption()
      .then((answer) => {
        // Null means main let this window go; it is about to be destroyed.
        if (current && answer) setAdoption(answer);
      })
      .catch((error: unknown) => {
        console.error('[PopOutWarmShell] could not ask for a descriptor', error);
        reportRendererFailure('pop_out', 'adopt', error);
      });
    return () => {
      current = false;
      offConfigChanged();
    };
  }, [adopted, kind]);

  if (adoption) return <PopOutSurfaceRoot descriptor={adoption.descriptor} seed={adoption.seed} />;
  return (
    <PopOutWindowFrame kind={kind}>
      <div className="flex-1 min-h-0" data-testid="popout-warm-shell" />
    </PopOutWindowFrame>
  );
}

/** Mounted by index.tsx in place of <App/> when this renderer is a pop-out window
 *  (a URL hash / additionalArguments descriptor is present). Runs the surface's
 *  minimal bootstrap and renders its root inside the shared frameless chrome.
 *  `seed` is what a warm window's adoption carried, passed to the root as is. */
export function PopOutSurfaceRoot({ descriptor, seed }: { descriptor: PopOutDescriptor; seed?: unknown }) {
  const surface = getSurface(descriptor.kind);
  usePopOutBootstrap(descriptor);
  // Task-scoped surfaces (changes / browser) title their window with the task's
  // title so the detached window is associable to its task; a global surface
  // (stats, Agent Monitor) has no task, so the frame falls back to its own name.
  // board-store is hydrated by those surfaces' bootstrap (`loadAmbientBoard`), so
  // the title lands once it loads. It holds the main window's open project only,
  // so a backgrounded task's window keeps the surface name.
  //
  // Keyed off the shared GLOBAL_KINDS set rather than an inline `=== 'stats'`,
  // for the reason that set exists: a new global kind would otherwise fall
  // through to the task-params branch and read `.taskId` off an empty object.
  const taskId = isGlobalPopOutKind(descriptor.kind) || isProjectPopOutKind(descriptor.kind)
    ? null
    : (descriptor.params as PopOutTaskParams).taskId;
  const boardTaskTitle = useBoardStore((state) =>
    taskId ? state.tasks.find((task) => task.id === taskId)?.title ?? null : null,
  );
  // A Command Terminal's Browser pop-out is keyed by the terminal's owner key,
  // which names no task row, so it titles by the terminal's own name, as its
  // header does. The surface's root syncs the session list this reads.
  const commandTerminal = taskId ? parseCommandTerminalBrowserOwner(taskId) : null;
  const commandTerminalTitle = useSessionStore((state) => {
    if (!commandTerminal) return null;
    const session = findLiveCommandTerminalSession(state.sessions, commandTerminal.projectId, commandTerminal.slot);
    return session ? commandTerminalDisplayName(session.commandTerminalLabel, commandTerminal.slot, translateText) : null;
  });
  const taskTitle = commandTerminalTitle ?? boardTaskTitle;
  // The per-file surface titles by its FILE plus the task anchor: the frame
  // header shows "full/path - #N task title" (params carry the task label as a
  // boot seed), the taskbar the basename form of the same (resolveSurfaceTitle,
  // the same value main gave the BrowserWindow). Needs no board hydration, so
  // it is correct from first paint.
  const fileParams = descriptor.kind === 'changes-file' ? (descriptor.params as PopOutChangesFileParams) : null;
  // A project's surface titles by the project name its params carry, in the
  // header and the taskbar alike: the same value main gave the BrowserWindow.
  // Resolved through `translateText`, which takes today's string and the shared
  // list's future descriptor alike.
  // The popped-out task's params carry its number and title, so its window is named from first paint.
  const paramsTitle = isProjectPopOutKind(descriptor.kind) || descriptor.kind === 'task-detail'
    ? translateText(resolveSurfaceTitle(POP_OUT_SURFACES[descriptor.kind], descriptor.params))
    : null;
  return (
    <ErrorBoundary>
      <PopOutWindowFrame
        kind={descriptor.kind}
        title={fileParams ? `${fileParams.filePath} - ${formatTaskAnchor(fileParams.taskDisplayId, fileParams.taskTitle)}` : paramsTitle ?? taskTitle ?? undefined}
        ownsTitleBar={surface.ownsTitleBar}
        requestClose={surface.requestClose}
        documentTitle={fileParams ? translateText(resolveSurfaceTitle(POP_OUT_SURFACES[descriptor.kind], descriptor.params)) : undefined}
      >
        <surface.Root params={descriptor.params} seed={seed} />
      </PopOutWindowFrame>
      {/* A pop-out raises toasts too (a task window opened from the detached
          monitor, the detached Knowledge Graph), and before this nothing here
          rendered them. No status bar, so the stack sits nearer the edge. */}
      <ToastContainer bottomOffsetPx={POP_OUT_TOAST_BOTTOM_OFFSET_PX} />
      {/* Push-to-talk, its chip and mouse back and forward navigation, for this
          window's own terminals, fields and Browser pane. */}
      <WindowDictation />
    </ErrorBoundary>
  );
}
