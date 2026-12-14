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

import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { TEAM_FILE } from '../config/board-config/config-helpers';
import type { HostFileWrite, HostWriteResult } from './protocol/messages';

/** The helper's read cap. A file this size may have been cut short, so it is never applied or written back. */
export const HOST_TEAM_FILE_MAX_BYTES = 1_000_000;

/** How often an open remote project re-reads the host's team file for later edits. */
export const HOST_TEAM_POLL_MS = 2_000;

/** A file past the cap is downloaded up to it on each read, so it is asked for less often. */
export const HOST_TEAM_TOO_LARGE_POLL_MS = 30_000;

/** The longest wait between resends of an edit whose write keeps failing. */
export const HOST_TEAM_RESEND_MAX_MS = 60_000;

// The board's banner translates these. A log line, a thrown refusal and an agent read them in English.
export const HOST_TEAM_UNREACHABLE_REASON = msg`The host is not connected.`;
export const HOST_TEAM_TOO_LARGE_REASON =
  msg`kangentic.json is 1 MB or larger, more than Kangentic reads from a host.`;
export const HOST_TEAM_PENDING_REASON = msg`kangentic.json has not been read from the host yet.`;
export const HOST_TEAM_WRITE_FAILED_REASON =
  msg`Writing kangentic.json to the host failed. The log has the details.`;
export const LOG_HAS_DETAILS_REASON = msg`The log has the details.`;

/** The line the board shows when the open-time apply could not run. `reason` is already in the reader's language. */
export function teamNotAppliedWarning(reason: string): MessageDescriptor {
  return msg`kangentic.json could not be applied, so the board loaded from the local database. ${{ reason }}`;
}

export interface RemoteTeamFileHost {
  readFile(hostId: string, filePath: string, maxBytes?: number): Promise<{ exists: boolean; content: string | null }>;
  writeFiles(hostId: string, files: HostFileWrite[]): Promise<HostWriteResult>;
}

export type HostTeamSnapshot =
  | { status: 'missing' }
  | { status: 'present'; content: string }
  | { status: 'too-large' }
  | { status: 'unreachable'; error?: unknown };

/**
 * Whether the helper may have cut a read short. The helper never says so: it
 * returns the first `maxBytes` bytes as text. So a reply that reaches the cap
 * is read as cut. A cut inside a character decodes to U+FFFD, which only adds
 * bytes, so the count never drops under the cap.
 *
 * The poll runs this every 2 seconds, so the length decides it where it can:
 * a UTF-16 unit is at least 1 and at most 3 UTF-8 bytes.
 */
export function hostReadMayBeCut(content: string | null): boolean {
  if (content === null) return true;
  if (content.length * 3 < HOST_TEAM_FILE_MAX_BYTES) return false;
  if (content.length >= HOST_TEAM_FILE_MAX_BYTES) return true;
  return Buffer.byteLength(content, 'utf8') >= HOST_TEAM_FILE_MAX_BYTES;
}

/**
 * What a helper `readFile` reply of the team file means. One rule for the
 * board config manager and `kangentic_register_project`, which reads the file
 * before the project exists.
 */
export function classifyHostTeamRead(result: { exists: boolean; content: string | null }): HostTeamSnapshot {
  if (!result.exists) return { status: 'missing' };
  if (result.content === null || hostReadMayBeCut(result.content)) return { status: 'too-large' };
  return { status: 'present', content: result.content };
}

let remoteTeamFileHost: RemoteTeamFileHost | null = null;

/** Set once at startup, as the other remote resolvers are. */
export function setRemoteTeamFileHost(host: RemoteTeamFileHost | null): void {
  remoteTeamFileHost = host;
}

/**
 * The host's team file for a remote project's folder there. The folder is a
 * POSIX path on the host, never this computer's, so it is joined with `/` and
 * never with `path.join`.
 */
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
  if (!host) return { status: 'unreachable' };
  try {
    return classifyHostTeamRead(await host.readFile(hostId, hostPath, HOST_TEAM_FILE_MAX_BYTES));
  } catch (error) {
    // report-ok: returned to the caller, which reports it.
    return { status: 'unreachable', error };
  }
}

export type HostTeamWriteResult = 'written' | 'conflict' | { status: 'error'; error?: unknown };

/**
 * Write the team file on the host. `expectedHostText` is the text it must
 * hold (null: it must not exist). A conflict leaves the host file as it is.
 */
export async function writeHostTeamFile(
  hostId: string,
  hostPath: string,
  content: string,
  expectedHostText: string | null,
): Promise<HostTeamWriteResult> {
  const host = remoteTeamFileHost;
  if (!host) return { status: 'error' };
  try {
    const result = await host.writeFiles(hostId, [{
      path: hostPath,
      content,
      expect: expectedHostText,
      ...(expectedHostText !== null ? { keepExistingMode: true } : {}),
    }]);
    if (result.conflicts?.includes(hostPath)) return 'conflict';
    return 'written';
  } catch (error) {
    // report-ok: returned to the caller, which reports it.
    return { status: 'error', error };
  }
}
