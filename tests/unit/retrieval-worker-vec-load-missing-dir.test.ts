/**
 * The companion of retrieval-worker-vec-load-report.test.ts for an extension whose whole folder
 * is gone: the worker reports `dirExists: false` as well as `fileExists: false`, so a folder an
 * installer left out reads apart from a single missing file. The worker latches its report once
 * per module, so this case needs a fresh worker entry and lives in its own file.
 *
 * Tier: Unit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { FromWorkerMessage, HandledErrorMessage, ReplyMessage } from '../../src/main/retrieval/worker/protocol';

type PortListener = (event: { data: unknown }) => void;

const PROJECT_ID = 'project-vec-missing-dir';
const suffix = process.platform === 'win32' ? '.dll' : process.platform === 'darwin' ? '.dylib' : '.so';

let messageListener: PortListener | null = null;
let nextRequestId = 1;
const pendingReplies = new Map<number, (reply: ReplyMessage) => void>();
const handledErrors: HandledErrorMessage[] = [];
let directory: string;

const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-vec-missing-dir-'));
  const setup = new Database(path.join(directory, `${PROJECT_ID}.db`));
  setup.pragma('journal_mode = WAL');
  setup.close();
  // Neither the extension nor the folder that would hold it exists.
  const missingPath = path.join(directory, 'no-such-folder', `vec0${suffix}`);

  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: {
      on: (eventName: string, listener: PortListener) => {
        if (eventName === 'message') messageListener = listener;
      },
      postMessage: (message: FromWorkerMessage) => {
        if (message.type === 'reply') pendingReplies.get(message.id)?.(message);
        if (message.type === 'handledError') handledErrors.push(message);
      },
    },
  });
  await import('../../src/main/retrieval/worker/retrieval-worker');
  messageListener?.({ data: { type: 'init', projectsDir: directory, vecLoadablePath: missingPath } });
});

afterAll(async () => {
  await callWorker('project.close', { projectId: PROJECT_ID });
  Object.assign(console, originalConsole);
  Reflect.deleteProperty(process, 'parentPort');
  fs.rmSync(directory, { recursive: true, force: true });
});

function callWorker(method: string, params: unknown): Promise<ReplyMessage> {
  if (!messageListener) throw new Error('the worker entry did not register a message listener');
  const id = nextRequestId++;
  const reply = new Promise<ReplyMessage>((resolve) => pendingReplies.set(id, resolve));
  messageListener({ data: { type: 'request', id, method, params } });
  return reply;
}

describe('retrieval worker: a sqlite-vec load failure with the extension folder missing', () => {
  // Red-green: report `dirExists: true` unconditionally and the folder reads as present.
  it('reports both the file and its folder as absent', async () => {
    await callWorker('db.checkpoint', { projectIds: [PROJECT_ID] });

    expect(handledErrors).toHaveLength(1);
    expect(handledErrors[0]).toMatchObject({ code: 'sqlite_vec_load', fileExists: false, dirExists: false });
  });
});
