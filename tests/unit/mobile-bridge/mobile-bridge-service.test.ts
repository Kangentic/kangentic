/**
 * Unit tests for src/main/mobile-bridge/mobile-bridge-service.ts
 *
 * The load-bearing property covered here: merely checking status, listing
 * devices, or opening the settings tab must NEVER have the side effect of
 * generating and persisting a new device identity keypair. Only a
 * deliberate "Pair a device" (startPairing()) does that. This was caught
 * as a real bug during review - getStatus() originally called the
 * create-if-missing path, so opening Settings with the bridge globally
 * disabled would still silently write an identity file to disk.
 *
 * Mocking mirrors the other mobile-bridge tests: electron and node:fs are
 * mocked so no real file I/O occurs, PATHS is mocked to a stable fake
 * configDir, and transport-factory is mocked so startPairing() never opens
 * a real socket (the relay client itself is covered by
 * relay-pairing-integration.test.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  CAPABILITY_VERBS,
  bytesToHex,
  createPairingInitiatorHandshake,
  derivePairingSlotId,
  generateX25519KeyPair,
  sealPairingConfirm,
  type CapabilityResponseMessage,
  type CapabilityVerb,
} from '@kangentic/protocol';
import type { BridgeIdentity } from '../../../src/main/mobile-bridge/identity';
import type { MobileAccessLevel } from '../../../src/shared/types';
import { MOBILE_VIEW_VERBS } from '../../../src/shared/mobile-bridge/mobile-permission-levels';

// The async safeStorage API the auth helpers use. Turning it off puts the
// service in the "secure storage unavailable" state.
const mockSafeStorageState = vi.hoisted(() => ({ asyncEncryptionAvailable: true }));

vi.mock('electron', async () => {
  const { createFakeSafeStorage } = await import('../helpers/fake-safe-storage');
  return {
    app: {
      isReady: () => true,
      whenReady: () => Promise.resolve(),
    },
    // Availability is read per call, so the tests below can flip it mid-suite.
    safeStorage: createFakeSafeStorage({
      isAsyncEncryptionAvailable: () => mockSafeStorageState.asyncEncryptionAvailable,
    }),
    // Phase 2's capability handlers reach real src/main/ipc/handlers and
    // src/main/agent modules at import time (attachContext() wires them into
    // the router), so their module-scope `import { ipcMain } from 'electron'`
    // statements need this to exist even though nothing in this test suite
    // ever calls ipcMain.handle/.on.
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      removeHandler: vi.fn(),
    },
  };
});

// Reached transitively via handlers/mcp-tool.ts -> mcp-project-context.ts ->
// task-move.ts, which imports the real analytics module (pulls in
// electron's `app` and `net`). Mocked the same way
// session-manager.test.ts does, since nothing here exercises analytics.
vi.mock('../../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

const existsSyncSpy = vi.hoisted(() => vi.fn<(filePath: string) => boolean>());
const readFileSyncSpy = vi.hoisted(() => vi.fn<(filePath: string, encoding: BufferEncoding) => string>());
const writeFileSyncSpy = vi.hoisted(() => vi.fn<(filePath: string, data: string) => void>());
const mkdirSyncSpy = vi.hoisted(() => vi.fn());
const unlinkSyncSpy = vi.hoisted(() => vi.fn());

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
    },
    existsSync: existsSyncSpy,
    readFileSync: readFileSyncSpy,
    writeFileSync: writeFileSyncSpy,
    mkdirSync: mkdirSyncSpy,
    unlinkSync: unlinkSyncSpy,
  };
});

vi.mock('../../../src/main/config/paths', () => ({
  PATHS: { configDir: '/mock/config' },
}));

// onFrame captures its listener (rather than discarding it, as a bare
// `vi.fn(() => () => undefined)` would) so a test can simulate a frame
// arriving from the "phone" by calling it directly - see deliverFrame()
// below. The unsubscribe function nulls it back out, mirroring how
// PairingService's teardown() actually behaves.
let currentFrameListener: ((frame: Uint8Array) => void) | null = null;
const fakeTransport = {
  state: 'connected' as const,
  connect: vi.fn(async () => undefined),
  send: vi.fn(),
  close: vi.fn(),
  onFrame: vi.fn((listener: (frame: Uint8Array) => void) => {
    currentFrameListener = listener;
    return () => {
      if (currentFrameListener === listener) currentFrameListener = null;
    };
  }),
  onStateChange: vi.fn(() => () => undefined),
};

function deliverFrame(frame: Uint8Array): void {
  if (!currentFrameListener) throw new Error('test setup: no frame listener is currently registered on fakeTransport');
  currentFrameListener(frame);
}

vi.mock('../../../src/main/mobile-bridge/transport/transport-factory', () => ({
  createTransport: vi.fn(() => fakeTransport),
}));

const { MobileBridgeService } = await import('../../../src/main/mobile-bridge/mobile-bridge-service');
// Not mocked in this file - identity.ts and roster-store.ts touch only the
// same mocked fs/electron surfaces already set up above, so the migration
// test below can read back a real identity the service persisted, and seed
// a real, correctly-signed "legacy" roster entry with it.
const { loadBridgeIdentity } = await import('../../../src/main/mobile-bridge/identity');
const { addOrReplaceDevice, markDevRigDevice } = await import('../../../src/main/mobile-bridge/roster-store');
const { createTransport } = await import('../../../src/main/mobile-bridge/transport/transport-factory');
const { PushNotifier } = await import('../../../src/main/mobile-bridge/push/push-notifier');
const { SubscriptionRegistry } = await import('../../../src/main/mobile-bridge/session/subscription-registry');

/**
 * Creates and persists a real identity via the actual startPairing()
 * trigger (immediately cancelled - a live ceremony is not needed), reads it
 * back through the mocked filesystem, then seeds one roster device directly
 * with addOrReplaceDevice, mirroring the "migrates pre-existing devices"
 * setup below. Leaves existsSync/readFileSync wired to serve BOTH the
 * identity and roster files so the caller's next service call
 * (renameDevice, listDevices, attachContext's migration, ...) reads the
 * seeded state. Returns identityJson so a caller that mutates the roster
 * further (e.g. renameDevice) can re-wire the read mocks onto the newest
 * write via rewireReadsToLatestRosterWrite() below.
 */
async function seedServiceWithOnePairedDevice(
  service: InstanceType<typeof MobileBridgeService>,
  overrides: { deviceId?: string; displayName?: string; capabilities?: CapabilityVerb[]; accessLevel?: MobileAccessLevel } = {},
): Promise<{ identity: BridgeIdentity; identityJson: string; deviceId: string }> {
  await service.startPairing();
  service.cancelPairing();
  const identityWriteCall = writeFileSyncSpy.mock.calls.find(([filePath]) => (filePath as string).includes('mobile-bridge-identity.json'));
  if (!identityWriteCall) throw new Error('test setup: identity was not persisted');
  const identityJson = identityWriteCall[1] as string;
  existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json'));
  readFileSyncSpy.mockReturnValue(identityJson);
  const identity = await loadBridgeIdentity();
  if (!identity) throw new Error('test setup: could not read back the persisted identity');

  writeFileSyncSpy.mockClear();
  const deviceId = overrides.deviceId ?? 'seeded-device';
  addOrReplaceDevice(identity, {
    deviceId,
    staticPublicKey: generateX25519KeyPair().publicKey,
    displayName: overrides.displayName ?? 'Seeded Phone',
    capabilities: overrides.capabilities ?? [...CAPABILITY_VERBS],
    accessLevel: overrides.accessLevel,
    expiresAt: null,
  });
  const rosterWriteCall = writeFileSyncSpy.mock.calls.find(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'));
  if (!rosterWriteCall) throw new Error('test setup: the seeded roster entry was not persisted');
  const rosterJson = rosterWriteCall[1] as string;
  existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json') || filePath.includes('mobile-bridge-roster.json'));
  readFileSyncSpy.mockImplementation((filePath: string) => (filePath.includes('mobile-bridge-roster.json') ? rosterJson : identityJson));

  return { identity, identityJson, deviceId };
}

/** Re-points readFileSync at whatever the most recent roster write produced, so a service call made AFTER the seed above (e.g. renameDevice) is visible to a subsequent listDevices() read. */
function rewireReadsToLatestRosterWrite(identityJson: string): void {
  const latestRosterWriteCall = writeFileSyncSpy.mock.calls
    .filter(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'))
    .at(-1);
  if (!latestRosterWriteCall) throw new Error('test setup: no roster write has been captured yet');
  const rosterJson = latestRosterWriteCall[1] as string;
  existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json') || filePath.includes('mobile-bridge-roster.json'));
  readFileSyncSpy.mockImplementation((filePath: string) => (filePath.includes('mobile-bridge-roster.json') ? rosterJson : identityJson));
}

beforeEach(() => {
  existsSyncSpy.mockReset();
  // No file exists yet by default, so a read throws ENOENT as the real one does.
  readFileSyncSpy.mockReset().mockImplementation(() => {
    throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT', syscall: 'open' });
  });
  writeFileSyncSpy.mockReset();
  mkdirSyncSpy.mockReset();
  unlinkSyncSpy.mockReset();
  existsSyncSpy.mockReturnValue(false); // no identity/roster file exists yet, by default
  mockSafeStorageState.asyncEncryptionAvailable = true;
  fakeTransport.connect.mockClear();
  fakeTransport.send.mockClear();
  fakeTransport.close.mockClear();
  fakeTransport.onFrame.mockClear();
  currentFrameListener = null;
});

describe('MobileBridgeService read paths never create an identity', () => {
  it('getStatus() does not persist an identity when none exists yet', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const status = service.getStatus();

    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(status.identityFingerprint).toBeNull();
    expect(status.pairedDeviceCount).toBe(0);
    expect(status.enabled).toBe(true);
  });

  it('getStatus() reports the bridge as disabled without touching identity state', () => {
    const service = new MobileBridgeService({ enabled: false, relayUrl: '' });
    const status = service.getStatus();

    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(status.enabled).toBe(false);
  });

  it('getStatus() reports relayState "idle" when there are no roster devices to open a session for', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(service.getStatus().relayState).toBe('idle');
  });

  it('listDevices() returns an empty array without persisting an identity when none exists', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const devices = service.listDevices();

    expect(devices).toEqual([]);
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });

  it('revokeDevice() is a no-op without persisting an identity when none exists', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(() => service.revokeDevice('some-device')).not.toThrow();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });

  it('setDeviceCapabilities() throws rather than creating an identity when none exists', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(() => service.setDeviceCapabilities('some-device', ['read-board'])).toThrow(/No such paired device/);
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });

  it('renameDevice() throws rather than creating an identity when none exists', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(() => service.renameDevice('some-device', 'New Name')).toThrow(/No such paired device/);
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });
});

describe('MobileBridgeService.revokeDevice() clears the push registration', () => {
  it('removes the revoked device from the push registration store even when no identity exists', () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    service.pushRegistrations.upsert('device-1', {
      expoPushToken: 'ExponentPushToken[abc]',
      pushKeyHex: 'ab'.repeat(32),
      platform: 'android',
      registeredAt: '2026-01-01T00:00:00.000Z',
    });
    expect(service.pushRegistrations.list()).toHaveLength(1);

    service.revokeDevice('device-1');

    expect(service.pushRegistrations.list()).toEqual([]);
  });
});

describe('MobileBridgeService.startPairing() is the deliberate identity-creation trigger', () => {
  it('creates and persists an identity on the first pairing attempt', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { qrUri } = await service.startPairing();

    expect(writeFileSyncSpy).toHaveBeenCalledTimes(1);
    expect(qrUri.startsWith('kangentic-pair://')).toBe(true);
    expect(fakeTransport.connect).toHaveBeenCalledTimes(1);
  });

  it('throws without creating an identity when the bridge is disabled', async () => {
    const service = new MobileBridgeService({ enabled: false, relayUrl: '' });
    await expect(service.startPairing()).rejects.toThrow(/not enabled/);
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });

  it('refuses to start pairing on an invalid relay URL rather than minting a QR the phone will reject', async () => {
    // This should be unreachable via the real reconcile() call sites (both
    // resolve through resolveRelayUrl() before it reaches config), but a
    // directly-constructed service with a bad URL still must not proceed.
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'ws://not-loopback.example.com' });
    await expect(service.startPairing()).rejects.toThrow(/TLS/);
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(fakeTransport.connect).not.toHaveBeenCalled();
  });
});

describe('MobileBridgeService.startPairing() derives the relay slot id from the pairing token', () => {
  it('passes createTransport a slotId derived from the minted token, never the token bytes verbatim', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { qrPayload } = await service.startPairing();
    const mintedPairingToken = qrPayload.pairingToken;

    // .at(-1), not [0]: createTransport's call history is not cleared between
    // tests in this file, so an earlier test's startPairing() call is still
    // in there. The most recent call is the one this test's startPairing()
    // just made.
    const transportOptions = vi.mocked(createTransport).mock.calls.at(-1)?.[0];
    if (!transportOptions) throw new Error('test setup: createTransport was not called');

    expect(transportOptions.slotId).toBe(derivePairingSlotId(mintedPairingToken));
    // The regression this guards: the slot travels in cleartext in the relay
    // URL's query string while the pairing token is the Noise IKpsk0
    // pre-shared key, so dialing the raw token as the slot id would publish
    // the PSK to every hop that can read a request URI. Asserting the
    // positive derivation above is not enough by itself, since a broken
    // derivation that happened to still differ from the raw hex would slip
    // through it - this assertion is the one that actually catches a revert
    // back to `bytesToHex(token.token)`.
    expect(transportOptions.slotId).not.toBe(bytesToHex(mintedPairingToken));
  });
});

describe('MobileBridgeService.reconcile()', () => {
  it('cancels an in-progress pairing when the bridge is disabled', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    await service.startPairing();
    expect(service.getStatus().pairingInProgress).toBe(true);

    service.reconcile({ enabled: false, relayUrl: '' });

    expect(service.getStatus().pairingInProgress).toBe(false);
    expect(fakeTransport.close).toHaveBeenCalled();
  });
});

describe('MobileBridgeService.startPairing() closes the transport on a failed connect', () => {
  it('closes the transport, clears activePairing, and rethrows when transport.connect() rejects', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    fakeTransport.connect.mockRejectedValueOnce(new Error('relay unreachable'));

    await expect(service.startPairing()).rejects.toThrow(/relay unreachable/);

    expect(fakeTransport.close).toHaveBeenCalledTimes(1);
    expect(service.getStatus().pairingInProgress).toBe(false);
  });
});

describe('MobileBridgeService.startPairing() self-heals a stale in-progress ceremony', () => {
  it('supersedes an in-flight ceremony (closing its transport) instead of throwing, and starts a fresh one', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    await service.startPairing();
    expect(service.getStatus().pairingInProgress).toBe(true);
    fakeTransport.close.mockClear();

    // Simulates "Pair a device" clicked again after the panel was closed
    // mid-ceremony (Part 4's reopen no-op): this must not throw.
    await expect(service.startPairing()).resolves.toBeDefined();

    expect(fakeTransport.close).toHaveBeenCalled();
    expect(service.getStatus().pairingInProgress).toBe(true);
  });
});

describe('MobileBridgeService.startPairing() overlapping-supersede race', () => {
  it('keeps activePairing pointing at the second ceremony when the first ceremony\'s connect() rejects AFTER being superseded', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });

    // Transport A: connect() stays pending until manually rejected, mirroring
    // RelayClient.close() settling a still-in-flight dial (relay-client.ts,
    // pendingDialReject) when call B's cancelPairing() closes it out from
    // under call A.
    let rejectConnectA: ((error: Error) => void) | null = null;
    const transportA = {
      state: 'connecting' as const,
      connect: vi.fn(() => new Promise<void>((_resolve, reject) => { rejectConnectA = reject; })),
      send: vi.fn(),
      close: vi.fn(() => rejectConnectA?.(new Error('closed while dialing'))),
      onFrame: vi.fn(() => () => undefined),
      onStateChange: vi.fn(() => () => undefined),
    };
    // Transport B: connects immediately once call B installs it.
    const transportB = {
      state: 'connected' as const,
      connect: vi.fn(async () => undefined),
      send: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onStateChange: vi.fn(() => () => undefined),
    };
    vi.mocked(createTransport).mockImplementationOnce(() => transportA).mockImplementationOnce(() => transportB);

    // Call A installs activePairing and suspends inside `await
    // transport.connect()` on transportA (everything before that await is
    // synchronous, so this is guaranteed to have happened by the time
    // service.startPairing() returns a pending promise below).
    const callA = service.startPairing();
    // Call B arrives while A is still awaiting connect(): sees a non-null
    // activePairing, cancels A (closing transportA, which rejects A's
    // pending dial), installs its OWN PairingService as activePairing, then
    // its own connect() resolves.
    const callB = service.startPairing();

    await expect(callA).rejects.toThrow(/closed while dialing/);
    await expect(callB).resolves.toBeDefined();

    // The bug this guards: A's rejected-dial catch used to null
    // this.activePairing UNCONDITIONALLY (regardless of what it currently
    // pointed at), orphaning B's live ceremony even though B is the call
    // that actually won the race. getStatus().pairingInProgress reading
    // false here would mean cancelPairing() now no-ops against B and the
    // next startPairing() would leak a second live ceremony alongside it.
    expect(service.getStatus().pairingInProgress).toBe(true);
  });
});

describe('MobileBridgeService pairing ceremony wiring (real crypto over the mocked transport)', () => {
  it('closes the pairing transport once the phone confirm frame auto-enrolls the device, and the device is immediately listed', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { qrPayload } = await service.startPairing();

    const phoneStaticKeyPair = generateX25519KeyPair();
    const phoneHandshake = createPairingInitiatorHandshake({
      localStatic: phoneStaticKeyPair,
      remoteStatic: qrPayload.desktopStaticPublicKey,
      pairingToken: qrPayload.pairingToken,
    });
    const message1 = phoneHandshake.writeMessage(new TextEncoder().encode('Test Phone')).message;
    deliverFrame(message1);

    // The desktop's message 2 reply went out via fakeTransport.send() -
    // read it to complete the phone's own side and derive the confirm cipher.
    const message2 = fakeTransport.send.mock.calls[0]?.[0] as Uint8Array;
    const phoneReadResult = phoneHandshake.readMessage(message2);
    if (!phoneReadResult.split) throw new Error('test setup: phone handshake did not complete');

    fakeTransport.close.mockClear();
    deliverFrame(sealPairingConfirm(phoneReadResult.split[0]));

    // Today's bug fix: the ephemeral pairing transport used to be closed
    // only on cancelled/failed, leaking a live RelayClient reconnecting
    // against a consumed-token slot for the rest of the process's lifetime
    // after every SUCCESSFUL pairing.
    expect(fakeTransport.close).toHaveBeenCalledTimes(1);
    expect(service.getStatus().pairingInProgress).toBe(false);

    // Re-point the mocked filesystem at what confirmSas() just persisted so
    // listDevices() reads it back (loadRoster() gates on existsSync).
    const rosterWriteCall = writeFileSyncSpy.mock.calls.find(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'));
    if (!rosterWriteCall) throw new Error('test setup: the roster was not persisted');
    existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-roster.json'));
    readFileSyncSpy.mockReturnValue(rosterWriteCall[1] as string);

    const devices = service.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].displayName).toBe('Test Phone');
    expect(devices[0].capabilities).toEqual(CAPABILITY_VERBS);
  });
});

// The migration runs inside the one-per-run secure-storage warm-up, which
// attachContext() starts and which loads the PERSISTED identity. So each test
// seeds an identity and roster with one service (the previous run), then boots a
// FRESH service against them (this run), as a real launch does.
function attachMinimalContext(service: InstanceType<typeof MobileBridgeService>): void {
  service.attachContext({ sessionManager: Object.assign(new EventEmitter(), { setMobileTerminalProbe: vi.fn() }), boardEvents: { emitBoardChanged: vi.fn(), onBoardChanged: vi.fn(() => () => {}) } } as never);
}

describe('MobileBridgeService.attachContext() grants new verbs by each phone\'s level', () => {
  it('upgrades a device paired under the old read-only default, before the first reconcile() opens any session', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });

    // Create + persist a real identity the same way a genuine "Pair a
    // device" click would (startPairing() is the only identity-creation
    // trigger), then read it back through the same mocked filesystem to get
    // a real BridgeIdentity this test can sign a legacy roster entry with.
    await previousRunService.startPairing();
    previousRunService.cancelPairing();
    const identityWriteCall = writeFileSyncSpy.mock.calls.find(([filePath]) => (filePath as string).includes('mobile-bridge-identity.json'));
    if (!identityWriteCall) throw new Error('test setup: identity was not persisted');
    const identityJson = identityWriteCall[1] as string;
    existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json'));
    readFileSyncSpy.mockReturnValue(identityJson);
    const identity = await loadBridgeIdentity();
    if (!identity) throw new Error('test setup: could not read back the persisted identity');

    // Seed a "legacy" roster entry: the pre-overhaul read-only default
    // grant, correctly signed with the real identity above.
    writeFileSyncSpy.mockClear();
    addOrReplaceDevice(identity, {
      deviceId: 'legacy-device',
      staticPublicKey: generateX25519KeyPair().publicKey,
      displayName: 'Legacy Phone',
      capabilities: ['read-stream', 'read-board', 'read-diff', 'board-tool-read', 'register-push'],
      expiresAt: null,
    });
    const rosterWriteCall = writeFileSyncSpy.mock.calls.find(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'));
    if (!rosterWriteCall) throw new Error('test setup: the legacy roster entry was not persisted');
    const rosterJson = rosterWriteCall[1] as string;
    existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json') || filePath.includes('mobile-bridge-roster.json'));
    readFileSyncSpy.mockImplementation((filePath: string) => (filePath.includes('mobile-bridge-roster.json') ? rosterJson : identityJson));

    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    attachMinimalContext(service);
    await service.whenStorageReady();

    // Re-point the mock at whatever the migration itself just wrote -
    // otherwise listDevices() below would read back the STALE pre-migration
    // roster JSON captured above, defeating the assertion either way.
    const migratedRosterWriteCall = writeFileSyncSpy.mock.calls
      .filter(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'))
      .at(-1);
    if (!migratedRosterWriteCall) throw new Error('test setup: the migration did not persist a roster update');
    readFileSyncSpy.mockImplementation((filePath: string) =>
      filePath.includes('mobile-bridge-roster.json') ? (migratedRosterWriteCall[1] as string) : identityJson,
    );

    const devices = service.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].deviceId).toBe('legacy-device');
    expect(devices[0].capabilities).toEqual(CAPABILITY_VERBS);

    service.dispose();
    previousRunService.dispose();
  });

  it('does not re-sign a device that already holds the full every-verb capability grant', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    await seedServiceWithOnePairedDevice(previousRunService, {
      deviceId: 'already-full-grant-device',
      capabilities: [...CAPABILITY_VERBS],
    });

    writeFileSyncSpy.mockClear();
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    attachMinimalContext(service);
    await service.whenStorageReady();
    // The warm-up must actually have loaded the seeded identity, or this test
    // passes vacuously with nothing to migrate.
    expect(service.listDevices().map((device) => device.deviceId)).toEqual(['already-full-grant-device']);

    // No roster write at all means grantNewVerbsByLevel() correctly skipped
    // this device instead of re-signing an entry that was already fully granted.
    const rosterWriteCalls = writeFileSyncSpy.mock.calls.filter(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'));
    expect(rosterWriteCalls).toHaveLength(0);

    service.dispose();
    previousRunService.dispose();
  });

  // The bug #1312 fixes: the launch grant used to give every phone every
  // verb again, so a narrowed phone never stayed narrowed.
  it('leaves a View only phone at View only across a relaunch', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    await seedServiceWithOnePairedDevice(previousRunService, {
      deviceId: 'view-only-device',
      capabilities: [...MOBILE_VIEW_VERBS],
      accessLevel: 'view',
    });

    writeFileSyncSpy.mockClear();
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    attachMinimalContext(service);
    await service.whenStorageReady();

    const devices = service.listDevices();
    expect(devices.map((device) => device.deviceId)).toEqual(['view-only-device']);
    expect(devices[0].accessLevel).toBe('view');
    expect(devices[0].capabilities).toEqual(MOBILE_VIEW_VERBS);
    expect(writeFileSyncSpy.mock.calls.filter(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'))).toHaveLength(0);

    service.dispose();
    previousRunService.dispose();
  });

  it('gives a Custom phone nothing it did not have', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    await seedServiceWithOnePairedDevice(previousRunService, {
      deviceId: 'custom-device',
      capabilities: ['read-board', 'move-task'],
      accessLevel: 'custom',
    });

    writeFileSyncSpy.mockClear();
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    attachMinimalContext(service);
    await service.whenStorageReady();

    const devices = service.listDevices();
    expect(devices[0].accessLevel).toBe('custom');
    expect(devices[0].capabilities).toEqual(['read-board', 'move-task']);
    expect(writeFileSyncSpy.mock.calls.filter(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'))).toHaveLength(0);

    service.dispose();
    previousRunService.dispose();
  });
});

describe('MobileBridgeService.setDeviceCapabilities() stores the level and drops what the phone lost', () => {
  const pushRegistration = {
    expoPushToken: 'ExponentPushToken[abc]',
    pushKeyHex: 'ab'.repeat(32),
    platform: 'android' as const,
    registeredAt: '2026-01-01T00:00:00.000Z',
  };

  it('derives View only from an exact View set, and keeps the push registration it still allows', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { identityJson, deviceId } = await seedServiceWithOnePairedDevice(service);
    service.pushRegistrations.upsert(deviceId, pushRegistration);

    service.setDeviceCapabilities(deviceId, [...MOBILE_VIEW_VERBS]);
    rewireReadsToLatestRosterWrite(identityJson);

    expect(service.listDevices()[0].accessLevel).toBe('view');
    expect(service.pushRegistrations.list()).toHaveLength(1);
    service.dispose();
  });

  it('removes the push registration of a phone that loses Notifications, even with no session open', async () => {
    // The push notifier never checks the grant, so a registration left behind
    // would keep pushing to a phone that was told it may not get pushes.
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { identityJson, deviceId } = await seedServiceWithOnePairedDevice(service);
    service.pushRegistrations.upsert(deviceId, pushRegistration);

    service.setDeviceCapabilities(deviceId, ['read-board', 'read-stream']);
    rewireReadsToLatestRosterWrite(identityJson);

    expect(service.listDevices()[0].accessLevel).toBe('custom');
    expect(service.pushRegistrations.list()).toEqual([]);
    service.dispose();
  });

  it('on a connected phone, closes the feeds a lost verb opened, keeps the rest, and tells each watched board', async () => {
    // A subscription opened before the change keeps flowing on its own, since
    // only a new request meets the grant. So a narrowed phone that was
    // watching agent output would keep receiving it until it reconnected.
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId } = await seedServiceWithOnePairedDevice(service);

    // Stand in for an established session and its live subscriptions. The
    // handshake and the handlers that open these are covered elsewhere; what
    // is under test is what setDeviceCapabilities does to them.
    const sentEvents: unknown[] = [];
    const connectedSession = {
      capabilities: new Set<CapabilityVerb>(CAPABILITY_VERBS),
      isEstablished: true,
      sendMessage: (message: unknown) => { sentEvents.push(message); },
    };
    const subscriptions = new SubscriptionRegistry();
    const teardowns = {
      stream: vi.fn(),
      board: vi.fn(),
      diff: vi.fn(),
      terminalSize: vi.fn(),
    };
    subscriptions.set('stream:session-1', teardowns.stream);
    subscriptions.set('board:project-1', teardowns.board);
    subscriptions.set('diff:task-1', teardowns.diff);
    subscriptions.set('terminal-size:session-1', teardowns.terminalSize);
    const internals = service as unknown as {
      sessions: Map<string, unknown>;
      subscriptionsByDevice: Map<string, InstanceType<typeof SubscriptionRegistry>>;
    };
    internals.sessions.set(deviceId, connectedSession);
    internals.subscriptionsByDevice.set(deviceId, subscriptions);

    // Boards only: agent output, changes and terminal input are gone.
    service.setDeviceCapabilities(deviceId, ['read-board']);

    expect([...connectedSession.capabilities]).toEqual(['read-board']);
    expect(subscriptions.keys()).toEqual(['board:project-1']);
    expect(teardowns.stream).toHaveBeenCalledTimes(1);
    expect(teardowns.diff).toHaveBeenCalledTimes(1);
    expect(teardowns.terminalSize).toHaveBeenCalledTimes(1);
    expect(teardowns.board).not.toHaveBeenCalled();
    expect(sentEvents).toEqual([
      { type: 'event', event: { kind: 'board', projectId: 'project-1', payload: { change: 'grant-changed', ids: [] } } },
    ]);

    // Saving the same set again changes nothing, so the phone is not told twice.
    service.setDeviceCapabilities(deviceId, ['read-board']);
    expect(sentEvents).toHaveLength(1);

    internals.sessions.delete(deviceId);
    service.dispose();
  });
});

describe('MobileBridgeService launch grant by level (grantNewVerbsByLevel)', () => {
  const relayUrl = 'wss://relay.example.com';

  /** Seeds one phone in a previous run, boots a fresh service over it, and returns the phone as the next launch left it. */
  async function launchOver(seed: { capabilities: CapabilityVerb[]; accessLevel: MobileAccessLevel }) {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl });
    const { identityJson, deviceId } = await seedServiceWithOnePairedDevice(previousRunService, { deviceId: 'level-device', ...seed });
    writeFileSyncSpy.mockClear();
    const service = new MobileBridgeService({ enabled: true, relayUrl });
    attachMinimalContext(service);
    await service.whenStorageReady();
    if (writeFileSyncSpy.mock.calls.some(([filePath]) => (filePath as string).includes('mobile-bridge-roster.json'))) {
      rewireReadsToLatestRosterWrite(identityJson);
    }
    const device = service.listDevices().find((listed) => listed.deviceId === deviceId);
    if (!device) throw new Error('test setup: the seeded phone is missing after launch');
    service.dispose();
    previousRunService.dispose();
    return device;
  }

  it('gives a View only phone a view verb it is missing', async () => {
    const device = await launchOver({ capabilities: MOBILE_VIEW_VERBS.slice(0, -1), accessLevel: 'view' });

    expect([...device.capabilities].sort()).toEqual([...MOBILE_VIEW_VERBS].sort());
    expect(device.accessLevel).toBe('view');
  });

  it('trims a View only phone that holds a control verb back to exactly the view verbs', async () => {
    const device = await launchOver({ capabilities: [...MOBILE_VIEW_VERBS, 'move-task'], accessLevel: 'view' });

    expect([...device.capabilities].sort()).toEqual([...MOBILE_VIEW_VERBS].sort());
    expect(device.accessLevel).toBe('view');
  });

  it('gives an explicit Full control phone a verb it is missing', async () => {
    const device = await launchOver({ capabilities: CAPABILITY_VERBS.slice(1), accessLevel: 'full' });

    expect([...device.capabilities].sort()).toEqual([...CAPABILITY_VERBS].sort());
    expect(device.accessLevel).toBe('full');
  });

  it('leaves a Custom phone missing a view verb as it is', async () => {
    const device = await launchOver({ capabilities: ['read-board', 'move-task'], accessLevel: 'custom' });

    expect(device.capabilities).toEqual(['read-board', 'move-task']);
    expect(device.accessLevel).toBe('custom');
  });
});

describe('MobileBridgeService.listDevices() reports who added a phone', () => {
  it('reports a plain pairing as not added by the dev rig, and a marked one as added by it', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { identity, identityJson, deviceId } = await seedServiceWithOnePairedDevice(service);
    expect(service.listDevices()[0].addedByDevRig).toBe(false);
    expect(service.listDevices()[0].accessLevel).toBe('full');

    markDevRigDevice(identity, deviceId, 'Dev Rig Phone');
    rewireReadsToLatestRosterWrite(identityJson);

    const [device] = service.listDevices();
    expect(device.addedByDevRig).toBe(true);
    expect(device.displayName).toBe('Dev Rig Phone');
    service.dispose();
  });
});

describe('MobileBridgeService narrowing a connected phone', () => {
  const relayUrl = 'wss://relay.example.com';

  interface FakeSession extends EventEmitter {
    deviceId: string;
    capabilities: Set<CapabilityVerb>;
    isEstablished: boolean;
    connectionState: string;
    transportState: string;
    sendMessage: (message: unknown) => number;
  }

  interface ServiceInternals {
    sessions: Map<string, unknown>;
    subscriptionsByDevice: Map<string, InstanceType<typeof SubscriptionRegistry>>;
    wireSessionListeners: (session: unknown) => void;
  }

  async function connectPhone(subscriptionKeys: string[]) {
    const service = new MobileBridgeService({ enabled: true, relayUrl });
    const { deviceId } = await seedServiceWithOnePairedDevice(service);
    const sentMessages: Array<Record<string, unknown>> = [];
    const session = Object.assign(new EventEmitter(), {
      deviceId,
      capabilities: new Set<CapabilityVerb>(CAPABILITY_VERBS),
      isEstablished: true,
      connectionState: 'connected',
      transportState: 'connected',
      sendMessage: (message: unknown) => {
        sentMessages.push(message as Record<string, unknown>);
        return 0;
      },
    }) as FakeSession;
    const subscriptions = new SubscriptionRegistry();
    const teardowns = new Map<string, ReturnType<typeof vi.fn>>();
    for (const key of subscriptionKeys) {
      const teardown = vi.fn();
      teardowns.set(key, teardown);
      subscriptions.set(key, teardown);
    }
    const internals = service as unknown as ServiceInternals;
    internals.sessions.set(deviceId, session);
    internals.subscriptionsByDevice.set(deviceId, subscriptions);
    const finish = () => {
      internals.sessions.delete(deviceId);
      service.dispose();
    };
    return { service, deviceId, session, sentMessages, subscriptions, teardowns, internals, finish };
  }

  function grantWithout(...lostVerbs: CapabilityVerb[]): CapabilityVerb[] {
    return CAPABILITY_VERBS.filter((verb) => !lostVerbs.includes(verb));
  }

  function boardGrantChangedEvents(sentMessages: Array<Record<string, unknown>>): unknown[] {
    return sentMessages.filter((message) => message.type === 'event');
  }

  it('losing read-board closes the board feed and still tells that board the grant changed', async () => {
    const phone = await connectPhone(['board:project-1']);

    phone.service.setDeviceCapabilities(phone.deviceId, grantWithout('read-board'));

    expect(phone.teardowns.get('board:project-1')).toHaveBeenCalledTimes(1);
    expect(phone.subscriptions.keys()).toEqual([]);
    // The project id was read before the close, or this event would never be sent.
    expect(boardGrantChangedEvents(phone.sentMessages)).toEqual([
      { type: 'event', event: { kind: 'board', projectId: 'project-1', payload: { change: 'grant-changed', ids: [] } } },
    ]);
    phone.finish();
  });

  it('tells a phone watching no board on every project, so getting Boards back reaches it without a reconnect', async () => {
    // A phone that lost read-board earlier has no board feed left, so the
    // watched list is empty. Announcing on that list alone told it nothing.
    const phone = await connectPhone(['stream:session-1']);
    phone.service.attachContext({
      sessionManager: Object.assign(new EventEmitter(), { setMobileTerminalProbe: vi.fn() }),
      boardEvents: { emitBoardChanged: vi.fn(), onBoardChanged: vi.fn(() => () => {}) },
      projectRepo: { list: () => [{ id: 'project-1' }, { id: 'project-2' }] },
    } as never);
    phone.session.capabilities = new Set(grantWithout('read-board'));

    phone.service.setDeviceCapabilities(phone.deviceId, [...CAPABILITY_VERBS]);

    const announcedProjectIds = boardGrantChangedEvents(phone.sentMessages).map(
      (message) => ((message as { event: { projectId: string } }).event.projectId),
    );
    expect(announcedProjectIds.sort()).toEqual(['project-1', 'project-2']);
    expect(phone.teardowns.get('stream:session-1')).not.toHaveBeenCalled();
    phone.finish();
  });

  it('tells every board a phone was watching, once each', async () => {
    const phone = await connectPhone(['board:project-1', 'board:project-2']);

    phone.service.setDeviceCapabilities(phone.deviceId, grantWithout('read-board'));

    const announcedProjectIds = boardGrantChangedEvents(phone.sentMessages).map(
      (message) => ((message as { event: { projectId: string } }).event.projectId),
    );
    expect(announcedProjectIds.sort()).toEqual(['project-1', 'project-2']);
    phone.finish();
  });

  it('losing only move-task closes no feed, and a grant identical to the last sends no event', async () => {
    const phone = await connectPhone(['board:project-1', 'stream:session-1', 'diff:task-1']);

    phone.service.setDeviceCapabilities(phone.deviceId, grantWithout('move-task'));

    for (const teardown of phone.teardowns.values()) expect(teardown).not.toHaveBeenCalled();
    expect(phone.subscriptions.keys().sort()).toEqual(['board:project-1', 'diff:task-1', 'stream:session-1']);
    expect(boardGrantChangedEvents(phone.sentMessages)).toHaveLength(1);

    phone.service.setDeviceCapabilities(phone.deviceId, grantWithout('move-task'));
    expect(boardGrantChangedEvents(phone.sentMessages)).toHaveLength(1);
    phone.finish();
  });

  // The race: a feed handler checks the grant on arrival, then awaits (read-diff's
  // file list, read-stream's seed) before it registers its subscription. A narrowing
  // in that wait finds nothing to close, so the answer path has to close it.
  for (const { verb, key } of [
    { verb: 'read-diff', key: 'diff:task-1' },
    { verb: 'read-stream', key: 'stream:session-1' },
  ] as const) {
    it(`closes a ${verb} feed that opened after the grant was narrowed away, and refuses the request`, async () => {
      const phone = await connectPhone([]);
      let resolveDispatch: (response: CapabilityResponseMessage) => void = () => undefined;
      vi.spyOn(phone.service.capabilityRouter, 'dispatch').mockImplementation(
        () => new Promise<CapabilityResponseMessage>((resolve) => { resolveDispatch = resolve; }),
      );
      phone.internals.wireSessionListeners(phone.session);
      phone.session.emit('message', { type: 'capability-request', requestId: 'request-1', verb, payload: {} });

      phone.service.setDeviceCapabilities(phone.deviceId, grantWithout(verb));
      // The handler gets here after the narrowing and opens its feed.
      const teardown = vi.fn();
      phone.subscriptions.set(key, teardown);
      resolveDispatch({ type: 'capability-response', requestId: 'request-1', ok: true, payload: {} } as unknown as CapabilityResponseMessage);

      await expect.poll(() => phone.sentMessages.some((message) => message.type === 'capability-response')).toBe(true);
      expect(teardown).toHaveBeenCalledTimes(1);
      expect(phone.subscriptions.keys()).toEqual([]);
      expect(phone.sentMessages.filter((message) => message.type === 'capability-response')).toEqual([
        { type: 'capability-response', requestId: 'request-1', ok: false, error: `Device is not authorized for verb: ${verb}`, code: 'not-granted' },
      ]);
      phone.finish();
    });
  }

  it('keeps the original answer of a write verb whose grant was removed mid-flight', async () => {
    const phone = await connectPhone(['board:project-1']);
    const originalResponse = { type: 'capability-response', requestId: 'request-2', ok: true, payload: { moved: true } } as unknown as CapabilityResponseMessage;
    let resolveDispatch: (response: CapabilityResponseMessage) => void = () => undefined;
    vi.spyOn(phone.service.capabilityRouter, 'dispatch').mockImplementation(
      () => new Promise<CapabilityResponseMessage>((resolve) => { resolveDispatch = resolve; }),
    );
    phone.internals.wireSessionListeners(phone.session);
    phone.session.emit('message', { type: 'capability-request', requestId: 'request-2', verb: 'move-task', payload: {} });

    phone.service.setDeviceCapabilities(phone.deviceId, grantWithout('move-task'));
    resolveDispatch(originalResponse);

    await expect.poll(() => phone.sentMessages.some((message) => message.type === 'capability-response')).toBe(true);
    expect(phone.sentMessages.filter((message) => message.type === 'capability-response')).toEqual([originalResponse]);
    expect(phone.teardowns.get('board:project-1')).not.toHaveBeenCalled();
    phone.finish();
  });
});

describe('MobileBridgeService secure-storage warm-up', () => {
  it('reports secure storage unavailable until the warm-up resolves, then the real verdict', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(service.getStatus().secureStorageAvailable).toBe(false);

    await service.whenStorageReady();

    expect(service.getStatus().secureStorageAvailable).toBe(true);
  });

  it('reports secure storage unavailable after the warm-up when safeStorage cannot genuinely encrypt', async () => {
    mockSafeStorageState.asyncEncryptionAvailable = false;
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });

    await service.whenStorageReady();

    expect(service.getStatus().secureStorageAvailable).toBe(false);
  });

  it('loads a persisted identity in the warm-up, so the synchronous readers see it', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { identity, deviceId } = await seedServiceWithOnePairedDevice(previousRunService);

    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    // Before the warm-up nothing has been read, and nothing is created either.
    expect(service.getStatus().identityFingerprint).toBeNull();
    expect(service.listDevices()).toEqual([]);

    await service.whenStorageReady();

    expect(service.getStatus().identityFingerprint).toBe(bytesToHex(identity.staticKeyPair.publicKey));
    expect(service.listDevices().map((device) => device.deviceId)).toEqual([deviceId]);
    previousRunService.dispose();
    service.dispose();
  });

  it('emits stateChanged once the warm-up finishes, so a settings tab that rendered early re-reads', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const stateChangedListener = vi.fn();
    service.on('stateChanged', stateChangedListener);

    await service.whenStorageReady();

    expect(stateChangedListener).toHaveBeenCalledTimes(1);
  });

  it('shares one warm-up between callers', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    expect(service.whenStorageReady()).toBe(service.whenStorageReady());
    await service.whenStorageReady();
  });
});

// runSyncSessions() awaits the warm-up before it diffs the roster and opens a session per paired
// device. attachContext() starts the warm-up and reconcile() requests the sync on the next
// synchronous line, so a dispose() right after lands inside that await, deterministically.
describe('MobileBridgeService session sync across the secure-storage warm-up', () => {
  const relayUrl = 'wss://relay.example.com';

  /** Lets a continuation that must NOT have happened get its chance, since non-occurrence cannot be polled for. */
  function flushPendingWork(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('opens a session transport for each roster device once the warm-up resolves', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl });
    const { deviceId } = await seedServiceWithOnePairedDevice(previousRunService);
    const service = new MobileBridgeService({ enabled: true, relayUrl });
    attachMinimalContext(service);
    const transportsBefore = vi.mocked(createTransport).mock.calls.length;

    service.reconcile({ enabled: true, relayUrl });
    await service.whenStorageReady();
    await flushPendingWork();

    // The control for the next test: with no dispose in the gap, the same setup does open one.
    expect(vi.mocked(createTransport).mock.calls.length).toBe(transportsBefore + 1);
    expect(vi.mocked(createTransport).mock.calls.at(-1)?.[0].logLabel).toBe(deviceId.slice(0, 8));

    service.dispose();
    previousRunService.dispose();
  });

  it('opens no session transport when the service is disposed during the warm-up', async () => {
    const previousRunService = new MobileBridgeService({ enabled: true, relayUrl });
    const { deviceId } = await seedServiceWithOnePairedDevice(previousRunService);
    const service = new MobileBridgeService({ enabled: true, relayUrl });
    attachMinimalContext(service);
    // Snapshot after the seed: seeding calls startPairing(), which creates a pairing transport.
    const transportsBefore = vi.mocked(createTransport).mock.calls.length;

    service.reconcile({ enabled: true, relayUrl });
    service.dispose();
    await service.whenStorageReady();
    // Intentional fixed wait: the assertion below is a non-occurrence, so there is no condition to poll.
    await flushPendingWork();

    expect(vi.mocked(createTransport).mock.calls.length).toBe(transportsBefore);
    // The warm-up did load the seeded identity and roster, so "no transport" is not a broken seed.
    expect(service.listDevices().map((device) => device.deviceId)).toEqual([deviceId]);
    previousRunService.dispose();
  });
});

describe('MobileBridgeService.startPairing() concurrent clicks', () => {
  it('leaves exactly one active ceremony and closes the first one\'s transport when two start together', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    // An identity already exists, as for any pairing after the first: both
    // calls then wait on the same warm-up and resume back to back.
    await seedServiceWithOnePairedDevice(service);

    // A's dial hangs (an unreachable relay), so nothing on A's own path will
    // ever close its transport. Only B superseding it can.
    const transportA = {
      state: 'connecting' as const,
      connect: vi.fn(() => new Promise<void>(() => undefined)),
      send: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onStateChange: vi.fn(() => () => undefined),
    };
    const transportB = {
      state: 'connected' as const,
      connect: vi.fn(async () => undefined),
      send: vi.fn(),
      close: vi.fn(),
      onFrame: vi.fn(() => () => undefined),
      onStateChange: vi.fn(() => () => undefined),
    };
    vi.mocked(createTransport).mockImplementationOnce(() => transportA).mockImplementationOnce(() => transportB);

    // Both calls pass the top-of-function supersede check while activePairing
    // is still null, then both wait on ensureIdentity(). A resumes first,
    // installs its ceremony and parks in connect(); B resumes after it.
    void service.startPairing();
    await expect(service.startPairing()).resolves.toBeDefined();

    // The re-check after ensureIdentity()'s await is what closes A here.
    // Without it B would overwrite activePairing and A's transport would stay
    // open (dialing, or reconnecting) with nothing left that could close it.
    expect(transportA.close).toHaveBeenCalledTimes(1);
    expect(transportB.close).not.toHaveBeenCalled();
    expect(service.getStatus().pairingInProgress).toBe(true);

    service.cancelPairing();
    expect(transportB.close).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  // Creating the identity is async since the safeStorage migration, so two first-ever clicks
  // used to each generate and save a keypair. One ceremony then signed the roster with a key
  // that was not the one on disk, and after a restart the roster failed to verify and the phone
  // was dropped. Concurrent callers now share one creation.
  it('creates ONE identity when the first two pairing clicks race on a fresh install', async () => {
    existsSyncSpy.mockReturnValue(false);
    writeFileSyncSpy.mockClear();
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });

    // The second click supersedes the first ceremony, which rejects as it always has; what
    // matters is which key the surviving ceremony carries.
    const results = await Promise.allSettled([service.startPairing(), service.startPairing()]);
    const surviving = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    expect(surviving).toHaveLength(1);

    const identityWrites = writeFileSyncSpy.mock.calls.filter(([filePath]) =>
      String(filePath).includes('mobile-bridge-identity.json'),
    );
    expect(identityWrites).toHaveLength(1);

    existsSyncSpy.mockImplementation((filePath: string) => filePath.includes('mobile-bridge-identity.json'));
    readFileSyncSpy.mockReturnValue(identityWrites[0][1] as string);
    const persisted = await loadBridgeIdentity();
    expect(persisted).not.toBeNull();
    expect(bytesToHex(surviving[0].qrPayload.desktopStaticPublicKey)).toBe(
      bytesToHex(persisted!.staticKeyPair.publicKey),
    );

    service.cancelPairing();
    service.dispose();
  });
});

function identityWriteCount(): number {
  return writeFileSyncSpy.mock.calls.filter(([filePath]) => String(filePath).includes('mobile-bridge-identity.json')).length;
}

// startPairing() awaits ensureIdentity() (the secure-storage warm-up and, on a fresh install, the
// identity creation) AFTER its enabled check. The bridge can be disabled or shut down during that
// await, and the call used to carry on regardless: a pairing ceremony and a relay transport for a
// bridge that was off. startPairing() runs synchronously up to that first await, so a reconcile()
// or dispose() on the very next line always lands inside it, before any continuation runs. That
// makes the interleaving deterministic without holding any mock pending.
describe('MobileBridgeService.startPairing() re-checks the bridge state after the identity await', () => {
  it('rejects without opening a relay transport when the bridge is disabled during the await', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    // createTransport's call history is not cleared between tests, so compare against a snapshot.
    const transportsBefore = vi.mocked(createTransport).mock.calls.length;

    const pairing = service.startPairing();
    service.reconcile({ enabled: false, relayUrl: '' });

    await expect(pairing).rejects.toThrow('Mobile bridge is not enabled');
    // The check at the top of startPairing() throws this same message. The identity having been
    // created proves the call got past that first gate and through the await, so the rejection
    // came from the re-check.
    expect(identityWriteCount()).toBe(1);
    expect(vi.mocked(createTransport).mock.calls.length).toBe(transportsBefore);
    expect(fakeTransport.connect).not.toHaveBeenCalled();
    expect(service.getStatus().pairingInProgress).toBe(false);
    service.dispose();
  });

  it('rejects without opening a relay transport when the service is disposed during the await', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const transportsBefore = vi.mocked(createTransport).mock.calls.length;

    const pairing = service.startPairing();
    service.dispose();

    await expect(pairing).rejects.toThrow('Mobile bridge service is shutting down');
    // Config is still enabled here, so only the disposed re-check can produce this rejection.
    expect(identityWriteCount()).toBe(1);
    expect(vi.mocked(createTransport).mock.calls.length).toBe(transportsBefore);
    expect(fakeTransport.connect).not.toHaveBeenCalled();
    expect(service.getStatus().pairingInProgress).toBe(false);
  });
});

describe('MobileBridgeService.renameDevice()', () => {
  it('emits stateChanged after a successful rename', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId } = await seedServiceWithOnePairedDevice(service);

    const stateChangedListener = vi.fn();
    service.on('stateChanged', stateChangedListener);
    service.renameDevice(deviceId, 'Renamed Phone');

    expect(stateChangedListener).toHaveBeenCalledTimes(1);
  });

  it('preserves pairedAt across a rename', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId, identityJson } = await seedServiceWithOnePairedDevice(service);
    const originalPairedAt = service.listDevices().find((device) => device.deviceId === deviceId)?.pairedAt;
    if (!originalPairedAt) throw new Error('test setup: seeded device is missing pairedAt');

    service.renameDevice(deviceId, 'Renamed Phone');
    rewireReadsToLatestRosterWrite(identityJson);

    const renamedDevice = service.listDevices().find((device) => device.deviceId === deviceId);
    expect(renamedDevice?.displayName).toBe('Renamed Phone');
    expect(renamedDevice?.pairedAt).toBe(originalPairedAt);
  });
});

describe('MobileBridgeService.renameDevice() sanitizes the renderer-supplied name', () => {
  // Same clamp/filter pairing-service.test.ts pins for the phone-supplied
  // name at pairing time; a rename lands in the exact same signed roster
  // field, so it must not be an unguarded way in.
  it('clamps an overlong rename to 64 characters', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId, identityJson } = await seedServiceWithOnePairedDevice(service);

    service.renameDevice(deviceId, 'a'.repeat(100));
    rewireReadsToLatestRosterWrite(identityJson);

    const renamedDevice = service.listDevices().find((device) => device.deviceId === deviceId);
    expect(renamedDevice?.displayName).toBe('a'.repeat(64));
  });

  it('strips control characters from a rename', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId, identityJson } = await seedServiceWithOnePairedDevice(service);
    // Built via fromCharCode rather than a literal escape in source, so this
    // file's authored text stays free of literal control bytes.
    const bellCharacter = String.fromCharCode(7);

    service.renameDevice(deviceId, `  My${bellCharacter}Phone  `);
    rewireReadsToLatestRosterWrite(identityJson);

    const renamedDevice = service.listDevices().find((device) => device.deviceId === deviceId);
    expect(renamedDevice?.displayName).toBe('MyPhone');
  });

  it('falls back to "Paired Device" for a whitespace-only rename', async () => {
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    const { deviceId, identityJson } = await seedServiceWithOnePairedDevice(service);

    service.renameDevice(deviceId, '   ');
    rewireReadsToLatestRosterWrite(identityJson);

    const renamedDevice = service.listDevices().find((device) => device.deviceId === deviceId);
    expect(renamedDevice?.displayName).toBe('Paired Device');
  });
});

describe('MobileBridgeService.notifyWorkflowComplete()', () => {
  // The service owns no push logic of its own: it hands a finished workflow to
  // the PushNotifier it builds in attachContext(), and has nothing to hand it
  // to before that and after dispose(). The notifier's own sealing, presence
  // and cooldown are pinned in push-notifier.test.ts.
  const finished = { projectId: 'home', workflowId: 'wf-1', title: 'Usage budgets', taskCount: 9 };

  function attachableContext(): never {
    return { sessionManager: Object.assign(new EventEmitter(), { setMobileTerminalProbe: vi.fn() }), boardEvents: { emitBoardChanged: vi.fn(), onBoardChanged: vi.fn(() => () => {}) } } as never;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is a no-op before the context is attached', () => {
    const notifierSpy = vi.spyOn(PushNotifier.prototype, 'notifyWorkflowComplete').mockImplementation(() => {});
    const service = new MobileBridgeService({ enabled: false, relayUrl: 'wss://relay.example.com' });

    expect(() => service.notifyWorkflowComplete(finished)).not.toThrow();

    expect(notifierSpy).not.toHaveBeenCalled();
  });

  it('hands the finished workflow to the notifier once the context is attached', () => {
    const notifierSpy = vi.spyOn(PushNotifier.prototype, 'notifyWorkflowComplete').mockImplementation(() => {});
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    service.attachContext(attachableContext());

    service.notifyWorkflowComplete(finished);

    expect(notifierSpy).toHaveBeenCalledTimes(1);
    expect(notifierSpy).toHaveBeenCalledWith(finished);
    service.dispose();
  });

  it('is a no-op again after the service is disposed', () => {
    const notifierSpy = vi.spyOn(PushNotifier.prototype, 'notifyWorkflowComplete').mockImplementation(() => {});
    const service = new MobileBridgeService({ enabled: true, relayUrl: 'wss://relay.example.com' });
    service.attachContext(attachableContext());
    service.dispose();

    expect(() => service.notifyWorkflowComplete(finished)).not.toThrow();

    expect(notifierSpy).not.toHaveBeenCalled();
  });
});
