import type { ReactNode } from 'react';
import { PopOutButton } from './PopOutButton';
import type { PopOutKind, PopOutParamsByKind } from '../../shared/pop-out/pop-out';

/**
 * The single, shared header row for every detachable surface (the pages the app
 * rail opens, Changes). It gives the pop-out control ONE predictable home so the
 * user learns it once: the top-right of the surface, same position everywhere.
 * Surface-specific tools (git/diff tools, stats filters) live BELOW
 * this header, never mixed into it.
 *
 * - `children` is the surface identity (icon + context) on the left.
 * - `actions` are other panel-level controls (e.g. Changes' expand/collapse),
 *   rendered immediately left of the pop-out button.
 * - `popOutLabeled` shows the pop-out as a labeled pill, for a header with room
 *   for it (the rail's pages); a narrow panel keeps the icon.
 *
 * Because every surface renders the pop-out through this one component, its
 * placement cannot drift between surfaces, and its form is one of two: the pill
 * or the icon.
 */
export function DetachableSurfaceHeader<K extends PopOutKind>({
  kind,
  params,
  children,
  actions,
  popOutLabeled = false,
  className,
}: {
  kind: K;
  params: PopOutParamsByKind[K];
  children: ReactNode;
  actions?: ReactNode;
  popOutLabeled?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`flex items-center gap-2 border-b border-edge flex-shrink-0 ${className ?? 'px-3 py-1.5'}`}
      data-testid={`surface-header-${kind}`}
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-1">{children}</div>
      {actions}
      <PopOutButton kind={kind} params={params} labeled={popOutLabeled} />
    </div>
  );
}
