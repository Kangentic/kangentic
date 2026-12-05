/**
 * The Workflows page: an app rail page between the title bar and status bar,
 * listing every project's workflows and opening one full width.
 *
 * Shares `z-[42]` with the other rail pages (Usage, Agent Monitor, Knowledge
 * Graph, News, Updates). That is safe only because they are mutually exclusive:
 * AppLayout closes the others when one opens.
 *
 * It carries `data-dismiss-layer="workflows"` because it hosts a window layer
 * of its own, `WorkflowsDetailLayer`, for the task windows opened over an open
 * workflow. Light dismiss needs a scope root per HOST, and the detached page
 * (`PopOutWorkflowsRoot`) does not render this component, so it declares its
 * own. `tests/unit/window-layer-isolation.test.ts` pins both sites.
 */

import { useEffect } from 'react';
import { useConfigStore } from '../../stores/config-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { workflowsWindowManager } from '../../window-manager';
import { BESIDE_RAIL_CLASS } from '../layout/app-chrome';
import { WorkflowsDetailLayer } from './WorkflowsDetailLayer';
import { WorkflowsPageBody } from './WorkflowsPageBody';

export function WorkflowsPage() {
  const statusBarVisible = useConfigStore((state) => state.config.statusBarVisible !== false);
  const bottomClass = statusBarVisible ? 'bottom-9' : 'bottom-0';

  // Structural Escape (the documented dialog-Escape exception to the keybindings
  // registry): on an open workflow it goes back to the list, on the list it
  // closes the page. Bubble phase, so a popover's capture-phase Escape wins
  // first; gated so a Settings drawer above keeps its own, and while a task
  // window is open, which closes itself on the same key.
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (useConfigStore.getState().settingsOpen) return;
      if (Object.keys(workflowsWindowManager.store.getState().windows).length > 0) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, .xterm'))) return;
      const page = useWorkflowsPageStore.getState();
      if (page.view.kind === 'workflow') page.showList();
      else page.close();
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, []);

  return (
    <div
      className={`fixed ${BESIDE_RAIL_CLASS} right-0 top-10 ${bottomClass} z-[42]`}
      data-testid="workflows-page"
      data-dismiss-layer="workflows"
    >
      <div className="h-full bg-surface border-t border-edge flex flex-col">
        <WorkflowsPageBody />
      </div>
      {/* Task windows over the open workflow. The inset matches this page's own. */}
      <WorkflowsDetailLayer insetClass={`${BESIDE_RAIL_CLASS} ${bottomClass}`} />
    </div>
  );
}
