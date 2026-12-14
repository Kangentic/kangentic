/**
 * `readRunGroups` (`ipc/helpers/column-run-groups.ts`): which tasks of a project
 * hold a slot in their limited column, which are in line, and which are parked.
 * It runs over the REAL in-flight spawn labels.
 *
 * What a user loses without it: a card whose agent is still being set up sorts
 * among the parked cards, so the phone's board and the MCP tools list the
 * column in a different order than the board draws it, and a task that holds a
 * slot of another project's column is counted against this one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readRunGroups } from '../../src/main/ipc/helpers/column-run-groups';
import { __resetSpawnProgressForTest, emitSpawnProgress } from '../../src/main/transition-engine/spawn-progress';

const window = { isDestroyed: () => true, webContents: { send: () => undefined } } as never;

function manager(input: { holders?: Array<{ projectId: string; taskId: string }>; claims?: string[] }) {
  return {
    listColumnHolders: () => (input.holders ?? []) as never,
    listColumnClaims: () => new Set(input.claims ?? []),
  };
}

describe('readRunGroups', () => {
  beforeEach(() => __resetSpawnProgressForTest());
  afterEach(() => __resetSpawnProgressForTest());

  it('reads a task holding a slot as holding', () => {
    const groupOf = readRunGroups(manager({ holders: [{ projectId: 'project-a', taskId: 'running' }] }), 'project-a');
    expect(groupOf('running')).toBe('holding');
  });

  it('reads a claimed task as in line', () => {
    expect(readRunGroups(manager({ claims: ['waiting'] }), 'project-a')('waiting')).toBe('inLine');
  });

  it('reads a task with only an in-flight spawn label as in line', () => {
    emitSpawnProgress(window, 'starting', 'creating-worktree');
    const groupOf = readRunGroups(manager({}), 'project-a');
    expect(groupOf('starting')).toBe('inLine');
    expect(groupOf('paused')).toBe('parked');
  });

  it('does not count another project\'s holder', () => {
    const groupOf = readRunGroups(manager({ holders: [{ projectId: 'project-b', taskId: 'elsewhere' }] }), 'project-a');
    expect(groupOf('elsewhere')).toBe('parked');
  });

  it('puts a holder above a task that is also starting', () => {
    emitSpawnProgress(window, 'both', 'creating-worktree');
    const groupOf = readRunGroups(manager({ holders: [{ projectId: 'project-a', taskId: 'both' }] }), 'project-a');
    expect(groupOf('both')).toBe('holding');
  });
});
