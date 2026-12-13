/**
 * The Artifacts view opening by itself (#1370 [61]): main marks an agent's save
 * that made a task's first artifact (`opens`), and the task's window switches to
 * it, now or the next time it opens. No window opens or comes forward, and
 * hiding the view later is never undone.
 */
import type { LocalArtifactsChangedEvent } from '../../../shared/types';
import { designAgentChoice } from '../../../shared/artifacts/design-agent-choice';
import { useConfigStore } from '../../stores/config-store';
import { useSessionStore } from '../../stores/session-store';
import { getLastFocusedTerminalSessionId } from '../../utils/dictation-target';
import { claimArrivalFocus, focusIsInTypingSurface } from '../../utils/terminal-arrival-focus';
import { msSinceTerminalKeydown } from '../../utils/terminal-typing';
import { selectArtifactAgentSession } from './view/ArtifactAgentDrawer';

/** The view covers what the owner is typing in, so it waits for this long without a key. */
const TYPING_PAUSE_MS = 3000;
const TYPING_CHECK_MS = 250;

/** The field or terminal in this task's window that has the keyboard, or null. */
function focusedFieldIn(taskId: string): Element | null {
  const active = document.activeElement;
  if (!active || !focusIsInTypingSurface()) return null;
  return active.closest('[data-detail-task-id]')?.getAttribute('data-detail-task-id') === taskId ? active : null;
}

function isTerminal(field: Element): boolean {
  return field.matches('.xterm-helper-textarea');
}

function openNow(taskId: string, artifactId: string, projectId: string, field: Element | null): void {
  const store = useSessionStore.getState();
  if (store.artifactsOpenTasks.has(taskId)) return;
  if (field && isTerminal(field)) {
    // The terminal leaves the body. The view's agent bar takes it, open and with the keyboard.
    const designAgent = designAgentChoice(useConfigStore.getState().config.artifacts).agent;
    const barSession = selectArtifactAgentSession(store.sessions, projectId, taskId, designAgent);
    if (barSession && barSession.id === getLastFocusedTerminalSessionId()) claimArrivalFocus(barSession.id);
  }
  store.openArtifacts(taskId, artifactId, projectId);
}

/**
 * Each task's wait for a pause in typing. A newer first save (the first artifact deleted and
 * another made) replaces it, so the newest one opens and one listener runs per task.
 */
const pendingOpens = new Map<string, () => void>();

export function openArtifactsOnFirstSave({ opens, taskId, artifactId, projectId }: LocalArtifactsChangedEvent): void {
  if (!opens || artifactId === null) return;
  pendingOpens.get(taskId)?.();
  // A terminal's keys are stamped already; another field's are counted from the save on.
  let lastFieldKeyAt = performance.now();
  const openOncePaused = (): boolean => {
    const field = focusedFieldIn(taskId);
    if (field) {
      const quietFor = isTerminal(field) ? msSinceTerminalKeydown() : performance.now() - lastFieldKeyAt;
      if (quietFor < TYPING_PAUSE_MS) return false;
    }
    openNow(taskId, artifactId, projectId, field);
    return true;
  };
  if (openOncePaused()) return;

  const noteKey = (): void => { lastFieldKeyAt = performance.now(); };
  window.addEventListener('keydown', noteKey, { capture: true });
  const stop = (): void => {
    window.clearInterval(timer);
    window.removeEventListener('keydown', noteKey, { capture: true });
    if (pendingOpens.get(taskId) === stop) pendingOpens.delete(taskId);
  };
  const timer = window.setInterval(() => {
    if (openOncePaused()) stop();
  }, TYPING_CHECK_MS);
  pendingOpens.set(taskId, stop);
}
