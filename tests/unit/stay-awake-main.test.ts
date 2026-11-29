/**
 * Main's wiring for Stay awake (task #1241): the saved switch reaches the one
 * holder, and a second `createWindow` (a dock re-activation) builds no second
 * holder. What a user loses if this goes: a switch that saves but never takes
 * effect, or a second blocker and doubled listeners that outlive a release.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyRuntimeConfig } from '../../src/main/config/apply-runtime-config';
import { applyStayAwakeSetting, setStayAwakeHolder, startStayAwakeOnce } from '../../src/main/platform/stay-awake-main';
import type { StayAwakeBlocker } from '../../src/main/platform/stay-awake-blocker';
import type { StayAwakeSessionSource } from '../../src/main/platform/stay-awake-holder';
import type { SessionManager } from '../../src/main/pty/session-manager';
import type { ConfigManager } from '../../src/main/config/config-manager';
import type { AppConfig } from '../../src/shared/types';

afterEach(() => {
  setStayAwakeHolder(null);
});

function fakeBlocker() {
  const blocker = {
    hold: vi.fn(),
    release: vi.fn(),
    state: vi.fn(() => 'none' as const),
  } satisfies StayAwakeBlocker;
  return blocker;
}

class FakeSessionManager extends EventEmitter implements StayAwakeSessionSource {
  sessions: Array<{ id: string; status: 'running' | 'exited' }> = [];
  listSessions() {
    return this.sessions;
  }
}

function makeRuntimeSessionManager() {
  return {
    setMaxConcurrent: vi.fn(),
    setShell: vi.fn(),
    setIdleTimeout: vi.fn(),
    hydrateDiscoveredContextWindows: vi.fn(),
  } as unknown as SessionManager;
}

function makeConfigManager(global: Partial<AppConfig>) {
  const config = { agent: { maxConcurrentSessions: 5, idleTimeoutEnabled: true, idleTimeoutMinutes: 30 }, terminal: { shell: null }, ...global } as AppConfig;
  return {
    getEffectiveConfig: vi.fn(() => config),
    load: vi.fn(() => config),
  } as unknown as ConfigManager;
}

describe('applyRuntimeConfig and Stay awake', () => {
  function startRunning() {
    const blocker = fakeBlocker();
    const manager = new FakeSessionManager();
    manager.sessions = [{ id: 'a', status: 'running' }];
    const holder = startStayAwakeOnce({ sessionManager: manager, isEnabled: () => true, createBlocker: () => blocker });
    return { blocker, holder };
  }

  it('a saved false turns the hold off', () => {
    const { blocker, holder } = startRunning();
    expect(holder.isHeld()).toBe(true);
    applyRuntimeConfig(makeRuntimeSessionManager(), makeConfigManager({ stayAwake: false }), null);
    expect(holder.isHeld()).toBe(false);
    expect(blocker.release).toHaveBeenCalledTimes(1);
  });

  it.each([[true], [undefined]])('a saved %s (or an old config with no key) turns the hold on', (saved) => {
    const blocker = fakeBlocker();
    const manager = new FakeSessionManager();
    manager.sessions = [{ id: 'a', status: 'running' }];
    const holder = startStayAwakeOnce({ sessionManager: manager, isEnabled: () => false, createBlocker: () => blocker });
    expect(holder.isHeld()).toBe(false);
    const config = saved === undefined ? {} : { stayAwake: saved };
    applyRuntimeConfig(makeRuntimeSessionManager(), makeConfigManager(config), '/some/project');
    expect(holder.isHeld()).toBe(true);
    expect(blocker.hold).toHaveBeenCalledTimes(1);
  });

  it('does not throw with no holder registered', () => {
    setStayAwakeHolder(null);
    expect(() => applyRuntimeConfig(makeRuntimeSessionManager(), makeConfigManager({ stayAwake: false }), null)).not.toThrow();
    expect(() => applyStayAwakeSetting(true)).not.toThrow();
  });
});

describe('startStayAwakeOnce', () => {
  it('a second call returns the first holder and builds and attaches nothing more', () => {
    const manager = new FakeSessionManager();
    const createBlocker = vi.fn(fakeBlocker);
    const first = startStayAwakeOnce({ sessionManager: manager, isEnabled: () => true, createBlocker });
    const second = startStayAwakeOnce({ sessionManager: manager, isEnabled: () => true, createBlocker });
    expect(second).toBe(first);
    expect(createBlocker).toHaveBeenCalledTimes(1);
    for (const event of ['session-changed', 'exit', 'session-removed', 'pty-host-lost', 'pty-host-restarted']) {
      expect(manager.listenerCount(event)).toBe(1);
    }
  });

  it('isEnabled decides the initial switch: false means a running session takes no hold', () => {
    const blocker = fakeBlocker();
    const manager = new FakeSessionManager();
    manager.sessions = [{ id: 'a', status: 'running' }];
    const holder = startStayAwakeOnce({ sessionManager: manager, isEnabled: () => false, createBlocker: () => blocker });
    expect(holder.isHeld()).toBe(false);
    expect(blocker.hold).not.toHaveBeenCalled();
  });
});
