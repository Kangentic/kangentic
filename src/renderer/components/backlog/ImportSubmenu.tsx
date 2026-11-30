import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { Trans } from '@lingui/react/macro';

interface ImportSubmenuHeaderProps {
  /** The provider's logo. Absent on the provider list, where none is picked yet. */
  icon?: React.ReactNode;
  /** Where the user is: the provider's name, or "Add Source" on the provider list. */
  heading: string;
  /** Drawn at the row's right end: a picker's spinner while a pick is being added. */
  trailing?: React.ReactNode;
}

/**
 * The first row of every Import sources step below the saved list: the
 * provider's logo and name, leading. The way back is the last row
 * (`ImportSubmenuBack`), so this row holds no control.
 */
export function ImportSubmenuHeader({ icon, heading, trailing }: ImportSubmenuHeaderProps) {
  return (
    <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5" data-testid="import-submenu-header">
      {icon && <span className="w-5 flex justify-center text-fg-muted shrink-0">{icon}</span>}
      <span className="text-xs font-medium text-fg truncate">{heading}</span>
      {trailing && <span className="ml-auto flex shrink-0">{trailing}</span>}
    </div>
  );
}

/**
 * The last row of every Import sources step below the saved list. It is the
 * same full-width row as the saved list's Add Source, so the popover has one
 * look for its bottom action. The caller passes the handler Escape runs at
 * that step, so the two never disagree.
 */
export function ImportSubmenuBack({ onBack }: { onBack: () => void }) {
  return (
    <div className="border-t border-edge">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-1.5 w-full px-3 py-2 text-sm text-fg-muted hover:text-fg hover:bg-surface-hover/40 transition-colors"
        data-testid="import-submenu-back-btn"
      >
        <ArrowLeft size={14} />
        <Trans context="button">Back</Trans>
      </button>
    </div>
  );
}
