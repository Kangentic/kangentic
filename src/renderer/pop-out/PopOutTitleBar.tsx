import type { LucideIcon } from 'lucide-react';
import { Tooltip } from '../components/Tooltip';
import { OS_TITLE_BAR_CLASS, PopOutWindowControls } from './PopOutWindowControls';

/** A pop-out window's title bar: the surface's icon and title, then the window's own controls. */
export function PopOutTitleBar({ icon: Icon, title }: { icon: LucideIcon; title: string }) {
  return (
    <div className={`relative h-10 border-b border-edge flex items-center gap-3 select-none flex-shrink-0 px-3 ${OS_TITLE_BAR_CLASS}`}>
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        <Icon size={16} className="text-fg-muted flex-shrink-0" aria-hidden />
        <Tooltip label={title}>
          <span className="text-sm font-semibold text-fg-secondary truncate">{title}</span>
        </Tooltip>
      </div>
      <PopOutWindowControls />
    </div>
  );
}
