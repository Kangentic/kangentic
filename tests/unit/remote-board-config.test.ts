/**
 * Host I/O for a remote project's `kangentic.json`. A failed ask is never
 * missing. The manager's cache sits on top of this; this file holds the
 * helper's own answers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_TEAM_FILE_MAX_BYTES,
  hostTeamFilePath,
  readHostTeamFile,
  setRemoteTeamFileHost,
  writeHostTeamFile,
} from '../../src/main/remote/remote-board-config';
import type { HostFileWrite } from '../../src/main/remote/protocol/messages';

afterEach(() => {
  setRemoteTeamFileHost(null);
});

describe('hostTeamFilePath', () => {
  it('joins the project folder and the team file, stripping a trailing slash', () => {
    expect(hostTeamFilePath('/home/dev/app')).toBe('/home/dev/app/kangentic.json');
    expect(hostTeamFilePath('/home/dev/app/')).toBe('/home/dev/app/kangentic.json');
  });
});

describe('readHostTeamFile', () => {
  it('is unreachable when no host is wired', async () => {
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'unreachable', error: null });
  });

  it('is missing only when the host says the file is not there', async () => {
    setRemoteTeamFileHost({
      readFile: vi.fn(async () => ({ exists: false, content: null })),
      writeFiles: vi.fn(),
    });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'missing' });
  });

  it('is too-large when the host returns exists with no content', async () => {
    const readFile = vi.fn(async () => ({ exists: true, content: null }));
    setRemoteTeamFileHost({ readFile, writeFiles: vi.fn() });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'too-large' });
    expect(readFile).toHaveBeenCalledWith('host-1', '/home/dev/app/kangentic.json', HOST_TEAM_FILE_MAX_BYTES);
  });

  it('returns the host text when the file is there', async () => {
    setRemoteTeamFileHost({
      readFile: vi.fn(async () => ({ exists: true, content: '{"version":1}' })),
      writeFiles: vi.fn(),
    });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'present', content: '{"version":1}' });
  });

  it('is unreachable when the ask throws, never missing', async () => {
    const error = new Error('link is down');
    setRemoteTeamFileHost({
      readFile: vi.fn(async () => { throw error; }),
      writeFiles: vi.fn(),
    });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'unreachable', error });
  });
});

describe('writeHostTeamFile', () => {
  it('is an error when no host is wired', async () => {
    await expect(writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', '{}', null))
      .resolves.toEqual({ status: 'error', error: null });
  });

  it('sends expect and keepExistingMode when replacing a file', async () => {
    const writeFiles = vi.fn(async (_hostId: string, _files: HostFileWrite[]) => ({ written: 1 }));
    setRemoteTeamFileHost({ readFile: vi.fn(), writeFiles });
    await expect(writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', 'new', 'old'))
      .resolves.toBe('written');
    expect(writeFiles).toHaveBeenCalledWith('host-1', [{
      path: '/home/dev/app/kangentic.json',
      content: 'new',
      expect: 'old',
      keepExistingMode: true,
    }]);
  });

  it('omits keepExistingMode when the file must not exist', async () => {
    const writeFiles = vi.fn(async () => ({ written: 1 }));
    setRemoteTeamFileHost({ readFile: vi.fn(), writeFiles });
    await writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', 'new', null);
    expect(writeFiles).toHaveBeenCalledWith('host-1', [{
      path: '/home/dev/app/kangentic.json',
      content: 'new',
      expect: null,
    }]);
  });

  it('returns conflict when the host names this path', async () => {
    setRemoteTeamFileHost({
      readFile: vi.fn(),
      writeFiles: vi.fn(async () => ({ written: 0, conflicts: ['/home/dev/app/kangentic.json'] })),
    });
    await expect(writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', 'new', 'old'))
      .resolves.toBe('conflict');
  });

  it('returns the thrown error, never a silent miss', async () => {
    const error = new Error('link is down');
    setRemoteTeamFileHost({
      readFile: vi.fn(),
      writeFiles: vi.fn(async () => { throw error; }),
    });
    await expect(writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', 'new', null))
      .resolves.toEqual({ status: 'error', error });
  });
});
