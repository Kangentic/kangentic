import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  machineId: vi.fn(),
}));

vi.mock('../../src/main/analytics/machine-id', () => ({
  readHashedMachineId: mocks.machineId,
}));

// umami.ts imports Electron's net for postToUmami, which these tests never call.
vi.mock('electron', () => ({ net: { request: vi.fn() } }));

import { deriveClientId, resolveClientId } from '../../src/main/analytics/client-id';
import { buildUmamiPayload } from '../../src/main/analytics/umami';

describe('deriveClientId', () => {
  it('is deterministic for the same machine id and home dir', () => {
    const first = deriveClientId('machine-a', '/home/alice');
    const second = deriveClientId('machine-a', '/home/alice');
    expect(first).toBe(second);
  });

  it('produces a 64-char lowercase hex digest', () => {
    expect(deriveClientId('machine-a', '/home/alice')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs across home directories on the same machine (per-user uniqueness)', () => {
    const alice = deriveClientId('machine-a', '/home/alice');
    const bob = deriveClientId('machine-a', '/home/bob');
    expect(alice).not.toBe(bob);
  });

  it('differs across machine ids for the same home dir', () => {
    const onMachineA = deriveClientId('machine-a', '/home/alice');
    const onMachineB = deriveClientId('machine-b', '/home/alice');
    expect(onMachineA).not.toBe(onMachineB);
  });
});

describe('resolveClientId', () => {
  let tempDir: string;
  let cacheFilePath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-id-test-'));
    cacheFilePath = path.join(tempDir, 'analytics-client-id.json');
    mocks.machineId.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('derives the first 32 characters of the digest from the machine id and caches them', async () => {
    mocks.machineId.mockResolvedValue('hashed-machine-id');

    const clientId = await resolveClientId('/home/alice', cacheFilePath);

    expect(clientId).toBe(deriveClientId('hashed-machine-id', '/home/alice').slice(0, 32));
    expect(clientId).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(fs.readFileSync(cacheFilePath, 'utf-8'))).toEqual({ clientId });
  });

  it('reads a 64-character cache back as its first 32, the same id a fresh derive gives that install', async () => {
    const fullDigest = deriveClientId('hashed-machine-id', '/home/alice');
    fs.writeFileSync(cacheFilePath, JSON.stringify({ clientId: fullDigest }));

    const fromOldCache = await resolveClientId('/home/alice', cacheFilePath);
    expect(fromOldCache).toBe(fullDigest.slice(0, 32));
    expect(mocks.machineId).not.toHaveBeenCalled();

    fs.rmSync(cacheFilePath, { force: true });
    mocks.machineId.mockResolvedValue('hashed-machine-id');
    expect(await resolveClientId('/home/alice', cacheFilePath)).toBe(fromOldCache);
  });

  it('reads an older random fallback cache (a dashed UUID) back as its first 32 characters, dashes kept', async () => {
    const dashedUuid = '123e4567-e89b-12d3-a456-426614174000';
    fs.writeFileSync(cacheFilePath, JSON.stringify({ clientId: dashedUuid }));

    const clientId = await resolveClientId('/home/alice', cacheFilePath);

    expect(clientId).toBe('123e4567-e89b-12d3-a456-42661417');
    expect(mocks.machineId).not.toHaveBeenCalled();
  });

  it('sends Umami the 32-character id as its visitor id', async () => {
    mocks.machineId.mockResolvedValue('hashed-machine-id');
    const clientId = await resolveClientId('/home/alice', cacheFilePath);

    const payload = buildUmamiPayload({ clientId, version: '0.70.0', language: 'en-US' }, 'app_launch', { clientId });

    expect(payload.id).toHaveLength(32);
    expect(payload.id).toBe(clientId);
  });

  it('returns the cached id without re-deriving on a second call', async () => {
    mocks.machineId.mockResolvedValue('hashed-machine-id');
    const first = await resolveClientId('/home/alice', cacheFilePath);

    mocks.machineId.mockClear();
    const second = await resolveClientId('/home/alice', cacheFilePath);

    expect(second).toBe(first);
    expect(mocks.machineId).not.toHaveBeenCalled();
  });

  it('falls back to a random 32-hex id (a UUID without its dashes) when the machine-id source is unavailable', async () => {
    mocks.machineId.mockRejectedValue(new Error('no machine id source'));

    const clientId = await resolveClientId('/home/alice', cacheFilePath);

    expect(clientId).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(fs.readFileSync(cacheFilePath, 'utf-8'))).toEqual({ clientId });
  });

  it('falls back to a random id when the machine id read hangs past the 3000ms timeout, without waiting for it to ever settle', async () => {
    // The read never resolves or rejects on its own (simulates a hung
    // subprocess, e.g. reg.exe or ioreg blocked by AV or a locked-down
    // environment, or a pty host that never answers). Only the internal
    // `withTimeout` race should be able to unblock resolveClientId here.
    mocks.machineId.mockReturnValue(new Promise<string>(() => {}));

    vi.useFakeTimers();
    try {
      const pending = resolveClientId('/home/alice', cacheFilePath);

      // Advance exactly to the documented MACHINE_ID_TIMEOUT_MS boundary so
      // this test is falsifiable against a regression that widens or removes
      // the timeout (a change back to a bare `await readHashedMachineId()` would leave
      // `pending` unresolved forever and this awaited assertion would hang
      // until vitest's own test timeout fails the test).
      await vi.advanceTimersByTimeAsync(3000);
      const clientId = await pending;

      expect(clientId).toMatch(/^[0-9a-f]{32}$/);
      expect(JSON.parse(fs.readFileSync(cacheFilePath, 'utf-8'))).toEqual({ clientId });
    } finally {
      vi.useRealTimers();
    }
  });
});
