import { Minus, Square, X } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../components/Tooltip';
import { closeThisWindow } from '../utils/window-closing';
import { IS_MAC } from '../utils/keybindings';

/**
 * A title bar drawn by the window's own content: it drags the OS window (`.os-title-bar`), and on
 * macOS it clears the native traffic lights.
 */
export const OS_TITLE_BAR_CLASS = IS_MAC ? 'os-title-bar pl-20' : 'os-title-bar';

/** Whether the OS draws the window controls, which leaves a header nothing to set a divider before. */
export const OS_DRAWS_WINDOW_CONTROLS = IS_MAC;

/** Minimize, maximize and close for THIS OS window. macOS has its own, so it draws none. */
export function PopOutWindowControls({ onClose = closeThisWindow }: { onClose?: () => void }) {
  const { t } = useLingui();
  if (OS_DRAWS_WINDOW_CONTROLS) return null;
  return (
    <div className="flex items-center gap-1 flex-shrink-0">
      <Tooltip label={t`Minimize`}>
        <button
          type="button"
          onClick={() => window.electronAPI.window.minimize()}
          className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
          aria-label={t`Minimize`}
        >
          <Minus size={16} />
        </button>
      </Tooltip>
      <Tooltip label={t`Maximize`}>
        <button
          type="button"
          onClick={() => window.electronAPI.window.maximize()}
          className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
          aria-label={t`Maximize`}
        >
          <Square size={14} />
        </button>
      </Tooltip>
      <Tooltip label={t`Close`}>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 hover:bg-red-600 rounded text-fg-muted hover:text-white transition-colors"
          aria-label={t`Close`}
          data-testid="popout-close"
        >
          <X size={16} />
        </button>
      </Tooltip>
    </div>
  );
}
