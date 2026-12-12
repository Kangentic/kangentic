import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyStructuralSharing,
  applySwimlaneStructuralSharing,
  keepIfSameJson,
  keepIfUnchanged,
} from '../../src/renderer/stores/board-store/structural-sharing';
import type { Task, Swimlane } from '../../src/shared/types';

const REPO_ROOT = path.resolve(__dirname, '../..');
const TYPES_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'src/shared/types.ts'), 'utf8');
const SHARING_SOURCE = fs.readFileSync(
  path.join(REPO_ROOT, 'src/renderer/stores/board-store/structural-sharing.ts'),
  'utf8',
);

/**
 * Top-level property names declared on an interface in `src/shared/types.ts`.
 *
 * Property lines sit at exactly two spaces of indent; doc-comment lines inside
 * the body start with three spaces and a star, so the indent alone separates
 * them. Neither interface this is used on nests an object literal, and a nested
 * one would need this revisited rather than silently mis-parsed - hence the
 * assertion in each caller that the list is non-empty and plausible.
 */
function declaredInterfaceFields(interfaceName: string): string[] {
  const start = TYPES_SOURCE.indexOf(`export interface ${interfaceName} {`);
  if (start < 0) throw new Error(`Could not find "export interface ${interfaceName}" in types.ts`);
  const end = TYPES_SOURCE.indexOf('\n}', start);
  if (end < 0) throw new Error(`Could not find the end of interface ${interfaceName}`);
  const body = TYPES_SOURCE.slice(start, end);
  const fields = [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]);
  if (fields.length < 5) throw new Error(`Parsed only ${fields.length} fields off ${interfaceName}; the parser needs revisiting`);
  return fields;
}

/**
 * Property names a comparator function reads off its `previous` argument. This
 * catches both the `previous.x !== next.x` compares and the `previous.labels ??
 * []` array special-case, so a field handled either way counts as covered.
 */
function comparedFields(functionName: string): string[] {
  const start = SHARING_SOURCE.indexOf(`function ${functionName}(`);
  if (start < 0) throw new Error(`Could not find "function ${functionName}" in structural-sharing.ts`);
  const end = SHARING_SOURCE.indexOf('\n}', start);
  const body = SHARING_SOURCE.slice(start, end);
  return [...new Set([...body.matchAll(/\bprevious\.(\w+)\b/g)].map((match) => match[1]))];
}

/**
 * `applyStructuralSharing` is our narrow port of TanStack Query's default
 * "structural sharing" optimization: reuse the previous object reference for
 * every task whose contents are unchanged so `React.memo` on TaskCard can
 * short-circuit. These tests lock the contract.
 */

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    display_id: 1,
    title: 'Task',
    description: 'Description',
    swimlane_id: 'lane-1',
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    worktree_folder: null,
    worktree_skip_reason: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    pr_state: null,
    pr_merge_readiness: null,
    head_sha: null,
    pushed_branch: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    attachment_count: 0,
    run_mode: 'column_settings',
    automations_disabled: false,
    archived_at: null,
    created_at: '2026-04-17T00:00:00.000Z',
    updated_at: '2026-04-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('applyStructuralSharing: issue links (#1317)', () => {
  const link = (overrides: Partial<Task['issue_links'][number]> = {}): Task['issue_links'][number] => ({
    url: 'https://github.com/owner/repo/issues/1089',
    tracker: 'github',
    issue_id: '1089',
    display_id: '#1089',
    repository: 'owner/repo',
    title: null,
    ...overrides,
  }) as Task['issue_links'][number];

  it('keeps the reference for identical links', () => {
    const previous = makeTask({ issue_links: [link()] });
    const next = makeTask({ issue_links: [link()] });
    expect(applyStructuralSharing([previous], [next])[0]).toBe(previous);
  });

  it('takes the new reference when main fills in a title and updated_at is unchanged', () => {
    const previous = makeTask({ issue_links: [link({ title: null })] });
    const next = makeTask({ issue_links: [link({ title: 'Fix the thing' })] });
    expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
  });

  it('takes the new reference when a link is added or removed', () => {
    const without = makeTask({ issue_links: [] });
    const withLink = makeTask({ issue_links: [link()] });
    expect(applyStructuralSharing([without], [withLink])[0]).toBe(withLink);
    const stillWithLink = makeTask({ issue_links: [link()] });
    const removed = makeTask({ issue_links: [] });
    expect(applyStructuralSharing([stillWithLink], [removed])[0]).toBe(removed);
  });

  it('takes the new reference when a link\'s display_id changes', () => {
    const previous = makeTask({ issue_links: [link({ display_id: '#1089' })] });
    const next = makeTask({ issue_links: [link({ display_id: '#1090' })] });
    expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
  });
});

describe('applyStructuralSharing: local artifacts', () => {
  const saved = (latestVersion: number, published: { url: string; version: number } | null = null): NonNullable<Task['local_artifacts']> => [
    { id: 'art-pricing', name: 'Pricing', kind: 'page', latestVersion, originalKind: null, originalUrl: null, published: published && { ...published, publishedAt: '' }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
  ];

  it('keeps the reference for an identical list and takes the new one after a save', () => {
    const previous = makeTask({ local_artifacts: saved(1) });
    expect(applyStructuralSharing([previous], [makeTask({ local_artifacts: saved(1) })])[0]).toBe(previous);
    const next = makeTask({ local_artifacts: saved(2) });
    expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
  });

  // A Publish changes no version and no updatedAt, so only its link tells the card it is published.
  it('takes the new reference when a version is published or published again', () => {
    const previous = makeTask({ local_artifacts: saved(2) });
    const published = makeTask({ local_artifacts: saved(2, { url: 'https://example.test/p', version: 2 }) });
    expect(applyStructuralSharing([previous], [published])[0]).toBe(published);
    const republished = makeTask({ local_artifacts: saved(2, { url: 'https://example.test/p', version: 1 }) });
    expect(applyStructuralSharing([published], [republished])[0]).toBe(republished);
  });
});

describe('applyStructuralSharing', () => {
  it('reuses previous task reference when fields are identical', () => {
    const previous = makeTask();
    const next = makeTask();
    expect(previous).not.toBe(next); // different objects

    const result = applyStructuralSharing([previous], [next]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(previous); // SAME reference as previous
  });

  it('uses next reference when any primitive field changed', () => {
    const previous = makeTask({ title: 'Old' });
    const next = makeTask({ title: 'New' });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
    expect(result[0].title).toBe('New');
  });

  it('uses next reference when position changed (task was moved)', () => {
    const previous = makeTask({ position: 0 });
    const next = makeTask({ position: 3 });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  it('uses next reference when worktree_folder changed', () => {
    const previous = makeTask({ worktree_folder: null });
    const next = makeTask({ worktree_folder: '460' });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  // A background PR sweep or an explicit "Refresh pull request" can resolve a new merge
  // verdict while the link itself (url/number/state) stays exactly the same -
  // see pr-link-ladder.test.ts's "fires when only the merge-readiness verdict
  // changes (url/number/state unchanged)". Without this comparison the card
  // would keep the stale chip reference until an unrelated field changed too.
  it('uses next reference when pr_merge_readiness changed with url/number/state unchanged', () => {
    const previous = makeTask({
      pr_url: 'https://github.com/owner/repo/pull/10',
      pr_number: 10,
      pr_state: 'open',
      pr_merge_readiness: 'ready',
    });
    const next = makeTask({
      pr_url: 'https://github.com/owner/repo/pull/10',
      pr_number: 10,
      pr_state: 'open',
      pr_merge_readiness: 'blocked',
    });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  it('uses next reference when run_mode differs (Column Settings vs Agent Override)', () => {
    const previous = makeTask({ run_mode: 'column_settings' });
    const next = makeTask({ run_mode: 'agent_override' });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  // The card's automations strip and its menu row read the switch, so a write
  // that changes only the switch still has to reach the card. Without this
  // comparison the card would keep the stale strip until an unrelated field
  // changed too.
  it('uses next reference when automations_disabled changed and nothing else did', () => {
    const previous = makeTask({ automations_disabled: false });
    const next = makeTask({ automations_disabled: true });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
    expect(result[0].automations_disabled).toBe(true);
  });

  it('reuses previous reference when automations_disabled is the same on both sides', () => {
    const previous = makeTask({ automations_disabled: true });
    const next = makeTask({ automations_disabled: true });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(previous);
  });

  it('uses next reference when labels array differs in length', () => {
    const previous = makeTask({ labels: ['bug'] });
    const next = makeTask({ labels: ['bug', 'regression'] });

    const result = applyStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  it('uses next reference when labels differ in order (treats order as meaningful)', () => {
    const previous = makeTask({ labels: ['bug', 'frontend'] });
    const next = makeTask({ labels: ['frontend', 'bug'] });

    const result = applyStructuralSharing([previous], [next]);

    // Documented behavior: order matters. Worst case is a false-negative
    // (unnecessary re-render), never a false-positive (stale data).
    expect(result[0]).toBe(next);
  });

  it('reuses references for unchanged tasks even when a sibling changed', () => {
    const previousA = makeTask({ id: 'a', title: 'A' });
    const previousB = makeTask({ id: 'b', title: 'B-old' });
    const previousC = makeTask({ id: 'c', title: 'C' });
    const nextA = makeTask({ id: 'a', title: 'A' });
    const nextB = makeTask({ id: 'b', title: 'B-new' });
    const nextC = makeTask({ id: 'c', title: 'C' });

    const result = applyStructuralSharing(
      [previousA, previousB, previousC],
      [nextA, nextB, nextC],
    );

    expect(result[0]).toBe(previousA); // reused
    expect(result[1]).toBe(nextB); // replaced (title changed)
    expect(result[2]).toBe(previousC); // reused
  });

  it('passes through new tasks that were not present before', () => {
    const previous = makeTask({ id: 'a' });
    const next = makeTask({ id: 'b' });

    const result = applyStructuralSharing([previous], [next]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(next);
  });

  it('drops tasks removed from the next list', () => {
    const previousA = makeTask({ id: 'a' });
    const previousB = makeTask({ id: 'b' });
    const nextA = makeTask({ id: 'a' });

    const result = applyStructuralSharing([previousA, previousB], [nextA]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(previousA); // reused
    // previousB is not in result - correct
  });

  it('returns the next array verbatim when previous is empty', () => {
    const next = [makeTask({ id: 'a' }), makeTask({ id: 'b' })];
    const result = applyStructuralSharing([], next);
    expect(result).toBe(next);
  });

  it('returns a new outer array reference even when every task was reused', () => {
    const previous = [makeTask({ id: 'a' }), makeTask({ id: 'b' })];
    const next = [makeTask({ id: 'a' }), makeTask({ id: 'b' })];

    const result = applyStructuralSharing(previous, next);

    // Outer ref MUST break - downstream memos (tasksPerLane, swimlane taskIds)
    // rely on this to re-evaluate after any loadBoard roundtrip.
    expect(result).not.toBe(previous);
    expect(result).not.toBe(next);
    expect(result[0]).toBe(previous[0]);
    expect(result[1]).toBe(previous[1]);
  });

  // Guard against silent drift: when a new field is added to the Task
  // interface, taskContentsMatch must compare it. Otherwise the equality check
  // reuses a stale reference and React.memo misses the change.
  //
  // This reads the REAL interface out of src/shared/types.ts rather than
  // counting a local fixture's keys. The count form could not fire for a field
  // the fixture itself omitted, and the fixture omitted ten of them - so a new
  // Task field added to neither passed silently. `tests/**` is outside
  // tsconfig's `include`, so the compiler will not catch it either; this scan is
  // the only thing that can.
  it('guards against Task-interface field drift', () => {
    const declared = declaredInterfaceFields('Task');
    const compared = comparedFields('taskContentsMatch');
    const missing = declared.filter((field) => !compared.includes(field));
    expect(
      missing,
      `taskContentsMatch does not compare these Task fields, so a change to one of them `
      + `reuses the stale object and the card never re-renders: ${missing.join(', ')}`,
    ).toEqual([]);
    // The interface is the source of truth, so a compared field that no longer
    // exists is dead weight worth deleting.
    const extra = compared.filter((field) => !declared.includes(field));
    expect(extra, `taskContentsMatch compares fields Task no longer declares: ${extra.join(', ')}`).toEqual([]);
  });

  it('guards against Swimlane-interface field drift, by the same derivation', () => {
    const declared = declaredInterfaceFields('Swimlane');
    const compared = comparedFields('swimlaneContentsMatch');
    const missing = declared.filter((field) => !compared.includes(field));
    expect(
      missing,
      `swimlaneContentsMatch does not compare these Swimlane fields: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  // An artifact write does not bump updated_at, so this comparison is the only
  // thing that hands the board a new task object after one.
  describe('artifacts', () => {
    const artifact = (url: string, name: string | null = null, source: 'user' | 'agent' = 'user') => ({
      url,
      name,
      source,
      added_at: '2026-04-17T00:00:00.000Z',
    });
    const withArtifacts = (artifacts: Task['artifacts']): Task => makeTask({ artifacts });

    it('returns a new reference when an artifact was added', () => {
      const previous = withArtifacts([artifact('https://example.com/a')]);
      const next = withArtifacts([artifact('https://example.com/a'), artifact('https://example.com/b')]);
      expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
    });

    it('returns a new reference when an artifact was renamed', () => {
      const previous = withArtifacts([artifact('https://example.com/a', 'Old')]);
      const next = withArtifacts([artifact('https://example.com/a', 'New')]);
      expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
    });

    it('returns a new reference when only an artifact source changed', () => {
      const previous = withArtifacts([artifact('https://example.com/a', null, 'user')]);
      const next = withArtifacts([artifact('https://example.com/a', null, 'agent')]);
      expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
    });

    it('keeps the previous reference when the artifact list is equal', () => {
      const previous = withArtifacts([artifact('https://example.com/a', 'Same')]);
      const next = withArtifacts([artifact('https://example.com/a', 'Same')]);
      expect(applyStructuralSharing([previous], [next])[0]).toBe(previous);
    });
  });

  it('handles absent labels defensively', () => {
    // Legacy IPC payloads that skipped the labels column would arrive with
    // `labels === undefined`. The helper must not crash. The Task interface
    // declares `labels: string[]` (required), so we model the malformed
    // shape explicitly and cast at the boundary to exercise the runtime
    // fallback without disabling type checking more broadly.
    type TaskMissingLabels = Omit<Task, 'labels'> & { labels?: undefined };
    const previousMalformed: TaskMissingLabels = { ...makeTask(), labels: undefined };
    const nextMalformed: TaskMissingLabels = { ...makeTask(), labels: undefined };

    const result = applyStructuralSharing(
      [previousMalformed as unknown as Task],
      [nextMalformed as unknown as Task],
    );
    expect(result[0]).toBe(previousMalformed);
  });
});

function makeSwimlane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: 'lane-1',
    name: 'To Do',
    description: null,
    role: null,
    position: 0,
    color: '#888888',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: false,
    auto_command: null,
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    max_agents: null,
    created_at: '2026-04-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('applySwimlaneStructuralSharing', () => {
  // A reload that changed only the built-in first message must reach the board.
  it.each([
    { first_message_enabled: false },
    { first_message: '/opsx-apply {{title}}' },
  ])('takes the new swimlane when only %j changed', (change) => {
    const previous = makeSwimlane({ first_message_enabled: true, first_message: null });
    const next = makeSwimlane({ first_message_enabled: true, first_message: null, ...change });

    expect(applySwimlaneStructuralSharing([previous], [next])[0]).toBe(next);
  });

  describe('the first message Condition (#1303)', () => {
    function filterWith(labelsWith: string[], priorityWithout: number[] = []): NonNullable<Swimlane['first_message_filter']> {
      return {
        priorities: { with: [], without: priorityWithout },
        labels: { with: labelsWith, without: [] },
      };
    }

    it('keeps the column reference when the filter is equal by value but a fresh object', () => {
      const previous = makeSwimlane({ first_message_filter: filterWith(['bug'], [3]) });
      const next = makeSwimlane({ first_message_filter: filterWith(['bug'], [3]) });
      expect(next.first_message_filter).not.toBe(previous.first_message_filter);

      expect(applySwimlaneStructuralSharing([previous], [next])[0]).toBe(previous);
    });

    it('takes the new column when the filter really changed', () => {
      const previous = makeSwimlane({ first_message_filter: filterWith(['bug']) });
      const labelChanged = makeSwimlane({ first_message_filter: filterWith(['feature']) });
      const priorityChanged = makeSwimlane({ first_message_filter: filterWith(['bug'], [2]) });
      const filterRemoved = makeSwimlane({ first_message_filter: null });

      expect(applySwimlaneStructuralSharing([previous], [labelChanged])[0]).toBe(labelChanged);
      expect(applySwimlaneStructuralSharing([previous], [priorityChanged])[0]).toBe(priorityChanged);
      expect(applySwimlaneStructuralSharing([previous], [filterRemoved])[0]).toBe(filterRemoved);
    });

    it('takes the new column when only the Evaluation changed', () => {
      const previous = makeSwimlane({ first_message_condition: null });
      const added = makeSwimlane({ first_message_condition: 'The task needs a migration' });
      const reworded = makeSwimlane({ first_message_condition: 'The task is small' });

      expect(applySwimlaneStructuralSharing([previous], [added])[0]).toBe(added);
      expect(applySwimlaneStructuralSharing([added], [reworded])[0]).toBe(reworded);
    });
  });

  it('reuses the previous swimlane reference when fields are identical', () => {
    const previous = makeSwimlane();
    const next = makeSwimlane();
    expect(previous).not.toBe(next);

    const result = applySwimlaneStructuralSharing([previous], [next]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(previous);
  });

  it('uses the next reference when any field changed', () => {
    const previous = makeSwimlane({ name: 'Old', auto_command: null });
    const next = makeSwimlane({ name: 'Old', auto_command: '/code-review' });

    const result = applySwimlaneStructuralSharing([previous], [next]);

    expect(result[0]).toBe(next);
  });

  it('reuses siblings while one swimlane changed', () => {
    const previousA = makeSwimlane({ id: 'a', name: 'A' });
    const previousB = makeSwimlane({ id: 'b', name: 'B-old' });
    const nextA = makeSwimlane({ id: 'a', name: 'A' });
    const nextB = makeSwimlane({ id: 'b', name: 'B-new' });

    const result = applySwimlaneStructuralSharing([previousA, previousB], [nextA, nextB]);

    expect(result[0]).toBe(previousA);
    expect(result[1]).toBe(nextB);
  });

  it('returns the next array verbatim when previous is empty', () => {
    const next = [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b' })];
    const result = applySwimlaneStructuralSharing([], next);
    expect(result).toBe(next);
  });

  it('returns the previous array when every swimlane was reused in order', () => {
    // Unlike tasks: a new swimlanes array on a reload that changed no column
    // re-rendered every open task window and, through the onboarding hook, the app.
    const previous = [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b' })];
    const next = [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b' })];

    const result = applySwimlaneStructuralSharing(previous, next);

    expect(result).toBe(previous);
  });

  it('returns a new array when a column changed, moved, or was added', () => {
    const previous = [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b' })];
    const renamed = applySwimlaneStructuralSharing(previous, [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b', name: 'Renamed' })]);
    expect(renamed).not.toBe(previous);
    expect(renamed[0]).toBe(previous[0]);
    const reordered = applySwimlaneStructuralSharing(previous, [makeSwimlane({ id: 'b' }), makeSwimlane({ id: 'a' })]);
    expect(reordered).not.toBe(previous);
    const added = applySwimlaneStructuralSharing(previous, [makeSwimlane({ id: 'a' }), makeSwimlane({ id: 'b' }), makeSwimlane({ id: 'c' })]);
    expect(added).not.toBe(previous);
  });

  // The Swimlane counterpart of the Task drift guard above lives beside it, so
  // both read their interface out of types.ts by the same derivation. The
  // fixture-count form this replaced was passing while swimlaneContentsMatch
  // silently omitted `auto_command_mode`.
});

describe('applyStructuralSharing: the pull request head columns', () => {
  const HEAD = {
    pr_head_sha: 'a'.repeat(40),
    pr_head_branch: 'contrib',
    pr_head_repository: 'contributor/repo',
    pr_maintainer_can_push: 1,
    pr_head_local_sha: 'b'.repeat(40),
  } satisfies Partial<Task>;
  const CHANGED: Record<keyof typeof HEAD, Partial<Task>> = {
    pr_head_sha: { pr_head_sha: 'c'.repeat(40) },
    pr_head_branch: { pr_head_branch: 'other' },
    pr_head_repository: { pr_head_repository: 'someone/else' },
    pr_maintainer_can_push: { pr_maintainer_can_push: 0 },
    pr_head_local_sha: { pr_head_local_sha: 'd'.repeat(40) },
  };

  it('reuses the previous object for an identical row', () => {
    const previous = makeTask({ ...HEAD });
    const [shared] = applyStructuralSharing([previous], [makeTask({ ...HEAD })]);
    expect(shared).toBe(previous);
  });

  it.each(Object.keys(CHANGED) as Array<keyof typeof HEAD>)('returns the new object when only %s changed', (column) => {
    const previous = makeTask({ ...HEAD });
    const next = makeTask({ ...HEAD, ...CHANGED[column] });
    const [shared] = applyStructuralSharing([previous], [next]);
    expect(shared).toBe(next);
  });

  it('returns the new object when a head is read for a task that had none', () => {
    const previous = makeTask({ pr_head_sha: null, pr_head_local_sha: null });
    const next = makeTask({ ...HEAD });
    const [shared] = applyStructuralSharing([previous], [next]);
    expect(shared).toBe(next);
  });
});

describe('keeping an unchanged reload\'s identity', () => {
  it('keepIfUnchanged returns the previous array only for the same elements in the same order', () => {
    const first = makeTask({ id: 'a' });
    const second = makeTask({ id: 'b' });
    const previous = [first, second];
    expect(keepIfUnchanged(previous, [first, second])).toBe(previous);
    const reordered = [second, first];
    expect(keepIfUnchanged(previous, reordered)).toBe(reordered);
    const shorter = [first];
    expect(keepIfUnchanged(previous, shorter)).toBe(shorter);
    const replaced = [first, makeTask({ id: 'b' })];
    expect(keepIfUnchanged(previous, replaced)).toBe(replaced);
  });

  it('keepIfSameJson returns the previous value only when the data is equal', () => {
    const previous = [{ id: 'one', label: 'Build' }];
    expect(keepIfSameJson(previous, [{ id: 'one', label: 'Build' }])).toBe(previous);
    const changed = [{ id: 'one', label: 'Test' }];
    expect(keepIfSameJson(previous, changed)).toBe(changed);
  });
});
