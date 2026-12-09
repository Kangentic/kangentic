/**
 * Which part of a limited column the board draws each card in
 * (`src/renderer/utils/column-run-groups.ts`). The cases that matter are the
 * ones where a card's own state would send it across the column and back.
 */
import { describe, it, expect } from 'vitest';
import {
  NO_RUN_GROUPS,
  arrivingRunGroup,
  cardRunState,
  cardRunStatesKey,
  nextColumnRunGroups,
  readCardRunStates,
  runGroupOfColumn,
  type ColumnRunGroups,
  type RunCard,
} from '../../src/renderer/utils/column-run-groups';
import { slideOffsets } from '../../src/renderer/utils/run-order-slide';
import type { RunGroup } from '../../src/shared/sessions/column-run-order';
import type { Session } from '../../src/shared/types';

type Kind = RunCard['state']['kind'];

function card(id: string, kind: Kind, position: number, arrivingAs: RunGroup | null = null): RunCard {
  return { id, position, arrivingAs, state: { kind, pausedByUser: false } };
}

const draw = (previous: ColumnRunGroups, cards: RunCard[], options: { maxAgents?: number; frozen?: boolean } = {}): ColumnRunGroups =>
  nextColumnRunGroups(previous, [{ id: 'merge', maxAgents: options.maxAgents ?? 1, cards }], options.frozen ?? false);

const groupsIn = (groups: ColumnRunGroups): Record<string, RunGroup> => Object.fromEntries(groups.get('merge') ?? []);

const session = (fields: Partial<Session>): Session => ({ id: 'session-1', taskId: 'task-1', ...fields }) as Session;

describe('nextColumnRunGroups', () => {
  it('holds for a running card, waits for a queued one, parks the rest', () => {
    expect(groupsIn(draw(NO_RUN_GROUPS, [
      card('running', 'running', 0),
      card('starting', 'initializing', 1),
      card('queued', 'queued', 2),
      card('preparing', 'preparing', 3),
      card('paused', 'suspended', 4),
      card('exited', 'exited', 5),
      card('idle', 'none', 6),
    ], { maxAgents: 2 }))).toEqual({
      running: 'holding', starting: 'holding', queued: 'inLine', preparing: 'inLine', paused: 'parked', exited: 'parked', idle: 'parked',
    });
  });

  it('takes every running card as holding on the first look at a column over its limit', () => {
    expect(groupsIn(draw(NO_RUN_GROUPS, [card('one', 'running', 0), card('two', 'running', 1)]))).toEqual({ one: 'holding', two: 'holding' });
  });

  it('keeps a card on top through a restart in place', () => {
    const before = draw(NO_RUN_GROUPS, [card('running', 'running', 0), card('queued', 'queued', 1)]);
    expect(groupsIn(draw(before, [card('running', 'preparing', 0), card('queued', 'queued', 1)])).running).toBe('holding');
  });

  it('does not let a card that arrives running cross the top of a full column', () => {
    // Main pauses it and puts it in line a moment later.
    const before = draw(NO_RUN_GROUPS, [card('running', 'running', 5)]);
    expect(groupsIn(draw(before, [card('running', 'running', 5), card('arriving', 'running', 0)]))).toEqual({ running: 'holding', arriving: 'inLine' });
  });

  it('takes a card that starts in a free slot to the top', () => {
    const before = draw(NO_RUN_GROUPS, [card('done', 'running', 0), card('next', 'queued', 1)]);
    expect(groupsIn(draw(before, [card('done', 'suspended', 0), card('next', 'running', 1)]))).toEqual({ done: 'parked', next: 'holding' });
  });

  it('gives a free slot to the first of two cards that start at once', () => {
    const before = draw(NO_RUN_GROUPS, [card('low', 'queued', 4), card('high', 'queued', 1)]);
    expect(groupsIn(draw(before, [card('low', 'running', 4), card('high', 'running', 1)]))).toEqual({ high: 'holding', low: 'inLine' });
  });

  it('draws a card whose move is on its way in the group it joins', () => {
    const before = draw(NO_RUN_GROUPS, [card('queued', 'queued', 1)]);
    expect(groupsIn(draw(before, [card('queued', 'queued', 1), card('moving', 'running', 0, 'inLine')])).moving).toBe('inLine');
  });

  it('gives the same groups for the same input twice', () => {
    const cards = [card('running', 'running', 0), card('arriving', 'running', 1), card('queued', 'queued', 2)];
    const once = draw(draw(NO_RUN_GROUPS, [cards[0], cards[2]]), cards);
    expect(groupsIn(draw(once, cards))).toEqual(groupsIn(once));
  });

  it('holds every drawn card in its group while a card is dragged, and takes the change after', () => {
    const before = draw(NO_RUN_GROUPS, [card('running', 'running', 0), card('next', 'queued', 1)]);
    const changed = [card('running', 'suspended', 0), card('next', 'running', 1)];
    const during = draw(before, changed, { frozen: true });
    expect(groupsIn(during)).toEqual({ running: 'holding', next: 'inLine' });
    expect(groupsIn(draw(during, changed))).toEqual({ running: 'parked', next: 'holding' });
  });

  it('drops a column whose limit was turned off', () => {
    const before = draw(NO_RUN_GROUPS, [card('running', 'running', 0)]);
    expect(nextColumnRunGroups(before, [], false)).toBe(NO_RUN_GROUPS);
  });
});

describe('runGroupOfColumn', () => {
  it('is null for a column that does not sort by run order', () => {
    const groups = draw(NO_RUN_GROUPS, [card('running', 'running', 0)]);
    expect(runGroupOfColumn(groups, 'planning')).toBeNull();
    expect(runGroupOfColumn(groups, 'merge')?.('running')).toBe('holding');
  });
});

describe('cardRunStatesKey', () => {
  const sessions = (rows: Session[], spawnProgress: Record<string, string> = {}) => ({
    _sessionByTaskId: new Map(rows.map((row) => [row.taskId, row])),
    spawnProgress,
  });

  it('reads back what it wrote', () => {
    const key = cardRunStatesKey(['queued', 'user-paused', 'idle-paused', 'none'], sessions([
      session({ taskId: 'queued', status: 'queued' }),
      session({ taskId: 'user-paused', status: 'suspended', suspendedBy: 'user' }),
      session({ taskId: 'idle-paused', status: 'suspended', suspendedBy: 'auto' }),
    ]));
    const stateOf = readCardRunStates(key);
    expect(stateOf('queued')).toEqual({ kind: 'queued', pausedByUser: false });
    expect(stateOf('user-paused')).toEqual({ kind: 'suspended', pausedByUser: true });
    expect(stateOf('idle-paused')).toEqual({ kind: 'suspended', pausedByUser: false });
    expect(stateOf('none')).toEqual({ kind: 'none', pausedByUser: false });
    expect(stateOf('never-asked')).toEqual({ kind: 'none', pausedByUser: false });
  });

  it('is the same string for no tasks whatever the sessions do', () => {
    expect(cardRunStatesKey([], sessions([session({ taskId: 'other', status: 'running' })]))).toBe('');
    expect(readCardRunStates('')('other')).toEqual({ kind: 'none', pausedByUser: false });
  });

  it('reads a paused card with a spawn label as on its way', () => {
    expect(cardRunState(session({ status: 'suspended', suspendedBy: 'user' }), 'Resuming agent...').kind).toBe('preparing');
  });
});

describe('arrivingRunGroup', () => {
  it('joins the line only where the column starts an agent for it', () => {
    expect(arrivingRunGroup({ auto_spawn: true }, false)).toBe('inLine');
    expect(arrivingRunGroup({ auto_spawn: true }, true)).toBe('parked');
    expect(arrivingRunGroup({ auto_spawn: false }, false)).toBe('parked');
  });
});

describe('slideOffsets', () => {
  const heights: Record<string, number> = { a: 40, b: 60, c: 50 };
  const heightOf = (taskId: string): number | null => heights[taskId] ?? null;

  it('is each moved card\'s old place seen from its new one', () => {
    expect(slideOffsets(['a', 'b', 'c'], ['c', 'a', 'b'], heightOf, 8)).toEqual(new Map([['c', 116], ['a', -58], ['b', -58]]));
  });

  it('leaves out a card that keeps its place', () => {
    expect(slideOffsets(['a', 'b', 'c'], ['a', 'c', 'b'], heightOf, 8)).toEqual(new Map([['c', 68], ['b', -58]]));
  });

  it('slides nothing for a card that only joined or left the column', () => {
    expect(slideOffsets(['a', 'b'], ['c', 'a', 'b'], heightOf, 8).size).toBe(0);
    expect(slideOffsets(['a', 'b', 'c'], ['b', 'c'], heightOf, 8).size).toBe(0);
  });
});
