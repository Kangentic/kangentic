/**
 * The Usage pop-out's first read (src/renderer/pop-out/surfaces/stats-surface.tsx).
 * What a user loses without this: the window sent its first read before the
 * current project and the saved range had landed, asked for All Projects over
 * Live (the most expensive read there is) and waited 5 to 7 seconds for figures.
 * The ceiling matters the other way: a config read that never lands must not
 * leave the window pulsing forever.
 *
 * The real `bootstrap` runs here. Only its collaborators are replaced: the three
 * stores (so a test controls when config and the project land and sees when the
 * usage store opens), the coalescer and the root component.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { configState, configListeners, mockOpen, mockLoadCurrent, mockLoadProjects } = vi.hoisted(() => ({
  configState: { configLoaded: false },
  configListeners: new Set<(state: { configLoaded: boolean }) => void>(),
  mockOpen: vi.fn(),
  mockLoadCurrent: vi.fn(),
  mockLoadProjects: vi.fn(),
}));

vi.mock('../../src/renderer/stores/config-store', () => ({
  useConfigStore: {
    getState: () => configState,
    subscribe: (listener: (state: { configLoaded: boolean }) => void) => {
      configListeners.add(listener);
      return () => configListeners.delete(listener);
    },
  },
}));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ loadProjects: mockLoadProjects, loadCurrent: mockLoadCurrent }) },
}));
vi.mock('../../src/renderer/stores/usage-dashboard-store', () => ({
  useUsageDashboardStore: { getState: () => ({ open: mockOpen, loadDashboardStats: vi.fn() }) },
}));
vi.mock('../../src/renderer/lib/session-update-coalescer', () => ({ enqueueUsage: vi.fn() }));
vi.mock('../../src/renderer/pop-out/roots/PopOutStatsRoot', () => ({ PopOutStatsRoot: () => null }));

import { statsSurface } from '../../src/renderer/pop-out/surfaces/stats-surface';

const CONFIG_WAIT_CEILING_MS = 2_000;

function landConfig(): void {
  configState.configLoaded = true;
  for (const listener of [...configListeners]) listener(configState);
}

/** Lets the project promise and the Promise.all chain settle without moving the timers. */
async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

describe('statsSurface.bootstrap first read', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    configState.configLoaded = false;
    configListeners.clear();
    mockLoadCurrent.mockResolvedValue(undefined);
    (globalThis as unknown as { window: unknown }).window = {
      electronAPI: { sessions: { onUsage: vi.fn(() => () => undefined) } },
    };
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
    vi.useRealTimers();
    delete (globalThis as unknown as { window?: unknown }).window;
  });

  function bootstrap(): void {
    statsSurface.bootstrap({}, { signal: controller.signal });
  }

  it('does not open the store before the first config read lands, then opens exactly once when it does', async () => {
    bootstrap();
    await flushMicrotasks();
    expect(mockOpen).not.toHaveBeenCalled();

    vi.advanceTimersByTime(CONFIG_WAIT_CEILING_MS - 1);
    await flushMicrotasks();
    expect(mockOpen).not.toHaveBeenCalled();

    landConfig();
    await flushMicrotasks();
    expect(mockOpen).toHaveBeenCalledTimes(1);

    // The ceiling timer was cleared by the landing: it opens nothing a second time.
    vi.advanceTimersByTime(CONFIG_WAIT_CEILING_MS * 2);
    await flushMicrotasks();
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it('opens at the 2 second ceiling when the config read never lands', async () => {
    bootstrap();
    await flushMicrotasks();

    vi.advanceTimersByTime(CONFIG_WAIT_CEILING_MS);
    await flushMicrotasks();

    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it('waits for the current project as well as the config', async () => {
    let landProject: () => void = () => undefined;
    mockLoadCurrent.mockReturnValue(new Promise<void>((resolve) => { landProject = resolve; }));
    bootstrap();
    landConfig();
    await flushMicrotasks();
    expect(mockOpen).not.toHaveBeenCalled();

    landProject();
    await flushMicrotasks();
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it('never opens after an abort, whether it ends the wait or config lands afterwards', async () => {
    bootstrap();
    await flushMicrotasks();

    controller.abort();
    await flushMicrotasks();
    vi.advanceTimersByTime(CONFIG_WAIT_CEILING_MS * 2);
    landConfig();
    await flushMicrotasks();

    expect(mockOpen).not.toHaveBeenCalled();
    expect(configListeners.size).toBe(0);
  });
});
