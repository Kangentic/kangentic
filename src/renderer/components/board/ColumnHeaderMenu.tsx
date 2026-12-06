import React from 'react';
import { ChevronsLeft, Ellipsis, Settings2 } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { KebabMenu, KebabMenuItem } from '../KebabMenu';

/** The default kebab trigger's tones, at the header's 2px padding so the row keeps its height. */
const TRIGGER_CLASS = 'flex-shrink-0 p-0.5 rounded text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover transition-colors';

/**
 * A column header's menu (#1368): Edit column opens the Column Manager on this
 * column, Collapse column folds it to a strip for this user, in this project
 * (`setColumnCollapsed`). It replaced a 12px Collapse button and a Pencil that
 * sat side by side in the header, each hard to find and hard to tell apart.
 *
 * The wrapper stops every click inside it. React bubbles a portaled menu's
 * clicks through the React tree, so without it the trigger and each item would
 * also reach the header's own click, which opens the Column Manager.
 */
export function ColumnHeaderMenu({ swimlaneId }: { swimlaneId: string }) {
  const { t } = useLingui();
  const openBoardManager = useBoardStore((state) => state.openBoardManager);
  const setColumnCollapsed = useConfigStore((state) => state.setColumnCollapsed);
  const projectId = useProjectStore((state) => state.currentProject?.id ?? null);
  return (
    <div className="flex-shrink-0 flex" onClick={(event: React.MouseEvent) => event.stopPropagation()}>
      <KebabMenu
        label={t`Column actions`}
        icon={<Ellipsis size={14} />}
        triggerClassName={TRIGGER_CLASS}
        triggerTestId="column-menu-btn"
        menuTestId="column-menu"
      >
        {(close) => (
          <>
            <KebabMenuItem
              icon={<Settings2 size={14} />}
              label={t`Edit column`}
              data-testid="column-menu-edit"
              onClick={() => {
                close();
                openBoardManager(swimlaneId);
              }}
            />
            {projectId && (
              <KebabMenuItem
                icon={<ChevronsLeft size={14} />}
                label={t`Collapse column`}
                data-testid="column-menu-collapse"
                onClick={() => {
                  close();
                  setColumnCollapsed(projectId, swimlaneId, true);
                }}
              />
            )}
          </>
        )}
      </KebabMenu>
    </div>
  );
}
