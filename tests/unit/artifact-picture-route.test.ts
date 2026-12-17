/**
 * The dev-only POST /artifact-picture route the demo capture rig calls (behind Allow Unsafe
 * Operations). Its input validation decides what reaches the disk and the hidden page that draws
 * a board. If these cases go, an arbitrary project id could name a database file, a malformed id
 * could reach the artifact store, and a capture could record a wrong or empty picture without the
 * rig being told why.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const hoisted = vi.hoisted(() => ({
  getExistingProjectDb: vi.fn(),
  taskGetById: vi.fn(),
  artifactPlaceFor: vi.fn(),
  artifactStoreFor: vi.fn(),
  storeGet: vi.fn(),
  servedViewerUrl: vi.fn(),
  artifactPicture: vi.fn(),
  agentPathsForProject: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: hoisted.getExistingProjectDb }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    getById(taskId: string): unknown {
      return hoisted.taskGetById(taskId);
    }
  },
}));
vi.mock('../../src/main/remote/host-paths', () => ({ agentPathsForProject: hoisted.agentPathsForProject }));
vi.mock('../../src/main/artifacts/local/local-artifact-service', () => ({
  artifactPlaceFor: hoisted.artifactPlaceFor,
  artifactStoreFor: hoisted.artifactStoreFor,
}));
vi.mock('../../src/main/artifacts/local/artifact-actions', () => ({ servedViewerUrl: hoisted.servedViewerUrl }));
vi.mock('../../src/main/artifacts/local/artifact-still', () => ({ artifactPicture: hoisted.artifactPicture }));

const { respondArtifactPicture } = await import('../../src/devtools/main/artifact-picture-route');

const PROJECT_ID = 'project-1';
const TASK_ID = 'task-1';
const ARTIFACT_ID = 'abcdefghijkl';
const validBody = { projectId: PROJECT_ID, taskId: TASK_ID, artifactId: ARTIFACT_ID, version: 1, board: 0 };

interface Answer {
  status: number;
  body?: unknown;
  kind?: string;
}

function makeResponder(): { answers: Answer[]; responder: { json: (status: number, body: unknown) => void; error: (status: number, kind: string, detail: string) => void } } {
  const answers: Answer[] = [];
  return {
    answers,
    responder: {
      json: (status, body) => { answers.push({ status, body }); },
      error: (status, kind) => { answers.push({ status, kind }); },
    },
  };
}

const getById = vi.fn();
const context = { projectRepo: { getById } } as unknown as IpcContext;

async function call(body: unknown, withContext: IpcContext | null = context): Promise<Answer> {
  const { answers, responder } = makeResponder();
  await respondArtifactPicture(body, withContext, responder);
  expect(answers).toHaveLength(1);
  return answers[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  getById.mockReturnValue({ id: PROJECT_ID, path: '/mock/project' });
  hoisted.getExistingProjectDb.mockReturnValue({});
  hoisted.taskGetById.mockReturnValue({ id: TASK_ID });
  hoisted.artifactPlaceFor.mockReturnValue({ place: 'local' });
  hoisted.artifactStoreFor.mockReturnValue({ get: hoisted.storeGet });
  hoisted.storeGet.mockResolvedValue({ id: ARTIFACT_ID, versions: [{ number: 1 }] });
  hoisted.servedViewerUrl.mockReturnValue('http://127.0.0.1/viewer');
  hoisted.artifactPicture.mockResolvedValue({
    image: { getSize: () => ({ width: 640, height: 480 }), toPNG: () => Buffer.from('png-bytes') },
  });
});

describe('respondArtifactPicture', () => {
  it('answers 503 before the app has an IPC context', async () => {
    expect(await call(validBody, null)).toEqual({ status: 503, kind: 'no-ipc-context' });
    expect(getById).not.toHaveBeenCalled();
  });

  it('answers 400 missing-field for a body that is not an object or lacks or malforms an id', async () => {
    const malformed: Record<string, unknown> = {
      'null body': null,
      'no projectId': { ...validBody, projectId: undefined },
      'numeric projectId': { ...validBody, projectId: 7 },
      'no taskId': { ...validBody, taskId: undefined },
      'taskId with a path separator': { ...validBody, taskId: '../task' },
      'taskId of dots': { ...validBody, taskId: '..' },
      'no artifactId': { ...validBody, artifactId: undefined },
      'artifactId of the wrong length': { ...validBody, artifactId: 'short' },
      'artifactId with capitals': { ...validBody, artifactId: 'ABCDEFGHIJKL' },
    };
    for (const [label, body] of Object.entries(malformed)) {
      expect(await call(body), label).toEqual({ status: 400, kind: 'missing-field' });
    }
    expect(getById).not.toHaveBeenCalled();
  });

  it('answers 400 for a version or board that is not a whole number in range', async () => {
    const badNumbers: Record<string, unknown> = {
      'fractional version': { ...validBody, version: 1.5 },
      'version zero': { ...validBody, version: 0 },
      'string version': { ...validBody, version: '1' },
      'missing version': { ...validBody, version: undefined },
      'negative board': { ...validBody, board: -1 },
      'fractional board': { ...validBody, board: 0.5 },
      'missing board': { ...validBody, board: undefined },
    };
    for (const [label, body] of Object.entries(badNumbers)) {
      expect(await call(body), label).toEqual({ status: 400, kind: 'missing-field' });
    }
    expect(getById).not.toHaveBeenCalled();
  });

  it('accepts board 0 and version 1 as the least values', async () => {
    expect((await call(validBody)).status).toBe(200);
  });

  it('answers 404 unknown-project and never opens a database for an id the registry does not hold', async () => {
    getById.mockReturnValue(undefined);
    expect(await call(validBody)).toEqual({ status: 404, kind: 'unknown-project' });
    expect(getById).toHaveBeenCalledWith(PROJECT_ID);
    expect(hoisted.getExistingProjectDb).not.toHaveBeenCalled();
  });

  it('answers 404 unknown-project when the registry holds the project but no database is open for it', async () => {
    hoisted.getExistingProjectDb.mockReturnValue(undefined);
    expect(await call(validBody)).toEqual({ status: 404, kind: 'unknown-project' });
    expect(hoisted.getExistingProjectDb).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('answers 404 unknown-task for a task the project does not hold', async () => {
    hoisted.taskGetById.mockReturnValue(undefined);
    expect(await call(validBody)).toEqual({ status: 404, kind: 'unknown-task' });
    expect(hoisted.storeGet).not.toHaveBeenCalled();
  });

  it('answers 404 unknown-artifact for an artifact the task does not hold', async () => {
    hoisted.storeGet.mockResolvedValue(null);
    expect(await call(validBody)).toEqual({ status: 404, kind: 'unknown-artifact' });
    expect(hoisted.artifactPicture).not.toHaveBeenCalled();
  });

  it('answers 404 unknown-artifact for a version the artifact does not list', async () => {
    expect(await call({ ...validBody, version: 2 })).toEqual({ status: 404, kind: 'unknown-artifact' });
    expect(hoisted.artifactPicture).not.toHaveBeenCalled();
  });

  it('answers 422 not-drawn when the board draws no picture', async () => {
    hoisted.artifactPicture.mockResolvedValue(null);
    expect(await call(validBody)).toEqual({ status: 422, kind: 'not-drawn' });
  });

  it('answers 200 with the base64 PNG and its size, drawn as Copy image draws it', async () => {
    const answer = await call(validBody);
    expect(answer).toEqual({
      status: 200,
      body: { png: Buffer.from('png-bytes').toString('base64'), width: 640, height: 480 },
    });
    const [, , version, board, purpose] = hoisted.artifactPicture.mock.calls[0];
    expect([version, board, purpose]).toEqual([1, 0, 'copy']);
  });
});
