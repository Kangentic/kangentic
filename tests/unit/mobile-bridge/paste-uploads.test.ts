/**
 * The text a phone's upload pastes into a session, which has to be what a desktop drop of the same file pastes:
 * the path as the session's agent names it, quoted for its shell, an image given the agent's own image text, one
 * packet per file. Runs `uploadPacketsForSession` over the real shared helpers and the real adapters; only the
 * session's facts and where the upload lives are faked.
 */
import { describe, it, expect } from 'vitest';
import type { StoredCliTarget } from '../../../src/shared/types';
import { uploadPacketsForSession } from '../../../src/main/mobile-bridge/uploads/paste-uploads';
import type { AgentPathOutcome, StagedUpload } from '../../../src/main/mobile-bridge/uploads/upload-store';
import { convertPathForShell } from '../../../src/shared/terminal/terminal-paste';

function upload(localPath: string, mediaType: string): StagedUpload {
  return {
    uploadId: 'id', deviceId: 'device-1', projectId: 'proj-1', projectPath: 'C:\\Users\\dev\\proj', displayName: 'x',
    mediaType, sizeBytes: 1, folderPath: '', localPath, receivedBytes: 1, lastPiece: null, finished: true, pastedAt: null,
  };
}

function sessionFacts(shell: string, options: { agent?: string; cliTarget?: StoredCliTarget | null; bracketed?: boolean | null; permissionPrompt?: boolean } = {}) {
  return {
    getSessionPathContext: () => ({ shell, commandCwd: 'C:\\Users\\dev\\proj', cliTarget: options.cliTarget ?? null, projectId: 'proj-1' }),
    getSessionAgentName: () => options.agent,
    bracketedPasteMode: () => (options.bracketed === undefined ? null : options.bracketed),
    permissionPromptOpen: () => options.permissionPrompt ?? false,
  };
}

const onThisComputer = { agentPathFor: async (staged: StagedUpload): Promise<AgentPathOutcome> => ({ kind: 'path', agentPath: staged.localPath }) };
const LOCAL_PDF = 'C:\\Users\\dev\\proj\\.kangentic\\uploads\\a-b\\my file.pdf';

describe('uploadPacketsForSession', () => {
  it('quotes a Windows path for PowerShell, cmd and Git Bash the way a drop does', async () => {
    const pwsh = await uploadPacketsForSession(sessionFacts('pwsh'), onThisComputer, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32');
    expect(pwsh).toEqual({ kind: 'packets', packets: [`"${LOCAL_PDF}"`], bracketed: true });

    const cmd = await uploadPacketsForSession(sessionFacts('cmd'), onThisComputer, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32');
    expect(cmd).toMatchObject({ packets: [`"${LOCAL_PDF}"`] });

    const bash = await uploadPacketsForSession(sessionFacts('bash'), onThisComputer, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32');
    expect(bash).toMatchObject({ packets: ["'/c/Users/dev/proj/.kangentic/uploads/a-b/my file.pdf'"] });
  });

  it('leaves a path alone on macOS and Linux, single-quoted for a POSIX shell', async () => {
    const posix = await uploadPacketsForSession(sessionFacts('zsh'), onThisComputer, 'sess-1', [upload('/home/dev/proj/.kangentic/uploads/a-b/it\'s.txt', 'text/plain')], 'linux');
    expect(posix).toMatchObject({ packets: ["'/home/dev/proj/.kangentic/uploads/a-b/it'\\''s.txt'"] });
  });

  it('names the path as a WSL distro sees it for an agent running in WSL', async () => {
    const cliTarget: StoredCliTarget = { kind: 'wsl', distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '\\\\wsl.localhost\\Ubuntu\\home\\dev', uncRoot: '\\\\wsl.localhost\\Ubuntu' } as StoredCliTarget;
    const wsl = await uploadPacketsForSession(sessionFacts('wsl', { cliTarget }), onThisComputer, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32');
    expect(wsl).toMatchObject({ packets: ["'/mnt/c/Users/dev/proj/.kangentic/uploads/a-b/my file.pdf'"] });
  });

  it('pastes the host\'s copy for an agent on an SSH host, and nothing when the copy failed', async () => {
    const cliTarget: StoredCliTarget = { kind: 'ssh', hostId: 'h1', home: '/home/dev', shellName: 'bash', localHome: '', roots: [{ local: 'C:\\Users\\dev\\proj', host: '/home/dev/proj' }] };
    const onHost = { agentPathFor: async (): Promise<AgentPathOutcome> => ({ kind: 'path', agentPath: '/home/dev/proj/.kangentic/uploads/a-b/my file.pdf' }) };
    const ssh = await uploadPacketsForSession(sessionFacts('bash', { cliTarget }), onHost, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32');
    expect(ssh).toMatchObject({ packets: ["'/home/dev/proj/.kangentic/uploads/a-b/my file.pdf'"] });

    const failed = { agentPathFor: async (): Promise<AgentPathOutcome> => ({ kind: 'not-on-host', reason: 'host is not connected' }) };
    expect(await uploadPacketsForSession(sessionFacts('bash', { cliTarget }), failed, 'sess-1', [upload(LOCAL_PDF, 'application/pdf')], 'win32'))
      .toEqual({ kind: 'not-on-host', reason: 'host is not connected' });
  });

  it('gives an image the agent attaches its bare path, and one it cannot its reference text', async () => {
    const png = upload('/home/dev/proj/.kangentic/uploads/a-b/shot.png', 'image/png');
    const bmp = upload('/home/dev/proj/.kangentic/uploads/a-b/shot.bmp', 'image/bmp');
    const claude = await uploadPacketsForSession(sessionFacts('bash', { agent: 'claude' }), onThisComputer, 'sess-1', [png, bmp], 'linux');
    expect(claude).toMatchObject({
      packets: [
        '/home/dev/proj/.kangentic/uploads/a-b/shot.png ',
        'Read this image: /home/dev/proj/.kangentic/uploads/a-b/shot.bmp ',
      ],
    });
  });

  it('brackets when the program turned bracketed paste on and when that is unknown, and pastes nothing when it turned it off', async () => {
    // An agent turns bracketed paste off while a permission prompt or a dialog has focus: a path typed raw
    // there, digits and all, could answer it.
    const pdf = upload('/tmp/a.pdf', 'application/pdf');
    expect(await uploadPacketsForSession(sessionFacts('bash', { bracketed: false }), onThisComputer, 'sess-1', [pdf], 'linux')).toEqual({ kind: 'paste-mode-off' });
    expect(await uploadPacketsForSession(sessionFacts('bash', { bracketed: true }), onThisComputer, 'sess-1', [pdf], 'linux')).toMatchObject({ bracketed: true });
    expect(await uploadPacketsForSession(sessionFacts('bash'), onThisComputer, 'sess-1', [pdf], 'linux')).toMatchObject({ bracketed: true });
  });

  it('pastes nothing when bracketed paste turns off while the host copy is still being awaited', async () => {
    let bracketed: boolean | null = true;
    const facts = { ...sessionFacts('bash'), bracketedPasteMode: () => bracketed };
    let asked = 0;
    const flipsWhileCopying = {
      agentPathFor: async (staged: StagedUpload): Promise<AgentPathOutcome> => {
        asked += 1;
        // An agent opens a prompt while the copy to the host runs.
        bracketed = false;
        return { kind: 'path', agentPath: staged.localPath };
      },
    };
    expect(await uploadPacketsForSession(facts, flipsWhileCopying, 'sess-1', [upload('/tmp/a.pdf', 'application/pdf')], 'linux')).toEqual({ kind: 'paste-mode-off' });
    expect(asked).toBe(1);
  });

  it('pastes nothing while a permission prompt is open, whatever bracketed paste reads', async () => {
    // Claude Code 2.1.333 kept bracketed paste on (or never reported it off) with an approval open, and the
    // approval swallowed the paste.
    const pdf = upload('/tmp/a.pdf', 'application/pdf');
    expect(await uploadPacketsForSession(sessionFacts('bash', { bracketed: true, permissionPrompt: true }), onThisComputer, 'sess-1', [pdf], 'linux')).toEqual({ kind: 'permission-prompt' });
    expect(await uploadPacketsForSession(sessionFacts('bash', { permissionPrompt: true }), onThisComputer, 'sess-1', [pdf], 'linux')).toEqual({ kind: 'permission-prompt' });
  });

  it('pastes nothing when a permission prompt opens while the host copy is still being awaited', async () => {
    let promptOpen = false;
    const facts = { ...sessionFacts('bash', { bracketed: true }), permissionPromptOpen: () => promptOpen };
    const opensWhileCopying = {
      agentPathFor: async (staged: StagedUpload): Promise<AgentPathOutcome> => {
        promptOpen = true;
        return { kind: 'path', agentPath: staged.localPath };
      },
    };
    expect(await uploadPacketsForSession(facts, opensWhileCopying, 'sess-1', [upload('/tmp/a.pdf', 'application/pdf')], 'linux')).toEqual({ kind: 'permission-prompt' });
  });

  it('quotes for the host\'s shell on an SSH host, not this computer\'s', async () => {
    const cliTarget: StoredCliTarget = { kind: 'ssh', hostId: 'h1', home: '/home/dev', shellName: 'fish', localHome: '', roots: [{ local: 'C:\\Users\\dev\\proj', host: '/home/dev/proj' }] };
    const onHost = { agentPathFor: async (): Promise<AgentPathOutcome> => ({ kind: 'path', agentPath: "/home/dev/proj/it's.txt" }) };
    const outcome = await uploadPacketsForSession(sessionFacts('pwsh', { cliTarget }), onHost, 'sess-1', [upload(LOCAL_PDF, 'text/plain')], 'win32');
    expect(outcome).toMatchObject({ packets: ["'/home/dev/proj/it\\'s.txt'"] });
  });
});

describe('convertPathForShell (shared with the renderer\'s drop)', () => {
  it('converts only on Windows, and only for a Unix-like shell other than nushell', () => {
    expect(convertPathForShell('C:\\a\\b.txt', 'bash', 'win32')).toBe('/c/a/b.txt');
    expect(convertPathForShell('C:\\a\\b.txt', 'wsl.exe', 'win32')).toBe('/mnt/c/a/b.txt');
    expect(convertPathForShell('C:\\a\\b.txt', 'nu', 'win32')).toBe('C:\\a\\b.txt');
    expect(convertPathForShell('C:\\a\\b.txt', 'pwsh', 'win32')).toBe('C:\\a\\b.txt');
    expect(convertPathForShell('C:\\a\\b.txt', 'bash', 'darwin')).toBe('C:\\a\\b.txt');
  });
});
