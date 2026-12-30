/**
 * The first message in the kangentic.json write-back. The database holds a
 * column's first message, so:
 *   - the local/team split must put it inside a local `automations` entry that
 *     owns the column's list (the merge takes that list whole, so a message left
 *     out would be lost from the merged board);
 *   - a file's own `automations.firstMessage` is never carried across over the
 *     database's value (it is a known key in `serializeAutomations`).
 * The DB and repositories are mocked as in board-config-parity.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BoardConfig, Swimlane } from '../../src/shared/types';

const hoisted = vi.hoisted(() => ({
  lanes: [] as unknown[],
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
}));

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    listHome = () => this.listAll(); listForBoard = () => this.listAll();
    listAll = vi.fn(() => hoisted.lanes);
  },
}));

vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class {
    listAll = vi.fn(() => []);
  },
}));

import { buildBoardConfigFromDb } from '../../src/main/config/board-config/build-config';
import { buildSplitBoardConfigFromDb } from '../../src/main/config/board-config/split-config';

function makeSwimlane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: 'lane-review',
    name: 'Review',
    description: null,
    role: null,
    position: 1,
    color: '#3b82f6',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: false,
    auto_command: null,
    auto_command_mode: 'immediate',
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    plan_approval: 'manual',
    max_agents: null,
    first_message_enabled: true,
    first_message: null,
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  hoisted.lanes = [];
});

describe('the local/team split carries the first message', () => {
  const teamConfig: BoardConfig = {
    version: 1,
    columns: [{ id: 'lane-review', name: 'Review' }],
  };
  // The local entry owns the column's automations (an empty list is enough).
  const localOverrides: Partial<BoardConfig> = {
    columns: [{ id: 'lane-review', automations: {} }],
  };

  it('writes a reworded first message into the local entry that owns the automations', () => {
    hoisted.lanes = [makeSwimlane({ first_message: '/opsx-apply {{title}}' })];

    const result = buildSplitBoardConfigFromDb({
      projectId: 'p',
      existingTeamConfig: teamConfig,
      existingLocalOverrides: localOverrides,
      fingerprint: 'fp',
    });

    const localEntry = result.localColumns?.find((entry) => entry.id === 'lane-review');
    expect(localEntry?.automations?.firstMessage).toEqual({ message: '/opsx-apply {{title}}' });
  });

  it('writes a turned-off first message the same way', () => {
    hoisted.lanes = [makeSwimlane({ first_message_enabled: false })];

    const result = buildSplitBoardConfigFromDb({
      projectId: 'p',
      existingTeamConfig: teamConfig,
      existingLocalOverrides: localOverrides,
      fingerprint: 'fp',
    });

    const localEntry = result.localColumns?.find((entry) => entry.id === 'lane-review');
    expect(localEntry?.automations?.firstMessage).toEqual({ enabled: false });
  });
});

describe('buildBoardConfigFromDb does not carry a file first message over the database', () => {
  it('omits firstMessage when the lane is at the default, whatever the file held', () => {
    hoisted.lanes = [makeSwimlane()];

    const config = buildBoardConfigFromDb({
      projectId: 'p',
      existingTeamConfig: {
        version: 3,
        columns: [{ id: 'lane-review', name: 'Review', automations: { firstMessage: { message: 'old' } } }],
      } as BoardConfig,
      fingerprint: 'fp',
    });

    const column = config.columns.find((candidate) => candidate.id === 'lane-review');
    expect(column?.automations?.firstMessage).toBeUndefined();
  });

  it('writes the database value, not the file value, when both are set', () => {
    hoisted.lanes = [makeSwimlane({ first_message: 'new' })];

    const config = buildBoardConfigFromDb({
      projectId: 'p',
      existingTeamConfig: {
        version: 3,
        columns: [{ id: 'lane-review', name: 'Review', automations: { firstMessage: { message: 'old' } } }],
      } as BoardConfig,
      fingerprint: 'fp',
    });

    const column = config.columns.find((candidate) => candidate.id === 'lane-review');
    expect(column?.automations?.firstMessage).toEqual({ message: 'new' });
  });
});
