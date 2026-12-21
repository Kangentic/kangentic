/**
 * The images an Artifacts message could not carry (#1457). What an owner loses without these: an
 * image dropped without a word, so the agent answers a message that does not show what they meant,
 * or capture files left on the host after a paste that never went in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/main/db/database', () => ({ getProjectDb: () => ({}), getExistingProjectDb: () => null }));
vi.mock('../../src/main/db/repositories/sent-session-message-repository', () => ({
  SentSessionMessageRepository: class { listHeldForTask(): [] { return []; } },
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({
  holdTaskMessage: () => ({ status: 'held' }),
}));
const remote = vi.hoisted(() => ({ isRemote: false, notTaken: [] as string[] }));
vi.mock('../../src/main/remote/host-paths', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/remote/host-paths')>();
  return {
    ...original,
    agentPathsForProjectPath: (projectPath: string) => (remote.isRemote
      ? { hostId: 'host-1', toAgent: (localPath: string) => `/srv/app/${localPath.split(/[\\/]/).pop()}` } as ReturnType<typeof original.agentPathsForProjectPath>
      : original.agentPathsForProjectPath(projectPath)),
  };
});
vi.mock('../../src/main/remote/host-attachments', () => ({
  copyAttachmentsToHost: async (_projectPath: string, localPaths: string[]) => localPaths
    .filter((localPath) => remote.notTaken.some((name) => localPath.includes(name)))
    .map((localPath) => ({ hostPath: `/srv/app/${localPath.split(/[\\/]/).pop()}`, reason: 'The host is not connected.' })),
}));
vi.mock('../../src/main/remote/host-transfer', () => ({ hostAccessFor: () => null }));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pastedImageTempDir } from '../../src/main/ipc/helpers/clipboard-image';
import { sendArtifactMessage, type ArtifactDeliveryScope } from '../../src/main/artifacts/local/artifact-delivery';
import { MAX_MESSAGE_IMAGES } from '../../src/shared/artifacts/local-artifacts';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { LocalArtifact } from '../../src/shared/types';

const artifact: LocalArtifact = {
  id: 'artifact-1', taskId: 'task-1', name: 'Pricing page', kind: 'page', original: null,
  versions: [{ number: 1, savedAt: '2026-01-01T00:00:00.000Z', bytes: 10 }], nextVersion: 2,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('images the message could not carry', () => {
  const sessionId = '0a1b2c3d-0000-4000-8000-000000000004';
  let root: string;
  let projectPath: string;
  let pasteFails: boolean;
  let pasted: string[];
  let held: boolean;

  const capturesOf = (): string => path.join(projectPath, '.kangentic', 'sessions', sessionId, 'captures');
  const saved = (name: string): string => {
    const filePath = path.join(pastedImageTempDir(), name);
    fs.writeFileSync(filePath, name);
    return filePath;
  };
  const context = (): IpcContext => ({
    configManager: { load: () => ({ artifacts: { designGuideChanges: [] } }) },
    sessionManager: {
      getSessionAgentName: () => undefined,
      getSession: () => undefined,
      getSessionCommandCwd: () => undefined,
      findLiveSessionByTaskId: () => undefined,
    },
    terminalSubmit: {
      submitContent: async (_session: string, payload: string) => {
        pasted.push(payload);
        if (pasteFails) throw new Error('the terminal closed');
      },
    },
  }) as unknown as IpcContext;
  const scope = (taskId: string): ArtifactDeliveryScope => ({
    projectId: 'project-1', projectPath, taskId,
    designAgentSession: () => Promise.resolve(held ? null : sessionId),
    store: {
      location: 'local',
      get: async () => artifact,
      contentFolder: (_task: string, artifactId: string, version: number | 'original') => `/artifacts/${artifactId}/v${version}`,
      readFile: async () => null,
      addPendingPrompt: async () => {},
      dropPendingPrompt: async () => {},
    } as unknown as ArtifactDeliveryScope['store'],
  });
  const withNotes = (images: Array<{ number: number; path: string }>) => ({
    kind: 'notes', artifactId: 'artifact-1', version: 1, notes: [{ number: 1, text: 'bluer', board: null }], images,
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-delivery-not-sent-'));
    projectPath = path.join(root, 'project');
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
    fs.mkdirSync(pastedImageTempDir(), { recursive: true });
    remote.isRemote = false;
    remote.notTaken = [];
    pasteFails = false;
    pasted = [];
    held = false;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it('is reported by its number when the host did not take it, and the message still goes with the others', async () => {
    remote.isRemote = true;
    remote.notTaken = ['artifact-image-1-'];
    const result = await sendArtifactMessage(context(), scope('task-host-images'), withNotes([
      { number: 1, path: saved('pasted-image-1-0.png') },
      { number: 2, path: saved('pasted-image-2-0.png') },
    ]));
    expect(result).toEqual({ outcome: 'sent', sessionId, imagesNotSent: [1] });
    expect(pasted[0]).toContain('Image 2: @/srv/app/');
    expect(pasted[0]).not.toContain('Image 1: @');
    expect(pasted[0]).toContain('bluer');
  });

  it('is reported by its number when its path is not a pasted image, and the message still goes', async () => {
    const outside = path.join(root, 'secret.png');
    fs.writeFileSync(outside, 'secret');
    const result = await sendArtifactMessage(context(), scope('task-outside-images'), withNotes([
      { number: 1, path: outside },
      { number: 2, path: saved('pasted-image-2-0.png') },
    ]));
    expect(result).toEqual({ outcome: 'sent', sessionId, imagesNotSent: [1] });
    expect(pasted[0]).toContain('Image 2: @');
    expect(pasted[0]).not.toContain('secret');
  });

  it('is reported by its number when it is past the most images one message takes', async () => {
    const images = Array.from({ length: MAX_MESSAGE_IMAGES + 1 }, (_unused, index) => ({ number: index + 1, path: saved(`pasted-image-${index + 1}-0.png`) }));
    const result = await sendArtifactMessage(context(), scope('task-too-many-images'), withNotes(images));
    expect(result).toEqual({ outcome: 'sent', sessionId, imagesNotSent: [MAX_MESSAGE_IMAGES + 1] });
    expect(pasted[0]).toContain(`Image ${MAX_MESSAGE_IMAGES}: @`);
    expect(pasted[0]).not.toContain(`Image ${MAX_MESSAGE_IMAGES + 1}: @`);
  });

  it('is reported when the message is held, one that is not a pasted image and one past the most alike', async () => {
    held = true;
    const outside = path.join(root, 'secret.png');
    fs.writeFileSync(outside, 'secret');
    const images = [
      { number: 1, path: outside },
      ...Array.from({ length: MAX_MESSAGE_IMAGES }, (_unused, index) => ({ number: index + 2, path: saved(`pasted-image-${index + 2}-0.png`) })),
    ];
    const result = await sendArtifactMessage(context(), scope('task-held-refused-images'), withNotes(images));
    expect(result.outcome).toBe('held');
    // Every image waits in the box: the one refused, the ones read, and the one past the cap.
    expect([...(result.imagesNotSent ?? [])].sort((first, second) => first - second))
      .toEqual(Array.from({ length: MAX_MESSAGE_IMAGES + 1 }, (_unused, index) => index + 1));
  });

  it('is removed again, with the capture, when the paste fails', async () => {
    pasteFails = true;
    const capturePngBase64 = Buffer.from('png-bytes').toString('base64');
    await expect(sendArtifactMessage(context(), scope('task-paste-lost-images'), {
      ...withNotes([{ number: 1, path: saved('pasted-image-1-0.png') }, { number: 2, path: saved('pasted-image-2-0.png') }]),
      capturePngBase64,
    })).rejects.toThrow('the terminal closed');
    expect(fs.readdirSync(capturesOf())).toEqual([]);
  });
});
