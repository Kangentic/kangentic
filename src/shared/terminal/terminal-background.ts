import type { TerminalColorOverrides } from '../types';

export const DEFAULT_TERMINAL_BACKGROUND = '#0c0c0c';

/** Keep the xterm theme, launch environment and terminal surfaces on the same background. */
export function resolveTerminalBackground(colors: TerminalColorOverrides | undefined): string {
  return colors?.background || DEFAULT_TERMINAL_BACKGROUND;
}
