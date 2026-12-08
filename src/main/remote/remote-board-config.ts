/**
 * A remote project's team board file (`kangentic.json`) on its host (#1070).
 *
 * The board config manager reads and writes that file through the helper's
 * `readFile` / `writeFiles`, never this computer's shell folder. A failed ask
 * is an error, never "absent". `kangentic.local.json` is not in this module:
 * it stays on this computer.
 *
 * Imports nothing of electron.
 */

import { TEAM_FILE } from '../config/board-config/config-helpers';
import type { HostFileWrite, HostWriteResult } from './protocol/messages';

/** The helper's read cap. A file this size may have been cut short, so it is never applied or written back. */
export const HOST_TEAM_FILE_MAX_BYTES = 1_000_000;

/** How often an open remote project re-reads the host's team file for later edits. */
export const HOST_TEAM_POLL_MS = 2_000;

export const HOST_TEAM_UNREACHABLE_REASON = 'The host is not connected.';
export const HOST_TEAM_TOO_LARGE_REASON =
  `${TEAM_FILE} is larger than Kangentic reads from a host (1 MB).`;
export const HOST_TEAM_PENDING_REASON = `${TEAM_FILE} has not been read from the host yet.`;
export const HOST_TEAM_WRITE_FAILED_REASON =
  `Writing ${TEAM_FILE} to the host failed. The log has the details.`;

export interface RemoteTeamFileHost {
  readFile(hostId: string, filePath: string, maxBytes?: number): Promise<{ exists: boolean; content: string | null }>;
  writeFiles(hostId: string, files: HostFileWrite[]): Promise<HostWriteResult>;
}

export type HostTeamSnapshot =
  | { status: 'missing' }
  | { status: 'present'; content: string }
  | { status: 'too-large' }
  | { status: 'unreachable'; error: unknown | null };

let remoteTeamFileHost: RemoteTeamFileHost | null = null;

/** Set once at startup, as the other remote resolvers are. */
export function setRemoteTeamFileHost(host: RemoteTeamFileHost | null): void {
  remoteTeamFileHost = host;
}

/** The host's team file for a remote project's folder there. */
export function hostTeamFilePath(remotePath: string): string {
  const root = remotePath.replace(/\/+$/, '');
  return `${root}/${TEAM_FILE}`;
}

/**
 * Read the host's team file. `missing` is only the host's own "not there".
 * A failed ask is `unreachable`, never missing.
 */
export async function readHostTeamFile(hostId: string, hostPath: string): Promise<HostTeamSnapshot> {
  const host = remoteTeamFileHost;
  if (!host) return { status: 'unreachable', error: null };
  try {
    const result = await host.readFile(hostId, hostPath, HOST_TEAM_FILE_MAX_BYTES);
    if (!result.exists) return { status: 'missing' };
    if (result.content === null) return { status: 'too-large' };
    return { status: 'present', content: result.content };
  } catch (error) { // report-ok: doPullRemoteTeam reports a defect (`host_read`); a drop is expected
    return { status: 'unreachable', error };
  }
}

export type HostTeamWriteResult = 'written' | 'conflict' | { status: 'error'; error: unknown | null };

/**
 * Write the team file on the host. `expect` is the text it must hold (null:
 * it must not exist). A conflict leaves the host file as it is.
 */
export async function writeHostTeamFile(
  hostId: string,
  hostPath: string,
  content: string,
  expect: string | null,
): Promise<HostTeamWriteResult> {
  const host = remoteTeamFileHost;
  if (!host) return { status: 'error', error: null };
  try {
    const result = await host.writeFiles(hostId, [{
      path: hostPath,
      content,
      expect,
      ...(expect !== null ? { keepExistingMode: true } : {}),
    }]);
    if (result.conflicts?.includes(hostPath)) return 'conflict';
    return 'written';
  } catch (error) { // report-ok: pushRemoteTeam reports a defect (`host_write`); a drop is expected
    return { status: 'error', error };
  }
}
