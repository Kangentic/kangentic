/**
 * The local artifact tools (#1370): an agent saves a page or a canvas into the
 * project, or the app's own page as an Original, lists a task's artifacts, and
 * reads one version's files. Nothing here
 * publishes anywhere: the files stay in the project, and on the host for a
 * remote project.
 *
 * Paths an agent passes and paths a tool answers with are where the agent works
 * ([[mcp-tool-host-values]]): the host's for a remote project.
 */

import path from 'node:path';
import { CANVAS_MANIFEST_FILE, PAGE_ENTRY_FILE, parseCanvasManifest } from '../../../shared/artifacts/canvas-manifest';
import { cleanArtifactName, isLocalArtifactId, latestVersion } from '../../../shared/artifacts/local-artifacts';
import type { LocalArtifact, Task, TaskDetailViewState } from '../../../shared/types';
import { TaskRepository } from '../../db/repositories/task-repository';
import { HostTransferError } from '../../remote/host-transfer';
import { agentPathsOf } from '../../remote/host-paths';
import { drawingFolderFor } from '../../artifacts/drawing-folder';
import type { OriginalInput } from '../../artifacts/local/artifact-originals';
import { readHostSource, readLocalSource } from '../../artifacts/local/artifact-source-files';
import { READABLE_COPY_FILE } from '../../artifacts/local/file-originals';
import { LocalArtifactRefusal, type ArtifactFileInput, type LocalArtifactStore } from '../../artifacts/local/local-artifact-store';
import { artifactStoreFor, hostUnavailableRefusal, localArtifactEvents, refreshLocalArtifactIndex } from '../../artifacts/local/local-artifact-service';
import { buildTurnOf, buildVersionFor, noteBuildSave } from '../../artifacts/local/artifact-builds';
import { artifactServerKey, runningArtifactServer } from '../../artifacts/local/artifact-server';
import { createChokepointReporter } from '../../analytics/handled-report';
import { resolveTask } from './task-resolver';
import type { CommandContext, CommandResponse } from './types';

const artifactToolsReporter = createChokepointReporter('artifact_tools');

function isRefusal(error: unknown): error is LocalArtifactRefusal | HostTransferError {
  return error instanceof LocalArtifactRefusal || error instanceof HostTransferError;
}

/** Run a tool's work, answering a refusal (a limit, a missing file, a host that is gone) as the agent's error. Anything else is thrown. */
async function answering(work: () => Promise<CommandResponse>): Promise<CommandResponse> {
  try {
    return await work();
  } catch (error) {
    if (isRefusal(error)) return { success: false, error: error.message };
    throw error;
  }
}

function storeOf(context: CommandContext): LocalArtifactStore {
  return artifactStoreFor({
    // host-value-ok: the store maps a remote project to its host folder through agentPaths.
    projectPath: context.getProjectPath(),
    agentPaths: agentPathsOf(context),
    hostAccess: () => context.hostAccess?.() ?? null,
  });
}

/** The task a call names, else the caller's own. */
function taskOf(params: Record<string, unknown>, context: CommandContext): { task: Task; tasks: TaskRepository } | CommandResponse {
  const tasks = new TaskRepository(context.getProjectDb());
  const named = typeof params.taskId === 'string' && params.taskId.trim() !== '' ? params.taskId.trim() : null;
  const reference = named ?? context.callerTaskId ?? null;
  if (!reference) {
    return { success: false, error: 'This session belongs to no task. Pass taskId (a task id or #number) to say whose artifact this is.' };
  }
  const task = resolveTask(tasks, reference);
  if (!task) return { success: false, error: `No task ${reference} on this board. kangentic_find_task finds one by title.` };
  return { task, tasks };
}

function versionLine(artifact: LocalArtifact): string {
  const versions = artifact.versions.map((version) => `v${version.number} (${version.bytes} bytes, ${version.savedAt})`).join(', ');
  return versions === '' ? 'no versions yet' : versions;
}

/** The folder a version's files are in, as the agent names it. */
function folderForAgent(store: LocalArtifactStore, context: CommandContext, taskId: string, artifactId: string, version: number | 'original'): string {
  const folder = store.contentFolder(taskId, artifactId, version);
  // A host store already holds host paths; a local one is this computer's, the agent's own.
  return store.location === 'host' ? folder : agentPathsOf(context).toAgent(folder);
}

/** The files at a path where the agent runs: its host for a remote project, else this computer. */
async function filesAtAgentPath(context: CommandContext, sourcePath: string): Promise<ArtifactFileInput[]> {
  if (!agentPathsOf(context).hostId) return readLocalSource(sourcePath);
  // storeOf already refused a host that is gone; this only narrows the type, in the same words.
  const access = context.hostAccess?.() ?? null;
  if (!access) throw hostUnavailableRefusal();
  return readHostSource(access, sourcePath);
}

/**
 * Rewrite the task's index and tell every open view. The files are saved from
 * here on, so a failed index write must not tell the agent the save failed, or it
 * saves again and makes a second one. The next list rewrites the index from disk.
 */
async function announceSave(store: LocalArtifactStore, context: CommandContext, tasks: TaskRepository, taskId: string, saved: { artifactId: string; version: number | null; created: boolean }): Promise<void> {
  const { artifactId, version } = saved;
  let opens = false;
  try {
    const { artifacts } = await refreshLocalArtifactIndex(store, tasks, taskId);
    // The task's first artifact, made by an agent: its window opens on it.
    opens = saved.created && artifacts.length === 1;
    if (opens) saveArtifactsOpen(tasks, taskId, artifactId);
    const updated = tasks.getById(taskId);
    if (updated) context.onTaskPrLinkChanged?.(updated);
  } catch (error) {
    artifactToolsReporter.report(error, { tags: { stage: 'index_after_save' } });
  }
  localArtifactEvents.emit('changed', { projectId: context.projectId, taskId, artifactId, version, ...(opens ? { opens: true as const } : {}) });
}

/**
 * Save the task's window as open on this artifact, for a window no renderer has
 * loaded yet. One that has loaded it hears the change event and saves its own state.
 */
function saveArtifactsOpen(tasks: TaskRepository, taskId: string, artifactId: string): void {
  const saved = tasks.getById(taskId)?.detail_view_state ?? null;
  let state: unknown = {};
  try {
    if (saved !== null) state = JSON.parse(saved);
  } catch {
    // report-ok: a state that does not parse is left as it is, and the window ignores it too
    return;
  }
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return;
  // The view is exclusive, so a Changes panel or Browser pane left open goes away, as it does on a click.
  const next: TaskDetailViewState = { ...state, artifactsOpen: true, artifactsSelected: artifactId, changesOpen: undefined, browserOpen: undefined };
  tasks.setDetailViewState(taskId, JSON.stringify(next));
}

/**
 * The longest name a card takes. A name is the short title a person finds the artifact by,
 * as claude.ai keeps a title apart from the page's heading, never the heading itself.
 */
export const MAX_CARD_NAME_LENGTH = 40;

const CARD_NAME_WORDS = 'two to four words a person finds it by on the card, like "Card links review"';

/** Why `name` is too long for a card, or null when it fits. */
function longCardNameRefusal(name: string | null): string | null {
  if (name === null || name.length <= MAX_CARD_NAME_LENGTH) return null;
  return `"${name}" is too long for the card. Name it in ${CARD_NAME_WORDS}, ${MAX_CARD_NAME_LENGTH} characters at most. The page keeps its own heading.`;
}

export async function handleArtifactSave(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const sourcePath = typeof params.path === 'string' ? params.path.trim() : '';
  if (sourcePath === '') return { success: false, error: 'Pass path: an .html file or any other single file, or a folder holding a canvas.json or an index.html.' };
  const artifactId = typeof params.artifactId === 'string' && params.artifactId.trim() !== '' ? params.artifactId.trim() : undefined;
  if (artifactId !== undefined && !isLocalArtifactId(artifactId)) {
    return { success: false, error: `"${artifactId}" is not an artifact id. kangentic_artifact_list names each artifact's id; omit artifactId to make a new artifact.` };
  }
  const name = typeof params.name === 'string' ? params.name : undefined;
  if (artifactId === undefined && (name === undefined || name.trim() === '')) {
    return { success: false, error: `A new artifact needs a name: ${CARD_NAME_WORDS}.` };
  }
  const tooLong = name === undefined ? null : longCardNameRefusal(cleanArtifactName(name));
  if (tooLong) return { success: false, error: tooLong };

  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;

  return answering(async () => {
    const store = storeOf(context);
    const paths = agentPathsOf(context);
    const files = await filesAtAgentPath(context, sourcePath);
    // One build is one version (#1370 [47]): a save in the turn that already saved
    // this artifact replaces that turn's version.
    const turn = buildTurnOf(context.callerSessionId, (sessionId) => context.getSessionTurnStartedAt?.(sessionId) ?? null);
    // Read once the save has its turn: notes that reach the agent during the copy close the build.
    const replaceVersion = artifactId ? () => buildVersionFor(context.projectId, task.id, artifactId, turn) : undefined;
    const saved = await store.saveVersion({ taskId: task.id, artifactId, name, files, replaceVersion });
    noteBuildSave(context.projectId, task.id, saved.artifact.id, turn, saved.version);
    if (saved.replaced) runningArtifactServer()?.forgetVersion(artifactServerKey(context.projectId, task.id, saved.artifact.id), saved.version);
    await announceSave(store, context, tasks, task.id, { artifactId: saved.artifact.id, version: saved.version, created: saved.created });
    const what = saved.artifact.kind === 'canvas' ? 'canvas' : 'page';
    const lead = saved.created
      ? `Saved "${saved.artifact.name}" as a new ${what}, v1 (artifact ${saved.artifact.id}).`
      : saved.replaced
        ? `Saved over v${saved.version} of "${saved.artifact.name}" (artifact ${saved.artifact.id}), the version this turn is building.`
        : `Saved v${saved.version} of "${saved.artifact.name}" (artifact ${saved.artifact.id}).`;
    const next = turn
      ? `Until your turn ends, or the owner's notes reach you, each save with artifactId ${saved.artifact.id} replaces v${saved.version}; the first save after that makes a new version.`
      : `Pass artifactId ${saved.artifact.id} to save the next version.`;
    return {
      success: true,
      message: `${lead} It is in the project, in the task's Artifacts view, and was not published anywhere. ${next}`,
      data: {
        artifactId: saved.artifact.id,
        version: saved.version,
        folder: folderForAgent(store, context, task.id, saved.artifact.id, saved.version),
        location: paths.location,
      },
    };
  });
}

const SCREENSHOT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/** An agent's own capture of the app, as a new artifact's Original: its pane's page, or a screenshot it took. */
export async function handleArtifactOriginal(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const sourcePath = typeof params.path === 'string' ? params.path.trim() : '';
  // A host path is POSIX and a local one this computer's; win32 parses both.
  const { ext, name: baseName } = path.win32.parse(sourcePath);
  const captured = context.capturedOriginal;
  if (sourcePath === '' && !captured) return { success: false, error: 'Open the app\'s page in your Browser pane first, or pass path to a screenshot of the app.' };
  if (sourcePath !== '' && !SCREENSHOT_EXTENSIONS.has(ext.toLowerCase())) {
    return { success: false, error: 'path must be a screenshot of the app: a .png, .jpg, .webp or .gif file. kangentic_artifact_save saves any other file.' };
  }
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task, tasks } = resolved;

  return answering(async () => {
    const store = storeOf(context);
    const paths = agentPathsOf(context);
    const source: OriginalInput = sourcePath !== ''
      ? { name: cleanArtifactName(baseName) ?? 'Original', kind: 'image', captured: true, files: await filesAtAgentPath(context, sourcePath) }
      : captured!;
    const given = typeof params.name === 'string' ? cleanArtifactName(params.name) : null;
    const name = given ?? source.name;
    // A page's own title is often its long heading, so with no name given it is refused the same way.
    const tooLong = longCardNameRefusal(name);
    if (tooLong) return { success: false, error: given ? tooLong : `${tooLong} Pass name.` };
    const artifact = await store.saveOriginal({ ...source, taskId: task.id, name });
    await announceSave(store, context, tasks, task.id, { artifactId: artifact.id, version: null, created: true });
    const folder = folderForAgent(store, context, task.id, artifact.id, 'original');
    const drawingFolder = paths.toAgent(drawingFolderFor(task, context.getProjectPath()));
    return {
      success: true,
      message: [
        `Saved the Original of "${artifact.name}" (artifact ${artifact.id}). It is in the project, in the task's Artifacts view, and was not published anywhere. Its files are in ${folder}`,
        `Copy them to ${drawingFolder}, change the copy, and save it with kangentic_artifact_save and artifactId ${artifact.id}. The Original itself never changes.`,
      ].join('\n'),
      data: { artifactId: artifact.id, folder, drawingFolder, location: paths.location },
    };
  });
}

/**
 * Why kangentic_move_task_to_project must refuse a task for its local artifacts,
 * or null. The artifacts live in this project's folder under the task's id, and
 * the move makes a new task. Read from the disk, not the task row's index, which
 * can lag a refresh that failed after a save. A host that cannot be reached
 * refuses the move, since it cannot say the folder is empty.
 */
export async function localArtifactsMoveRefusal(taskReference: string, context: CommandContext): Promise<string | null> {
  const task = resolveTask(new TaskRepository(context.getProjectDb()), taskReference);
  // The move's own handler answers a task it cannot find.
  if (!task) return null;
  try {
    const artifacts = await storeOf(context).list(task.id);
    if (artifacts.length === 0) return null;
  } catch (error) {
    if (isRefusal(error)) {
      return `Task #${task.display_id}'s local artifacts could not be checked, so it was not moved: ${error.message}`;
    }
    throw error;
  }
  return `Task #${task.display_id} has local artifacts, which cannot move to another project. Keep the task here, or ask the owner to delete its artifacts first.`;
}

export async function handleArtifactList(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  return answering(async () => {
    const store = storeOf(context);
    const artifacts = await store.list(task.id);
    if (artifacts.length === 0) {
      return { success: true, message: `Task #${task.display_id} has no local artifacts. kangentic_artifact_save saves one.`, data: { artifacts: [] } };
    }
    const lines = artifacts.map((artifact) => {
      const original = artifact.original ? ` Original: ${artifact.original.kind}${artifact.original.url ? ` from ${artifact.original.url}` : ''}.` : '';
      return `- ${artifact.id}: "${artifact.name}" (${artifact.kind}), ${versionLine(artifact)}.${original}`;
    });
    return {
      success: true,
      message: [`Task #${task.display_id} has ${artifacts.length} local ${artifacts.length === 1 ? 'artifact' : 'artifacts'}:`, ...lines].join('\n'),
      data: {
        artifacts: artifacts.map((artifact) => ({ id: artifact.id, name: artifact.name, kind: artifact.kind, latestVersion: latestVersion(artifact), versions: artifact.versions })),
        location: store.location,
      },
    };
  });
}

export async function handleArtifactRead(params: Record<string, unknown>, context: CommandContext): Promise<CommandResponse> {
  const artifactId = typeof params.artifactId === 'string' ? params.artifactId.trim() : '';
  if (!isLocalArtifactId(artifactId)) return { success: false, error: 'Pass artifactId. kangentic_artifact_list names each artifact\'s id.' };
  const resolved = taskOf(params, context);
  if ('success' in resolved) return resolved;
  const { task } = resolved;
  return answering(async () => {
    const store = storeOf(context);
    const artifact = await store.get(task.id, artifactId);
    if (!artifact) return { success: false, error: `Task #${task.display_id} has no artifact ${artifactId}. kangentic_artifact_list names its artifacts.` };

    const asked = params.version;
    let version: number | 'original';
    if (asked === 'original') {
      if (!artifact.original) return { success: false, error: `"${artifact.name}" has no Original.` };
      version = 'original';
    } else if (typeof asked === 'number') {
      if (!artifact.versions.some((entry) => entry.number === asked)) return { success: false, error: `"${artifact.name}" has no v${asked}. It has ${versionLine(artifact)}.` };
      version = asked;
    } else if (asked !== undefined && asked !== null) {
      // A phone's call is not checked by the MCP schema, so a version given as text lands here.
      return { success: false, error: 'Pass version as a version number, or "original". Omit it for the latest version.' };
    } else {
      const latest = latestVersion(artifact);
      version = latest ?? 'original';
      if (latest === null && !artifact.original) return { success: false, error: `"${artifact.name}" has nothing saved yet.` };
    }

    const folder = folderForAgent(store, context, task.id, artifact.id, version);
    const label = version === 'original' ? 'the Original' : `v${version}`;
    const lines = [`"${artifact.name}" (${artifact.kind}), ${label}. Its files are in ${folder}`];
    if (version === 'original' && artifact.original) {
      lines.push(`The Original is ${artifact.original.kind}${artifact.original.url ? ` from ${artifact.original.url}` : ''}${artifact.original.file ? `, file ${artifact.original.file}` : ''}.`);
      if (artifact.original.readable) lines.push(`You cannot read that file as it is. Read ${artifact.original.readable} beside it, a readable copy of it.`);
    } else if (artifact.kind === 'canvas') {
      const manifestBytes = await store.readFile(task.id, artifact.id, version, CANVAS_MANIFEST_FILE);
      const parsed = manifestBytes ? parseCanvasManifest(manifestBytes.toString('utf8')) : null;
      if (parsed && 'manifest' in parsed) {
        lines.push(`${CANVAS_MANIFEST_FILE} lists ${parsed.manifest.boards.length} boards:`);
        for (const board of parsed.manifest.boards) lines.push(`- ${board.file}: "${board.title}", ${board.width}px wide`);
      }
    } else {
      lines.push(`The page is ${PAGE_ENTRY_FILE}.`);
      // A version saved from an Office file keeps the same readable copy beside it.
      if (await store.readFile(task.id, artifact.id, version, READABLE_COPY_FILE)) {
        lines.push(`${READABLE_COPY_FILE} beside it is a readable copy of a file you cannot read as it is.`);
      }
    }
    lines.push('Copy the folder somewhere of your own to change it, then save the result with kangentic_artifact_save and this artifactId. A saved version never changes.');
    return { success: true, message: lines.join('\n'), data: { artifactId: artifact.id, version, folder, location: agentPathsOf(context).location } };
  });
}
