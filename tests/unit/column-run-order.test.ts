/**
 * The order of a column with an agent limit, and where a drop in it lands
 * (`src/shared/sessions/column-run-order.ts`). Main and the board both read it,
 * so a wrong slot here starts the wrong task next.
 */
import { describe, it, expect } from 'vitest';
import {
  anchorToRawPosition,
  idsWithTaskAtAnchor,
  runDropAt,
  sortByRunOrder,
  sortsByRunOrder,
  type RunGroup,
  type RunOrderTask,
} from '../../src/shared/sessions/column-run-order';

const groupsOf = (groups: Record<string, RunGroup>) => (taskId: string): RunGroup => groups[taskId] ?? 'parked';

/** Cards drawn top to bottom: `[id, group, position]`. */
function column(...cards: Array<[string, RunGroup, number]>): { tasks: RunOrderTask[]; groupOf: (taskId: string) => RunGroup } {
  return {
    tasks: cards.map(([id, , position]) => ({ id, position })),
    groupOf: groupsOf(Object.fromEntries(cards.map(([id, group]) => [id, group]))),
  };
}

describe('sortsByRunOrder', () => {
  it('is only for a column with a limit', () => {
    expect(sortsByRunOrder({ max_agents: null })).toBe(false);
    expect(sortsByRunOrder({ max_agents: 1 })).toBe(true);
    expect(sortsByRunOrder({ max_agents: 3 })).toBe(true);
  });
});

describe('sortByRunOrder', () => {
  it('draws the running card, then the line, then the paused cards, each by position', () => {
    const { tasks, groupOf } = column(
      ['paused-high', 'parked', 0],
      ['next', 'inLine', 1],
      ['running', 'holding', 5],
      ['last', 'inLine', 7],
      ['paused-low', 'parked', 9],
    );
    expect(sortByRunOrder(tasks, groupOf).map((task) => task.id)).toEqual(['running', 'next', 'last', 'paused-high', 'paused-low']);
  });

  it('puts every running card on top under a limit of two', () => {
    const { tasks, groupOf } = column(['waiting', 'inLine', 0], ['one', 'holding', 1], ['two', 'holding', 2]);
    expect(sortByRunOrder(tasks, groupOf).map((task) => task.id)).toEqual(['one', 'two', 'waiting']);
  });
});

describe('runDropAt', () => {
  const full = column(['running', 'holding', 3], ['first', 'inLine', 4], ['second', 'inLine', 8], ['paused', 'parked', 1]);

  it('lands a waiting card where it was dropped in the line', () => {
    expect(runDropAt(full.tasks, full.groupOf, 2, 'inLine')).toEqual({ slot: 2, anchor: { kind: 'before', taskId: 'second' } });
  });

  it('never lands a waiting card above the running one', () => {
    expect(runDropAt(full.tasks, full.groupOf, 0, 'inLine')).toEqual({ slot: 1, anchor: { kind: 'before', taskId: 'first' } });
  });

  it('puts a waiting card dropped among paused cards at the end of the line', () => {
    expect(runDropAt(full.tasks, full.groupOf, 4, 'inLine')).toEqual({ slot: 3, anchor: { kind: 'end' } });
  });

  it('keeps a paused card among the paused cards', () => {
    expect(runDropAt(full.tasks, full.groupOf, 0, 'parked')).toEqual({ slot: 3, anchor: { kind: 'before', taskId: 'paused' } });
  });

  it('keeps the one running card on top', () => {
    const others = column(['first', 'inLine', 4], ['paused', 'parked', 1]);
    expect(runDropAt(others.tasks, others.groupOf, 2, 'holding').slot).toBe(0);
  });

  it('reorders two running cards among themselves, and not to the end of the column', () => {
    const others = column(['other-running', 'holding', 3], ['first', 'inLine', 4]);
    expect(runDropAt(others.tasks, others.groupOf, 2, 'holding')).toEqual({ slot: 1, anchor: { kind: 'after', taskId: 'other-running' } });
    expect(runDropAt(others.tasks, others.groupOf, 0, 'holding')).toEqual({ slot: 0, anchor: { kind: 'before', taskId: 'other-running' } });
  });

  it('takes a card into an empty column', () => {
    expect(runDropAt([], groupsOf({}), 0, 'inLine')).toEqual({ slot: 0, anchor: { kind: 'end' } });
  });
});

describe('anchorToRawPosition', () => {
  const others = [{ id: 'above', position: 2 }, { id: 'below', position: 9 }];

  it('is the position of the card it goes before, for a card from another column', () => {
    expect(anchorToRawPosition(others, { kind: 'before', taskId: 'below' }, null)).toBe(9);
  });

  it('allows for the place a card in the column leaves behind', () => {
    // Taking out position 5 moves `below` from 9 to 8 before the card goes in.
    expect(anchorToRawPosition(others, { kind: 'before', taskId: 'below' }, 5)).toBe(8);
    expect(anchorToRawPosition(others, { kind: 'before', taskId: 'above' }, 5)).toBe(2);
    expect(anchorToRawPosition(others, { kind: 'after', taskId: 'above' }, 5)).toBe(3);
  });

  it('names no position at the end', () => {
    expect(anchorToRawPosition(others, { kind: 'end' }, 5)).toBeUndefined();
  });
});

describe('idsWithTaskAtAnchor', () => {
  it('places the task and leaves every other where it was', () => {
    expect(idsWithTaskAtAnchor(['a', 'b', 'c'], 'c', { kind: 'before', taskId: 'a' })).toEqual(['c', 'a', 'b']);
    expect(idsWithTaskAtAnchor(['a', 'b', 'c'], 'a', { kind: 'after', taskId: 'b' })).toEqual(['b', 'a', 'c']);
    expect(idsWithTaskAtAnchor(['a', 'b'], 'new', { kind: 'end' })).toEqual(['a', 'b', 'new']);
  });
});
