/**
 * board-tool-read/board-tool-write route straight into the real
 * commandHandlers registry (see board-tool-allowlist.ts's doc comment for
 * why - this is NOT the MCP protocol, no agent/LLM/JSON-RPC round-trip is
 * involved), gated by the allowlist and read/mutate classification tested
 * separately in board-tool-allowlist.test.ts. These tests cover the
 * handler's own responsibilities: refusing an excluded/unknown tool before
 * ever calling a handler, refusing a verb/access mismatch (board-tool-read
 * reaching a mutating tool or vice versa), resolving the project, and
 * mapping a CommandResponse into a capability response.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const searchTasksHandler = vi.fn();
const updateTaskHandler = vi.fn();
const createTaskHandler = vi.fn();
const createBacklogTaskHandler = vi.fn();
const updateBacklogItemHandler = vi.fn();
const queryDbHandler = vi.fn();
const moveTaskHandler = vi.fn();

vi.mock('../../../src/main/agent/commands', () => ({
  commandHandlers: {
    search_tasks: (...args: unknown[]) => searchTasksHandler(...args),
    update_task: (...args: unknown[]) => updateTaskHandler(...args),
    create_task: (...args: unknown[]) => createTaskHandler(...args),
    create_backlog_task: (...args: unknown[]) => createBacklogTaskHandler(...args),
    update_backlog_item: (...args: unknown[]) => updateBacklogItemHandler(...args),
    query_db: (...args: unknown[]) => queryDbHandler(...args),
    // Present in commandHandlers but deliberately excluded from the mobile
    // surface - covered by the dedicated move-task verb instead.
    move_task: (...args: unknown[]) => moveTaskHandler(...args),
  },
}));

const buildCommandContextForProjectMock = vi.fn();
vi.mock('../../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: (...args: unknown[]) => buildCommandContextForProjectMock(...args),
}));

import type { CapabilityRequestMessage } from '@kangentic/protocol';
import { handleBoardTool } from '../../../src/main/mobile-bridge/handlers/board-tool';
import { UploadStore, type StagedUpload } from '../../../src/main/mobile-bridge/uploads/upload-store';
import type { PreparedAttachments } from '../../../src/main/agent/commands/attachment-input';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';

const phone = { deviceId: 'device-1' };

function fakeRequest(verb: 'board-tool-read' | 'board-tool-write', payload: Record<string, unknown>): CapabilityRequestMessage {
  return { type: 'capability-request', requestId: 'req-1', verb, payload };
}

function fakeContext(currentProjectId: string | null = 'proj-1'): IpcContext {
  return { currentProjectId } as unknown as IpcContext;
}

describe('handleBoardTool', () => {
  beforeEach(() => {
    searchTasksHandler.mockReset();
    updateTaskHandler.mockReset();
    queryDbHandler.mockReset();
    moveTaskHandler.mockReset();
    buildCommandContextForProjectMock.mockReset();
    buildCommandContextForProjectMock.mockReturnValue({ getProjectPath: () => '/projects/proj-1' });
  });

  it('rejects query_db outright, before ever building a project context', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'query_db', params: {} }), phone, fakeContext());
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/not allowed/i);
    expect(queryDbHandler).not.toHaveBeenCalled();
    expect(buildCommandContextForProjectMock).not.toHaveBeenCalled();
  });

  it('rejects move_task even though it is a real commandHandlers entry - covered by the dedicated move-task verb instead', async () => {
    const readResponse = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'move_task', params: {} }), phone, fakeContext());
    const writeResponse = await handleBoardTool(fakeRequest('board-tool-write', { tool: 'move_task', params: {} }), phone, fakeContext());
    expect(readResponse.ok).toBe(false);
    expect(writeResponse.ok).toBe(false);
    expect(moveTaskHandler).not.toHaveBeenCalled();
  });

  it('rejects an unrecognized tool name (not in commandHandlers)', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'browser_eval', params: {} }), phone, fakeContext());
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/not allowed/i);
  });

  it('rejects a mutating tool reached via board-tool-read', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'update_task', params: {} }), phone, fakeContext());
    expect(response.ok).toBe(false);
    expect(updateTaskHandler).not.toHaveBeenCalled();
  });

  it('rejects a read-only tool reached via board-tool-write', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-write', { tool: 'search_tasks', params: {} }), phone, fakeContext());
    expect(response.ok).toBe(false);
    expect(searchTasksHandler).not.toHaveBeenCalled();
  });

  it('resolves the ambient current project when params.project is omitted', async () => {
    searchTasksHandler.mockReturnValue({ success: true, data: { tasks: [] } });
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: {} }), phone, fakeContext('proj-1'));

    expect(response.ok).toBe(true);
    expect(buildCommandContextForProjectMock).toHaveBeenCalledWith(expect.anything(), 'proj-1');
  });

  it('prefers an explicit params.project over the ambient current project', async () => {
    searchTasksHandler.mockReturnValue({ success: true, data: { tasks: [] } });
    await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: { project: 'proj-other' } }), phone, fakeContext('proj-1'));

    expect(buildCommandContextForProjectMock).toHaveBeenCalledWith(expect.anything(), 'proj-other');
  });

  it('rejects when no project can be resolved at all', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: {} }), phone, fakeContext(null));
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/no project/i);
  });

  it('rejects when the resolved project is unknown', async () => {
    buildCommandContextForProjectMock.mockReturnValue(null);
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: {} }), phone, fakeContext('ghost'));
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/no such project/i);
  });

  it('maps a successful CommandResponse.data into the board-tool result payload', async () => {
    searchTasksHandler.mockReturnValue({ success: true, data: { tasks: [{ id: 't-1' }] } });
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: {} }), phone, fakeContext('proj-1'));

    expect(response.ok).toBe(true);
    expect(response.payload).toEqual({ result: { tasks: [{ id: 't-1' }] } });
  });

  it('hands a phone\'s automations switch flip to update_task untouched, with the project\'s command context', async () => {
    // The phone's only write path for the switch (protocol 0.22.0 reads it on
    // BoardTaskWire.automations_disabled). The param stays camelCase, as the MCP
    // tool takes it; update_task's own onTaskUpdated is what reaches the bus.
    const commandContext = { getProjectPath: () => '/projects/proj-1' };
    buildCommandContextForProjectMock.mockReturnValue(commandContext);
    updateTaskHandler.mockReturnValue({ success: true, data: { id: 't-1', automationsDisabled: true } });
    const params = { taskId: 't-1', automationsDisabled: true };

    const response = await handleBoardTool(fakeRequest('board-tool-write', { tool: 'update_task', params }), phone, fakeContext('proj-1'));

    expect(response.ok).toBe(true);
    // The project's context, marked as the phone's so a handler's log can name its caller.
    expect(updateTaskHandler).toHaveBeenCalledWith(params, { ...commandContext, via: 'phone' });
  });

  it('maps a failed CommandResponse into a capability-response error', async () => {
    updateTaskHandler.mockReturnValue({ success: false, error: 'task not found' });
    const response = await handleBoardTool(fakeRequest('board-tool-write', { tool: 'update_task', params: {} }), phone, fakeContext('proj-1'));

    expect(response.ok).toBe(false);
    expect(response.error).toBe('task not found');
  });

  it('rejects a non-object params field', async () => {
    const response = await handleBoardTool(fakeRequest('board-tool-read', { tool: 'search_tasks', params: 'nope' }), phone, fakeContext('proj-1'));
    expect(response.ok).toBe(false);
  });

  describe('files (protocol 0.32.0)', () => {
    let projectPath: string;
    let store: UploadStore;

    beforeEach(() => {
      projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-board-tool-uploads-'));
      store = new UploadStore();
      createTaskHandler.mockReset();
      createBacklogTaskHandler.mockReset();
      updateBacklogItemHandler.mockReset();
      buildCommandContextForProjectMock.mockReturnValue({ projectId: 'proj-1', getProjectPath: () => projectPath });
    });

    afterEach(() => {
      store.clear();
      fs.rmSync(projectPath, { recursive: true, force: true });
    });

    async function finishedUpload(filename: string, bytes: number[], deviceId = 'device-1', projectId = 'proj-1'): Promise<StagedUpload> {
      const begun = await store.begin({ deviceId, projectId, projectPath, filename, sizeBytes: bytes.length });
      if (begun.kind !== 'begun') throw new Error('begin refused');
      await store.appendPiece(begun.upload, 0, new Uint8Array(bytes));
      store.finish(begun.upload);
      return begun.upload;
    }

    it('refuses a file named by a desktop path on every tool that attaches, before the command runs', async () => {
      const handlers = { create_task: createTaskHandler, update_task: updateTaskHandler, create_backlog_task: createBacklogTaskHandler, update_backlog_item: updateBacklogItemHandler };
      for (const [tool, handler] of Object.entries(handlers)) {
        const response = await handleBoardTool(
          fakeRequest('board-tool-write', { tool, params: { title: 'x', attachments: [{ filePath: 'C:\\Users\\dev\\.ssh\\id_ed25519' }] } }),
          phone, fakeContext('proj-1'), store,
        );
        expect(response.ok, tool).toBe(false);
        expect(response.error, tool).toMatch(/cannot attach files by path/i);
        expect(handler, tool).not.toHaveBeenCalled();
      }
    });

    it('hands the command its own finished uploads as files on the context, never as ids in params', async () => {
      const upload = await finishedUpload('photo.jpg', [0xff, 0xd8, 0xff]);
      createTaskHandler.mockReturnValue({ success: true, data: { id: 't-1' } });

      const response = await handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'From the phone', uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );

      expect(response.ok).toBe(true);
      const [params, commandContext] = createTaskHandler.mock.calls[0] as [Record<string, unknown>, { via: string; stagedAttachments: PreparedAttachments['ready'] }];
      expect(params).toEqual({ title: 'From the phone' });
      expect(commandContext.via).toBe('phone');
      expect(commandContext.stagedAttachments).toHaveLength(1);
      const file = commandContext.stagedAttachments[0].read();
      // The type comes from the name, the bytes from the staged file, the name as the phone gave it.
      expect(file).toMatchObject({ filename: 'photo.jpg', mediaType: 'image/jpeg', sizeBytes: 3 });
      expect(Buffer.from(file.base64Data, 'base64')).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
      // Stored on the task, so the staged copy is gone.
      expect(store.resolve(upload.uploadId, 'device-1')).toBeNull();
      expect(fs.existsSync(upload.folderPath)).toBe(false);
    });

    it('refuses another device\'s upload, or one in another project than the call resolved to, as unknown', async () => {
      const otherDevice = await finishedUpload('a.txt', [1], 'device-2');
      const otherProject = await finishedUpload('b.txt', [1], 'device-1', 'proj-2');
      for (const upload of [otherDevice, otherProject]) {
        const response = await handleBoardTool(
          fakeRequest('board-tool-write', { tool: 'update_task', params: { taskId: 't-1', uploadIds: [upload.uploadId] } }),
          phone, fakeContext('proj-1'), store,
        );
        expect(response).toMatchObject({ ok: false, code: 'unknown-upload' });
      }
      expect(updateTaskHandler).not.toHaveBeenCalled();
    });

    it('keeps the uploads staged when the command fails, so the phone can try again', async () => {
      const upload = await finishedUpload('note.txt', [104, 105]);
      updateTaskHandler.mockReturnValue({ success: false, error: 'task not found' });
      const response = await handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'update_task', params: { taskId: 'ghost', uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      expect(response.ok).toBe(false);
      expect(store.resolve(upload.uploadId, 'device-1')).not.toBeNull();
    });

    it('refuses uploadIds that are not a list of non-empty strings, without running the command', async () => {
      for (const uploadIds of ['x', [''], [7]]) {
        const response = await handleBoardTool(
          fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'x', uploadIds } }),
          phone, fakeContext('proj-1'), store,
        );
        expect(response.ok, JSON.stringify(uploadIds)).toBe(false);
        expect(response.error).toMatch(/must be a list of upload ids/);
      }
      expect(createTaskHandler).not.toHaveBeenCalled();
    });

    it('stores one attachment when an id is named twice', async () => {
      const upload = await finishedUpload('photo.jpg', [1, 2]);
      createTaskHandler.mockReturnValue({ success: true, data: { id: 't-1' } });
      const response = await handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'x', uploadIds: [upload.uploadId, upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      expect(response.ok).toBe(true);
      const [, commandContext] = createTaskHandler.mock.calls[0] as [unknown, { stagedAttachments: PreparedAttachments['ready'] }];
      expect(commandContext.stagedAttachments).toHaveLength(1);
    });

    it('stores a finished upload once when two calls from one device name it together', async () => {
      const upload = await finishedUpload('photo.jpg', [1, 2]);
      createTaskHandler.mockReturnValue({ success: true, data: { id: 't-1' } });
      const call = () => handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'x', uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      const responses = await Promise.all([call(), call()]);
      expect(responses.filter((response) => response.ok)).toHaveLength(1);
      expect(responses.find((response) => !response.ok)).toMatchObject({ ok: false, code: 'unknown-upload' });
      expect(createTaskHandler).toHaveBeenCalledTimes(1);
    });

    it('refuses an upload whose folder was deleted after finish as unknown, rather than throwing', async () => {
      const upload = await finishedUpload('photo.jpg', [1, 2]);
      fs.rmSync(upload.folderPath, { recursive: true, force: true });
      const response = await handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'x', uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      expect(response).toMatchObject({ ok: false, code: 'unknown-upload' });
      expect(createTaskHandler).not.toHaveBeenCalled();
    });

    it('releases the claim after a failed command, so the upload can be named again', async () => {
      const upload = await finishedUpload('photo.jpg', [1, 2]);
      createTaskHandler.mockReturnValueOnce({ success: false, error: 'no room' });
      createTaskHandler.mockReturnValueOnce({ success: true, data: { id: 't-1' } });
      const call = () => handleBoardTool(
        fakeRequest('board-tool-write', { tool: 'create_task', params: { title: 'x', uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      expect((await call()).ok).toBe(false);
      expect((await call()).ok).toBe(true);
      expect(createTaskHandler).toHaveBeenCalledTimes(2);
    });

    it('refuses uploadIds on a tool that stores no files', async () => {
      const upload = await finishedUpload('note.txt', [1]);
      const response = await handleBoardTool(
        fakeRequest('board-tool-read', { tool: 'search_tasks', params: { uploadIds: [upload.uploadId] } }),
        phone, fakeContext('proj-1'), store,
      );
      expect(response.ok).toBe(false);
      expect(searchTasksHandler).not.toHaveBeenCalled();
    });
  });
});
