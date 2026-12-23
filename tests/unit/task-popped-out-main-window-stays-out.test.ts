/**
 * The main window stays out of a task that is popped out to a window of its own (#1457). That window
 * hears the same pushes, so a second reaction here would open the Artifacts view or the Browser pane
 * in two places, and close a pane the task's own window still shows. What an owner loses without
 * it: the view or the pane opening in the main window behind the task's window, and a pane closed
 * under a window that is using it.
 *
 * The Browser pane bridge is a hook, so its effects run here through a React whose `useEffect`
 * runs at once: the handlers it registers with main are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const original = await importOriginal<typeof import('react')>();
  return { ...original, useEffect: (effect: () => void | (() => void)) => { effect(); } };
});

import { handleArtifactsChanged, openArtifactsForAgent } from '../../src/renderer/components/artifacts/artifacts-first-save';
import { useBrowserPaneRequestBridge } from '../../src/renderer/window-manager/bridge/useBrowserPaneRequestBridge';
import { useWindowStore, monitorWindowManager } from '../../src/renderer/window-manager/store/window-store';
import { useBoardStore } from '../../src/renderer/stores/board-store';
import { usePopOutStore } from '../../src/renderer/stores/pop-out-store';
import { useProjectStore } from '../../src/renderer/stores/project-store';
import { useSessionStore } from '../../src/renderer/stores/session-store';
import { flushDetailViewSave } from '../../src/renderer/stores/session-store/task-changes-panel-slice';
import { taskDetailPopOutKey } from '../../src/shared/pop-out/pop-out';
import type { LocalArtifactsChangedEvent, Project, Task } from '../../src/shared/types';

const PROJECT = 'project-a';
const TASK = 'task-a';
const boardTask = { id: TASK, title: 'Task A', swimlane_id: 'lane-a', archived_at: null } as Task;

type PaneOpenHandler = (projectId: string, taskId: string, purpose: 'own-work' | 'for-user') => void;
type PaneCloseHandler = (projectId: string, taskIds: string[]) => void;

let openHandler: PaneOpenHandler | null = null;
let closeHandler: PaneCloseHandler | null = null;

function setPoppedOut(poppedOut: boolean): void {
  usePopOutStore.setState({ openInstanceKeys: poppedOut ? { [taskDetailPopOutKey(PROJECT, TASK)]: true } : {} });
}

function detailWindowsOfTask(): number {
  return Object.values(useWindowStore.getState().windows).filter((candidate) => candidate.kind === 'task-detail' && candidate.anchor === TASK).length;
}

beforeEach(() => {
  vi.useFakeTimers();
  openHandler = null;
  closeHandler = null;
  vi.stubGlobal('window', {
    electronAPI: {
      browser: {
        onPaneOpenRequest: (handler: PaneOpenHandler) => { openHandler = handler; return () => undefined; },
        onPaneCloseRequest: (handler: PaneCloseHandler) => { closeHandler = handler; return () => undefined; },
      },
    },
  });
  // Nobody is typing anywhere, so an Artifacts ask is not made to wait.
  vi.stubGlobal('document', { activeElement: null });
  useWindowStore.setState({ windows: {}, order: [], focusedWindowId: null });
  monitorWindowManager.store.setState({ windows: {}, order: [], focusedWindowId: null });
  useProjectStore.setState({ currentProject: { id: PROJECT } as Project });
  useBoardStore.setState({ tasks: [boardTask], archivedTasks: [], swimlanes: [] });
  useSessionStore.setState({
    detailTaskId: null,
    browserOpenTasks: new Set<string>(),
    browserHeldTasks: new Set<string>(),
    artifactsOpenTasks: new Set<string>(),
  });
  setPoppedOut(false);
  useBrowserPaneRequestBridge();
});

afterEach(() => {
  setPoppedOut(false);
  vi.advanceTimersByTime(60_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an agent\'s first artifact', () => {
  const event = { projectId: PROJECT, taskId: TASK, artifactId: 'artifact-1', version: 1, opens: true } as LocalArtifactsChangedEvent;

  it('opens the Artifacts view in the main window when the task is not popped out', () => {
    openArtifactsForAgent(event);
    expect(useSessionStore.getState().artifactsOpenTasks.has(TASK)).toBe(true);
  });

  it('leaves the main window alone when the task is popped out, since its own window opens it', () => {
    setPoppedOut(true);
    openArtifactsForAgent(event);
    vi.advanceTimersByTime(10_000);
    expect(useSessionStore.getState().artifactsOpenTasks.has(TASK)).toBe(false);
  });

  it('leaves the main window alone for a show of an artifact too', () => {
    setPoppedOut(true);
    openArtifactsForAgent({ ...event, opens: undefined, shows: { version: 2 } } as LocalArtifactsChangedEvent);
    expect(useSessionStore.getState().artifactsOpenTasks.has(TASK)).toBe(false);
    expect(useSessionStore.getState().artifactsShowVersion[TASK]).toBeUndefined();
  });
});

describe('a move between two agent columns', () => {
  it('closes the main window\'s own copy of the view too while the task is popped out, so it comes back on the terminal', () => {
    useSessionStore.setState({ artifactsOpenTasks: new Set([TASK]) });
    setPoppedOut(true);
    handleArtifactsChanged({ projectId: PROJECT, taskId: TASK, artifactId: null, version: null, closes: true });
    expect(useSessionStore.getState().artifactsOpenTasks.has(TASK)).toBe(false);
  });
});

describe('an agent\'s open_pane request', () => {
  it('flags the pane open and gives it a parked window here when the task is not popped out', () => {
    expect(openHandler).not.toBeNull();
    openHandler?.(PROJECT, TASK, 'for-user');
    expect(useSessionStore.getState().browserOpenTasks.has(TASK)).toBe(true);
    expect(detailWindowsOfTask()).toBe(1);
  });

  it('opens nothing in the main window when the task is popped out', () => {
    setPoppedOut(true);
    openHandler?.(PROJECT, TASK, 'for-user');
    expect(useSessionStore.getState().browserOpenTasks.has(TASK)).toBe(false);
    expect(detailWindowsOfTask()).toBe(0);
  });
});

describe('a close request for the panes of a project', () => {
  it('closes the pane flag of each task here when the task is not popped out', () => {
    useSessionStore.setState({ browserOpenTasks: new Set([TASK]) });
    expect(closeHandler).not.toBeNull();
    closeHandler?.(PROJECT, [TASK]);
    expect(useSessionStore.getState().browserOpenTasks.has(TASK)).toBe(false);
  });

  it('leaves the flag of a popped-out task, whose own window shows the pane, and closes the others', () => {
    setPoppedOut(true);
    useSessionStore.setState({ browserOpenTasks: new Set([TASK, 'task-b']) });
    closeHandler?.(PROJECT, [TASK, 'task-b']);
    expect(useSessionStore.getState().browserOpenTasks.has(TASK)).toBe(true);
    expect(useSessionStore.getState().browserOpenTasks.has('task-b')).toBe(false);
  });

  // The idle sweep closes pages of projects the user has switched away from (#1518). Saved into
  // the open project instead, the pane's own project still reads it open and loads it again.
  it('saves the closed pane under the project the request names, not the open one', async () => {
    const setDetailViewState = vi.fn(async () => undefined);
    vi.stubGlobal('window', { electronAPI: { tasks: { setDetailViewState } } });
    useSessionStore.setState({ browserOpenTasks: new Set([TASK]) });

    closeHandler?.('project-b', [TASK]);
    await flushDetailViewSave(TASK);

    expect(setDetailViewState.mock.calls).toEqual([[TASK, expect.anything(), 'project-b']]);
  });
});
