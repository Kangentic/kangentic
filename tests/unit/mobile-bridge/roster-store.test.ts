/**
 * Unit tests for src/main/mobile-bridge/roster-store.ts
 *
 * Verifies the signed-device-roster persistence: signing/upserting a device,
 * capability changes re-signing an entry, revocation, and - the load-bearing
 * safety property of this module - that loadRoster() re-verifies EVERY
 * stored entry's signature against the roster's own master signing key and
 * silently drops any entry that fails verification, so a corrupted or
 * hand-edited roster file degrades to "that device drops out" instead of
 * trusting tampered data.
 *
 * Mocking mirrors tests/unit/asana-credential-store.test.ts: electron and
 * node:fs are mocked so no real file I/O occurs (fs is bundled as both named
 * exports and a `default`, since roster-store.ts imports it CJS-style), and
 * PATHS is mocked to a stable fake configDir. Ed25519 signing/verification
 * comes from the real @kangentic/protocol package (fast, already proven
 * correct) rather than being mocked, so these tests exercise the real
 * signature round trip.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  bytesToHex,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  hexToBytes,
  verifyRosterEntry,
  type CapabilityVerb,
} from '@kangentic/protocol';
import type { BridgeIdentity } from '../../../src/main/mobile-bridge/identity';

vi.mock('electron', async () => {
  const { createFakeSafeStorage } = await import('../helpers/fake-safe-storage');
  return {
    app: {
      isReady: () => true,
      whenReady: () => Promise.resolve(),
    },
    safeStorage: createFakeSafeStorage(),
  };
});

const existsSyncSpy = vi.hoisted(() => vi.fn<(filePath: string) => boolean>());
const readFileSyncSpy = vi.hoisted(() => vi.fn<(filePath: string, encoding: BufferEncoding) => string>());
const writeFileSyncSpy = vi.hoisted(() => vi.fn<(filePath: string, data: string) => void>());
const mkdirSyncSpy = vi.hoisted(() => vi.fn());
const unlinkSyncSpy = vi.hoisted(() => vi.fn());
const rmSyncSpy = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: existsSyncSpy,
      readFileSync: readFileSyncSpy,
      writeFileSync: writeFileSyncSpy,
      mkdirSync: mkdirSyncSpy,
      unlinkSync: unlinkSyncSpy,
      rmSync: rmSyncSpy,
    },
    existsSync: existsSyncSpy,
    readFileSync: readFileSyncSpy,
    writeFileSync: writeFileSyncSpy,
    mkdirSync: mkdirSyncSpy,
    unlinkSync: unlinkSyncSpy,
    rmSync: rmSyncSpy,
  };
});

vi.mock('../../../src/main/config/paths', () => ({
  PATHS: { configDir: '/mock/config' },
}));

// Import AFTER all vi.mock declarations.
const { loadRoster, addOrReplaceDevice, setDeviceCapabilities, setDeviceDisplayName, markDevRigDevice, revokeDevice, clearRoster } = await import(
  '../../../src/main/mobile-bridge/roster-store'
);

function testIdentity(): BridgeIdentity {
  return {
    staticKeyPair: generateX25519KeyPair(),
    masterSigningKeyPair: generateEd25519KeyPair(),
    createdAt: new Date().toISOString(),
  };
}

interface FakeDeviceInput {
  deviceId: string;
  displayName: string;
  capabilities: CapabilityVerb[];
}

function fakeDeviceInput(overrides: Partial<FakeDeviceInput> = {}) {
  return {
    deviceId: overrides.deviceId ?? 'device-1',
    staticPublicKey: generateX25519KeyPair().publicKey,
    displayName: overrides.displayName ?? 'My iPhone',
    capabilities: overrides.capabilities ?? (['read-stream'] as CapabilityVerb[]),
    expiresAt: null,
  };
}

beforeEach(() => {
  existsSyncSpy.mockReset();
  readFileSyncSpy.mockReset();
  writeFileSyncSpy.mockReset();
  mkdirSyncSpy.mockReset();
  unlinkSyncSpy.mockReset();
  rmSyncSpy.mockReset();
});

describe('loadRoster', () => {
  it('returns an empty roster carrying the identity master signing key when the file does not exist', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();

    const roster = loadRoster(identity);

    expect(roster.devices).toEqual([]);
    expect(bytesToHex(roster.masterSigningPublicKey)).toBe(bytesToHex(identity.masterSigningKeyPair.publicKey));
  });

  it('drops an entry whose signature fails verification against the roster master key', () => {
    const identity = testIdentity();
    existsSyncSpy.mockReturnValue(false);
    const input = fakeDeviceInput();
    const roster = addOrReplaceDevice(identity, input);
    const persistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const persisted = JSON.parse(persistedJson) as {
      masterSigningPublicKeyHex: string;
      devices: Array<{ signatureHex: string }>;
    };

    // Tamper: flip one hex nibble in the signature.
    const originalSignatureHex = persisted.devices[0].signatureHex;
    const tamperedNibble = originalSignatureHex[0] === '0' ? '1' : '0';
    persisted.devices[0].signatureHex = tamperedNibble + originalSignatureHex.slice(1);

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(JSON.stringify(persisted));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const reloaded = loadRoster(identity);

    warnSpy.mockRestore();
    expect(reloaded.devices).toEqual([]);
    expect(roster.devices).toHaveLength(1);
  });

  it('logs a warning and returns an empty roster when the file contains invalid JSON', () => {
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue('not-valid-json');
    const identity = testIdentity();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const roster = loadRoster(identity);

    expect(roster.devices).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('mobile-bridge/roster-store'),
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });
});

describe('addOrReplaceDevice', () => {
  it('signs an entry and persists it via writeFileSync', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    const input = fakeDeviceInput();

    addOrReplaceDevice(identity, input);

    expect(writeFileSyncSpy).toHaveBeenCalledTimes(1);
    const persistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    expect(persistedJson).toContain(input.deviceId);
    expect(persistedJson).toContain(input.displayName);
  });

  it('round-trips through loadRoster with matching capabilities/displayName and a valid signature', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    const input = fakeDeviceInput({ capabilities: ['read-stream', 'read-board'] });
    addOrReplaceDevice(identity, input);
    const persistedJson = writeFileSyncSpy.mock.calls[0][1] as string;

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(persistedJson);

    const reloaded = loadRoster(identity);

    expect(reloaded.devices).toHaveLength(1);
    const entry = reloaded.devices[0];
    expect(entry.deviceId).toBe(input.deviceId);
    expect(entry.displayName).toBe(input.displayName);
    expect(entry.capabilities).toEqual(input.capabilities);
    expect(bytesToHex(entry.staticPublicKey)).toBe(bytesToHex(input.staticPublicKey));
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, entry)).toBe(true);
  });

  it('replaces (not duplicates) an entry when called twice with the same deviceId', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-1', displayName: 'First Name' }));
    const firstPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);
    writeFileSyncSpy.mockClear();

    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-1', displayName: 'Second Name' }));

    const secondPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const secondPersisted = JSON.parse(secondPersistedJson) as { devices: Array<{ deviceId: string; displayName: string }> };
    expect(secondPersisted.devices).toHaveLength(1);
    expect(secondPersisted.devices[0].displayName).toBe('Second Name');
  });
});

describe('setDeviceCapabilities', () => {
  it('throws for an unknown deviceId', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();

    expect(() => setDeviceCapabilities(identity, 'unknown-device', ['read-board'], 'custom')).toThrow(/No such paired device/);
  });

  it('re-signs and changes capabilities for a known device, invalidating the old signature, without restamping pairedAt', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-1', capabilities: ['read-stream'] }));
    const firstPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const firstPersisted = JSON.parse(firstPersistedJson) as { devices: Array<{ signatureHex: string; pairedAt: string }> };
    const oldSignatureHex = firstPersisted.devices[0].signatureHex;
    const originalPairedAt = firstPersisted.devices[0].pairedAt;

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);
    writeFileSyncSpy.mockClear();

    setDeviceCapabilities(identity, 'device-1', ['read-stream', 'read-board', 'read-diff'], 'custom');

    const secondPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const secondPersisted = JSON.parse(secondPersistedJson) as {
      devices: Array<{ deviceId: string; capabilities: string[]; signatureHex: string; pairedAt: string }>;
    };
    expect(secondPersisted.devices).toHaveLength(1);
    const updatedEntry = secondPersisted.devices[0];
    expect(updatedEntry.capabilities).toEqual(['read-stream', 'read-board', 'read-diff']);
    expect(updatedEntry.signatureHex).not.toBe(oldSignatureHex);
    // A capability change (including the pairing-overhaul migration that
    // upgrades every pre-existing device to the full grant) is not a
    // re-pairing - the original pairedAt must survive.
    expect(updatedEntry.pairedAt).toBe(originalPairedAt);

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(secondPersistedJson);
    const reloaded = loadRoster(identity);
    expect(reloaded.devices).toHaveLength(1);
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, reloaded.devices[0])).toBe(true);

    // The OLD signature no longer verifies against the NEW capability set.
    const tamperedBackToOldSignature = {
      ...reloaded.devices[0],
      signature: hexToBytes(oldSignatureHex),
    };
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, tamperedBackToOldSignature)).toBe(false);
  });
});

describe('access level beside the roster entry', () => {
  function persistAndReload(identity: BridgeIdentity, mutate?: (stored: { devices: Array<Record<string, unknown>> }) => void) {
    const persistedJson = writeFileSyncSpy.mock.calls[writeFileSyncSpy.mock.calls.length - 1][1] as string;
    const stored = JSON.parse(persistedJson) as { devices: Array<Record<string, unknown>> };
    mutate?.(stored);
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(JSON.stringify(stored));
    return loadRoster(identity);
  }

  it('round-trips the level and the dev-rig mark, and the entry still verifies under the unchanged protocol check', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, {
      ...fakeDeviceInput({ capabilities: ['read-stream', 'read-board', 'read-diff', 'board-tool-read', 'register-push'] }),
      accessLevel: 'view',
      addedByDevRig: true,
    });

    const reloaded = persistAndReload(identity);

    expect(reloaded.devices).toHaveLength(1);
    expect(reloaded.devices[0].accessLevel).toBe('view');
    expect(reloaded.devices[0].addedByDevRig).toBe(true);
    // verifyRosterEntry is what an older build runs on this shared file: the
    // access fields must not break it, or that build drops the phone.
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, reloaded.devices[0])).toBe(true);
  });

  it('reads a level changed in the file as Custom, so a tampered level never widens at launch', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, { ...fakeDeviceInput(), accessLevel: 'view' });

    const reloaded = persistAndReload(identity, (stored) => {
      stored.devices[0].accessLevel = 'full';
    });

    expect(reloaded.devices).toHaveLength(1);
    expect(reloaded.devices[0].accessLevel).toBe('custom');
  });

  it('reads an entry with no access fields as Full, as every phone was before levels', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput());

    const reloaded = persistAndReload(identity, (stored) => {
      delete stored.devices[0].accessLevel;
      delete stored.devices[0].addedBy;
      delete stored.devices[0].accessSignatureHex;
    });

    expect(reloaded.devices[0].accessLevel).toBe('full');
    expect(reloaded.devices[0].addedByDevRig).toBe(false);
  });

  it('defaults a new entry to Full control and not dev-rig', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput());

    const reloaded = persistAndReload(identity);

    expect(reloaded.devices[0].accessLevel).toBe('full');
    expect(reloaded.devices[0].addedByDevRig).toBe(false);
  });

  describe('a stored level that cannot be trusted reads as Custom and not dev-rig', () => {
    const cases: Array<{ name: string; mutate: (stored: { devices: Array<Record<string, unknown>> }) => void }> = [
      { name: 'an invalid level', mutate: (stored) => { stored.devices[0].accessLevel = 'admin'; } },
      { name: 'a stripped signature', mutate: (stored) => { delete stored.devices[0].accessSignatureHex; } },
      { name: 'a malformed signature', mutate: (stored) => { stored.devices[0].accessSignatureHex = 'not-hex-at-all'; } },
      { name: 'a dev-rig mark added by hand', mutate: (stored) => { stored.devices[0].addedBy = 'dev-rig'; } },
    ];

    for (const { name, mutate } of cases) {
      it(`${name}`, () => {
        existsSyncSpy.mockReturnValue(false);
        const identity = testIdentity();
        addOrReplaceDevice(identity, { ...fakeDeviceInput(), accessLevel: 'view' });

        const reloaded = persistAndReload(identity, mutate);

        expect(reloaded.devices).toHaveLength(1);
        expect(reloaded.devices[0].accessLevel).toBe('custom');
        expect(reloaded.devices[0].addedByDevRig).toBe(false);
      });
    }

    it('a dev-rig mark removed by hand', () => {
      existsSyncSpy.mockReturnValue(false);
      const identity = testIdentity();
      addOrReplaceDevice(identity, { ...fakeDeviceInput(), accessLevel: 'view', addedByDevRig: true });

      const reloaded = persistAndReload(identity, (stored) => { delete stored.devices[0].addedBy; });

      expect(reloaded.devices[0].accessLevel).toBe('custom');
      expect(reloaded.devices[0].addedByDevRig).toBe(false);
    });

    it('access fields copied from another device\'s entry', () => {
      existsSyncSpy.mockReturnValue(false);
      const identity = testIdentity();
      addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'device-a' }), accessLevel: 'view' });
      existsSyncSpy.mockReturnValue(true);
      readFileSyncSpy.mockReturnValue(writeFileSyncSpy.mock.calls.at(-1)?.[1] as string);
      addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'device-b' }), accessLevel: 'full', addedByDevRig: true });

      const reloaded = persistAndReload(identity, (stored) => {
        const entryA = stored.devices.find((entry) => entry.deviceId === 'device-a');
        const entryB = stored.devices.find((entry) => entry.deviceId === 'device-b');
        if (!entryA || !entryB) throw new Error('test setup: both entries should be persisted');
        entryA.accessLevel = entryB.accessLevel;
        entryA.addedBy = entryB.addedBy;
        entryA.accessSignatureHex = entryB.accessSignatureHex;
      });

      const deviceA = reloaded.devices.find((device) => device.deviceId === 'device-a');
      const deviceB = reloaded.devices.find((device) => device.deviceId === 'device-b');
      expect(deviceA?.accessLevel).toBe('custom');
      expect(deviceA?.addedByDevRig).toBe(false);
      // The untouched entry still reads as written.
      expect(deviceB?.accessLevel).toBe('full');
      expect(deviceB?.addedByDevRig).toBe(true);
    });
  });

  it('keeps the dev-rig mark across a grant change, and saves the new level', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'device-1' }), accessLevel: 'full', addedByDevRig: true });
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(writeFileSyncSpy.mock.calls.at(-1)?.[1] as string);

    setDeviceCapabilities(identity, 'device-1', ['read-board'], 'custom');
    const reloaded = persistAndReload(identity);

    expect(reloaded.devices[0].addedByDevRig).toBe(true);
    expect(reloaded.devices[0].accessLevel).toBe('custom');
    expect(reloaded.devices[0].capabilities).toEqual(['read-board']);
  });

  it('markDevRigDevice sets the mark and the name and keeps the level, grant and pairedAt', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, {
      ...fakeDeviceInput({ deviceId: 'device-1', displayName: 'Old Name', capabilities: ['read-board', 'move-task'] }),
      accessLevel: 'custom',
    });
    const firstPersistedJson = writeFileSyncSpy.mock.calls.at(-1)?.[1] as string;
    const originalPairedAt = (JSON.parse(firstPersistedJson) as { devices: Array<{ pairedAt: string }> }).devices[0].pairedAt;
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);

    markDevRigDevice(identity, 'device-1', 'Dev Rig Phone');
    const reloaded = persistAndReload(identity);

    expect(reloaded.devices).toHaveLength(1);
    expect(reloaded.devices[0].addedByDevRig).toBe(true);
    expect(reloaded.devices[0].displayName).toBe('Dev Rig Phone');
    expect(reloaded.devices[0].accessLevel).toBe('custom');
    expect(reloaded.devices[0].capabilities).toEqual(['read-board', 'move-task']);
    expect(reloaded.devices[0].pairedAt).toBe(originalPairedAt);
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, reloaded.devices[0])).toBe(true);
  });

  it('keeps the level and the mark across a rename', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'device-1' }), accessLevel: 'custom', addedByDevRig: true });
    const firstPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);
    writeFileSyncSpy.mockClear();

    setDeviceDisplayName(identity, 'device-1', 'Renamed');
    const reloaded = persistAndReload(identity);

    expect(reloaded.devices[0].displayName).toBe('Renamed');
    expect(reloaded.devices[0].accessLevel).toBe('custom');
    expect(reloaded.devices[0].addedByDevRig).toBe(true);
  });
});

describe('setDeviceDisplayName', () => {
  it('throws for an unknown deviceId', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();

    expect(() => setDeviceDisplayName(identity, 'unknown-device', 'New Name')).toThrow(/No such paired device/);
  });

  it('re-signs and changes the display name for a known device, preserving pairedAt', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-1', displayName: 'Old Name' }));
    const firstPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const firstPersisted = JSON.parse(firstPersistedJson) as { devices: Array<{ signatureHex: string; pairedAt: string }> };
    const oldSignatureHex = firstPersisted.devices[0].signatureHex;
    const originalPairedAt = firstPersisted.devices[0].pairedAt;

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);
    writeFileSyncSpy.mockClear();

    setDeviceDisplayName(identity, 'device-1', 'New Name');

    const secondPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const secondPersisted = JSON.parse(secondPersistedJson) as {
      devices: Array<{ deviceId: string; displayName: string; signatureHex: string; pairedAt: string }>;
    };
    expect(secondPersisted.devices).toHaveLength(1);
    const updatedEntry = secondPersisted.devices[0];
    expect(updatedEntry.displayName).toBe('New Name');
    expect(updatedEntry.signatureHex).not.toBe(oldSignatureHex);
    expect(updatedEntry.pairedAt).toBe(originalPairedAt);

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(secondPersistedJson);
    const reloaded = loadRoster(identity);
    expect(reloaded.devices).toHaveLength(1);
    expect(reloaded.devices[0].displayName).toBe('New Name');
    expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, reloaded.devices[0])).toBe(true);
  });
});

describe('roster round-trip after the pairing-overhaul mutations (silent-drop regression)', () => {
  it('a renamed device and a capability-upgraded device both still verify after a loadRoster round-trip', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();

    // Each mutation re-loads the roster from "disk" first, so the mock's
    // readFileSyncSpy must be re-chained to the PREVIOUS write before every
    // subsequent call - otherwise a later addOrReplaceDevice/setDevice* call
    // would read an empty/stale roster and silently lose an earlier device,
    // mirroring the "replaces (not duplicates)" test's chaining above.
    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-renamed', displayName: 'Old Name', capabilities: ['read-stream'] }));
    let latestJson = writeFileSyncSpy.mock.calls[0][1] as string;
    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(latestJson);
    writeFileSyncSpy.mockClear();

    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-upgraded', displayName: 'Pixel', capabilities: ['read-stream'] }));
    latestJson = writeFileSyncSpy.mock.calls[0][1] as string;
    readFileSyncSpy.mockReturnValue(latestJson);
    writeFileSyncSpy.mockClear();

    setDeviceDisplayName(identity, 'device-renamed', 'New Name');
    latestJson = writeFileSyncSpy.mock.calls[0][1] as string;
    readFileSyncSpy.mockReturnValue(latestJson);
    writeFileSyncSpy.mockClear();

    setDeviceCapabilities(identity, 'device-upgraded', ['read-stream', 'read-board', 'read-diff', 'board-tool-read', 'register-push'], 'view');
    latestJson = writeFileSyncSpy.mock.calls[0][1] as string;

    readFileSyncSpy.mockReturnValue(latestJson);
    const reloaded = loadRoster(identity);

    expect(reloaded.devices).toHaveLength(2);
    for (const device of reloaded.devices) {
      expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, device)).toBe(true);
    }
    expect(reloaded.devices.find((device) => device.deviceId === 'device-renamed')?.displayName).toBe('New Name');
    expect(reloaded.devices.find((device) => device.deviceId === 'device-upgraded')?.capabilities).toEqual([
      'read-stream',
      'read-board',
      'read-diff',
      'board-tool-read',
      'register-push',
    ]);
  });
});

describe('revokeDevice', () => {
  it('removes the device from the persisted roster', () => {
    existsSyncSpy.mockReturnValue(false);
    const identity = testIdentity();
    addOrReplaceDevice(identity, fakeDeviceInput({ deviceId: 'device-1' }));
    const firstPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;

    existsSyncSpy.mockReturnValue(true);
    readFileSyncSpy.mockReturnValue(firstPersistedJson);
    writeFileSyncSpy.mockClear();

    revokeDevice(identity, 'device-1');

    const secondPersistedJson = writeFileSyncSpy.mock.calls[0][1] as string;
    const secondPersisted = JSON.parse(secondPersistedJson) as { devices: unknown[] };
    expect(secondPersisted.devices).toEqual([]);
  });

  it('leaves each remaining phone at its own level and dev-rig mark, signed so it still reads back', () => {
    // A revoke rewrites every survivor's entry. A survivor whose access fields
    // were dropped or signed wrong would read back as Full (no fields) or
    // Custom (bad signature), and a narrowed phone would silently widen.
    const identity = testIdentity();
    // No roster file yet, then each write becomes what the next read returns, as the real file does.
    readFileSyncSpy.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    });
    writeFileSyncSpy.mockImplementation((_filePath, data) => {
      readFileSyncSpy.mockReturnValue(data);
    });
    addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'view-phone' }), accessLevel: 'view', addedByDevRig: true });
    addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'custom-phone' }), accessLevel: 'custom' });
    addOrReplaceDevice(identity, { ...fakeDeviceInput({ deviceId: 'full-phone' }), accessLevel: 'full' });

    revokeDevice(identity, 'full-phone');

    const survivors = loadRoster(identity).devices;
    expect(survivors.map((device) => [device.deviceId, device.accessLevel, device.addedByDevRig])).toEqual([
      ['view-phone', 'view', true],
      ['custom-phone', 'custom', false],
    ]);
    for (const survivor of survivors) {
      expect(verifyRosterEntry(identity.masterSigningKeyPair.publicKey, survivor)).toBe(true);
    }
  });
});

describe('clearRoster', () => {
  it('removes the roster file via rmSync with force (no existsSync gate, Windows-lock safe)', () => {
    clearRoster();
    expect(rmSyncSpy).toHaveBeenCalledTimes(1);
    expect(rmSyncSpy).toHaveBeenCalledWith(expect.stringContaining('mobile-bridge-roster.json'), { force: true });
  });

  it('swallows a transient filesystem error (e.g. a Windows file lock) rather than throwing', () => {
    rmSyncSpy.mockImplementation(() => {
      throw new Error('EBUSY: resource busy or locked');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => clearRoster()).not.toThrow();
    warnSpy.mockRestore();
  });
});
