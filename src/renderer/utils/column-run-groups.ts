import type { RunGroup, RunGroupOf, RunOrderTask } from '../../shared/sessions/column-run-order';
import type { Session, SessionDisplayState } from '../../shared/types';
import { getTaskProgress } from './task-progress';

/**
 * Which part of a column with an agent limit each of its cards is drawn in: the
 * agents holding its slots, the tasks waiting for one, then everything else
 * (`src/shared/sessions/column-run-order.ts`).
 *
 * The card's own session state answers it, apart from two moments where a card
 * would jump away and come back. So the groups the board drew last are an input.
 * Pure, and the same input twice gives the same groups.
 */

const GROUP_OF_KIND = {
  running: 'holding',
  initializing: 'holding',
  queued: 'inLine',
  preparing: 'inLine',
  suspended: 'parked',
  exited: 'parked',
  none: 'parked',
} satisfies Record<SessionDisplayState['kind'], RunGroup>;

/** What a card's session says of its place. */
export interface CardRunState {
  kind: SessionDisplayState['kind'];
  /** The user paused it, so a move into a column does not start it. */
  pausedByUser: boolean;
}

export function cardRunState(session: Session | undefined, spawnProgressLabel: string | null): CardRunState {
  return {
    kind: getTaskProgress({ session, spawnProgressLabel }).kind,
    pausedByUser: session?.status === 'suspended' && session.suspendedBy === 'user',
  };
}

const NO_STATE: CardRunState = { kind: 'none', pausedByUser: false };
const PAUSED_BY_USER_MARK = '!';

interface SessionsForRunState {
  _sessionByTaskId: ReadonlyMap<string, Session>;
  spawnProgress: Readonly<Record<string, string>>;
}

/**
 * The run states of `taskIds` as one string, for a store selector: it changes
 * only when a card's place could. Empty for no tasks, so a board with no
 * limited column never re-renders on a session push.
 */
export function cardRunStatesKey(taskIds: readonly string[], sessions: SessionsForRunState): string {
  return taskIds.map((taskId) => {
    const state = cardRunState(sessions._sessionByTaskId.get(taskId), sessions.spawnProgress[taskId] ?? null);
    return `${taskId}=${state.kind}${state.pausedByUser ? PAUSED_BY_USER_MARK : ''}`;
  }).join(',');
}

/** Reads `cardRunStatesKey` back. A task it does not name reads as one with no agent. */
export function readCardRunStates(key: string): (taskId: string) => CardRunState {
  const states = new Map<string, CardRunState>();
  for (const entry of key === '' ? [] : key.split(',')) {
    const [taskId, value] = entry.split('=');
    const pausedByUser = value.endsWith(PAUSED_BY_USER_MARK);
    states.set(taskId, {
      kind: (pausedByUser ? value.slice(0, -PAUSED_BY_USER_MARK.length) : value) as SessionDisplayState['kind'],
      pausedByUser,
    });
  }
  return (taskId) => states.get(taskId) ?? NO_STATE;
}

/** The part of a column a card dragged in from another column joins: the line, when the column starts an agent for it. */
export function arrivingRunGroup(column: { auto_spawn: boolean }, pausedByUser: boolean): RunGroup {
  return column.auto_spawn && !pausedByUser ? 'inLine' : 'parked';
}

export interface RunCard extends RunOrderTask {
  state: CardRunState;
  /** Set while the card's move into this column is still on its way: the group it joins. */
  arrivingAs: RunGroup | null;
}

export interface RunColumn {
  id: string;
  maxAgents: number;
  cards: readonly RunCard[];
}

/** Each limited column's cards by group, keyed by column id and then task id. */
export type ColumnRunGroups = ReadonlyMap<string, ReadonlyMap<string, RunGroup>>;

export const NO_RUN_GROUPS: ColumnRunGroups = new Map();

/** One column's groups as a lookup, or null for a column that does not sort by them. */
export function runGroupOfColumn(groups: ColumnRunGroups, columnId: string): RunGroupOf | null {
  const column = groups.get(columnId);
  return column ? (taskId) => column.get(taskId) ?? 'parked' : null;
}

function groupsOfColumn(column: RunColumn, before: ReadonlyMap<string, RunGroup> | undefined): Map<string, RunGroup> {
  const groups = new Map<string, RunGroup>();
  const startedSince: RunCard[] = [];
  let slotsHeld = 0;
  for (const card of column.cards) {
    if (card.arrivingAs) {
      groups.set(card.id, card.arrivingAs);
      continue;
    }
    const heldASlot = before?.get(card.id) === 'holding';
    // A restart in place keeps the column's slot in main while the card reads
    // as preparing.
    const group = card.state.kind === 'preparing' && heldASlot ? 'holding' : GROUP_OF_KIND[card.state.kind];
    if (group === 'holding' && before && !heldASlot) {
      startedSince.push(card);
      continue;
    }
    if (group === 'holding') slotsHeld += 1;
    groups.set(card.id, group);
  }
  // A card that arrives running while the slots are taken is about to be
  // paused and put in line. It must not cross the top of the column first.
  startedSince.sort((left, right) => left.position - right.position);
  for (const card of startedSince) {
    groups.set(card.id, slotsHeld < column.maxAgents ? 'holding' : 'inLine');
    slotsHeld += 1;
  }
  return groups;
}

/**
 * The columns' groups now, from the ones drawn last. A column with none drawn
 * (the board just mounted, the project changed, the limit was just turned on)
 * takes every running card as holding a slot.
 *
 * `frozen` holds the order still under a drag: a card keeps the group it was
 * drawn in, and a drop is measured against the cards the user sees.
 */
export function nextColumnRunGroups(
  previous: ColumnRunGroups,
  columns: readonly RunColumn[],
  frozen: boolean,
): ColumnRunGroups {
  if (columns.length === 0) return NO_RUN_GROUPS;
  const next = new Map<string, ReadonlyMap<string, RunGroup>>();
  for (const column of columns) {
    const before = previous.get(column.id);
    const groups = groupsOfColumn(column, before);
    if (frozen && before) {
      for (const taskId of groups.keys()) {
        const drawn = before.get(taskId);
        if (drawn) groups.set(taskId, drawn);
      }
    }
    next.set(column.id, groups);
  }
  return next;
}
