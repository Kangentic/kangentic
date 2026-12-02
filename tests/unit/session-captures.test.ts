/**
 * The Browser pane's screenshot and a Changes panel comment's long diff both
 * land in a session's capture folder and are @-mentioned to the agent. The
 * session id becomes part of the path, so a malformed one must never reach
 * the filesystem, and a file the agent cannot reach relatively keeps its
 * absolute path.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathForAgent, sessionCaptureDir } from '../../src/main/ipc/helpers/session-captures';

const SESSION = '8363cd17-9b59-44ab-959a-898d176743f5';

describe('sessionCaptureDir', () => {
  it('puts captures under the project root, in the session folder', () => {
    const root = path.join('mock', 'project');
    expect(sessionCaptureDir(root, SESSION)).toBe(path.join(root, '.kangentic', 'sessions', SESSION, 'captures'));
  });

  it('refuses a session id that could walk out of the sessions folder', () => {
    expect(() => sessionCaptureDir('project', '../../escape')).toThrow();
    expect(() => sessionCaptureDir('project', '')).toThrow();
  });
});

describe('pathForAgent', () => {
  it('names a file relative to the folder the agent works in', () => {
    const root = path.resolve('mock-project');
    const worktree = path.join(root, '.kangentic', 'worktrees', '1');
    const file = path.join(root, '.kangentic', 'sessions', SESSION, 'captures', 'diff.txt');
    expect(pathForAgent(worktree, file)).toBe(path.relative(worktree, file));
  });

  it.runIf(process.platform === 'win32')('keeps the absolute path for a file on another drive', () => {
    expect(pathForAgent('C:\\work', 'D:\\captures\\diff.txt')).toBe('D:\\captures\\diff.txt');
  });
});
