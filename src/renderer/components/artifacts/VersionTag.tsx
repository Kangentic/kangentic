import type { ReactNode } from 'react';

/**
 * A version that sits beside an artifact's name (#1370, 90B): muted text on a soft tint, so
 * "v3" reads as a version and not as part of the name. The version chip and the version
 * menu's own list stay plain: there the version is the whole label, with no name to tell it
 * from.
 */
export function VersionTag({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <span className="flex-shrink-0 rounded bg-fg/[0.07] px-1 text-[11px] text-fg-muted" data-testid={testId}>
      {children}
    </span>
  );
}
