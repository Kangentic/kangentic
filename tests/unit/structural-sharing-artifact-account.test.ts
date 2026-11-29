/**
 * A re-publish fills a missing account on an artifact link (task #1248) without bumping the task's
 * `updated_at`, so the board's structural sharing has to notice `account_id` itself, or the card
 * and its menu keep drawing the old list.
 */
import { describe, expect, it } from 'vitest';
import { applyStructuralSharing } from '../../src/renderer/stores/board-store/structural-sharing';
import type { Task, TaskArtifact } from '../../src/shared/types';

function makeArtifact(overrides: Partial<TaskArtifact> = {}): TaskArtifact {
  return {
    url: 'https://claude.ai/artifact/WpdicMm97cV1F6AUGU3RFA',
    name: 'Flow',
    source: 'publish',
    added_at: '2027-01-15T10:00:00.000Z',
    ...overrides,
  } as TaskArtifact;
}

function makeTask(artifacts: TaskArtifact[]): Task {
  return {
    id: 'task-1',
    display_id: 1,
    title: 'Task',
    description: '',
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
    created_at: '2027-01-15T00:00:00.000Z',
    updated_at: '2027-01-15T00:00:00.000Z',
    artifacts,
  } as Task;
}

describe('applyStructuralSharing and artifact account_id', () => {
  it('keeps the previous task when the lists are identical, account included', () => {
    const previous = makeTask([makeArtifact({ account_id: 'account-a' })]);
    const next = makeTask([makeArtifact({ account_id: 'account-a' })]);
    expect(applyStructuralSharing([previous], [next])[0]).toBe(previous);
  });

  it('takes the new task when only an artifact account_id differs', () => {
    const previous = makeTask([makeArtifact({ account_id: 'account-a' })]);
    const next = makeTask([makeArtifact({ account_id: 'account-b' })]);
    expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
  });

  it('takes the new task when a re-publish fills an account that was missing', () => {
    const previous = makeTask([makeArtifact()]);
    const next = makeTask([makeArtifact({ account_id: 'account-a' })]);
    expect(applyStructuralSharing([previous], [next])[0]).toBe(next);
  });
});
