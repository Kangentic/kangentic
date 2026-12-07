import { describe, it, expect } from 'vitest';
import {
  isDirty,
  hasOverride,
  isNewDraftId,
  isOrderChanged,
  reconcileLaneOrder,
  getReorderedColumnIds,
  buildUpdateInput,
  buildCreateInput,
  planExitChoices,
} from '../../src/renderer/components/dialogs/BoardManagerDialog';
import type { Swimlane } from '../../src/shared/types';

function makeSwimlane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: 'lane-1',
    name: 'Code Review',
    description: null,
    role: null,
    position: 2,
    color: '#3b82f6',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: true,
    auto_command: '',
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    created_at: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('isNewDraftId', () => {
  it('returns true for the temporary "new:" prefix', () => {
    expect(isNewDraftId('new:abc-123')).toBe(true);
  });

  it('returns false for persisted ids', () => {
    expect(isNewDraftId('lane-1')).toBe(false);
    expect(isNewDraftId('todo')).toBe(false);
  });
});

describe('isDirty', () => {
  it('returns false when draft equals original', () => {
    const original = makeSwimlane();
    const draft = makeSwimlane();
    expect(isDirty(draft, original)).toBe(false);
  });

  it('returns true when draft differs from original', () => {
    const original = makeSwimlane({ name: 'Code Review' });
    const draft = makeSwimlane({ name: 'Reviews' });
    expect(isDirty(draft, original)).toBe(true);
  });

  it('returns true when original is undefined (a brand new draft)', () => {
    const draft = makeSwimlane();
    expect(isDirty(draft, undefined)).toBe(true);
  });

  it('detects changes deep inside the row', () => {
    const original = makeSwimlane({ permission_mode: null });
    const draft = makeSwimlane({ permission_mode: 'plan' });
    expect(isDirty(draft, original)).toBe(true);
  });
});

describe('hasOverride', () => {
  // Currently always returns false - the override dot was dropped from the
  // section nav because its semantics ended up too fuzzy. Per-field Reset
  // buttons cover the same information unambiguously inside each section.
  // The export is kept so a future revival has a stable contract.
  it('returns false for every section regardless of draft state', () => {
    const variants = [
      makeSwimlane(),
      makeSwimlane({ name: 'Renamed', color: '#ff0000', icon: 'pencil' }),
      makeSwimlane({ permission_mode: 'plan' }),
      makeSwimlane({ agent_override: 'codex' }),
      makeSwimlane({ model_override: 'gpt-5' }),
      makeSwimlane({ effort_override: 'high' }),
      makeSwimlane({ auto_command: '/review' }),
      makeSwimlane({ handoff_context: true }),
    ];
    for (const draft of variants) {
      // Handoff is no longer a section: its single toggle moved into Automation.
      for (const section of ['general', 'agent', 'auto'] as const) {
        expect(hasOverride(draft, section)).toBe(false);
      }
    }
  });
});

describe('isOrderChanged', () => {
  function originalsFrom(lanes: Swimlane[]): Record<string, Swimlane> {
    const map: Record<string, Swimlane> = {};
    for (const lane of lanes) map[lane.id] = lane;
    return map;
  }

  const todo = makeSwimlane({ id: 'todo', role: 'todo', position: 0 });
  const mid = makeSwimlane({ id: 'mid', position: 1 });
  const done = makeSwimlane({ id: 'done', role: 'done', position: 2 });
  const originals = originalsFrom([todo, mid, done]);

  it('returns false when laneOrder matches the position-sorted originals', () => {
    expect(isOrderChanged(['todo', 'mid', 'done'], originals)).toBe(false);
  });

  it('returns true when two persisted columns are swapped', () => {
    expect(isOrderChanged(['todo', 'done', 'mid'], originals)).toBe(true);
  });

  it('ignores unsaved new: drafts when comparing order', () => {
    expect(isOrderChanged(['todo', 'mid', 'new:x', 'done'], originals)).toBe(false);
  });

  it('returns false on a length mismatch (a pending create/delete, not a reorder)', () => {
    expect(isOrderChanged(['todo', 'mid'], originals)).toBe(false);
  });

  // Staged deletion: the removed lane is gone from laneOrder but still present
  // in `originals` (the row is not deleted until Save). Passing the staged ids
  // keeps the baseline aligned so a genuine reorder is still visible; the
  // default-argument cases above cover callers that pass nothing.
  it('ignores a staged delete rather than bailing out on the length mismatch', () => {
    expect(isOrderChanged(['todo', 'done'], originals, new Set(['mid']))).toBe(false);
  });

  it('still detects a reorder while a delete is staged', () => {
    expect(isOrderChanged(['done', 'todo'], originals, new Set(['mid']))).toBe(true);
  });
});

describe('reconcileLaneOrder', () => {
  const todo = makeSwimlane({ id: 'todo', role: 'todo', position: 0 });
  const mid = makeSwimlane({ id: 'mid', position: 1 });
  const done = makeSwimlane({ id: 'done', role: 'done', position: 2 });
  const lanes = [todo, mid, done];

  it('adopts store order when no local reorder is in flight', () => {
    // previousOrder is stale; without a local reorder we snap to store positions.
    expect(reconcileLaneOrder(['todo', 'done', 'mid'], lanes, false)).toEqual(['todo', 'mid', 'done']);
  });

  it('re-inserts unsaved new drafts before Done when adopting store order', () => {
    expect(reconcileLaneOrder(['todo', 'mid', 'new:x', 'done'], lanes, false))
      .toEqual(['todo', 'mid', 'new:x', 'done']);
  });

  it('preserves the relative order of TWO unsaved new: drafts when adopting store order (bug fix)', () => {
    // Regression test for the fixed bug: the old code spliced each draft into
    // `result` one at a time at a FIXED `insertAt` index, which lands each
    // subsequent draft before the previous one, silently reversing two or more
    // newly-added columns. The store snapshot only has todo/done (no 'mid');
    // previousOrder carries two never-persisted drafts that must come out in
    // the same relative order they were typed in.
    const todoOnly = makeSwimlane({ id: 'todo', role: 'todo', position: 0 });
    const doneOnly = makeSwimlane({ id: 'done', role: 'done', position: 2 });
    const previousOrder = ['todo', 'new:a', 'new:b', 'done'];
    expect(reconcileLaneOrder(previousOrder, [todoOnly, doneOnly], false))
      .toEqual(['todo', 'new:a', 'new:b', 'done']);
  });

  it('PRESERVES a local reorder against a store snapshot with different positions (risk-7)', () => {
    // The user dragged mid after done locally; a store re-sync (still old
    // positions) must not revert it.
    const localOrder = ['todo', 'done', 'mid'];
    expect(reconcileLaneOrder(localOrder, lanes, true)).toEqual(['todo', 'done', 'mid']);
  });

  it('drops ids the store no longer has while preserving a local reorder', () => {
    const localOrder = ['todo', 'done', 'mid'];
    const withoutMid = [todo, done];
    expect(reconcileLaneOrder(localOrder, withoutMid, true)).toEqual(['todo', 'done']);
  });

  it('appends never-seen store ids before Done while preserving a local reorder', () => {
    const localOrder = ['todo', 'done', 'mid'];
    const extra = makeSwimlane({ id: 'extra', position: 3 });
    // 'extra' was created elsewhere; it lands before Done, order otherwise intact.
    expect(reconcileLaneOrder(localOrder, [...lanes, extra], true)).toEqual(['todo', 'extra', 'done', 'mid']);
  });

  it('keeps unsaved new drafts in place while preserving a local reorder', () => {
    const localOrder = ['todo', 'new:x', 'mid', 'done'];
    expect(reconcileLaneOrder(localOrder, lanes, true)).toEqual(['todo', 'new:x', 'mid', 'done']);
  });

  // A staged delete is the one removal the store snapshot cannot express: the
  // lane is still in `swimlanes` because nothing is persisted until Save, so
  // both branches would re-insert it and silently undo the removal.
  it('does not re-insert a staged delete when adopting store order', () => {
    expect(reconcileLaneOrder(['todo', 'done'], lanes, false, new Set(['mid'])))
      .toEqual(['todo', 'done']);
  });

  it('does not re-insert a staged delete while preserving a local reorder', () => {
    expect(reconcileLaneOrder(['done', 'todo'], lanes, true, new Set(['mid'])))
      .toEqual(['done', 'todo']);
  });

  it('appends a never-seen store id at the END when there is no Done lane (preserve path)', () => {
    // No role:'done' lane in this store snapshot, so doneIndex is -1 and the
    // incoming id has nowhere to insert "before Done" - it must append at the
    // end instead of being dropped or landing at some other position.
    const localOrder = ['todo', 'mid'];
    const extraNoDone = makeSwimlane({ id: 'extra', position: 3 });
    expect(reconcileLaneOrder(localOrder, [todo, mid, extraNoDone], true))
      .toEqual(['todo', 'mid', 'extra']);
  });
});

describe('getReorderedColumnIds', () => {
  function originalsFrom(lanes: Swimlane[]): Record<string, Swimlane> {
    const map: Record<string, Swimlane> = {};
    for (const lane of lanes) map[lane.id] = lane;
    return map;
  }

  const todo = makeSwimlane({ id: 'todo', role: 'todo', position: 0 });
  const mid = makeSwimlane({ id: 'mid', position: 1 });
  const done = makeSwimlane({ id: 'done', role: 'done', position: 2 });
  const originals = originalsFrom([todo, mid, done]);

  it('returns an empty Set when laneOrder matches the position-sorted originals', () => {
    expect(getReorderedColumnIds(['todo', 'mid', 'done'], originals)).toEqual(new Set());
  });

  it('returns the set of both moved ids on a swap', () => {
    expect(getReorderedColumnIds(['todo', 'done', 'mid'], originals)).toEqual(new Set(['done', 'mid']));
  });

  it('returns an empty Set on a length mismatch (pending create/delete)', () => {
    expect(getReorderedColumnIds(['todo', 'mid'], originals)).toEqual(new Set());
  });

  it('ignores unsaved new: drafts', () => {
    expect(getReorderedColumnIds(['todo', 'mid', 'new:x', 'done'], originals)).toEqual(new Set());
  });
});

describe('buildUpdateInput', () => {
  it('forwards all fields for a custom column', () => {
    const original = makeSwimlane();
    const draft = makeSwimlane({
      name: '  Renamed  ',
      description: '  Documents the column  ',
      color: '#ff0000',
      icon: 'pencil',
      permission_mode: 'plan',
      auto_spawn: false,
      auto_command: '  /review  ',
      plan_exit_target_id: 'tests',
      agent_override: 'codex',
      model_override: '  gpt-5  ',
      effort_override: 'high',
      handoff_context: true,
      first_message_enabled: false,
      first_message: '/opsx-apply {{title}}',
      first_message_filter: { priorities: { with: [], without: [] }, labels: { with: [' bug '], without: ['ui'] } },
      first_message_condition: '  The task is a bug fix  ',
    });
    const input = buildUpdateInput(draft, original);
    expect(input).toEqual({
      id: 'lane-1',
      name: 'Renamed',
      description: 'Documents the column',
      color: '#ff0000',
      icon: 'pencil',
      permission_mode: 'plan',
      auto_spawn: false,
      auto_command: '/review',
      first_message_enabled: false,
      first_message: '/opsx-apply {{title}}',
      first_message_filter: { priorities: { with: [], without: [] }, labels: { with: ['bug'], without: ['ui'] } },
      first_message_condition: 'The task is a bug fix',
      plan_exit_target_id: 'tests',
      agent_override: 'codex',
      model_override: 'gpt-5',
      effort_override: 'high',
      handoff_context: true,
    });
  });

  it('strips agent fields for role-pinned columns (todo)', () => {
    const original = makeSwimlane({ id: 'todo', role: 'todo' });
    const draft = makeSwimlane({
      id: 'todo',
      role: 'todo',
      name: 'Backlog',
      permission_mode: 'plan',
      auto_command: '/should-be-stripped',
      handoff_context: true,
      agent_override: 'codex',
    });
    const input = buildUpdateInput(draft, original);
    expect(input.permission_mode).toBeUndefined();
    expect(input.auto_spawn).toBeUndefined();
    expect(input.auto_command).toBeUndefined();
    expect(input.agent_override).toBeUndefined();
    expect(input.model_override).toBeUndefined();
    expect(input.effort_override).toBeUndefined();
    expect(input.handoff_context).toBeUndefined();
    // General fields still flow through.
    expect(input.name).toBe('Backlog');
  });

  it('omits plan_exit_target_id when permission_mode is not plan', () => {
    const original = makeSwimlane();
    const draft = makeSwimlane({ permission_mode: null, plan_exit_target_id: 'tests' });
    expect(buildUpdateInput(draft, original).plan_exit_target_id).toBeUndefined();
  });

  it('coerces empty strings to null on save', () => {
    const draft = makeSwimlane({
      auto_command: '   ',
      agent_override: '',
      model_override: '',
      effort_override: '',
    });
    const input = buildUpdateInput(draft, makeSwimlane());
    expect(input.auto_command).toBeNull();
    expect(input.agent_override).toBeNull();
    expect(input.model_override).toBeNull();
    expect(input.effort_override).toBeNull();
  });
});

describe('buildCreateInput', () => {
  it('produces a SwimlaneCreateInput from a new draft', () => {
    const draft = makeSwimlane({
      id: 'new:abc',
      name: 'New stage',
      color: '#10b981',
      permission_mode: 'plan',
      plan_exit_target_id: 'review',
      auto_command: '/start',
      handoff_context: true,
    });
    const input = buildCreateInput(draft);
    expect(input.name).toBe('New stage');
    expect(input.color).toBe('#10b981');
    expect(input.permission_mode).toBe('plan');
    expect(input.plan_exit_target_id).toBe('review');
    expect(input.auto_command).toBe('/start');
    expect(input.handoff_context).toBe(true);
  });

  it('coerces empty auto_command to null', () => {
    const draft = makeSwimlane({ id: 'new:abc', auto_command: '' });
    expect(buildCreateInput(draft).auto_command).toBeNull();
  });

  // A new column's first message takes a Condition before its first save, so the
  // create has to carry it or the column opens every task on the message.
  it('carries the first message Condition, normalized (#1303)', () => {
    const draft = makeSwimlane({
      id: 'new:abc',
      first_message_filter: { priorities: { with: [], without: [] }, labels: { with: [' bug '], without: ['ui'] } },
      first_message_condition: '  The task is a bug fix  ',
    });
    const input = buildCreateInput(draft);
    expect(input.first_message_filter).toEqual({ priorities: { with: [], without: [] }, labels: { with: ['bug'], without: ['ui'] } });
    expect(input.first_message_condition).toBe('The task is a bug fix');
  });

  it('omits plan_exit_target_id when not in plan mode', () => {
    const draft = makeSwimlane({ id: 'new:abc', permission_mode: null, plan_exit_target_id: 'tests' });
    expect(buildCreateInput(draft).plan_exit_target_id).toBeUndefined();
  });

  // Plan approval is only meaningful while the column runs in plan mode, so a
  // new column sends it there and nowhere else. The non-plan draft carries
  // Automatic on purpose: without it, "not sent" would hold even with the gate gone.
  it('sends plan_approval for a plan-mode draft', () => {
    const draft = makeSwimlane({ id: 'new:abc', permission_mode: 'plan', plan_approval: 'automatic' });
    expect(buildCreateInput(draft).plan_approval).toBe('automatic');
  });

  it('omits plan_approval when not in plan mode, even if the draft holds Automatic', () => {
    const draft = makeSwimlane({ id: 'new:abc', permission_mode: null, plan_approval: 'automatic' });
    expect(buildCreateInput(draft).plan_approval).toBeUndefined();
  });
});

describe('planExitChoices', () => {
  // Position values and the insertion order of `drafts` both differ from the
  // order the tests pass as `laneOrder`, so a result that followed either of
  // them would read wrong.
  const todo = makeSwimlane({ id: 'todo', name: 'To Do', role: 'todo', position: 0, color: '#6b7280', icon: 'layers' });
  const planning = makeSwimlane({ id: 'planning', name: 'Planning', permission_mode: 'plan', position: 1, color: '#8b5cf6', icon: 'map' });
  const executing = makeSwimlane({ id: 'executing', name: 'Executing', position: 2, color: '#3b82f6', icon: 'square-terminal' });
  const review = makeSwimlane({ id: 'review', name: 'Code Review', position: 3, color: '#f59e0b', icon: 'code' });
  const done = makeSwimlane({ id: 'done', name: 'Done', role: 'done', position: 4, color: '#10b981', icon: 'check' });
  const unsaved = makeSwimlane({ id: 'new:draft', name: 'New column', position: 0, color: '#ef4444', icon: null });

  const drafts: Record<string, Swimlane> = {
    review,
    done,
    [unsaved.id]: unsaved,
    planning,
    todo,
    executing,
  };
  const noNewDrafts: ReadonlySet<string> = new Set();

  function idsOf(choices: ReturnType<typeof planExitChoices>): string[] {
    return choices.map((choice) => choice.value);
  }

  it('lists every saved column but To Do and Done, in laneOrder', () => {
    const laneOrder = ['todo', 'executing', 'planning', 'review', 'done'];
    expect(idsOf(planExitChoices(laneOrder, drafts, planning, noNewDrafts)))
      .toEqual(['executing', 'planning', 'review']);
  });

  it('follows laneOrder, not position or the order of the drafts record', () => {
    const laneOrder = ['review', 'planning', 'executing'];
    expect(idsOf(planExitChoices(laneOrder, drafts, planning, noNewDrafts)))
      .toEqual(['review', 'planning', 'executing']);
  });

  it('values each choice by column id and carries its name, color, icon and role', () => {
    const choices = planExitChoices(['planning', 'review'], drafts, planning, noNewDrafts);
    expect(choices).toEqual([
      { value: 'planning', name: 'Planning', color: '#8b5cf6', icon: 'map', role: null },
      { value: 'review', name: 'Code Review', color: '#f59e0b', icon: 'code', role: null },
    ]);
  });

  it('lists the column itself, which is how a plan column keeps the task where it is', () => {
    // An unsaved column fails the general test (it is in `newDraftIds`), so only
    // the "is the column itself" clause can list it.
    const column = makeSwimlane({ id: 'new:self', name: 'Scratch', permission_mode: 'plan' });
    const withSelf = { ...drafts, [column.id]: column };
    const laneOrder = ['planning', 'new:self', 'executing'];
    expect(idsOf(planExitChoices(laneOrder, withSelf, column, new Set(['new:self']))))
      .toEqual(['planning', 'new:self', 'executing']);
  });

  it('leaves out an unsaved new column that is not the column being edited', () => {
    const laneOrder = ['planning', 'new:draft', 'executing'];
    expect(idsOf(planExitChoices(laneOrder, drafts, planning, new Set(['new:draft']))))
      .toEqual(['planning', 'executing']);
  });

  it('keeps a saved target the list would otherwise drop, so opening the dialog never re-points it', () => {
    const pointedAtDone = makeSwimlane({ id: 'planning', name: 'Planning', permission_mode: 'plan', plan_exit_target_id: 'done' });
    const withPointer = { ...drafts, planning: pointedAtDone };
    const laneOrder = ['todo', 'planning', 'executing', 'done'];
    // Done is listed because it is the saved target; To Do is not, which shows
    // the exception is for that one column and not a general admission of role columns.
    expect(idsOf(planExitChoices(laneOrder, withPointer, pointedAtDone, noNewDrafts)))
      .toEqual(['planning', 'executing', 'done']);
  });

  it('skips a laneOrder id that has no draft', () => {
    const laneOrder = ['planning', 'removed', 'executing'];
    expect(idsOf(planExitChoices(laneOrder, drafts, planning, noNewDrafts)))
      .toEqual(['planning', 'executing']);
  });
});
