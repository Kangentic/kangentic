/**
 * Whether a session's shell still had an agent under it, read from one listing
 * of the host's process table (`listProcesses`). An abandoned launch report
 * carries the answer as `agent_process`: `present` is a CLI that ran and stayed
 * silent, `absent` a command that already ended.
 *
 * "An agent" means what the agent-absence sweep means by one: any descendant of
 * the shell but a console host (`hasNoNonConsoleDescendants`). Pure, so main
 * reads it from the host's answer and a test from a table it writes.
 *
 * On Windows the kill follows the listing within a millisecond and is not held
 * for it, so the shell is gone from the table while the agent it started is
 * still closing, its parent pid the dead shell's. Measured on Windows 11 through
 * the real host core: none of 16 listings held the shell, and all 16 held the
 * agent. `markShellsChildren` is what lets such a child count.
 */

import { hasNoNonConsoleDescendants, isConsoleHost, walkDescendants } from '../../activity-engine/background-shell/process-tree';
import type { HostProcessInfo } from './protocol';

export type AgentProcessPresence = 'present' | 'absent' | 'unknown';

/**
 * `unknown` when the listing cannot say: it is empty, which the table returns
 * for a cycle with no listing, or it does not hold the shell, so it was taken
 * after the shell had gone and its children may already be gone or re-parented.
 * A child the host vouched for is still an answer there. Never `absent`: an
 * agent that closed as fast as its shell left nothing to find.
 */
export function agentProcessPresenceOf(rows: readonly HostProcessInfo[], shellPid: number): AgentProcessPresence {
  if (!rows.some((row) => row.pid === shellPid)) {
    return rows.some((row) => row.startedByShell === true && !isConsoleHost(row.comm)) ? 'present' : 'unknown';
  }
  return hasNoNonConsoleDescendants(walkDescendants([...rows], shellPid)) ? 'absent' : 'present';
}

/** Linux keeps this much of a process name, so a longer one is listed cut. */
const LINUX_COMM_CHARACTERS = 15;

/**
 * The name a launched program is listed under, the way the table writes one: no folder, no
 * Windows extension, lowercased. Both separators are read, since the path can come from either
 * kind of computer.
 */
function listedNameOf(programPath: string): string {
  const fileName = programPath.split(/[\\/]/).at(-1) ?? '';
  return fileName.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

/**
 * Whether the program a launch typed runs under the shell. Narrower than
 * `agentProcessPresenceOf`, for a shell that may still be in its profile: a prompt theme, conda
 * or git it starts there is a process under it too, and so is the bash a Git Bash launcher starts.
 *
 * Only the program's own name counts. A CLI that runs as `node` is not found, because a profile
 * runs `node` as well.
 */
export function isLaunchedProgramUnder(
  rows: readonly HostProcessInfo[],
  shellPid: number,
  programPath: string | null | undefined,
): boolean {
  const listedName = listedNameOf(programPath ?? '');
  if (listedName === '') return false;
  return walkDescendants([...rows], shellPid).some(
    (row) => row.comm === listedName || row.comm === listedName.slice(0, LINUX_COMM_CHARACTERS),
  );
}

/**
 * Mark the direct children of a shell that is gone from the listing. Windows
 * keeps a dead parent's pid on its children and hands the pid out again, so a
 * child counts only when it was created no earlier than the shell. Reads a
 * creation time for those few rows alone, and for none while the shell is listed.
 */
export function markShellsChildren(
  rows: HostProcessInfo[],
  shell: { pid: number; startedAtMs: number },
  startedAtMsOf: (pid: number) => number | null,
): HostProcessInfo[] {
  if (rows.some((row) => row.pid === shell.pid)) return rows;
  return rows.map((row) => {
    if (row.ppid !== shell.pid) return row;
    const startedAtMs = startedAtMsOf(row.pid);
    return startedAtMs !== null && startedAtMs >= shell.startedAtMs ? { ...row, startedByShell: true } : row;
  });
}
