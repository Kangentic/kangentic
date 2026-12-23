/**
 * `hasUnregisteredGuest` decides which of two things an agent is told when
 * `open_pane` times out: that the page is still loading, or that no pane ever
 * mounted. A wrong yes sends the agent to debug a page nobody requested.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { commandTerminalBrowserOwner } from '../../src/shared/browser/browser-owner';
import { browserPartitionForOwner } from '../../src/shared/browser/browser-partition';

interface FakeContents {
  id: number;
  session: object;
  isDestroyed: () => boolean;
  getType: () => string;
}

const { sessionsByPartition, allContents, registeredGuestIds } = vi.hoisted(() => ({
  sessionsByPartition: new Map<string, object>(),
  allContents: [] as FakeContents[],
  registeredGuestIds: new Set<number>(),
}));

/** One `Session` object per partition, as Electron hands out. */
function sessionFor(partition: string): object {
  const existing = sessionsByPartition.get(partition);
  if (existing) return existing;
  const created = { partition };
  sessionsByPartition.set(partition, created);
  return created;
}

vi.mock('electron', () => ({
  session: { fromPartition: (partition: string) => sessionFor(partition) },
  webContents: { getAllWebContents: () => allContents },
}));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    getByWebContentsId: (webContentsId: number) =>
      (registeredGuestIds.has(webContentsId) ? { webContentsId } : undefined),
  },
}));

import { hasUnregisteredGuest } from '../../src/main/browser/unregistered-guest';

const PROJECT = 'project-a';
const TASK = 'task-a';

function contents(id: number, ownerKey: string, overrides: Partial<FakeContents> = {}): FakeContents {
  return {
    id,
    session: sessionFor(browserPartitionForOwner(PROJECT, ownerKey)),
    isDestroyed: () => false,
    getType: () => 'webview',
    ...overrides,
  };
}

describe('hasUnregisteredGuest', () => {
  beforeEach(() => {
    sessionsByPartition.clear();
    allContents.length = 0;
    registeredGuestIds.clear();
  });

  it('is false with no guest at all: the pane never mounted', () => {
    expect(hasUnregisteredGuest(PROJECT, TASK)).toBe(false);
  });

  it("is true for a guest on the owner's jar that has not registered", () => {
    allContents.push(contents(7, TASK));
    expect(hasUnregisteredGuest(PROJECT, TASK)).toBe(true);
  });

  it("ignores another task's guest, a destroyed one, and a window that is no guest", () => {
    allContents.push(
      contents(1, 'task-b'),
      contents(2, TASK, { isDestroyed: () => true }),
      contents(3, TASK, { getType: () => 'window' }),
    );
    expect(hasUnregisteredGuest(PROJECT, TASK)).toBe(false);
  });

  it("leaves out another Command Terminal's loaded page on the jar the terminals share", () => {
    // Two slots, one jar. Slot 2's page registered long ago, so it says nothing
    // about whether slot 1's pane mounted.
    const slotOne = commandTerminalBrowserOwner(PROJECT, 'slot-1');
    const slotTwo = commandTerminalBrowserOwner(PROJECT, 'slot-2');
    allContents.push(contents(9, slotTwo));
    registeredGuestIds.add(9);

    expect(hasUnregisteredGuest(PROJECT, slotOne)).toBe(false);

    allContents.push(contents(10, slotOne));
    expect(hasUnregisteredGuest(PROJECT, slotOne)).toBe(true);
  });
});
