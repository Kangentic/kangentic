import { useEffect, type ReactNode } from 'react';
import { Activity, Brain, ChartColumn, FileDiff, GitBranch, Globe, SquareTerminal, StickyNote, Terminal, Workflow } from 'lucide-react';
import { POP_OUT_SURFACES } from '../../shared/pop-out/pop-out';
import { translateText } from '../i18n/translate';
import type { PopOutKind } from '../../shared/pop-out/pop-out';
import { escapeOwnedElsewhere } from '../utils/escape-ownership';
import { closeThisWindow, markWindowClosing } from '../utils/window-closing';
import { PopOutTitleBar } from './PopOutTitleBar';

const SURFACE_ICONS: Record<PopOutKind, typeof ChartColumn> = {
  stats: ChartColumn,
  changes: GitBranch,
  browser: Globe,
  monitor: Activity,
  'changes-file': FileDiff,
  'knowledge-graph': Brain,
  'command-terminal': SquareTerminal,
  workflows: Workflow,
  shell: Terminal,
  'task-detail': StickyNote,
};

/**
 * Shared frameless chrome for every pop-out window, matching the main window's
 * custom title bar (TitleBar.tsx): a draggable header (`-webkit-app-region: drag`)
 * with the surface's icon + title, and on Windows/Linux custom minimize/maximize/
 * close controls (macOS gets native traffic-light insets via
 * `trafficLightPosition`, set when the window is created). The close button routes
 * through `window.electronAPI.window.close()`, which the main process resolves to
 * THIS window (BrowserWindow.fromWebContents(event.sender)), not the main window.
 *
 * `title` overrides the surface's generic name (task-scoped surfaces pass the task
 * title so the detached window is associable to its task); it also drives the OS
 * window / taskbar title via document.title. `documentTitle`, when set, replaces
 * `title` for document.title only, so a surface can show one string in the header
 * (a file's full repo-relative path) and a shorter one in the taskbar (its
 * basename, via resolveSurfaceTitle - the same value main gave the BrowserWindow).
 *
 * A surface that draws its own title bar (`ownsTitleBar`, the popped-out task) gets no
 * header here, and `requestClose` is how Escape closes a window that may ask first.
 */
export function PopOutWindowFrame({ kind, title, documentTitle, ownsTitleBar = false, requestClose = closeThisWindow, children }: {
  kind: PopOutKind;
  title?: string;
  documentTitle?: string;
  ownsTitleBar?: boolean;
  requestClose?: () => void;
  children: ReactNode;
}) {
  const meta = POP_OUT_SURFACES[kind];
  // The surface's own name comes from the shared list (src/shared/pop-out/pop-out.ts),
  // resolved here, where it draws.
  const displayTitle = title ?? translateText(meta.title);
  const osTitle = documentTitle ?? displayTitle;

  useEffect(() => {
    document.title = osTitle;
  }, [osTitle]);

  // Escape closes this OS window - structural dismissal, like BaseDialog's own
  // Escape (the keybindings-registry rule's structural-Escape exception: Escape
  // is registered display-only as `dialog.dismiss` and adds no entry here).
  // Registered on `window` in the BUBBLE phase so every document-level closer
  // (dialogs, context menus, popovers, the monitor pop-out's DOM windows) sees
  // the keystroke first; none of them cancel the event, so the guards below -
  // checked while the just-dismissed overlay is still in the DOM during this
  // same dispatch - are what keep one Escape from closing both the overlay and
  // the whole window. `defaultPrevented` covers Monaco's keybinding service
  // (which preventDefaults keys it handled, e.g. closing the find widget).
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // A held Escape is one press. It undoes what its first keydown did, and never goes on to close the window.
      if (event.key !== 'Escape' || event.repeat) return;
      // Something else owns this Escape: a handled key (Monaco), a focused text
      // field (closing the whole OS window mid-typing would discard both the
      // edit and the window), an open dialog / menu / popover, a terminal, or
      // Monaco's find widget. See escapeOwnedElsewhere.
      if (escapeOwnedElsewhere(event)) return;
      // A DOM window (task detail in the detached Agent Monitor) owns this Escape.
      for (const host of document.querySelectorAll('[data-window-layer-root]')) {
        if (host.childElementCount > 0) return;
      }
      requestClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [requestClose]);

  // A close from outside (the OS, or main closing the window) reaches this
  // renderer only as an unload. It runs before the window's guests are
  // destroyed, so a Browser pane in it stays put (`window-closing.ts`).
  useEffect(() => {
    window.addEventListener('beforeunload', markWindowClosing);
    return () => window.removeEventListener('beforeunload', markWindowClosing);
  }, []);

  return (
    <div className="h-screen flex flex-col bg-surface">
      {!ownsTitleBar && <PopOutTitleBar icon={SURFACE_ICONS[kind]} title={displayTitle} />}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {children}
      </div>
    </div>
  );
}
