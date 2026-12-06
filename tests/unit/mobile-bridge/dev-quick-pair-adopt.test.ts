/**
 * DevQuickPair's adoption of the dev rig's phone (#1312). A new key joins the
 * roster at Full control as "Dev phone" with the dev-rig mark. A key already
 * in the roster keeps the permissions and name its owner gave it: before this,
 * every rig run put the phone back at the full grant.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const PHONE_KEY_HEX = 'ab'.repeat(32);

vi.mock('node:fs', () => ({
  default: {
    watch: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })),
    existsSync: vi.fn(() => true),
    readFileSync: vi.fn(() => JSON.stringify({ phonePublicKey: 'ab'.repeat(32) })),
  },
}));

vi.mock('../../../src/main/safe-write', () => ({ safeWriteJson: vi.fn() }));

const rosterDevices = vi.hoisted(() => ({ current: [] as Array<{ deviceId: string; displayName: string; addedByDevRig: boolean; accessLevel: string }> }));
vi.mock('../../../src/main/mobile-bridge/roster-store', () => ({
  addOrReplaceDevice: vi.fn(),
  markDevRigDevice: vi.fn(),
  loadRoster: vi.fn(() => ({ devices: rosterDevices.current })),
}));

import { DevQuickPair } from '../../../src/main/mobile-bridge/dev-quick-pair';
import { addOrReplaceDevice, markDevRigDevice } from '../../../src/main/mobile-bridge/roster-store';
import type { BridgeIdentity } from '../../../src/main/mobile-bridge/identity';

function reconcileOnce(): ReturnType<typeof vi.fn> {
  const onRosterChanged = vi.fn();
  const identity = { staticKeyPair: { publicKey: new Uint8Array(32) } } as unknown as BridgeIdentity;
  new DevQuickPair({ getIdentity: () => identity, getRelayUrl: () => 'wss://relay.example.test', onRosterChanged }).reconcile(true);
  return onRosterChanged;
}

describe('DevQuickPair adopts the rig phone', () => {
  beforeEach(() => {
    vi.mocked(addOrReplaceDevice).mockClear();
    vi.mocked(markDevRigDevice).mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    rosterDevices.current = [];
  });

  it('adds a new key at Full control as "Dev phone", marked as the rig\'s', () => {
    const onRosterChanged = reconcileOnce();

    expect(addOrReplaceDevice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(addOrReplaceDevice).mock.calls[0][1]).toMatchObject({
      deviceId: PHONE_KEY_HEX,
      displayName: 'Dev phone',
      accessLevel: 'full',
      addedByDevRig: true,
    });
    expect(onRosterChanged).toHaveBeenCalledTimes(1);
  });

  it('leaves a marked phone exactly as its owner set it', () => {
    rosterDevices.current = [{ deviceId: PHONE_KEY_HEX, displayName: 'My test phone', addedByDevRig: true, accessLevel: 'view' }];

    const onRosterChanged = reconcileOnce();

    expect(addOrReplaceDevice).not.toHaveBeenCalled();
    expect(markDevRigDevice).not.toHaveBeenCalled();
    expect(onRosterChanged).not.toHaveBeenCalled();
  });

  it('marks an entry from before the mark, renaming only the old default name, and never widens it', () => {
    rosterDevices.current = [{ deviceId: PHONE_KEY_HEX, displayName: 'Dev Quick Pair', addedByDevRig: false, accessLevel: 'view' }];

    reconcileOnce();

    expect(addOrReplaceDevice).not.toHaveBeenCalled();
    expect(markDevRigDevice).toHaveBeenCalledWith(expect.anything(), PHONE_KEY_HEX, 'Dev phone');
  });

  it('keeps a name the owner gave an unmarked entry', () => {
    rosterDevices.current = [{ deviceId: PHONE_KEY_HEX, displayName: 'Pixel on the desk', addedByDevRig: false, accessLevel: 'full' }];

    reconcileOnce();

    expect(markDevRigDevice).toHaveBeenCalledWith(expect.anything(), PHONE_KEY_HEX, 'Pixel on the desk');
  });
});
