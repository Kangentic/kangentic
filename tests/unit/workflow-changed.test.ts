/**
 * Unit tests for src/main/workflows/workflow-changed.ts: the coalesced push that
 * tells every window showing a workflow that it changed, and the main-side
 * listeners (the Agent Monitor's push) that hear the same changes.
 *
 * The push runs the real `broadcast` over the real channel lists
 * (`POP_OUT_SURFACES`), so a send that skips the pop-outs and a kind that stops
 * declaring the channel both fail here (#1351).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';
import { IPC } from '../../src/shared/ipc-channels';
import { POP_OUT_SURFACES, type PopOutKind } from '../../src/shared/pop-out/pop-out';

const harness = vi.hoisted(() => ({ openPopOuts: new Map<string, unknown>() }));
vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({
  popOutWindowManager: {
    windowsForChannel: (channel: string) => [...harness.openPopOuts]
      .filter(([kind]) => POP_OUT_SURFACES[kind as PopOutKind].channels.includes(channel))
      .map(([, window]) => window),
  },
}));
vi.mock('../../src/main/diagnostics/ipc-recorder', () => ({ recordPush: vi.fn() }));

import { notifyWorkflowChanged, onWorkflowChanged, setWorkflowChangedWindow } from '../../src/main/workflows/workflow-changed';

const COALESCE_MS = 30;

function fakeWindow() {
  const send = vi.fn();
  return { send, window: { isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow };
}

describe('workflow-changed', () => {
  const releases: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    harness.openPopOuts.clear();
    setWorkflowChangedWindow(null);
  });

  afterEach(() => {
    for (const release of releases.splice(0)) release();
    setWorkflowChangedWindow(null);
    vi.useRealTimers();
  });

  it('tells a main listener once per coalesced burst, with no window registered', async () => {
    const popOut = fakeWindow();
    harness.openPopOuts.set('workflows', popOut.window);
    const listener = vi.fn();
    releases.push(onWorkflowChanged(listener));

    notifyWorkflowChanged('project-home', 'workflow-1');
    notifyWorkflowChanged('project-home', 'workflow-1');
    notifyWorkflowChanged('project-home', 'workflow-2');
    await vi.advanceTimersByTimeAsync(COALESCE_MS + 5);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(popOut.send).not.toHaveBeenCalled();
  });

  it('still pushes each workflow to the window when a main listener throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    releases.push(onWorkflowChanged(() => { throw new Error('[test] listener failure'); }));
    const main = fakeWindow();
    setWorkflowChangedWindow(() => main.window);

    notifyWorkflowChanged('project-home', 'workflow-1');
    notifyWorkflowChanged('project-home', 'workflow-2');
    await vi.advanceTimersByTimeAsync(COALESCE_MS + 5);

    expect(main.send.mock.calls).toEqual([
      [IPC.WORKFLOW_CHANGED, { projectId: 'project-home', workflowId: 'workflow-1' }],
      [IPC.WORKFLOW_CHANGED, { projectId: 'project-home', workflowId: 'workflow-2' }],
    ]);
  });

  it('reaches the main window and every open window that shows a workflow, once per workflow', async () => {
    const main = fakeWindow();
    setWorkflowChangedWindow(() => main.window);
    const showsWorkflow = (['workflows', 'monitor', 'task-detail'] as const).map((kind) => ({ kind, ...fakeWindow() }));
    for (const { kind, window } of showsWorkflow) harness.openPopOuts.set(kind, window);
    // Usage shows no workflow, so its window hears nothing.
    const usage = fakeWindow();
    harness.openPopOuts.set('stats', usage.window);

    notifyWorkflowChanged('project-home', 'workflow-1');
    notifyWorkflowChanged('project-home', 'workflow-1');
    await vi.advanceTimersByTimeAsync(COALESCE_MS + 5);

    const onePush = [[IPC.WORKFLOW_CHANGED, { projectId: 'project-home', workflowId: 'workflow-1' }]];
    expect(main.send.mock.calls).toEqual(onePush);
    for (const { kind, send } of showsWorkflow) expect(send.mock.calls, kind).toEqual(onePush);
    expect(usage.send).not.toHaveBeenCalled();
  });

  it('stops telling a listener once it unsubscribes', async () => {
    const listener = vi.fn();
    const release = onWorkflowChanged(listener);
    release();

    notifyWorkflowChanged('project-home', 'workflow-1');
    await vi.advanceTimersByTimeAsync(COALESCE_MS + 5);

    expect(listener).not.toHaveBeenCalled();
  });
});
