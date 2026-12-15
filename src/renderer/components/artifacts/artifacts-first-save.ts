/**
 * The Artifacts view switching by itself (#1370 [61]), on two asks main sends. An agent's save
 * that made a task's first artifact (`opens`) opens the view on it. An agent's
 * `kangentic_artifact_open` (`shows`) opens it, or switches a view already open, to that
 * artifact and version. The task's window does it now or the next time it opens. No window
 * opens or comes forward, and either ask waits for a pause in the owner's typing. Main sends
 * neither for a task whose window opens on its edit form: no `opens` in To Do, and no `shows`
 * in To Do or Done, where the tool refuses.
 *
 * The third ask closes the view (`closes`, #1458): the task moved between two columns that run an
 * agent, so its windows show that agent's terminal. It follows the move with no wait.
 */
import type { LocalArtifactsChangedEvent } from '../../../shared/types';
import { designAgentChoice } from '../../../shared/artifacts/design-agent-choice';
import { useConfigStore } from '../../stores/config-store';
import { sharedModuleState } from '../../stores/hmr-store-pin';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { useSessionStore } from '../../stores/session-store';
import { isTaskPoppedOut } from '../../pop-out/task-popped-out';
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

type Shows = LocalArtifactsChangedEvent['shows'];

function openNow(taskId: string, artifactId: string, projectId: string, field: Element | null, shows: Shows): void {
  const store = useSessionStore.getState();
  // A version is asked for before the view mounts, so the artifact's view finds it on arrival.
  if (shows) store.setArtifactsShowVersion(taskId, { artifactId, version: shows.version });
  if (store.artifactsOpenTasks.has(taskId)) {
    // A first save never moves a view the owner has open. An agent asked to show one does.
    if (shows) store.setArtifactsSelected(taskId, artifactId);
    return;
  }
  if (field && isTerminal(field)) {
    // The terminal leaves the body. The view's agent bar takes it, open and with the keyboard.
    const designAgent = designAgentChoice(useConfigStore.getState().config.artifacts).agent;
    const barSession = selectArtifactAgentSession(store.sessions, projectId, taskId, designAgent);
    if (barSession && barSession.id === getLastFocusedTerminalSessionId()) claimArrivalFocus(barSession.id);
  }
  store.openArtifacts(taskId, artifactId, projectId);
}

/**
 * Each task's wait for a pause in typing. A newer ask replaces it, so the newest one opens and
 * one listener runs per task. Shared by every evaluation of this module: a wait outlives a hot
 * update, and a move that could no longer find it would see the view open again over the terminal.
 */
const pendingOpens = sharedModuleState<Map<string, () => void>>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'artifactsPendingOpens',
  () => new Map(),
);

export function openArtifactsForAgent({ opens, shows, taskId, artifactId, projectId }: LocalArtifactsChangedEvent): void {
  if ((!opens && !shows) || artifactId === null) return;
  // The task has a window of its own, which hears the same push and shows it there.
  if (isTaskPoppedOut(projectId, taskId)) return;
  pendingOpens.get(taskId)?.();
  // A terminal's keys are stamped already; another field's are counted from the ask on.
  let lastFieldKeyAt = performance.now();
  const openOncePaused = (): boolean => {
    const field = focusedFieldIn(taskId);
    if (field) {
      const quietFor = isTerminal(field) ? msSinceTerminalKeydown() : performance.now() - lastFieldKeyAt;
      if (quietFor < TYPING_PAUSE_MS) return false;
    }
    openNow(taskId, artifactId, projectId, field, shows);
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

/** Close the view for a move. An open still waiting for a pause in typing goes too, or it would undo this. */
function closeArtifactsForMove(taskId: string, projectId: string): void {
  pendingOpens.get(taskId)?.();
  useSessionStore.getState().closeArtifacts(taskId, projectId);
}

/**
 * One `artifacts:changed` push, for every window that hears it. A `closes` names no artifact and
 * changed none, so nothing is listed again for it.
 */
export function handleArtifactsChanged(changed: LocalArtifactsChangedEvent): void {
  if (changed.closes) {
    closeArtifactsForMove(changed.taskId, changed.projectId);
    return;
  }
  useLocalArtifactsStore.getState().applyChanged(changed);
  openArtifactsForAgent(changed);
}
