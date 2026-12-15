/**
 * Put a file where a session's agent can open it (#1457).
 *
 * A pasted or dropped image starts on this computer. For a project here that is where the agent
 * reads it. For a project on an SSH host the agent reads the host's disk, so the file is written
 * into the session's capture folder, which the host path map covers, and copied from there. A copy
 * that did not land is an answer with its reason, never a path that names nothing on the host.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { HostFile } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import type { SessionManager } from '../../pty/session-manager';
import { copyAttachmentsToHost } from '../../remote/host-attachments';
import { agentPathsForProjectPath } from '../../remote/host-paths';
import { hostAccessFor } from '../../remote/host-transfer';
import { pathForAgent, sessionCaptureDir } from './session-captures';

/** What one file dropped on a terminal may weigh on its way to a host, the bound an attachment has. */
const MAX_HOST_FILE_BYTES = 50 * 1024 * 1024;
/** How long one paste or send waits on the link, for all its files, before it says so. */
const HOST_COPY_WAIT_MS = 60_000;

export interface SessionFileTarget {
  projectPath: string;
  sessionId: string;
  /** Where the agent works, which a path on this computer is written relative to. */
  agentCwd: string;
}

export type SessionFileOutcome =
  /** `agentPath` is how the agent names the file. `remove` takes back a file no message ended up naming. */
  | { kind: 'delivered'; agentPath: string; remove: () => Promise<void> }
  | { kind: 'not-on-host'; reason: string };

/** A file to deliver: its bytes, or the file on this computer it is a copy of. */
export interface SessionFile {
  name: string;
  content: Buffer | { copyOf: string };
}

/**
 * Write each file beside the session's other captures, and onto the host when its agent works
 * there. The outcomes come in the files' order. The copies to a host share one wait, so a message
 * with ten images gives up on a slow link as soon as one with a single image does. When a file
 * cannot be written here, the ones already written are removed and the error is thrown.
 */
export async function deliverSessionFiles(target: SessionFileTarget, files: readonly SessionFile[]): Promise<SessionFileOutcome[]> {
  if (files.length === 0) return [];
  const captureDir = sessionCaptureDir(target.projectPath, target.sessionId);
  await fs.promises.mkdir(captureDir, { recursive: true });
  const localPaths = files.map((file) => path.join(captureDir, file.name));
  const removeLocal = async (localPath: string): Promise<void> => {
    // report-ok: removing a file nothing names; a miss leaves one file the session's cleanup removes
    await fs.promises.rm(localPath, { force: true }).catch(() => undefined);
  };

  try {
    for (const [index, { content }] of files.entries()) {
      if (Buffer.isBuffer(content)) await fs.promises.writeFile(localPaths[index], content);
      else await fs.promises.copyFile(content.copyOf, localPaths[index]);
    }
    const paths = agentPathsForProjectPath(target.projectPath);
    const hostId = paths.hostId;
    if (!hostId) {
      return localPaths.map((localPath): SessionFileOutcome => ({
        kind: 'delivered',
        agentPath: pathForAgent(target.agentCwd, localPath).split(path.sep).join('/'),
        remove: () => removeLocal(localPath),
      }));
    }
    const failures = await copyAttachmentsToHost(target.projectPath, localPaths, undefined, HOST_COPY_WAIT_MS);
    const reasons = new Map(failures.map((failure) => [failure.hostPath, failure.reason]));
    return await Promise.all(localPaths.map(async (localPath): Promise<SessionFileOutcome> => {
      const hostPath = paths.toAgent(localPath);
      const reason = reasons.get(hostPath);
      if (reason !== undefined) {
        await removeLocal(localPath);
        return { kind: 'not-on-host', reason };
      }
      return {
        kind: 'delivered',
        agentPath: hostPath,
        remove: async () => {
          await removeLocal(localPath);
          // report-ok: the same as the local file, on a host that may have dropped since the copy
          await hostAccessFor(hostId)?.removeFiles([hostPath]).catch(() => undefined);
        },
      };
    }));
  } catch (error) {
    await Promise.all(localPaths.map(removeLocal));
    throw error;
  }
}

/** A file name a capture folder takes on either machine: the dropped name, with what could end or leave it taken out. */
function captureName(localPath: string): string {
  const name = path.basename(localPath).replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^\.+/, '').slice(-120).trim();
  return `${Date.now()}-${name || 'file'}`;
}

interface HostFileContext {
  sessionManager: Pick<SessionManager, 'getSessionPathContext'>;
  projectRepo: { getById(id: string): { path: string } | undefined };
}

/**
 * A file on this computer, copied to the host a terminal's session runs on, with the path to paste
 * there. Null for a session on this computer, whose path needs no copy. Rejects when the file did
 * not reach the host, so the caller types nothing.
 *
 * Any path is taken, because the user may drop any file. That gives a page no new reach: the
 * renderer can already type into every session's terminal, on this computer and on a host.
 */
export async function copyFileToSessionHost(context: HostFileContext, sessionId: unknown, localPath: unknown): Promise<HostFile | null> {
  if (typeof sessionId !== 'string' || typeof localPath !== 'string' || !path.isAbsolute(localPath)) return null;
  const session = context.sessionManager.getSessionPathContext(sessionId);
  const projectPath = session ? context.projectRepo.getById(session.projectId)?.path : undefined;
  if (!session || !projectPath || !agentPathsForProjectPath(projectPath).hostId) return null;

  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(localPath);
  } catch (error) {
    // refusal-wrap-ok: a dropped path that cannot be read is gone or locked, which the user sees in the toast
    throw new RefusalError('The file could not be read.', { cause: error });
  }
  if (!stats.isFile()) throw new RefusalError('Only files can be copied to the host.');
  if (stats.size > MAX_HOST_FILE_BYTES) throw new RefusalError('The file is over 50 MB.');
  const [outcome] = await deliverSessionFiles(
    { projectPath, sessionId, agentCwd: session.commandCwd },
    [{ name: captureName(localPath), content: { copyOf: localPath } }],
  );
  if (outcome.kind === 'not-on-host') throw new RefusalError(outcome.reason);
  return { path: outcome.agentPath, shellName: session.shell };
}
