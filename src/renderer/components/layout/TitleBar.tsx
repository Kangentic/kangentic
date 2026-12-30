import React from 'react';
import { ChevronRight, Minus, Square, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { openBoardIdOf } from '../../stores/board-store/open-board-slice';
import { useProjectStore } from '../../stores/project-store';
import { boardNameOf } from '../../../shared/board/project-boards';
import { isWorktreePath } from '../../../shared/git/git-utils';
import { BrandMark } from '../BrandMark';
import { Tooltip } from '../Tooltip';

const isMac = window.electronAPI.platform === 'darwin';

interface TitleBarProps {
  /**
   * Whether the bar shows the open project's name. Off on pages that span
   * projects, including Workflows, Usage, the Graph and the Monitor.
   */
  showProjectContext?: boolean;
}

export function TitleBar({ showProjectContext = true }: TitleBarProps) {
  const { t } = useLingui();
  const currentProject = useProjectStore((s) => s.currentProject);

  const isWorktree = currentProject?.path ? isWorktreePath(currentProject.path) : false;
  // The project the bar speaks for: none on a page that spans projects.
  const contextProject = showProjectContext ? currentProject : null;
  // The open board, named only while the project has several. The backlog is the whole project's.
  const shownBoardId = useBoardStore((store) => (store.activeView === 'board' ? openBoardIdOf(store) : null));
  const projectBoards = useProjectStore((store) => (contextProject ? store.boardsByProject[contextProject.id]?.boards : undefined));
  const shownBoard = projectBoards && projectBoards.length > 1
    ? projectBoards.find((board) => board.id === shownBoardId)
    : undefined;
  const boardName = shownBoard ? boardNameOf(shownBoard) : null;

  return (
    // The title bar carries no `data-dismiss-layer`, and neither does AppLayout's root
    // above it, so a click here resolves to no light-dismiss scope and closes nothing.
    // That is the right outcome for an independent reason: this is the OS window-drag
    // region (`-webkit-app-region: drag`), so the OS swallows clicks here to move the
    // window before the renderer ever sees them. A click cannot dismiss either way. The
    // interactive children opt out of the drag region and are <button>s, which the
    // denylist excludes, so they still act on the first click.
    <div className={`@container/title-bar relative h-10 bg-surface border-b border-edge flex items-center select-none flex-shrink-0 ${isMac ? 'pl-20 pr-3' : 'px-3'}`}
         style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}>
      {/* Branding -- logo + app name */}
      <div className="flex items-center gap-1.5 flex-shrink-0">
        <BrandMark className="w-5 h-5 text-fg-secondary" />
        {/* i18n-ok: the product name alone */}
        <span className="text-sm font-semibold text-fg-secondary">
          Kangentic
          {/*
            Dev-only marker so a `npm start` window is distinguishable from a packaged build
            when both are open. Nested INSIDE the wordmark span rather than beside it, so it
            inherits the wordmark's size/weight/tone and is separated by exactly one space
            instead of the parent flex row's gap. Built out of prod by __KANGENTIC_DEV__, the
            same gate the preview pill below uses, so nothing ships in a packaged build. A
            preview window is a dev window, so it gets this too, on top of its pill.
          */}
          {__KANGENTIC_DEV__ && <span data-testid="titlebar-dev-badge">{' '}<Trans>(dev)</Trans></span>}
        </span>
        {/*
          Dev-only (preview): the original task's `#<id> - <title>` label after the
          wordmark, in a muted pill (raised surface + edge border) so it stands out without
          the low-contrast of a colored fill, so each preview window is identifiable when
          several are open ("Project N" still tells the two clones apart). Main composes
          the label and reuses the identical string as the OS window title, so the pill and
          the taskbar thumbnail cannot drift. Shown in full (no truncation, by request).
          Surface/edge/fg tokens re-color across all themes. Built out of prod by
          __KANGENTIC_DEV__; previewTaskTitle is non-null only in `/preview`, so its
          truthiness gates the render.
        */}
        {__KANGENTIC_DEV__ && window.electronAPI.dev?.previewTaskTitle && (
          <Tooltip label={window.electronAPI.dev.previewTaskTitle}>
            <span
              className="ml-1 px-2.5 py-0.5 rounded-full bg-surface-raised border border-edge text-fg-secondary text-sm font-semibold whitespace-nowrap"
            >
              {window.electronAPI.dev.previewTaskTitle}
            </span>
          </Tooltip>
        )}
      </div>

      {/*
        Centered project name, IN FLOW, and doubling as the spacer that pushes the
        right-aligned controls to the edge.

        It used to be `absolute inset-0 ... max-w-[50%]`, which truncated it against
        half the WINDOW rather than against the space actually left between the two
        clusters. Being absolute it also could not push anything and painted OVER the
        controls, so a long name ran across them at a narrow window. As a flex child
        with `min-w-0` it simply truncates earlier, and overlap becomes structurally
        impossible.

        `flex-1 min-w-0` keeps this the element that gives, so the branding on the
        left and the controls on the right are never pushed. The row itself stays
        the OS drag region (`WebkitAppRegion: 'drag'` on the parent) and this
        element adds no `no-drag`, so the newly in-flow middle of the title bar is
        still draggable; the button cluster keeps its own `no-drag` opt-out.
      */}
      <div className="flex-1 min-w-0 flex items-center justify-center gap-2 px-3">
        {contextProject && (
          <div className="min-w-0 flex items-center gap-2" data-testid="titlebar-project-name">
            <Tooltip label={contextProject.name}>
              <span className={`text-base font-semibold truncate ${boardName === null ? 'text-fg' : 'text-fg-muted'}`}>
                {contextProject.name}
              </span>
            </Tooltip>
            {boardName !== null && (
              <>
                <span className="text-fg-faint flex-shrink-0"><ChevronRight size={16} /></span>
                <Tooltip label={boardName}>
                  <span className="text-base font-semibold text-fg truncate" data-testid="titlebar-board-name">{boardName}</span>
                </Tooltip>
              </>
            )}
            {isWorktree && (
              <span className="text-xs text-amber-500/70 flex-shrink-0"><Trans>(worktree)</Trans></span>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1" data-testid="titlebar-actions" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        {!isMac && (
          // `contents` keeps the three buttons direct flex items of the row;
          // the wrapper exists only to give the cluster one selector.
          <div className="contents" data-testid="window-controls">
            <Tooltip label={t`Minimize`}>
              <button
                onClick={() => window.electronAPI.window.minimize()}
                className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
                aria-label={t`Minimize`}
              >
                <Minus size={16} />
              </button>
            </Tooltip>
            <Tooltip label={t`Maximize`}>
              <button
                onClick={() => window.electronAPI.window.maximize()}
                className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
                aria-label={t`Maximize`}
              >
                <Square size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t`Close`}>
              <button
                onClick={() => window.electronAPI.window.close()}
                className="p-1.5 hover:bg-red-600 rounded text-fg-muted hover:text-white transition-colors"
                aria-label={t`Close`}
              >
                <X size={16} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    </div>
  );
}
