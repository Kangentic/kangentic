import { beforeEach, describe, expect, it, vi } from 'vitest';
import { terminalFilePlace } from '../../src/renderer/utils/terminal-file-place';
import { useToastStore } from '../../src/renderer/stores/toast-store';

const copyFileToHost = vi.fn();

beforeEach(() => {
  copyFileToHost.mockReset();
  useToastStore.setState({ toasts: [] });
  vi.stubGlobal('window', { electronAPI: { platform: 'win32', sessions: { copyFileToHost } } });
});

describe('where a pasted file is for a terminal', () => {
  it('is the host\'s path and shell for a session on a host, never this computer\'s form of it', async () => {
    copyFileToHost.mockResolvedValue({ path: '/srv/app/shot.png', shellName: 'bash' });
    expect(await terminalFilePlace('session-1', 'C:\\Users\\dev\\shot.png', 'bash')).toEqual({ path: '/srv/app/shot.png', shellName: 'bash' });
    expect(copyFileToHost).toHaveBeenCalledWith('session-1', 'C:\\Users\\dev\\shot.png');
  });

  it('is the file\'s own path in the shell\'s form for a session on this computer', async () => {
    copyFileToHost.mockResolvedValue(null);
    expect(await terminalFilePlace('session-1', 'C:\\Users\\dev\\shot.png', 'bash')).toEqual({ path: '/c/Users/dev/shot.png', shellName: 'bash' });
  });

  it('is nowhere when the copy failed, and a toast says so', async () => {
    copyFileToHost.mockRejectedValue(new Error('The host is not connected.'));
    expect(await terminalFilePlace('session-1', 'C:\\Users\\dev\\shot.png', 'bash')).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });
});
