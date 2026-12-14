import React, { useRef } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRight, Folder, SquareActivity } from 'lucide-react';
import { ActivityMark } from '../ActivityMark';
import { Tooltip } from '../Tooltip';
import { breadcrumbStepAttributes, type FirstCrumb } from './workflow-breadcrumb';
import { CRUMB_NAME_ATTRIBUTE, CRUMB_ORIGIN_WORD_ATTRIBUTE, useBreadcrumbCollapse } from './useBreadcrumbCollapse';

/**
 * The open workflow's header trail, on the header's one row:
 *
 *   [Folder] kangentic  >  [mark] Workflows  >  [name v]
 *
 * The first crumb is where the user came from (a board, or the Agent Monitor)
 * and goes back there; Workflows goes to the list; the last is the name chip,
 * which stays the workflow's menu and is never a link to itself. Each icon is
 * its app rail item's own, and the Workflows mark is untoned: the rail item
 * carries the workflows' state, and the trail only names the page.
 *
 * The first crumb sits where the list title's icon and word sit (`-ml-1` and the
 * icon's 18px slot), so the trail starts where the list's title does. As the row
 * narrows the words go, the first crumb's before Workflows, and each word shows
 * in its crumb's tip only while it is cut or gone (`useBreadcrumbCollapse`).
 */

const CRUMB_BUTTON = 'flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[15px] font-medium text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg';

function Separator() {
  return <ChevronRight size={14} className="shrink-0 text-fg-faint" aria-hidden />;
}

interface WorkflowBreadcrumbProps {
  firstCrumb: FirstCrumb | null;
  onFirstCrumb: () => void;
  onWorkflows: () => void;
  /** The name chip, once the workflow's summary is in. */
  children?: React.ReactNode;
}

export function WorkflowBreadcrumb({ firstCrumb, onFirstCrumb, onWorkflows, children }: WorkflowBreadcrumbProps) {
  const { t } = useLingui();
  const navRef = useRef<HTMLElement>(null);
  const { step, originCut } = useBreadcrumbCollapse(navRef);
  const originHidden = step >= 1;
  const workflowsHidden = step >= 2;
  const workflowsWord = t`Workflows`;

  let firstItem: React.ReactNode = null;
  if (firstCrumb) {
    const word = firstCrumb.kind === 'monitor' ? t`Agent Monitor` : firstCrumb.name;
    const icon = firstCrumb.kind === 'monitor'
      ? <SquareActivity size={16} className="mx-px shrink-0" aria-hidden />
      : <Folder size={16} className="mx-px shrink-0" aria-hidden />;
    firstItem = (
      <li className="flex shrink-0 items-center gap-1">
        <Tooltip label={originHidden || originCut ? word : ''}>
          <button
            type="button"
            onClick={onFirstCrumb}
            aria-label={word}
            className={`-ml-1 ${CRUMB_BUTTON}`}
            data-testid="workflow-crumb-origin"
            data-crumb-kind={firstCrumb.kind}
          >
            {icon}
            <span
              className="min-w-0 max-w-[220px] truncate group-data-[collapse-origin]/crumbs:hidden"
              {...{ [CRUMB_ORIGIN_WORD_ATTRIBUTE]: '' }}
            >
              {word}
            </span>
          </button>
        </Tooltip>
        <Separator />
      </li>
    );
  }

  return (
    <nav
      ref={navRef}
      aria-label={t`Breadcrumb`}
      className="group/crumbs min-w-0"
      data-testid="workflow-breadcrumb"
      {...breadcrumbStepAttributes(step)}
    >
      <ol className="flex min-w-0 items-center gap-1">
        {firstItem}
        <li className="flex shrink-0 items-center gap-1">
          <Tooltip label={workflowsHidden ? workflowsWord : ''}>
            <button
              type="button"
              onClick={onWorkflows}
              aria-label={workflowsWord}
              className={`${firstCrumb ? '' : '-ml-1 '}${CRUMB_BUTTON}`}
              data-testid="workflows-back"
            >
              <ActivityMark mark="workflow-idle" size={16} className="mx-px shrink-0" />
              <span className="group-data-[collapse-workflows]/crumbs:hidden"><Trans>Workflows</Trans></span>
            </button>
          </Tooltip>
          {children && <Separator />}
        </li>
        {children && (
          <li className="flex min-w-0 items-center" {...{ [CRUMB_NAME_ATTRIBUTE]: '' }}>
            {children}
          </li>
        )}
      </ol>
    </nav>
  );
}
