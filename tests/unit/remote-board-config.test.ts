/**
 * Host I/O for a remote project's `kangentic.json`. A failed ask is never
 * missing. The manager's cache sits on top of this; this file holds the
 * helper's own answers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RemoteLink } from '../../src/main/remote/link/remote-link';
import { dialHelper, makeHelperRig, settle } from './helpers/remote-link-rig';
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
      .resolves.toEqual({ status: 'unreachable' });
  });

  it('is missing only when the host says the file is not there', async () => {
    setRemoteTeamFileHost({
      readFile: vi.fn(async () => ({ exists: false, content: null })),
      writeFiles: vi.fn(),
    });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'missing' });
  });

  it('is too-large when the reply reaches the cap, which is how the helper cuts a file short', async () => {
    // The helper returns the first maxBytes bytes as text and says nothing
    // more, so a reply of exactly the cap is the only sign of a cut.
    const readFile = vi.fn(async () => ({ exists: true, content: 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES) }));
    setRemoteTeamFileHost({ readFile, writeFiles: vi.fn() });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'too-large' });
    expect(readFile).toHaveBeenCalledWith('host-1', '/home/dev/app/kangentic.json', HOST_TEAM_FILE_MAX_BYTES);
  });

  it('is too-large when the cut lands inside a character', async () => {
    // Two bytes of a three-byte character decode to U+FFFD, three bytes, so
    // the text is never shorter than the cap in bytes.
    const cut = Buffer.concat([
      Buffer.from('x'.repeat(HOST_TEAM_FILE_MAX_BYTES - 2)),
      Buffer.from('€').subarray(0, 2),
    ]).toString('utf8');
    setRemoteTeamFileHost({ readFile: vi.fn(async () => ({ exists: true, content: cut })), writeFiles: vi.fn() });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'too-large' });
  });

  it('is present one byte under the cap', async () => {
    const content = 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES - 1);
    setRemoteTeamFileHost({ readFile: vi.fn(async () => ({ exists: true, content })), writeFiles: vi.fn() });
    await expect(readHostTeamFile('host-1', '/home/dev/app/kangentic.json'))
      .resolves.toEqual({ status: 'present', content });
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

/**
 * What a user loses if this breaks: a team board file over the cap is cut short by the helper
 * with no sign. Read as whole, the apply would drop the columns past the cut and the next
 * export would write that shortened board over the teammates' file on the host.
 *
 * Runs the helper's real readFile over a real link, so the cut the helper makes is the one
 * `readHostTeamFile` has to recognize.
 */
describe('readHostTeamFile through the real helper', () => {
  it('answers too-large for a file over the cap and present for one under it', async () => {
    vi.useFakeTimers();
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-team-read-')));
    const helperRig = makeHelperRig(2, { homeDirectory: home, baseEnv: { HOME: '/home/dev', PATH: '/usr/bin' } });
    const link = new RemoteLink({
      identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
      connect: async () => dialHelper(helperRig),
      reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
    });
    link.start();
    try {
      await settle();
      setRemoteTeamFileHost({
        readFile: (_hostId, filePath, maxBytes) => link.requestHelper('readFile', { path: filePath, maxBytes }),
        writeFiles: vi.fn(),
      });
      const oversized = path.join(home, 'oversized.json');
      fs.writeFileSync(oversized, 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES + 1));
      const oversizedRead = readHostTeamFile('host-1', oversized);
      await settle();
      expect(await oversizedRead).toEqual({ status: 'too-large' });

      const whole = path.join(home, 'whole.json');
      const wholeText = 'x'.repeat(HOST_TEAM_FILE_MAX_BYTES - 1);
      fs.writeFileSync(whole, wholeText);
      const wholeRead = readHostTeamFile('host-1', whole);
      await settle();
      expect(await wholeRead).toEqual({ status: 'present', content: wholeText });
    } finally {
      link.stop();
      helperRig.helper.dispose();
      vi.useRealTimers();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('writeHostTeamFile', () => {
  it('is an error when no host is wired', async () => {
    await expect(writeHostTeamFile('host-1', '/home/dev/app/kangentic.json', '{}', null))
      .resolves.toEqual({ status: 'error' });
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
