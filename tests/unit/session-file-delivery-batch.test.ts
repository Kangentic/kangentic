/**
 * deliverSessionFiles with several files (#1457). What an owner loses without these: a message with
 * ten images that waits ten times on a slow host link, and capture files left behind when one write
 * of the batch fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const host = vi.hoisted(() => ({
  id: null as string | null,
  copyCalls: [] as Array<{ localPaths: string[]; waitMs: number | undefined }>,
  failureFor: null as string | null,
}));
vi.mock('../../src/main/remote/host-paths', () => ({
  agentPathsForProjectPath: () => ({ hostId: host.id, toAgent: (localPath: string) => `/srv/app/${localPath.split(/[\\/]/).pop()}` }),
}));
vi.mock('../../src/main/remote/host-attachments', () => ({
  copyAttachmentsToHost: async (_projectPath: string, localPaths: string[], _signal: unknown, waitMs: number | undefined) => {
    host.copyCalls.push({ localPaths: [...localPaths], waitMs });
    const dropped = host.failureFor;
    return localPaths
      .filter((localPath) => dropped !== null && localPath.endsWith(dropped))
      .map((localPath) => ({ hostPath: `/srv/app/${localPath.split(/[\\/]/).pop()}`, reason: 'The host is not connected.' }));
  },
}));
vi.mock('../../src/main/remote/host-transfer', () => ({ hostAccessFor: () => null }));

import { deliverSessionFiles } from '../../src/main/ipc/helpers/session-file-delivery';

describe('several files delivered to one session', () => {
  let root: string;
  const sessionId = '0a1b2c3d-0000-4000-8000-000000000003';
  const capturesOf = (): string => path.join(root, '.kangentic', 'sessions', sessionId, 'captures');
  const target = (): { projectPath: string; sessionId: string; agentCwd: string } => ({ projectPath: root, sessionId, agentCwd: root });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-session-batch-'));
    host.id = 'host-1';
    host.copyCalls.length = 0;
    host.failureFor = null;
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  it('share one copy to the host, so they share one wait', async () => {
    const outcomes = await deliverSessionFiles(target(), [
      { name: 'one.png', content: Buffer.from('1') },
      { name: 'two.png', content: Buffer.from('2') },
      { name: 'three.png', content: Buffer.from('3') },
    ]);
    expect(host.copyCalls).toHaveLength(1);
    expect(host.copyCalls[0].localPaths.map((localPath) => path.basename(localPath))).toEqual(['one.png', 'two.png', 'three.png']);
    expect(host.copyCalls[0].waitMs).toBeGreaterThan(0);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['delivered', 'delivered', 'delivered']);
  });

  it('keep the files the host took when it did not take one, in the files\' order', async () => {
    host.failureFor = 'two.png';
    const outcomes = await deliverSessionFiles(target(), [
      { name: 'one.png', content: Buffer.from('1') },
      { name: 'two.png', content: Buffer.from('2') },
    ]);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['delivered', 'not-on-host']);
    expect(fs.readdirSync(capturesOf())).toEqual(['one.png']);
  });

  it('remove every file already written, and rethrow, when one local write fails', async () => {
    host.id = null;
    const missing = path.join(root, 'gone-source.png');
    const caught = await deliverSessionFiles(target(), [
      { name: 'one.png', content: Buffer.from('1') },
      { name: 'two.png', content: Buffer.from('2') },
      { name: 'three.png', content: { copyOf: missing } },
    ]).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(fs.readdirSync(capturesOf())).toEqual([]);
    expect(host.copyCalls).toEqual([]);
  });
});
