/**
 * The workflow wiring of a task's own window
 * (src/renderer/pop-out/surfaces/task-detail-surface.tsx). It runs no App.tsx, so
 * it follows the workflow push itself, and only while a workflow pane watches one:
 * a list read covers every project's workflows on main's thread.
 *
 * The workflow store is real. The other stores and the surface's React tree are
 * mocked, since nothing here reads them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WorkflowChangedEvent } from '../../src/shared/types';

const mocks = vi.hoisted(() => {
  const listAll = vi.fn(async () => []);
  const get = vi.fn(async () => ({ workflow: { id: 'workflow-1' }, tasks: [] }));
  const onChanged = vi.fn((_callback: (event: WorkflowChangedEvent) => void): (() => void) => () => {});
  // Every other subscription the surface makes, none of which is under test.
  const subscriptions = (...names: string[]) => Object.fromEntries(names.map((name) => [name, () => () => {}]));
  (globalThis as Record<string, unknown>).window = {
    electronAPI: {
      workflows: { listAll, get, onChanged },
      agents: subscriptions('onListChanged'),
      monitor: subscriptions('onChanged'),
      localArtifacts: subscriptions('onChanged', 'onPublishEnded', 'onBuildEnded', 'onDesignGuideChanged'),
      sessions: subscriptions(
        'onStatus', 'onRemoved', 'onExit', 'onFirstOutput', 'onActivity', 'onUsage', 'onEvent', 'onMessageTrail', 'onQueueChanged',
      ),
      tasks: subscriptions('onSpawnProgress'),
      browser: subscriptions('onOffscreenSurfaces', 'onCrashedSurfaces', 'onPaneOpenRequest', 'onPaneCloseRequest'),
    },
  };
  // A store whose every action does nothing.
  const inertStore = () => ({ getState: () => new Proxy({}, { get: () => () => {} }) });
  return { listAll, get, onChanged, inertStore };
});

vi.mock('../../src/renderer/stores/config-store', () => ({ useConfigStore: mocks.inertStore() }));
vi.mock('../../src/renderer/stores/local-artifacts-store', () => ({ useLocalArtifactsStore: mocks.inertStore() }));
vi.mock('../../src/renderer/stores/monitor-store', () => ({ useMonitorStore: mocks.inertStore() }));
vi.mock('../../src/renderer/stores/project-store', () => ({ useProjectStore: mocks.inertStore() }));
vi.mock('../../src/renderer/stores/session-store', () => ({ useSessionStore: mocks.inertStore() }));
vi.mock('../../src/renderer/pop-out/roots/PopOutTaskDetailRoot', () => ({ PopOutTaskDetailRoot: () => null }));
vi.mock('../../src/renderer/window-manager', () => ({ monitorWindowManager: {} }));
vi.mock('../../src/renderer/components/artifacts/artifacts-first-save', () => ({ handleArtifactsChanged: () => {} }));
vi.mock('../../src/renderer/utils/agent-pane-open', () => ({ applyAgentPaneOpen: () => {} }));

import { useWorkflowStore } from '../../src/renderer/stores/workflow-store';
import { taskDetailSurface } from '../../src/renderer/pop-out/surfaces/task-detail-surface';
import { POP_OUT_SURFACES } from '../../src/shared/pop-out/pop-out';
import { IPC } from '../../src/shared/ipc-channels';

const PARAMS = { projectId: 'project-a', taskId: 'task-a', taskDisplayId: 7, taskTitle: 'A task' };

// Lets a list read finish, so the next one is not folded into it.
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('taskDetailSurface: workflow wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    useWorkflowStore.setState({ watchedDetails: {} });
    controller = new AbortController();
  });

  afterEach(async () => {
    controller.abort();
    await settle();
  });

  function bootstrapAndTakePush(): (changed: WorkflowChangedEvent) => void {
    taskDetailSurface.bootstrap(PARAMS, { signal: controller.signal });
    const [push] = mocks.onChanged.mock.calls[0];
    return push;
  }

  async function watch(homeProjectId: string, workflowId: string): Promise<void> {
    useWorkflowStore.getState().watchDetail(homeProjectId, workflowId);
    await settle();
    mocks.get.mockClear();
  }

  it('declares WORKFLOW_CHANGED, so main broadcasts it to this window', () => {
    expect(POP_OUT_SURFACES['task-detail'].channels).toContain(IPC.WORKFLOW_CHANGED);
  });

  it('reads no workflow list on mount', () => {
    taskDetailSurface.bootstrap(PARAMS, { signal: controller.signal });

    expect(mocks.listAll).not.toHaveBeenCalled();
  });

  it('reads nothing on a push for a workflow no pane watches, even while another is watched', async () => {
    const push = bootstrapAndTakePush();

    push({ projectId: 'project-a', workflowId: 'workflow-1' });
    expect(mocks.listAll).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();

    await watch('project-a', 'workflow-1');
    push({ projectId: 'project-b', workflowId: 'workflow-2' });

    expect(mocks.listAll).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('reads a watched workflow and the list on its push', async () => {
    const push = bootstrapAndTakePush();
    await watch('project-a', 'workflow-1');

    push({ projectId: 'project-a', workflowId: 'workflow-1' });

    expect(mocks.get.mock.calls).toEqual([['project-a', 'workflow-1']]);
    expect(mocks.listAll).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes from the push when the bootstrap signal aborts', () => {
    const unsubscribe = vi.fn();
    mocks.onChanged.mockReturnValueOnce(unsubscribe);

    taskDetailSurface.bootstrap(PARAMS, { signal: controller.signal });
    expect(unsubscribe).not.toHaveBeenCalled();
    controller.abort();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // A push sent while a Fast Refresh applies reaches no listener.
  it('hmrResync reads the list and every watched workflow again', async () => {
    await watch('project-a', 'workflow-1');
    await watch('project-b', 'workflow-2');

    taskDetailSurface.hmrResync();

    expect(mocks.get.mock.calls).toEqual([['project-a', 'workflow-1'], ['project-b', 'workflow-2']]);
    expect(mocks.listAll).toHaveBeenCalledTimes(1);
  });

  it('hmrResync reads no workflow list while nothing is watched', () => {
    taskDetailSurface.hmrResync();

    expect(mocks.listAll).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });
});
