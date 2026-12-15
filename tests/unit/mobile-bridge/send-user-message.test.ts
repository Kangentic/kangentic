import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CapabilityRequestMessage } from '@kangentic/protocol';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';

const hoisted = vi.hoisted(() => ({
  holdTaskMessage: vi.fn<(...callArguments: unknown[]) => unknown>(() => ({ status: 'held', displayId: 412, rowId: 'held-1' })),
}));
vi.mock('../../../src/main/held-messages/held-messages', () => ({ holdTaskMessage: hoisted.holdTaskMessage }));

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleSendUserMessage } from '../../../src/main/mobile-bridge/handlers/send-user-message';
import { PASTED_MARKER, UploadStore, type StagedUpload } from '../../../src/main/mobile-bridge/uploads/upload-store';

const phone = { deviceId: 'device-1' };

function fakeRequest(payload: Record<string, unknown>): CapabilityRequestMessage {
  return { type: 'capability-request', requestId: 'req-1', verb: 'send-user-message', payload };
}

/** `startPending`: an adapter that reports its start, whose agent has not shown it ran. */
function contextWith(session: Record<string, unknown> | undefined, writable: boolean, submitContent = vi.fn(() => Promise.resolve()), startPending = false): IpcContext {
  return {
    sessionManager: { getSession: vi.fn(() => session), isWritable: vi.fn(() => writable), agentStartPending: vi.fn(() => startPending) },
    terminalSubmit: { submitContent },
  } as unknown as IpcContext;
}

describe('handleSendUserMessage', () => {
  beforeEach(() => {
    hoisted.holdTaskMessage.mockReset();
    hoisted.holdTaskMessage.mockReturnValue({ status: 'held', displayId: 412, rowId: 'held-1' });
  });

  it('rejects with the unknown-session code when the session does not exist', async () => {
    const context = contextWith(undefined, false);
    const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
    expect(response).toMatchObject({ ok: false, code: 'unknown-session', error: 'No such session: sess-1' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
  });

  // #1302: a shell pane is no session to a phone. Without the refusal a writable
  // shell row would take the phone's text as typed input.
  it('answers a shell pane row with the unknown-session code and neither pastes nor holds the text', async () => {
    const context = contextWith({ id: 'sess-1', status: 'running', transient: true, projectId: 'proj-1', shellFor: { kind: 'task', taskId: 'task-1' } }, true);
    const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'rm -rf build' }), phone, context);
    expect(response).toMatchObject({ ok: false, code: 'unknown-session', error: 'No such session: sess-1' });
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('refuses a row with no task that ended, with the unknown-session code and no paste attempt', async () => {
    // A suspended or exited row stays in the registry with no PTY. The paste
    // engine would drop every byte and fail about 6 s later with no code.
    const context = contextWith({ id: 'sess-1', status: 'suspended' }, false);
    const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
    expect(response).toMatchObject({ ok: false, code: 'unknown-session' });
    expect(response.error).toMatch(/not accepting input/i);
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
  });

  it('refuses a queued row with no task without the unknown-session code, since its PTY is still coming', async () => {
    const context = contextWith({ id: 'sess-1', status: 'queued' }, false);
    const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
    expect(response.ok).toBe(false);
    expect(response.code).toBeUndefined();
    expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
  });

  it('delivers via the bracketed-paste submit path, not a raw PTY write', async () => {
    const submitContent = vi.fn(() => Promise.resolve());
    const context = contextWith({ id: 'sess-1', status: 'running', taskId: 'task-1', projectId: 'proj-1' }, true, submitContent);
    const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'please continue' }), phone, context);

    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({ delivered: true });
    // Origin 'person': the phone's own words, so a Text match on the user's message may read them.
    expect(submitContent).toHaveBeenCalledWith('sess-1', 'please continue', { source: 'mobile-bridge', origin: 'person' });
    expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
  });

  describe('a task with no running agent (held messages)', () => {
    it('holds the phone\'s message for a paused task\'s next agent, as a person sends, and answers it was delivered', async () => {
      const context = contextWith({ id: 'sess-1', status: 'suspended', taskId: 'task-1', projectId: 'proj-1' }, false);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'Lower the cap to 3.' }), phone, context);

      expect(response).toMatchObject({ ok: true, payload: { delivered: true } });
      // No caller ids: a person sent it.
      expect(hoisted.holdTaskMessage).toHaveBeenCalledWith(context, { projectId: 'proj-1', taskId: 'task-1', message: 'Lower the cap to 3.' });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('names a queued session as the one the message was sent to, so it gets the message when it starts', async () => {
      const context = contextWith({ id: 'sess-1', status: 'queued', taskId: 'task-1', projectId: 'proj-1' }, false);
      await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
      expect(hoisted.holdTaskMessage).toHaveBeenCalledWith(context, { projectId: 'proj-1', taskId: 'task-1', message: 'hello', sentToSession: 'sess-1' });
    });

    it('holds for a queued or exited task session too, as the MCP send tool does', async () => {
      for (const status of ['queued', 'exited']) {
        hoisted.holdTaskMessage.mockClear();
        const context = contextWith({ id: 'sess-1', status, taskId: 'task-1', projectId: 'proj-1' }, false);
        const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
        expect(response.ok).toBe(true);
        expect(hoisted.holdTaskMessage).toHaveBeenCalledTimes(1);
      }
    });

    it('a refused hold keeps the refusal code phones branch on, with the hold\'s reason as its text', async () => {
      const reason = 'Task #412 is in Done, where no agent runs, so nothing is held for it. Move it out of Done first.';
      hoisted.holdTaskMessage.mockReturnValue({ status: 'refused', error: reason });
      const suspended = contextWith({ id: 'sess-1', status: 'suspended', taskId: 'task-1', projectId: 'proj-1' }, false);
      expect(await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, suspended)).toMatchObject({
        ok: false,
        code: 'unknown-session',
        error: reason,
      });

      const queued = contextWith({ id: 'sess-1', status: 'queued', taskId: 'task-1', projectId: 'proj-1' }, false);
      const queuedResponse = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, queued);
      expect(queuedResponse).toMatchObject({ ok: false, error: reason });
      expect(queuedResponse.code).toBeUndefined();
    });

    it('never holds for a transient session (a Command Terminal or a workflow\'s own agent): it has no task', async () => {
      const context = contextWith({ id: 'sess-1', status: 'suspended', taskId: 'ct-1', projectId: 'proj-1', transient: true }, false);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
      expect(response).toMatchObject({ ok: false, code: 'unknown-session' });
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
    });

    it('never holds for a task session that carries no project id: there is no project to hold it under', async () => {
      const context = contextWith({ id: 'sess-1', status: 'suspended', taskId: 'task-1' }, false);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
      expect(response).toMatchObject({ ok: false, code: 'unknown-session' });
      expect(response.error).toMatch(/not accepting input/i);
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('never holds for a session that carries a project id but no task id: there is no task to hold it for', async () => {
      const context = contextWith({ id: 'sess-1', status: 'suspended', projectId: 'proj-1' }, false);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);
      expect(response).toMatchObject({ ok: false, code: 'unknown-session' });
      expect(response.error).toMatch(/not accepting input/i);
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });
  });

  // DESKTOP-7P: the shell takes input well before the agent in it does, so the text was pasted into nothing and lost.
  describe('an agent that is still starting', () => {
    const starting = { id: 'sess-1', status: 'running', taskId: 'task-1', projectId: 'proj-1' };
    const startingContext = (session: Record<string, unknown>) => contextWith(session, true, undefined, true);

    it('holds the message for that session, pastes nothing, and answers it was delivered', async () => {
      const context = startingContext(starting);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'please continue' }), phone, context);

      expect(response).toMatchObject({ ok: true, payload: { delivered: true } });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      expect(hoisted.holdTaskMessage).toHaveBeenCalledWith(context, {
        projectId: 'proj-1', taskId: 'task-1', message: 'please continue', sentToSession: 'sess-1',
      });
    });

    it('answers a refused hold with the reason the hold gave and no code, since the session is live', async () => {
      const reason = 'The message is too long to hold.';
      hoisted.holdTaskMessage.mockReturnValue({ status: 'refused', error: reason });
      const context = startingContext(starting);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'long' }), phone, context);

      expect(response).toMatchObject({ ok: false, error: reason });
      expect(response.code).toBeUndefined();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it.each([
      ['a Command Terminal', { ...starting, transient: true }],
      ['a session with no task', { ...starting, taskId: undefined }],
      ['a session with no project', { ...starting, projectId: undefined }],
    ])('refuses %s with session-starting: there is no task to hold the message for', async (_label, session) => {
      const context = startingContext(session);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'hello' }), phone, context);

      expect(response).toMatchObject({ ok: false, code: 'session-starting', error: 'The agent is still starting. Try again in a moment.' });
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });
  });

  describe('uploadIds (protocol 0.32.0)', () => {
    let projectPath: string;
    let store: UploadStore;

    beforeEach(() => {
      projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-send-uploads-'));
      store = new UploadStore();
    });

    afterEach(() => {
      store.clear();
      fs.rmSync(projectPath, { recursive: true, force: true });
    });

    async function finishedUpload(filename: string, deviceId = 'device-1', projectId = 'proj-1'): Promise<StagedUpload> {
      const begun = await store.begin({ deviceId, projectId, projectPath, filename, sizeBytes: 3 });
      if (begun.kind !== 'begun') throw new Error('begin refused');
      await store.appendPiece(begun.upload, 0, new Uint8Array([1, 2, 3]));
      store.finish(begun.upload);
      return begun.upload;
    }

    function liveContext(writable = true, submitContent = vi.fn(() => Promise.resolve()), bracketedPaste: boolean | null = null, permissionPrompt = false, startPending = false): IpcContext {
      return {
        sessionManager: {
          getSession: vi.fn(() => ({ id: 'sess-1', status: writable ? 'running' : 'suspended', taskId: 'task-1', projectId: 'proj-1' })),
          isWritable: vi.fn(() => writable),
          agentStartPending: vi.fn(() => startPending),
          getSessionPathContext: vi.fn(() => ({ shell: 'bash', commandCwd: projectPath, cliTarget: null, projectId: 'proj-1' })),
          getSessionAgentName: vi.fn(() => undefined),
          bracketedPasteMode: vi.fn(() => bracketedPaste),
          permissionPromptOpen: vi.fn(() => permissionPrompt),
        },
        terminalSubmit: { submitContent },
      } as unknown as IpcContext;
    }

    it('pastes each upload as its own packet ahead of the text, then submits once', async () => {
      const first = await finishedUpload('one.pdf');
      const second = await finishedUpload('two.txt');
      const submitContent = vi.fn(() => Promise.resolve());
      const response = await handleSendUserMessage(
        fakeRequest({ sessionId: 'sess-1', text: 'read these', uploadIds: [first.uploadId, second.uploadId] }),
        phone, liveContext(true, submitContent), store,
      );

      expect(response).toMatchObject({ ok: true, payload: { delivered: true } });
      expect(submitContent).toHaveBeenCalledTimes(1);
      const [sessionId, text, options] = submitContent.mock.calls[0] as unknown as [string, string, { leadingPackets: string[]; bracketed: boolean; origin: string }];
      expect(sessionId).toBe('sess-1');
      expect(text).toBe('read these');
      expect(options.origin).toBe('person');
      expect(options.bracketed).toBe(true);
      // One packet per path, each ending in a space so the text that follows is not glued to the last path.
      expect(options.leadingPackets).toHaveLength(2);
      expect(options.leadingPackets[0]).toContain('one.pdf');
      expect(options.leadingPackets[0].endsWith(' ')).toBe(true);
      expect(options.leadingPackets[1]).toContain('two.txt');
      expect(options.leadingPackets[1].endsWith(' ')).toBe(true);
      expect(first.pastedAt).not.toBeNull();
    });

    it('submits the uploads alone when the text is empty', async () => {
      const upload = await finishedUpload('shot.png');
      const submitContent = vi.fn(() => Promise.resolve());
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: '', uploadIds: [upload.uploadId] }), phone, liveContext(true, submitContent), store);

      expect(response.ok).toBe(true);
      const [, text, options] = submitContent.mock.calls[0] as unknown as [string, string, { leadingPackets: string[] }];
      expect(text).toBe('');
      expect(options.leadingPackets).toHaveLength(1);
      expect(options.leadingPackets[0].endsWith(' ')).toBe(false);
    });

    it('sends nothing, text included, while the agent has turned bracketed paste off (a prompt or dialog has focus)', async () => {
      const upload = await finishedUpload('shot.png');
      const submitContent = vi.fn(() => Promise.resolve());
      const response = await handleSendUserMessage(
        fakeRequest({ sessionId: 'sess-1', text: '1', uploadIds: [upload.uploadId] }),
        phone, liveContext(true, submitContent, false), store,
      );
      expect(response.ok).toBe(false);
      expect(response.error).toMatch(/prompt or dialog open/);
      expect(submitContent).not.toHaveBeenCalled();
    });

    it('sends nothing, text included, while a permission prompt is open with bracketed paste unreported', async () => {
      const upload = await finishedUpload('shot.png');
      const submitContent = vi.fn(() => Promise.resolve());
      const response = await handleSendUserMessage(
        fakeRequest({ sessionId: 'sess-1', text: 'look', uploadIds: [upload.uploadId] }),
        phone, liveContext(true, submitContent, null, true), store,
      );
      expect(response.ok).toBe(false);
      expect(response.error).toMatch(/prompt or dialog open/);
      expect(submitContent).not.toHaveBeenCalled();
      expect(upload.pastedAt).toBeNull();
    });

    it('refuses uploads on a held send with upload-needs-live-session, holding nothing', async () => {
      const upload = await finishedUpload('shot.png');
      const context = liveContext(false);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'look', uploadIds: [upload.uploadId] }), phone, context, store);

      expect(response).toMatchObject({ ok: false, code: 'upload-needs-live-session' });
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('refuses uploads to an agent that is still starting with session-starting, leaving them to send again', async () => {
      const upload = await finishedUpload('shot.png');
      const context = liveContext(true, undefined, null, false, true);
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'look', uploadIds: [upload.uploadId] }), phone, context, store);

      expect(response).toMatchObject({ ok: false, code: 'session-starting' });
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      expect(upload.pastedAt).toBeNull();
    });

    it('ends the only leading packet with exactly one space when text follows one file', async () => {
      const upload = await finishedUpload('one.pdf');
      const submitContent = vi.fn(() => Promise.resolve());
      await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'read it', uploadIds: [upload.uploadId] }), phone, liveContext(true, submitContent), store);
      const [, , options] = submitContent.mock.calls[0] as unknown as [string, string, { leadingPackets: string[] }];
      expect(options.leadingPackets).toHaveLength(1);
      expect(options.leadingPackets[0]).toMatch(/\S $/);
    });

    it('ends the last of two leading packets with exactly one space, not two', async () => {
      const first = await finishedUpload('one.pdf');
      const second = await finishedUpload('two.txt');
      const submitContent = vi.fn(() => Promise.resolve());
      await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'read them', uploadIds: [first.uploadId, second.uploadId] }), phone, liveContext(true, submitContent), store);
      const [, , options] = submitContent.mock.calls[0] as unknown as [string, string, { leadingPackets: string[] }];
      expect(options.leadingPackets).toHaveLength(2);
      expect(options.leadingPackets[1]).toMatch(/\S $/);
    });

    it('refuses with upload-not-on-host when the host copy is not ready, submitting and keeping nothing', async () => {
      const upload = await finishedUpload('one.pdf');
      vi.spyOn(store, 'agentPathFor').mockResolvedValue({ kind: 'not-on-host', reason: 'the copy to the host did not finish in time' });
      const submitContent = vi.fn(() => Promise.resolve());
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'x', uploadIds: [upload.uploadId] }), phone, liveContext(true, submitContent), store);
      expect(response).toMatchObject({ ok: false, code: 'upload-not-on-host' });
      expect(submitContent).not.toHaveBeenCalled();
      expect(upload.pastedAt).toBeNull();
      expect(fs.existsSync(path.join(upload.folderPath, PASTED_MARKER))).toBe(false);
    });

    it('gives a queued session with uploads the plain refusal with no code, and holds nothing', async () => {
      const upload = await finishedUpload('one.pdf');
      const context = {
        sessionManager: {
          getSession: vi.fn(() => ({ id: 'sess-1', status: 'queued', taskId: 'task-1', projectId: 'proj-1' })),
          isWritable: vi.fn(() => false),
        },
        terminalSubmit: { submitContent: vi.fn(() => Promise.resolve()) },
      } as unknown as IpcContext;
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'x', uploadIds: [upload.uploadId] }), phone, context, store);
      expect(response.ok).toBe(false);
      expect(response.code).toBeUndefined();
      expect(response.error).toMatch(/not accepting input/i);
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });

    it('gives a suspended task session with uploads upload-needs-live-session', async () => {
      const upload = await finishedUpload('one.pdf');
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'x', uploadIds: [upload.uploadId] }), phone, liveContext(false), store);
      expect(response).toMatchObject({ ok: false, code: 'upload-needs-live-session' });
      expect(hoisted.holdTaskMessage).not.toHaveBeenCalled();
    });

    it('refuses another device\'s upload, or another project\'s, as unknown before anything is typed', async () => {
      for (const upload of [await finishedUpload('a.txt', 'device-2'), await finishedUpload('b.txt', 'device-1', 'proj-2')]) {
        const context = liveContext();
        const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'x', uploadIds: [upload.uploadId] }), phone, context, store);
        expect(response).toMatchObject({ ok: false, code: 'unknown-upload' });
        expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
      }
    });

    it('refuses an upload still arriving with upload-incomplete', async () => {
      const begun = await store.begin({ deviceId: 'device-1', projectId: 'proj-1', projectPath, filename: 'big.bin', sizeBytes: 10 });
      if (begun.kind !== 'begun') throw new Error('begin refused');
      const context = liveContext();
      const response = await handleSendUserMessage(fakeRequest({ sessionId: 'sess-1', text: 'x', uploadIds: [begun.upload.uploadId] }), phone, context, store);
      expect(response).toMatchObject({ ok: false, code: 'upload-incomplete' });
      expect(context.terminalSubmit.submitContent).not.toHaveBeenCalled();
    });
  });
});
