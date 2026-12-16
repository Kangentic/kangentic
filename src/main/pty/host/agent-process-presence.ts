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
