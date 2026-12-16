/**
 * Whether a session's shell still had an agent under it, read from one listing
 * of the process table. Backs the `agent_process` tag on an abandoned launch
 * report: `present` is a CLI that ran and stayed silent, `absent` a command that
 * already ended, `unknown` a listing that cannot say.
 */
import { describe, it, expect } from 'vitest';
import { agentProcessPresenceOf, markShellsChildren } from '../../src/main/pty/host/agent-process-presence';
import type { ProcessInfo } from '../../src/main/activity-engine/background-shell/process-tree';
import type { HostProcessInfo } from '../../src/main/pty/host/protocol';

const SHELL_PID = 100;

describe('agentProcessPresenceOf', () => {
  it('reads unknown for an empty listing', () => {
    expect(agentProcessPresenceOf([], SHELL_PID)).toBe('unknown');
  });

  it('reads unknown for a listing that does not hold the shell', () => {
    const rows: ProcessInfo[] = [
      { pid: 1, ppid: 0, comm: 'init' },
      { pid: 200, ppid: 1, comm: 'node' },
    ];

    expect(agentProcessPresenceOf(rows, SHELL_PID)).toBe('unknown');
  });

  it('reads present for a non-console process nested below the shell', () => {
    const rows: ProcessInfo[] = [
      { pid: SHELL_PID, ppid: 1, comm: 'bash' },
      { pid: 110, ppid: SHELL_PID, comm: 'cmd' },
      { pid: 120, ppid: 110, comm: 'node' },
    ];

    expect(agentProcessPresenceOf(rows, SHELL_PID)).toBe('present');
  });

  it('reads absent when only a console host sits under the shell', () => {
    const rows: ProcessInfo[] = [
      { pid: SHELL_PID, ppid: 1, comm: 'pwsh' },
      { pid: 110, ppid: SHELL_PID, comm: 'conhost' },
    ];

    expect(agentProcessPresenceOf(rows, SHELL_PID)).toBe('absent');
  });

  it('reads absent for a shell with no children', () => {
    const rows: ProcessInfo[] = [
      { pid: SHELL_PID, ppid: 1, comm: 'bash' },
      { pid: 300, ppid: 1, comm: 'node' },
    ];

    expect(agentProcessPresenceOf(rows, SHELL_PID)).toBe('absent');
  });

  // Sentry DESKTOP-76 and DESKTOP-2J: on Windows the kill lands while the listing is
  // still being taken, so the shell is gone from it and the agent it started is not.
  it('reads present from a listing without the shell when the host marked a child as the shell\'s', () => {
    const rows: HostProcessInfo[] = [{ pid: 200, ppid: SHELL_PID, comm: 'claude', startedByShell: true }];

    expect(agentProcessPresenceOf(rows, SHELL_PID)).toBe('present');
  });

  it.each<{ label: string; row: HostProcessInfo }>([
    { label: 'a child nothing vouches for, which a reused pid could own', row: { pid: 200, ppid: SHELL_PID, comm: 'claude' } },
    { label: 'a marked console host', row: { pid: 200, ppid: SHELL_PID, comm: 'conhost', startedByShell: true } },
  ])('reads unknown, never absent, from a listing without the shell that holds $label', ({ row }) => {
    expect(agentProcessPresenceOf([row], SHELL_PID)).toBe('unknown');
  });
});

describe('markShellsChildren', () => {
  const shell = { pid: SHELL_PID, startedAtMs: 5_000 };
  const startTimes = new Map([[200, 4_999], [210, 5_000], [220, 9_000]]);

  it('marks the direct children the shell could have started, and opens no other process', () => {
    const rows: HostProcessInfo[] = [
      { pid: 200, ppid: SHELL_PID, comm: 'left-by-an-earlier-owner' },
      { pid: 210, ppid: SHELL_PID, comm: 'claude' },
      { pid: 230, ppid: SHELL_PID, comm: 'gone-before-it-was-read' },
      { pid: 220, ppid: 210, comm: 'node' },
    ];
    const opened: number[] = [];
    const marked = markShellsChildren(rows, shell, (pid) => {
      opened.push(pid);
      return startTimes.get(pid) ?? null;
    });

    expect(marked.filter((row) => row.startedByShell).map((row) => row.pid)).toEqual([210]);
    expect(opened).toEqual([200, 210, 230]);
  });

  it('opens nothing when the listing still holds the shell, whose own row answers', () => {
    const rows: HostProcessInfo[] = [{ pid: SHELL_PID, ppid: 1, comm: 'cmd' }, { pid: 210, ppid: SHELL_PID, comm: 'claude' }];
    const marked = markShellsChildren(rows, shell, () => {
      throw new Error('opened a process');
    });

    expect(marked).toEqual(rows);
  });
});
