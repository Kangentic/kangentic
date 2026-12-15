/**
 * The turn-complete push and the task's Design agent (#1457). What a paired phone's owner loses
 * without these: a "went idle" buzz while the Design agent still draws, or no buzz at all once the
 * design is there to review.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PushNotifier, type PushNotifierOptions } from '../../../src/main/mobile-bridge/push/push-notifier';
import type { PushRegistrationStore } from '../../../src/main/mobile-bridge/push/push-registration-store';
import type { FetchLike } from '../../../src/main/mobile-bridge/push/expo-push-client';
import type { BoardChangedEvent } from '../../../src/main/mobile-bridge/board-event-bus';

/** Must match IDLE_SETTLE_MS in push-notifier.ts; held separately so shortening the window cannot keep these green. */
const EXPECTED_IDLE_SETTLE_MS = 45_000;

class FakeSessionManager extends EventEmitter {
  getActivityStatsSnapshot = vi.fn(() => ({ activity: 'idle', permissionPending: false, permissionAwaitedToolId: null }));
}

class FakeBoardEvents {
  onBoardChanged = (_listener: (event: BoardChangedEvent) => void): (() => void) => () => undefined;
}

const REGISTRATION = {
  deviceId: 'device-1',
  expoPushToken: 'ExponentPushToken[abc]',
  pushKeyHex: 'ab'.repeat(32),
  platform: 'android' as const,
  registeredAt: '2026-07-16T00:00:00.000Z',
};

describe('the idle push while the Design agent works', () => {
  let sessionManager: FakeSessionManager;
  let fetchImpl: ReturnType<typeof vi.fn>;
  let sealSpy: ReturnType<typeof vi.fn>;
  let notifier: PushNotifier;

  function buildNotifier(holdForDesignAgent: PushNotifierOptions['holdForDesignAgent']): void {
    notifier = new PushNotifier({
      sessionManager: sessionManager as unknown as PushNotifierOptions['sessionManager'],
      registrationStore: { list: () => [REGISTRATION], remove: vi.fn() } as unknown as PushRegistrationStore,
      boardEvents: new FakeBoardEvents(),
      isBridgeEnabled: () => true,
      getConnectedDeviceIds: () => new Set<string>(),
      resolveTaskContext: () => ({ projectId: 'project-1', taskId: 'task-1', taskTitle: 'Draw the thing' }),
      resolveTaskContextByTaskId: () => ({ projectId: 'project-1', taskId: 'task-1', taskTitle: 'Draw the thing' }),
      readTaskPlacement: () => ({ swimlaneId: 'lane-1', archived: false, lastMoveOrigin: null }),
      getDeviceStaticPublicKey: () => new Uint8Array(32).fill(9),
      sealEnvelope: sealSpy as unknown as PushNotifierOptions['sealEnvelope'],
      fetchImpl: fetchImpl as unknown as FetchLike,
      holdForDesignAgent,
    });
    notifier.start();
  }

  async function settleTurn(): Promise<void> {
    sessionManager.emit('activity', 'session-1', 'thinking', { kind: 'turn-active' });
    sessionManager.emit('activity', 'session-1', 'idle', { kind: 'idle' });
    await vi.advanceTimersByTimeAsync(EXPECTED_IDLE_SETTLE_MS);
  }

  const sealedCategories = (): string[] => sealSpy.mock.calls.map(([, , plaintext]) => (plaintext as { category: string }).category);

  beforeEach(() => {
    vi.useFakeTimers();
    sessionManager = new FakeSessionManager();
    fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: { status: 'ok' } }) }));
    sealSpy = vi.fn(() => 'sealed-blob');
  });
  afterEach(() => {
    notifier.dispose();
    vi.useRealTimers();
  });

  it('sends nothing for a settled idle the hold took, and names the session it holds for', async () => {
    const hold = vi.fn(() => true);
    buildNotifier(hold);
    await settleTurn();
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold.mock.calls[0]).toEqual(['session-1', expect.any(Function)]);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sealedCategories()).toEqual([]);
  });

  it('sends exactly one turn-complete when the held notice is run', async () => {
    let held: (() => void) | null = null;
    buildNotifier((_sessionId, sendNotice) => {
      held = sendNotice;
      return true;
    });
    await settleTurn();
    expect(fetchImpl).not.toHaveBeenCalled();

    held?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(sealedCategories()).toEqual(['turn-complete']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('sends at once when the hold does not take the notice', async () => {
    buildNotifier(() => false);
    await settleTurn();
    expect(sealedCategories()).toEqual(['turn-complete']);
  });

  it('is never asked about an idle that did not settle', async () => {
    const hold = vi.fn(() => true);
    buildNotifier(hold);
    sessionManager.emit('activity', 'session-1', 'thinking', { kind: 'turn-active' });
    sessionManager.emit('activity', 'session-1', 'idle', { kind: 'idle' });
    sessionManager.emit('activity', 'session-1', 'thinking', { kind: 'turn-active' });
    await vi.advanceTimersByTimeAsync(EXPECTED_IDLE_SETTLE_MS * 2);
    expect(hold).not.toHaveBeenCalled();
  });
});
