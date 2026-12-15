import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const host = vi.hoisted(() => ({
  id: null as string | null,
  copied: [] as string[],
  failure: null as string | null,
}));
vi.mock('../../src/main/remote/host-paths', () => ({
  agentPathsForProjectPath: () => ({ hostId: host.id, toAgent: (localPath: string) => `/srv/app/${localPath.split(/[\\/]/).pop()}` }),
}));
vi.mock('../../src/main/remote/host-attachments', () => ({
  copyAttachmentsToHost: async (_projectPath: string, localPaths: string[]) => {
    host.copied.push(...localPaths);
    const reason = host.failure;
    return reason ? localPaths.map((localPath) => ({ hostPath: `/srv/app/${localPath.split(/[\\/]/).pop()}`, reason })) : [];
  },
}));
vi.mock('../../src/main/remote/host-transfer', () => ({ hostAccessFor: () => null }));

import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { copyFileToSessionHost } from '../../src/main/ipc/helpers/session-file-delivery';

describe('a file pasted or dropped on a terminal', () => {
  let root: string;
  let dropped: string;
  const sessionId = '0a1b2c3d-0000-4000-8000-000000000001';
  const contextFor = () => ({
    sessionManager: { getSessionPathContext: () => ({ projectId: 'project-1', commandCwd: root, shell: '/bin/bash' }) },
    projectRepo: { getById: () => ({ path: root }) },
  }) as unknown as Parameters<typeof copyFileToSessionHost>[0];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-session-file-'));
    dropped = path.join(root, 'shot one.png');
    fs.writeFileSync(dropped, 'png-bytes');
    host.id = 'host-1';
    host.copied.length = 0;
    host.failure = null;
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  it('is copied to the host a remote session runs on, and named by its path there', async () => {
    const file = await copyFileToSessionHost(contextFor(), sessionId, dropped);
    expect(host.copied).toHaveLength(1);
    expect(fs.readFileSync(host.copied[0], 'utf8')).toBe('png-bytes');
    expect(file?.path).toMatch(/^\/srv\/app\/\d+-shot one\.png$/);
    // The host's shell decides the quoting, not this computer's.
    expect(file?.shellName).toBe('/bin/bash');
  });

  it('is not copied for a session on this computer', async () => {
    host.id = null;
    expect(await copyFileToSessionHost(contextFor(), sessionId, dropped)).toBeNull();
    expect(host.copied).toEqual([]);
  });

  it('is refused with the host\'s reason when the copy did not land, and leaves no copy behind', async () => {
    host.failure = 'The host is not connected.';
    const caught = await copyFileToSessionHost(contextFor(), sessionId, dropped).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RefusalError);
    expect((caught as RefusalError).message).toBe('The host is not connected.');
    expect(fs.existsSync(host.copied[0])).toBe(false);
  });

  it('is refused over 50 MB, before anything is copied', async () => {
    // Set the length without writing the bytes: only the size is read before the refusal.
    fs.truncateSync(dropped, 50 * 1024 * 1024 + 1);
    await expect(copyFileToSessionHost(contextFor(), sessionId, dropped)).rejects.toThrow('The file is over 50 MB.');
    expect(host.copied).toEqual([]);
  });

  it('is refused when it is a folder or is gone', async () => {
    await expect(copyFileToSessionHost(contextFor(), sessionId, root)).rejects.toThrow('Only files can be copied to the host.');
    await expect(copyFileToSessionHost(contextFor(), sessionId, path.join(root, 'gone.png'))).rejects.toThrow('The file could not be read.');
  });
});
