import { promises as fs } from 'node:fs';
import {
  UNKNOWN_UPLOAD_ERROR_CODE,
  isRecord,
  parseCapabilityRequestPayload,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type JsonValue,
  type BoardToolResponsePayload,
} from '@kangentic/protocol';
import { commandHandlers } from '../../agent/commands';
import type { PreparedAttachments } from '../../agent/commands/attachment-input';
import { buildCommandContextForProject } from '../../agent/mcp-project-context';
import { attachmentFromBytes } from '../../db/repositories/attachment-utils';
import type { IpcContext } from '../../ipc/ipc-context';
import type { BridgeSession } from '../session/bridge-session';
import { mobileUploadStore, type StagedUpload, type UploadStore } from '../uploads/upload-store';
import { resolveFinishedUploads } from '../uploads/resolve-uploads';
import { isBoardToolAllowedForVerb } from './board-tool-allowlist';
import { refuseWithCode } from './session-refusals';
import { toWireJson } from './wire-mappers';

/**
 * The board tools that store files on a task or backlog item. A phone never names a file by its path on this
 * computer (`attachments`); it names its own finished uploads (`uploadIds`) instead.
 */
const ATTACHING_TOOLS = new Set(['create_task', 'update_task', 'create_backlog_task', 'update_backlog_item']);

function refuse(request: CapabilityRequestMessage, error: string): CapabilityResponseMessage {
  return { type: 'capability-response', requestId: request.requestId, ok: false, error };
}

/** Each upload as a file the command stores: read here, typed by its name, shown under the name the phone gave. */
async function stagedAttachmentsOf(uploads: readonly StagedUpload[]): Promise<PreparedAttachments['ready']> {
  return Promise.all(uploads.map(async (upload) => {
    const bytes = await fs.readFile(upload.localPath);
    return { filePath: upload.displayName, read: () => attachmentFromBytes(bytes, upload.localPath, upload.displayName) };
  }));
}

/**
 * Routes a phone's board-tool-read/board-tool-write request straight into
 * the same `commandHandlers` registry (src/main/agent/commands/index.ts)
 * the MCP HTTP server also dispatches into - the exact same handlers and
 * board-mutation side-effect fan-out (buildCommandContextForProject's
 * callbacks, which also feed the consolidated board-changed bus). This is
 * NOT the MCP protocol: no agent, LLM, or JSON-RPC round-trip happens
 * anywhere in this call - it is a direct function call, the same as every
 * other capability handler, reusing `commandHandlers` instead of
 * re-deriving the `register*Tools` layer's zod schemas / defaulting / rate
 * limiting / LLM-facing prose formatting. `tool` is the internal
 * commandHandlers key (e.g. 'create_task'), not the public
 * 'kangentic_create_task' MCP name - see board-tool-allowlist.ts's doc
 * comment for why, and for why move_task/list_tasks/list_columns/
 * list_backlog are excluded here (covered by the dedicated move-task/
 * read-board verbs instead, so there is exactly one path per capability).
 *
 * Files are the one place the phone's call differs from an agent's. The
 * handlers read `attachments` as paths on this computer, which a phone must
 * not name, so it is refused here. A phone names its own finished uploads
 * (`uploadIds`), which this handler resolves against the bridge session's
 * device and the project the call resolved to, BEFORE the command runs, and
 * hands the command as files on `CommandContext.stagedAttachments`. The
 * command never sees an id, so nothing an MCP caller sends can reach an upload.
 */
export async function handleBoardTool(
  request: CapabilityRequestMessage,
  bridgeSession: Pick<BridgeSession, 'deviceId'>,
  context: IpcContext,
  store: UploadStore = mobileUploadStore,
): Promise<CapabilityResponseMessage> {
  const verb = request.verb as 'board-tool-read' | 'board-tool-write';
  const payload = parseCapabilityRequestPayload(verb, request.payload);

  if (!isBoardToolAllowedForVerb(payload.tool, verb)) {
    return refuse(request, `Tool not allowed for ${verb}: ${payload.tool}`);
  }
  if (!isRecord(payload.params)) {
    return refuse(request, '"params" must be an object');
  }
  const { uploadIds: rawUploadIds, ...params } = payload.params;
  if (ATTACHING_TOOLS.has(payload.tool) && params.attachments !== undefined && params.attachments !== null) {
    return refuse(request, 'A phone cannot attach files by path; upload them and pass "uploadIds"');
  }
  let uploadIds: string[] = [];
  if (rawUploadIds !== undefined && rawUploadIds !== null) {
    if (!ATTACHING_TOOLS.has(payload.tool)) return refuse(request, `"uploadIds" is not a parameter of ${payload.tool}`);
    if (!Array.isArray(rawUploadIds) || !rawUploadIds.every((entry) => typeof entry === 'string' && entry !== '')) {
      return refuse(request, '"uploadIds" must be a list of upload ids');
    }
    uploadIds = rawUploadIds as string[];
  }

  const projectId = (typeof params.project === 'string' ? params.project : undefined)
    ?? context.currentProjectId
    ?? undefined;
  if (!projectId) {
    return refuse(request, 'No project is currently open and no project was specified');
  }
  const commandContext = buildCommandContextForProject(context, projectId);
  if (!commandContext) {
    return refuse(request, `No such project: ${projectId}`);
  }

  let uploads: StagedUpload[] = [];
  if (uploadIds.length > 0) {
    const resolved = resolveFinishedUploads(store, uploadIds, bridgeSession.deviceId, commandContext.projectId);
    if (resolved.kind === 'refused') return refuseWithCode(request, resolved.code, resolved.error);
    uploads = resolved.uploads;
    // Claimed before the first await, so a second call naming the same upload cannot store it twice.
    if (!store.beginStoring(uploads)) return refuseWithCode(request, UNKNOWN_UPLOAD_ERROR_CODE, 'The upload is already being stored');
  }
  try {
    let stagedAttachments: PreparedAttachments['ready'] | undefined;
    try {
      stagedAttachments = uploads.length > 0 ? await stagedAttachmentsOf(uploads) : undefined;
    } catch (error) {
      // An upload whose folder went between the resolve and the read (expired, or removed by hand) reads as gone.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return refuseWithCode(request, UNKNOWN_UPLOAD_ERROR_CODE, 'No such upload');
      throw error;
    }

    const handler = commandHandlers[payload.tool];
    const response = await handler(params, { ...commandContext, via: 'phone', ...(stagedAttachments ? { stagedAttachments } : {}) });

    if (!response.success) {
      return refuse(request, response.error ?? response.message ?? 'Tool call failed');
    }

    // The task's own store holds a copy now, so the staged one goes. One the store refused is named in the
    // command's message; the phone sends it again in a new upload.
    for (const upload of uploads) await store.consume(upload);

    const responsePayload: BoardToolResponsePayload = { result: response.data as unknown as JsonValue };
    return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(responsePayload) };
  } finally {
    // A call that failed leaves its uploads for the phone to name again. A consumed one is gone already.
    store.endStoring(uploads);
  }
}
