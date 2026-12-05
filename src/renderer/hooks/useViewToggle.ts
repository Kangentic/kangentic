import { useBoardStore } from '../stores/board-store';
import { useProjectStore } from '../stores/project-store';
import { useKeybinding } from './useKeybinding';

/**
 * The view shortcut, read from the central keybinding registry:
 * Ctrl/Cmd+Shift+B switches Board and Backlog. Fires only when a project is open.
 *
 * Ctrl/Cmd+Shift+L (the Workflows page) is global, and the app rail binds it.
 */
export function useViewToggle() {
  const activeView = useBoardStore((state) => state.activeView);
  const setActiveView = useBoardStore((state) => state.setActiveView);
  const currentProject = useProjectStore((state) => state.currentProject);

  // Preserve the original behavior of preventDefault without stopPropagation.
  useKeybinding(
    'view.toggleBoardBacklog',
    () => setActiveView(activeView === 'board' ? 'backlog' : 'board'),
    { enabled: !!currentProject, stopPropagation: false },
  );
}
