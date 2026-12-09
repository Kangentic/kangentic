import type { ReactNode } from 'react';
import { DetachableSurfaceHeader } from '../../pop-out/DetachableSurfaceHeader';
import { readPopOutDescriptor } from '../../pop-out/read-descriptor';
import { PAGE_HEADER_CLASS } from '../layout/app-chrome';
import type { PopOutWorkflowsParams } from '../../../shared/pop-out/pop-out';

/**
 * The Workflows page's header row, the same 51px on its list and on an open
 * workflow so nothing shifts between them. In the app it is the rail pages'
 * detachable header, with Open in new window at its right; in the detached
 * window it is the same row without that control, since the window is already
 * on its own.
 */
export function WorkflowsPageHeader({ params, children, actions }: {
  /** What a detach opens on: the open workflow, or the list. */
  params: PopOutWorkflowsParams;
  children: ReactNode;
  actions?: ReactNode;
}) {
  if (readPopOutDescriptor() !== null) {
    return (
      <div className={`flex items-center gap-2 border-b border-edge flex-shrink-0 ${PAGE_HEADER_CLASS}`} data-testid="surface-header-workflows">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">{children}</div>
        {actions}
      </div>
    );
  }
  return (
    <DetachableSurfaceHeader kind="workflows" params={params} className={PAGE_HEADER_CLASS} actions={actions} popOutLabeled>
      {children}
    </DetachableSurfaceHeader>
  );
}
