/**
 * The renderer's shell pane state (#1302). Pins what decides whether a pane
 * shows (wanted AND a live shell, so `exit` closes it), that Show reuses a live
 * shell instead of starting a second, that a failed start leaves the pane
 * closed, and the mount refcount that names a shell in the focused set (main
 * streams a session's bytes only to the renderers that name it, and a shell
 * mounted twice, inline and in a pop-out, must stay named until both go).
 *
 * Drives the real Zustand store with `window.electronAPI` stubbed, the way
 * session-store-remove-session.test.ts does.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { Session, ShellPaneOwner } from '../../src/shared/types';

const startShell = vi.fn<(projectId: string, owner: ShellPaneOwner) => Promise<Session>>();

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    config: {
      set: vi.fn(),
      get: async () => DEFAULT_CONFIG,
      getGlobal: async () => DEFAULT_CONFIG,
      getProjectOverrides: async () => null,
    },
    projects: { list: async () => [] },
    sessions: {
      list: async () => [],
      startShell,
      getUsage: async () => ({}),
      getActivity: async () => ({}),
      getActivityReasons: async () => ({}),
      getEventsCache: async () => ({}),
      getFirstOutput: async () => ({}),
      getMessageTrails: async () => ({}),
    },
    tasks: { getSpawnProgress: async () => ({}) },
  },
};

import { useSessionStore } from '../../src/renderer/stores/session-store';
import {
  selectMountedShellPaneKey,
  selectShellPaneOpen,
  shellPaneEntityId,
} from '../../src/renderer/stores/session-store/shell-pane-slice';
import { useToastStore } from '../../src/renderer/stores/toast-store';

const PROJECT_ID = 'project-shell';
const TASK_OWNER: ShellPaneOwner = { kind: 'task', taskId: 'task-1' };

function makeShell(overrides: Partial<Session> = {}): Session {
  return {
    id: 'shell-1',
    taskId: 'shell-registry-id',
    projectId: PROJECT_ID,
    pid: 4242,
    status: 'running',
    shell: 'bash',
    cwd: '/mock/worktree',
    startedAt: '2026-12-06T12:00:00.000Z',
    exitCode: null,
    resuming: false,
    transient: true,
    shellFor: TASK_OWNER,
    ...overrides,
  } as Session;
}

beforeEach(() => {
  startShell.mockReset();
  useSessionStore.setState({ sessions: [], shellOpenEntities: new Set(), shellViewMode: {}, mountedShellPanes: {} });
  useToastStore.setState({ toasts: [] });
});

describe('selectShellPaneOpen', () => {
  it('is open only while wanted AND the owner has a live shell', () => {
    const entityId = shellPaneEntityId(PROJECT_ID, TASK_OWNER);
    useSessionStore.getState().setShellOpen(entityId, true);
    // Wanted, but the shell exited (its row is gone): the pane reads closed.
    expect(selectShellPaneOpen(useSessionStore.getState(), PROJECT_ID, TASK_OWNER)).toBe(false);
    useSessionStore.getState().upsertSession(makeShell());
    expect(selectShellPaneOpen(useSessionStore.getState(), PROJECT_ID, TASK_OWNER)).toBe(true);
    useSessionStore.getState().setShellOpen(entityId, false);
    expect(selectShellPaneOpen(useSessionStore.getState(), PROJECT_ID, TASK_OWNER)).toBe(false);
  });
});

describe('showShell', () => {
  it('starts a shell when the owner has none, and shows it', async () => {
    startShell.mockResolvedValue(makeShell());
    expect(await useSessionStore.getState().showShell(PROJECT_ID, TASK_OWNER)).toBe(true);
    expect(startShell).toHaveBeenCalledWith(PROJECT_ID, TASK_OWNER);
    expect(selectShellPaneOpen(useSessionStore.getState(), PROJECT_ID, TASK_OWNER)).toBe(true);
  });

  it('shows a live shell without starting another', async () => {
    useSessionStore.getState().upsertSession(makeShell());
    expect(await useSessionStore.getState().showShell(PROJECT_ID, TASK_OWNER)).toBe(true);
    expect(startShell).not.toHaveBeenCalled();
    expect(selectShellPaneOpen(useSessionStore.getState(), PROJECT_ID, TASK_OWNER)).toBe(true);
  });

  it('leaves the pane closed and raises a toast when the start fails', async () => {
    startShell.mockRejectedValue(new Error('This task no longer exists.'));
    expect(await useSessionStore.getState().showShell(PROJECT_ID, TASK_OWNER)).toBe(false);
    expect(useSessionStore.getState().shellOpenEntities.size).toBe(0);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });
});

describe('mounted shell panes', () => {
  it('stays named until every mount of a shell is gone', () => {
    const store = useSessionStore.getState();
    store.registerShellPaneMount('shell-b');
    store.registerShellPaneMount('shell-a');
    store.registerShellPaneMount('shell-a');
    expect(selectMountedShellPaneKey(useSessionStore.getState().mountedShellPanes)).toBe('shell-a,shell-b');
    useSessionStore.getState().releaseShellPaneMount('shell-a');
    expect(selectMountedShellPaneKey(useSessionStore.getState().mountedShellPanes)).toBe('shell-a,shell-b');
    useSessionStore.getState().releaseShellPaneMount('shell-a');
    useSessionStore.getState().releaseShellPaneMount('shell-b');
    expect(selectMountedShellPaneKey(useSessionStore.getState().mountedShellPanes)).toBe('');
    // A release with no mount is a no-op, not a negative count.
    useSessionStore.getState().releaseShellPaneMount('shell-a');
    expect(useSessionStore.getState().mountedShellPanes).toEqual({});
  });
});
