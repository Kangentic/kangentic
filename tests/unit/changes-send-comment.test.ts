/**
 * sendChangesComment (src/main/changes-comments/send-comment.ts): a Changes
 * panel comment is pasted into the task's live agent, or held for its next one.
 * The project folder is a real temp directory so a spilled diff is a real file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChangesCommentInput } from '../../src/shared/types';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

const hoisted = vi.hoisted(() => ({
  task: null as Record<string, unknown> | null,
  laneRole: 'code' as string,
  projectPath: '',
  holdTaskMessage: vi.fn<(...callArguments: unknown[]) => unknown>(),
  remoteGitRunnerFor: vi.fn<(...callArguments: unknown[]) => unknown>(() => null),
}));

vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({
    tasks: { getById: () => hoisted.task },
    swimlanes: { getById: () => ({ role: hoisted.laneRole }) },
  }),
  resolveProjectContext: (_context: unknown, projectId: string | null) => ({
    projectId: projectId ?? 'project-1',
    projectPath: hoisted.projectPath,
  }),
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({ holdTaskMessage: hoisted.holdTaskMessage }));
vi.mock('../../src/main/git/remote-git', () => ({ remoteGitRunnerFor: hoisted.remoteGitRunnerFor }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: () => undefined } }));

const { sendChangesComment } = await import('../../src/main/changes-comments/send-comment');
const { PICKED_DIFF_INLINE_LIMIT } = await import('../../src/main/changes-comments/comment-payload');
const { MOVE_MESSAGE_MAX_CHARS } = await import('../../src/main/agent/commands/move-message-limit');
const { PasteSubmitError } = await import('../../src/main/pty/terminal-submit');
const { sessionCaptureDir } = await import('../../src/main/ipc/helpers/session-captures');
const { RefusalError } = await import('../../src/shared/error-reporting/refusal');

let projectRoot: string;
let hasLiveSession: boolean;
let startPending: boolean;
let writable: boolean;
const submitContent = vi.fn<(...callArguments: unknown[]) => Promise<void>>();

function fakeContext(): never {
  return {
    sessionManager: {
      findLiveSessionByTaskId: () => (hasLiveSession ? { id: SESSION_ID } : null),
      isWritable: () => writable,
      agentStartPending: () => startPending,
      getSessionCommandCwd: () => projectRoot,
      getSessionAgentName: () => null,
    },
    terminalSubmit: { submitContent },
  } as unknown as never;
}

function input(diff: string): ChangesCommentInput {
  return { file: 'src/a.ts', lines: '3-5', view: 'working', commit: null, diff, comment: 'Please rename this', };
}

function longDiff(totalChars: number): string {
  const lines: string[] = [];
  let length = 0;
  while (length < totalChars) {
    lines.push('+const quoted = "<value>" && other;');
    length += lines[lines.length - 1].length + 1;
  }
  return lines.join('\n');
}

function captureFiles(): string[] {
  const directory = sessionCaptureDir(projectRoot, SESSION_ID);
  return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
}

beforeEach(() => {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-changes-comment-'));
  hoisted.projectPath = projectRoot;
  hoisted.task = { id: 'task-1', display_id: 7, swimlane_id: 'lane-1', archived_at: null, branch_name: 'feature/x' };
  hoisted.laneRole = 'code';
  hoisted.holdTaskMessage.mockReset();
  hoisted.holdTaskMessage.mockReturnValue({ status: 'held', displayId: 7, rowId: 'held-1' });
  hoisted.remoteGitRunnerFor.mockReset();
  hoisted.remoteGitRunnerFor.mockReturnValue(null);
  submitContent.mockReset();
  submitContent.mockResolvedValue(undefined);
  hasLiveSession = true;
  startPending = false;
  writable = true;
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

describe('sendChangesComment with no live agent', () => {
  it('holds the comment, cut to the hold limit for a long diff', async () => {
    hasLiveSession = false;

    const result = await sendChangesComment(fakeContext(), 'task-1', input(longDiff(60_000)));

    expect(result).toEqual({ outcome: 'held' });
    expect(submitContent).not.toHaveBeenCalled();
    const held = hoisted.holdTaskMessage.mock.calls[0][1] as { taskId: string; message: string };
    expect(held.taskId).toBe('task-1');
    expect(held.message.length).toBeLessThanOrEqual(MOVE_MESSAGE_MAX_CHARS);
    expect(held.message).toContain('[... cut to fit]');
  });

  it('throws a RefusalError carrying the hold refusal', async () => {
    hasLiveSession = false;
    hoisted.holdTaskMessage.mockReturnValue({ status: 'refused', error: 'The held queue is full' });

    const sending = sendChangesComment(fakeContext(), 'task-1', input('+x'));

    await expect(sending).rejects.toBeInstanceOf(RefusalError);
    await expect(sending).rejects.toThrow('The held queue is full');
  });
});

describe('sendChangesComment to an agent that is still starting', () => {
  it('holds the comment for that session, cut to the hold limit, and says it was sent', async () => {
    startPending = true;

    await expect(sendChangesComment(fakeContext(), 'task-1', input(longDiff(60_000)))).resolves.toEqual({ outcome: 'sent' });

    expect(submitContent).not.toHaveBeenCalled();
    const held = hoisted.holdTaskMessage.mock.calls[0][1] as { sentToSession?: string; message: string };
    expect(held.sentToSession).toBe(SESSION_ID);
    expect(held.message.length).toBeLessThanOrEqual(MOVE_MESSAGE_MAX_CHARS);
    // Held text names no capture file, so none is written.
    expect(captureFiles()).toEqual([]);
  });
});

describe('sendChangesComment to a live session that cannot take a paste', () => {
  it('holds the comment for that session and says it is held', async () => {
    writable = false;

    await expect(sendChangesComment(fakeContext(), 'task-1', input('+x'))).resolves.toEqual({ outcome: 'held' });

    expect(submitContent).not.toHaveBeenCalled();
    const held = hoisted.holdTaskMessage.mock.calls[0][1] as { sentToSession?: string };
    expect(held.sentToSession).toBe(SESSION_ID);
  });
});

describe('sendChangesComment refusals', () => {
  it('refuses a task in a Done lane even with a live session, and submits nothing', async () => {
    hoisted.laneRole = 'done';

    await expect(sendChangesComment(fakeContext(), 'task-1', input('+x'))).rejects.toBeInstanceOf(RefusalError);
    expect(submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('refuses an archived task even with a live session, and submits nothing', async () => {
    hoisted.task = { ...hoisted.task, archived_at: '2026-12-01T00:00:00.000Z' };

    await expect(sendChangesComment(fakeContext(), 'task-1', input('+x'))).rejects.toBeInstanceOf(RefusalError);
    expect(submitContent).not.toHaveBeenCalled();
  });

  it('throws Task not found for a missing task', async () => {
    hoisted.task = null;

    const sending = sendChangesComment(fakeContext(), 'task-1', input('+x'));

    await expect(sending).rejects.toBeInstanceOf(RefusalError);
    await expect(sending).rejects.toThrow('Task not found');
  });
});

describe('sendChangesComment into a live agent', () => {
  it('pastes a short diff inline as a person, bracketed', async () => {
    const result = await sendChangesComment(fakeContext(), 'task-1', input('+short line'));

    expect(result).toEqual({ outcome: 'sent' });
    expect(submitContent).toHaveBeenCalledTimes(1);
    const [sessionId, payload, options] = submitContent.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(sessionId).toBe(SESSION_ID);
    expect(options).toMatchObject({ source: 'changes-comment', origin: 'person', bracketed: true });
    expect(payload).toContain('+short line');
    expect(payload).not.toMatch(/^@/m);
    expect(captureFiles()).toEqual([]);
  });

  it('writes a diff over the inline limit to the session captures and @-mentions it', async () => {
    const diff = longDiff(PICKED_DIFF_INLINE_LIMIT + 500);

    await sendChangesComment(fakeContext(), 'task-1', input(diff));

    const files = captureFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/-changes\.txt$/);
    expect(fs.readFileSync(path.join(sessionCaptureDir(projectRoot, SESSION_ID), files[0]), 'utf-8')).toBe(diff);
    const payload = submitContent.mock.calls[0][1] as string;
    expect(payload).toMatch(new RegExp(`^@.*${files[0].replace(/\./g, '\\.')}$`, 'm'));
    expect(payload).not.toContain('const quoted');
  });

  it('removes the spilled file and refuses with the paste error as cause when the paste fails', async () => {
    const pasteError = new PasteSubmitError('timeout', 'Paste timed out');
    submitContent.mockRejectedValue(pasteError);

    let caught: unknown;
    try {
      await sendChangesComment(fakeContext(), 'task-1', input(longDiff(PICKED_DIFF_INLINE_LIMIT + 500)));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RefusalError);
    expect((caught as Error).cause).toBe(pasteError);
    expect(captureFiles()).toEqual([]);
  });

  it('keeps a long diff inline, cut to the limit, for a project on a host', async () => {
    hoisted.remoteGitRunnerFor.mockReturnValue({});

    await sendChangesComment(fakeContext(), 'task-1', input(longDiff(60_000)));

    expect(captureFiles()).toEqual([]);
    const payload = submitContent.mock.calls[0][1] as string;
    expect(payload).toContain('const quoted');
    expect(payload).not.toMatch(/^@/m);
    expect(payload.length).toBeLessThanOrEqual(MOVE_MESSAGE_MAX_CHARS);
  });
});
