// Dev-only: one board of a saved version, drawn as Copy image draws it, for the demo capture rig.
//
// The web demo's Copy puts main's own picture of the board on the visitor's clipboard
// (demo/artifact-copy.ts). A browser cannot draw a sandboxed board, so scripts/capture-demo-sessions.mjs
// records each version's boards against a seeded /preview with this route. It calls the same
// `artifactPicture(..., 'copy')` the ARTIFACTS_COPY_PICTURE handler calls, and answers the PNG
// instead of writing it to the clipboard, so a capture run leaves the owner's clipboard alone.
//
// Dev-only: this whole tree is build-excluded via __KANGENTIC_DEV__.

import type { IpcContext } from '../../main/ipc/ipc-context';
import { getExistingProjectDb } from '../../main/db/database';
import { TaskRepository } from '../../main/db/repositories/task-repository';
import { agentPathsForProject } from '../../main/remote/host-paths';
import { artifactPlaceFor, artifactStoreFor } from '../../main/artifacts/local/local-artifact-service';
import { servedViewerUrl } from '../../main/artifacts/local/artifact-actions';
import { artifactPicture } from '../../main/artifacts/local/artifact-still';
import { isArtifactTaskId, isLocalArtifactId } from '../../shared/artifacts/local-artifacts';

interface JsonResponder {
  json: (statusCode: number, body: unknown) => void;
  error: (statusCode: number, kind: string, detail: string) => void;
}

/** The board's picture as a base64 PNG, at the size Copy image puts on the clipboard. */
interface ArtifactPictureAnswer {
  png: string;
  width: number;
  height: number;
}

type PictureErrorKind = 'missing-field' | 'unknown-project' | 'unknown-task' | 'unknown-artifact' | 'not-drawn';

class ArtifactPictureError extends Error {
  constructor(public readonly kind: PictureErrorKind, message: string) {
    super(message);
  }
}

const STATUS_BY_KIND: Record<PictureErrorKind, number> = {
  'missing-field': 400,
  'unknown-project': 404,
  'unknown-task': 404,
  'unknown-artifact': 404,
  'not-drawn': 422,
};

function fieldOf(body: unknown, key: string): unknown {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[key] : undefined;
}

function wholeNumber(body: unknown, key: string, least: number): number {
  const value = fieldOf(body, key);
  if (typeof value === 'number' && Number.isInteger(value) && value >= least) return value;
  throw new ArtifactPictureError('missing-field', `Provide "${key}" as a whole number from ${least}.`);
}

async function drawBoard(context: IpcContext, body: unknown): Promise<ArtifactPictureAnswer> {
  const projectId = fieldOf(body, 'projectId');
  const taskId = fieldOf(body, 'taskId');
  const artifactId = fieldOf(body, 'artifactId');
  if (typeof projectId !== 'string' || typeof taskId !== 'string' || !isArtifactTaskId(taskId) || typeof artifactId !== 'string' || !isLocalArtifactId(artifactId)) {
    throw new ArtifactPictureError('missing-field', 'Provide "projectId", "taskId" and "artifactId".');
  }
  const version = wholeNumber(body, 'version', 1);
  const board = wholeNumber(body, 'board', 0);
  // The registry first: a project id names its database file, so an id the app does not hold
  // never reaches the disk.
  const project = context.projectRepo.getById(projectId);
  const database = project ? getExistingProjectDb(projectId) : undefined;
  if (!project || !database) throw new ArtifactPictureError('unknown-project', `No project ${projectId}.`);
  if (!new TaskRepository(database).getById(taskId)) throw new ArtifactPictureError('unknown-task', `Project ${projectId} has no task ${taskId}.`);
  const place = artifactPlaceFor(project.path, agentPathsForProject(project));
  const store = artifactStoreFor(place);
  const artifact = await store.get(taskId, artifactId);
  if (!artifact || !artifact.versions.some((entry) => entry.number === version)) {
    throw new ArtifactPictureError('unknown-artifact', `Task ${taskId} has no v${version} of artifact ${artifactId}.`);
  }
  const scope = { projectId, taskId, place };
  const picture = await artifactPicture(artifact, () => servedViewerUrl(scope, artifactId), version, board, 'copy');
  if (!picture) throw new ArtifactPictureError('not-drawn', `Board ${board} of v${version} drew no picture.`);
  const size = picture.image.getSize();
  return { png: picture.image.toPNG().toString('base64'), width: size.width, height: size.height };
}

/** `POST /artifact-picture` with `{ projectId, taskId, artifactId, version, board }`. */
export async function respondArtifactPicture(body: unknown, context: IpcContext | null, responder: JsonResponder): Promise<void> {
  if (!context) {
    responder.error(503, 'no-ipc-context', 'The app has not finished starting.');
    return;
  }
  try {
    responder.json(200, await drawBoard(context, body));
  } catch (error) {
    if (error instanceof ArtifactPictureError) {
      responder.error(STATUS_BY_KIND[error.kind], error.kind, error.message);
      return;
    }
    throw error;
  }
}
