/**
 * Unit tests for the PR fields on the MCP task handlers.
 *
 * A task names its PR through the structured pr_url / pr_number columns - a PR
 * URL in the DESCRIPTION is deliberately not an anchor, because a URL cited as
 * background reads exactly like one naming the task's own PR. Two consequences
 * are covered here:
 *
 *   handleCreateTask - accepts prUrl / prNumber so a review task can be filed
 *     already linked in one call, applied as a follow-up update because
 *     TaskRepository.create always writes the PR columns null.
 *
 *   handleUpdateTask - nulls pr_state whenever the link is re-pointed or set.
 *     The three fields must always agree (the linker writes them atomically),
 *     and a stale terminal 'merged' short-circuits every non-force resolve,
 *     freezing the task on a PR it no longer points at.
 *
 * Strategy mirrors mcp-update-task-description-edits.test.ts: mock the
 * repositories so no better-sqlite3 binary is needed, and assert on captured
 * repository calls.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks - must be registered before the import under test
// ---------------------------------------------------------------------------

const {
  mockTaskRepoCreate,
  mockTaskRepoUpdate,
  mockTaskRepoGetById,
  mockTaskRepoGetByDisplayId,
  mockResolveColumn,
  mockLinkPRForTask,
} = vi.hoisted(() => ({
  mockTaskRepoCreate: vi.fn(),
  mockTaskRepoUpdate: vi.fn(),
  mockTaskRepoGetById: vi.fn(),
  mockTaskRepoGetByDisplayId: vi.fn(),
  mockResolveColumn: vi.fn(),
  mockLinkPRForTask: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    create = mockTaskRepoCreate;
    update = mockTaskRepoUpdate;
    getById = mockTaskRepoGetById;
    getByDisplayId = mockTaskRepoGetByDisplayId;
  },
}));

vi.mock('../../src/main/agent/commands/column-resolver', () => ({
  resolveColumn: mockResolveColumn,
}));

vi.mock('../../src/main/db/repositories/attachment-repository', () => ({
  AttachmentRepository: class {
    add = vi.fn();
    getById = vi.fn();
    remove = vi.fn();
  },
}));

vi.mock('../../src/main/db/repositories/backlog-attachment-repository', () => ({
  BacklogAttachmentRepository: class {
    getById = vi.fn();
    remove = vi.fn();
  },
}));

vi.mock('../../src/main/db/repositories/attachment-utils', () => ({
  readFileAsAttachment: vi.fn(),
}));

// Defensive: transitively imported by task-commands.ts but unused by the
// handlers under test here.
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {},
}));
vi.mock('../../src/main/db/repositories/backlog-repository', () => ({
  BacklogRepository: class {},
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  linkPRForTask: mockLinkPRForTask,
}));

// A self-managed GitLab pull request is owned by a connector only while its
// sign-in is saved, so the registry's answer for that URL is stubbed; every
// other URL still goes to the real registry.
const SELF_MANAGED_SERVERS = vi.hoisted(() => ({ gitlab: new Set(['https://corp.example.com/gitlab']) }));
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: async () => SELF_MANAGED_SERVERS,
  issueLinkServers: () => SELF_MANAGED_SERVERS,
}));
vi.mock('../../src/main/pr/pr-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/pr/pr-registry')>();
  return {
    ...actual,
    isConnectorPullRequestUrl: (url: string) => url.startsWith('https://CORP.example.com/') || actual.isConnectorPullRequestUrl(url),
  };
});

// ---------------------------------------------------------------------------
// Import under test (after all mocks are registered)
// ---------------------------------------------------------------------------

import { handleCreateTask, handleUpdateTask, handleLinkPr } from '../../src/main/agent/commands/task-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';
import { NO_PR_HEAD } from '../../src/shared/git/git-work-state';

const HEAD_COLUMNS = ['pr_head_sha', 'pr_head_branch', 'pr_head_repository', 'pr_maintainer_can_push', 'pr_head_local_sha'] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REVIEWED_PR_URL = 'https://github.com/owner/repo/pull/98';

function makeContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    getProjectDb: vi.fn(() => ({}) as never),
    getProjectPath: vi.fn(() => '/mock/project'),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    // Optional on CommandContext (many suites hand-build one), but the
    // production builder always supplies it. Stubbed here so a create- or update-path test
    // that asserts on the link-time resolve's notification cannot silently pass
    // against a `?.` no-op.
    onTaskPrLinkChanged: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn(async () => {}),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    getDefaultBaseBranch: vi.fn(() => 'develop'),
    ...overrides,
  };
}

/** The real tools forward every omitted field as an explicit `null`, not `undefined`. */
function createTaskParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'Review PR #98',
    description: '',
    column: null,
    priority: null,
    labels: null,
    branchName: null,
    baseBranch: null,
    useWorktree: null,
    attachments: null,
    agentOverride: null,
    modelOverride: null,
    effortOverride: null,
    permissionMode: null,
    autoCommand: null,
    profile: null,
    runMode: null,
    prUrl: null,
    prNumber: null,
    ...overrides,
  };
}

function updateTaskParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId: 'task-uuid-1',
    title: null,
    description: null,
    descriptionEdits: null,
    appendDescription: null,
    prUrl: null,
    prNumber: null,
    agent: null,
    priority: null,
    labels: null,
    baseBranch: null,
    useWorktree: null,
    attachments: null,
    ...overrides,
  };
}

/**
 * Let the fire-and-forget resolve settle before the test ends. The spy itself
 * records synchronously (`scheduleLinkTimeResolve` calls it inline), so the
 * called/not-called assertions do not need this - what needs it is the attached
 * `.catch()`, which runs a microtask later. Without the flush a rejecting
 * resolve settles after teardown, which is how a passing test still leaks a
 * stray rejection into the next one.
 */
async function flushLinkTimeResolve(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  // Must resolve, not return undefined: the handlers call `.catch(...)` on it.
  mockLinkPRForTask.mockResolvedValue({ status: 'unchanged', task: null });
  mockResolveColumn.mockReturnValue({ swimlane: { id: 'lane-1', name: 'Code Review' } });
  mockTaskRepoCreate.mockReturnValue({ id: 'task-uuid-1', display_id: 7, title: 'Review PR #98', artifacts: [] });
  mockTaskRepoUpdate.mockImplementation((patch: Record<string, unknown>) => ({
    id: 'task-uuid-1', display_id: 7, title: 'Review PR #98', artifacts: [], ...patch,
  }));
  mockTaskRepoGetById.mockReturnValue({
    id: 'task-uuid-1', display_id: 7, title: 'Existing', description: '', attachment_count: 0,
  });
});

// ---------------------------------------------------------------------------
// handleCreateTask - filing a review task already linked to its PR
// ---------------------------------------------------------------------------

describe('handleCreateTask PR fields', () => {
  it('applies prUrl / prNumber as a follow-up update, keeping create PR-column-free', async () => {
    const response = await handleCreateTask(
      createTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }),
      makeContext(),
    );

    expect(response.success).toBe(true);
    // The create input never carries PR columns: TaskRepository.create always
    // writes them null, and keeping that invariant means one create shape.
    const createInput = mockTaskRepoCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(createInput).not.toHaveProperty('pr_url');
    expect(createInput).not.toHaveProperty('pr_number');
    // pr_state is deliberately left alone (null from create); the next resolve
    // fills it in from the PR itself.
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({
      id: 'task-uuid-1',
      pr_url: REVIEWED_PR_URL,
      pr_number: 98,
    });
  });

  it('links by prNumber alone, with no prUrl to derive it from', async () => {
    // Mirrors handleUpdateTask's "nulls pr_state when only the PR number is set"
    // - the schema admits prNumber with no prUrl (mcp-task-tools-pr-fields-schema
    // asserts this), so a caller who already knows the number but not the full
    // URL is a reachable call shape on create too.
    await handleCreateTask(createTaskParams({ prNumber: 98 }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({ id: 'task-uuid-1', pr_number: 98 });
  });

  it('derives pr_number from prUrl when only the URL is passed', async () => {
    // A URL already encodes its number, so passing prUrl alone is the natural
    // call. Without the derivation the row gets a pr_url and no pr_number, and
    // the ladder anchors on pr_number - so the task shows a PR badge that no
    // resolve can ever reach (the no-anchor gate never inspects pr_url).
    await handleCreateTask(createTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({
      id: 'task-uuid-1',
      pr_url: REVIEWED_PR_URL,
      pr_number: 98,
    });
  });

  it('omits pr_number when the URL names no PR number', async () => {
    // z.string().url() admits any URL, not just a /pull/<n> one. Writing no
    // number is right here: a wrong number is worse than none, since Tier 1
    // would treat it as authoritative.
    await handleCreateTask(createTaskParams({ prUrl: 'https://example.com/not-a-pr' }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({
      id: 'task-uuid-1',
      pr_url: 'https://example.com/not-a-pr',
    });
  });

  it('does not touch the PR columns when neither field is passed', async () => {
    const response = await handleCreateTask(createTaskParams(), makeContext());

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
  });

  it('treats omitted PR keys the same as the explicit nulls the tool layer forwards', async () => {
    // The MCP tool always forwards `?? null`, but a direct handler call (and
    // several existing suites) pass neither key. `undefined !== null`, so
    // reading them raw would fire a pointless follow-up update on every create.
    const response = await handleCreateTask({ title: 'Plain task', description: '' }, makeContext());

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
  });

  it('reports the updated task, so the linked row is what the caller is told about', async () => {
    const context = makeContext();
    await handleCreateTask(createTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), context);

    expect(context.onTaskCreated).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: REVIEWED_PR_URL, pr_number: 98 }),
      'Code Review',
      'lane-1',
    );
  });
});

// ---------------------------------------------------------------------------
// handleUpdateTask - re-pointing a link must not strand the old state
// ---------------------------------------------------------------------------

describe('handleUpdateTask PR fields', () => {
  it('nulls pr_state and pr_merge_readiness when the PR URL is set, so a stale merged never lingers', () => {
    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: REVIEWED_PR_URL, pr_state: null, pr_merge_readiness: null }),
    );
  });

  it('nulls pr_state and pr_merge_readiness when only the PR number is set', () => {
    handleUpdateTask(updateTaskParams({ prNumber: 98 }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_number: 98, pr_state: null, pr_merge_readiness: null }),
    );
  });

  it('re-points pr_number along with the URL, so the old number cannot revert the link', () => {
    // The silent-revert path: writing only pr_url leaves the OLD pr_number in
    // the row, and the next non-force resolve takes that stale number as
    // authoritative (Tier 1) and overwrites pr_url back to the previous PR. The
    // caller's edit disappears with no error, so both fields move together.
    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: REVIEWED_PR_URL, pr_number: 98, pr_state: null }),
    );
  });

  it('nulls a stale pr_number when the new URL names no PR number', () => {
    handleUpdateTask(updateTaskParams({ prUrl: 'https://example.com/not-a-pr' }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: 'https://example.com/not-a-pr', pr_number: null }),
    );
  });

  it('lets an explicit prNumber win over the one the URL names', () => {
    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 12 }), makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: REVIEWED_PR_URL, pr_number: 12 }),
    );
  });

  it('leaves pr_state and pr_merge_readiness alone on an update that does not touch the PR', () => {
    handleUpdateTask(updateTaskParams({ title: 'Renamed' }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('pr_state');
    expect(patch).not.toHaveProperty('pr_merge_readiness');
  });

  it('treats omitted PR keys the same as the explicit nulls the tool layer forwards', () => {
    // The MCP tool always forwards `?? null`, but a direct handler call and a
    // mobile-bridge payload can omit the keys entirely. `undefined !== null`, so
    // reading them raw wrote the literal string 'undefined' into pr_url and
    // Number(undefined) - NaN - into pr_number, clobbering a real link. Mirrors
    // the same normalization handleCreateTask has always had.
    handleUpdateTask({ taskId: 'task-uuid-1', title: 'Renamed' }, makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('pr_url');
    expect(patch).not.toHaveProperty('pr_number');
    expect(patch).not.toHaveProperty('pr_state');
    expect(patch).not.toHaveProperty('pr_merge_readiness');
  });

  it('writes only the fields a caller sends, whatever else it omits', () => {
    // Every `!== null` gate read an omitted key as `undefined`: a priority-only
    // update from the devtools or the mobile bridge wrote the title
    // 'undefined', and a title-only one wrote NaN into the NOT NULL priority
    // column, which failed the whole update.
    handleUpdateTask({ taskId: 'task-uuid-1', title: 'Renamed' }, makeContext());
    const titleOnly = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(titleOnly).toEqual({ id: 'task-uuid-1', title: 'Renamed' });

    handleUpdateTask({ taskId: 'task-uuid-1', priority: 2 }, makeContext());
    const priorityOnly = mockTaskRepoUpdate.mock.calls[1][0] as Record<string, unknown>;
    expect(priorityOnly).toEqual({ id: 'task-uuid-1', priority: 2 });
  });
});

// ---------------------------------------------------------------------------
// Re-writing a link the row already holds
//
// A /pull-request flow routinely writes the link a sweep or auto-link already
// discovered. Nulling pr_state there blanked the card's PR chip until a forced
// `gh` round-trip put back the value it had just cleared - a visible flicker
// plus a wasted API call, for a write that changed nothing.
//
// The gate must PROVE the link is unchanged. Inferring it from an omitted field
// would be worse than the churn it saves, which is what the last two tests pin.
// ---------------------------------------------------------------------------

describe('handleUpdateTask: a PR link write that re-points nothing', () => {
  /** The stored row already carries this exact link, resolved to `open`. */
  function alreadyLinked(overrides: Record<string, unknown> = {}) {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing', description: '', attachment_count: 0,
      pr_url: REVIEWED_PR_URL, pr_number: 98, pr_state: 'open', ...overrides,
    });
  }

  it('keeps pr_state and pr_merge_readiness and skips the resolve when both fields match the stored row', async () => {
    alreadyLinked();

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), makeContext());
    await flushLinkTimeResolve();

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('pr_state');
    expect(patch).not.toHaveProperty('pr_merge_readiness');
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('still skips when only the URL is passed and the derived number matches', async () => {
    // The common /pull-request shape: prUrl alone, pr_number derived at :452.
    alreadyLinked();

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());
    await flushLinkTimeResolve();

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('pr_state');
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('still nulls and resolves when the link genuinely re-points', async () => {
    // Proves the two assertions above are not vacuous.
    alreadyLinked();

    handleUpdateTask(
      updateTaskParams({ prUrl: 'https://github.com/owner/repo/pull/1234' }),
      makeContext(),
    );
    await flushLinkTimeResolve();

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(expect.objectContaining({ pr_state: null, pr_merge_readiness: null }));
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('still nulls and resolves when the stored link carries no state yet', async () => {
    // A link preserved by `preserveLinkOnNotFound` sits with pr_state null. The
    // re-write is the chance to fill it in, so "unchanged" must not swallow it -
    // otherwise the card keeps a stateless PR pill until the next sweep.
    alreadyLinked({ pr_state: null });

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), makeContext());
    await flushLinkTimeResolve();

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(expect.objectContaining({ pr_state: null }));
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('a prNumber-only write naming a DIFFERENT PR is never read as unchanged', async () => {
    // The failure mode the gate is written conservatively to avoid: this write
    // sets no pr_url, so a gate that treated an absent field as "matches" would
    // keep PR 98's `open` state on a row now pointing at PR 4321, and skip the
    // resolve that would have corrected it. Red-green guard for requiring
    // `updates.pr_url` to be PRESENT, not merely non-conflicting.
    alreadyLinked();

    handleUpdateTask(updateTaskParams({ prNumber: 4321 }), makeContext());
    await flushLinkTimeResolve();

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_number: 4321, pr_state: null }),
    );
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('a prUrl-only write naming a DIFFERENT PR is never read as unchanged either', async () => {
    // Mirror of the case above on the other field: the URL is present but the
    // derived number (1234) disagrees with the stored 98.
    alreadyLinked();

    handleUpdateTask(
      updateTaskParams({ prUrl: 'https://github.com/owner/repo/pull/1234' }),
      makeContext(),
    );
    await flushLinkTimeResolve();

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_number: 1234, pr_state: null }),
    );
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The PR head columns move with the PR they were read for: a head never
// outlives the link it describes (NO_PR_HEAD in src/shared/git/git-work-state.ts).
// ---------------------------------------------------------------------------

describe('handleUpdateTask: the PR head columns follow the link', () => {
  it('NO_PR_HEAD names exactly the five head columns, all null', () => {
    expect(Object.keys(NO_PR_HEAD).sort()).toEqual([...HEAD_COLUMNS].sort());
    for (const column of HEAD_COLUMNS) expect(NO_PR_HEAD[column]).toBeNull();
  });

  it('clears every head column when the task is re-pointed to another PR', () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing', description: '', attachment_count: 0,
      pr_url: REVIEWED_PR_URL, pr_number: 98, pr_state: 'open', pr_head_sha: 'a'.repeat(40), pr_head_branch: 'contrib',
    });

    handleUpdateTask(updateTaskParams({ prUrl: 'https://github.com/owner/repo/pull/1234' }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    for (const column of HEAD_COLUMNS) expect(patch[column]).toBeNull();
  });

  it('clears every head column when the PR is cleared', () => {
    handleUpdateTask(updateTaskParams({ prUrl: '' }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    expect(patch.pr_url).toBe('');
    for (const column of HEAD_COLUMNS) expect(patch[column]).toBeNull();
  });

  it('clears them on a prNumber-only re-point too', () => {
    handleUpdateTask(updateTaskParams({ prNumber: 4321 }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    for (const column of HEAD_COLUMNS) expect(patch[column]).toBeNull();
  });

  it('leaves the head columns alone on a same-URL no-op write', () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing', description: '', attachment_count: 0,
      pr_url: REVIEWED_PR_URL, pr_number: 98, pr_state: 'open',
    });

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    for (const column of HEAD_COLUMNS) expect(patch).not.toHaveProperty(column);
  });

  it('leaves the head columns alone on an update that does not touch the PR', () => {
    handleUpdateTask(updateTaskParams({ title: 'Renamed' }), makeContext());

    const patch = mockTaskRepoUpdate.mock.calls[0][0] as Record<string, unknown>;
    for (const column of HEAD_COLUMNS) expect(patch).not.toHaveProperty(column);
  });
});

// ---------------------------------------------------------------------------
// Which channel the link-time resolve announces on
// ---------------------------------------------------------------------------

describe('link-time PR resolve: notifies quietly', () => {
  it('routes onLinked to onTaskPrLinkChanged, never onTaskUpdated', async () => {
    // The resolve exists only because the caller just wrote a link, and that
    // write already toasted via onTaskUpdated at the end of handleUpdateTask.
    // Routing the resolve through the loud channel too meant ONE update_task
    // produced TWO "Task updated by agent" toasts - the second announcing the
    // pr_state the first had just cleared.
    const context = makeContext();

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), context);
    await flushLinkTimeResolve();

    // The agent's own write still toasts: exactly one loud push for one call.
    expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);

    // Fire the backbone's callback by hand - linkPRForTask is mocked, so this is
    // what the real `onLinked` inside `linkPRForTask` would do on a state change.
    const linkOptions = mockLinkPRForTask.mock.calls[0][1] as { onLinked: (task: unknown) => void };
    linkOptions.onLinked({ id: 'task-uuid-1', title: 'Review PR #98' });

    expect(context.onTaskPrLinkChanged).toHaveBeenCalledTimes(1);
    // Still one: the resolve must not have added a second loud push.
    expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
  });

  it('create_task takes the same quiet route for its link-time resolve', async () => {
    // handleCreateTask shares scheduleLinkTimeResolve, so this is the same
    // wiring - but create announces itself via onTaskCreated ("Task created by
    // agent"), and a resolve firing onTaskUpdated on top would follow that with
    // a second, contradictory "Task updated by agent" for the same new card.
    const context = makeContext();

    await handleCreateTask(createTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), context);

    const linkOptions = mockLinkPRForTask.mock.calls[0][1] as { onLinked: (task: unknown) => void };
    linkOptions.onLinked({ id: 'task-uuid-1', title: 'Review PR #98' });

    expect(context.onTaskPrLinkChanged).toHaveBeenCalledTimes(1);
    expect(context.onTaskUpdated).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Link-time resolve - the write leaves pr_state null on purpose, so something
// has to refill it before the sweep or the card shows a stateless PR pill.
// ---------------------------------------------------------------------------

describe('link-time PR resolve', () => {
  it('resolves right after update_task writes a link, forced past the throttle', async () => {
    // Non-force would be swallowed by the 60s per-task coalesce, which is
    // exactly the window a PR-creating flow lands in (a move or idle trigger
    // just armed it). preserveLinkOnNotFound so the resolve cannot undo the
    // write that triggered it.
    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ force: true, preserveLinkOnNotFound: true, defaultBaseBranch: 'develop' }),
    );
  });

  it('resolves right after create_task writes a link', async () => {
    await handleCreateTask(createTaskParams({ prUrl: REVIEWED_PR_URL, prNumber: 98 }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ force: true, preserveLinkOnNotFound: true, defaultBaseBranch: 'develop' }),
    );
  });

  it('resolves after the create notification, so auto-spawn is not parked behind a gh call', async () => {
    // onTaskCreated kicks autoSpawnForTask, which takes the same per-task lock
    // linkPRForTask does. Resolving first would hold the spawn for a full gh
    // round-trip.
    const order: string[] = [];
    const context = makeContext({ onTaskCreated: vi.fn(() => { order.push('onTaskCreated'); }) });
    mockLinkPRForTask.mockImplementation(async () => {
      order.push('linkPRForTask');
      return { status: 'unchanged', task: null };
    });

    await handleCreateTask(createTaskParams({ prUrl: REVIEWED_PR_URL }), context);
    await flushLinkTimeResolve();

    expect(order).toEqual(['onTaskCreated', 'linkPRForTask']);
  });

  it('keeps the write and succeeds when the resolver is unavailable', async () => {
    // gh missing / unauthenticated must never fail the tool call or clear the
    // link: the row keeps pr_url + pr_number with pr_state null, exactly as the
    // write left it, and a later sweep fills the state in.
    mockLinkPRForTask.mockRejectedValue(new Error('gh not found'));

    const response = handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());
    await flushLinkTimeResolve();

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).toHaveBeenCalledTimes(1);
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ pr_url: REVIEWED_PR_URL, pr_number: 98, pr_state: null }),
    );
  });

  it('does not resolve on an update that leaves the PR fields alone', async () => {
    handleUpdateTask(updateTaskParams({ title: 'Renamed' }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('does not resolve on a create with no PR fields', async () => {
    await handleCreateTask(createTaskParams(), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('does not resolve when the PR URL is empty, which writes no usable anchor', async () => {
    // `prUrl: ''` passes the handler's `!== null` gate but names no PR, so a
    // resolve would have nothing to anchor on and would fall through to the
    // branch/commit tiers.
    handleUpdateTask(updateTaskParams({ prUrl: '' }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('does not resolve on a create with an empty PR URL either', async () => {
    // The create path carries its own copy of the gate, so the update-path test
    // above cannot cover it: `prUrl: ''` clears `!== null` there too, and only
    // the `.trim() !== ''` half of `linksPR` keeps a create with no real anchor
    // from firing a forced resolve.
    await handleCreateTask(createTaskParams({ prUrl: '' }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('leaves link_pr clearing a stale link, since it is an explicit refresh', async () => {
    // The suppression is scoped to resolves fired BY a write. An explicit
    // "resolve now" must still clear a link that resolves to nothing.
    await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.not.objectContaining({ preserveLinkOnNotFound: true }),
    );
    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ defaultBaseBranch: 'develop' }),
    );
  });

  it('handleLinkPr (explicit kangentic_link_pr) still notifies on the LOUD onTaskUpdated channel', async () => {
    // Deliberate asymmetry with scheduleLinkTimeResolve above: an explicit
    // link_pr call is the agent ASKING to link/refresh a PR, so its result is
    // genuine agent news and must keep toasting. scheduleLinkTimeResolve's
    // onLinked exists only to reconcile after a write that ALREADY toasted via
    // the write itself, which is why that one is quiet. A refactor that reused
    // the quiet wiring here (e.g. copying scheduleLinkTimeResolve's callback)
    // would silently swallow the only toast an explicit link_pr call produces,
    // and the board would still repaint (onTaskPrLinkChanged also invalidates)
    // so nothing would look broken in a cursory check.
    const context = makeContext();

    await handleLinkPr({ taskId: 'task-uuid-1' }, context);

    const linkOptions = mockLinkPRForTask.mock.calls[0][1] as { onLinked: (task: unknown) => void };
    linkOptions.onLinked({ id: 'task-uuid-1', title: 'Review PR #98' });

    expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(context.onTaskUpdated).toHaveBeenCalledWith({ id: 'task-uuid-1', title: 'Review PR #98' });
    expect(context.onTaskPrLinkChanged).not.toHaveBeenCalled();
  });

  it('handleLinkPr: no-anchor is a refusal that names the two remedies', async () => {
    // Nothing was searched, so "linked: false" under success: true read as "no
    // PR exists" and the agent could not self-correct. Now an error, per the
    // MCP refusal convention, naming `branch` and the prUrl / prNumber route.
    mockLinkPRForTask.mockResolvedValue({ status: 'no-anchor', task: null });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/nothing recorded to search by/);
    expect(response.error).toMatch(/pass branch/i);
    expect(response.error).toMatch(/kangentic_update_task/);
  });

  it('handleLinkPr: not-found stays a success and names what it searched by', async () => {
    const task = {
      id: 'task-uuid-1', display_id: 7, title: 'Existing', worktree_path: null,
      branch_name: 'feature/custom', pushed_branch: 'maint/pushed', head_sha: 'abc1234def', pr_number: null,
    };
    mockTaskRepoGetById.mockReturnValue(task);
    mockLinkPRForTask.mockResolvedValue({ status: 'not-found', task });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.success).toBe(true);
    expect(response.message).toMatch(/No PR found for "Existing"/);
    expect(response.message).toMatch(/searched by/);
    expect(response.message).toContain('branch "feature/custom"');
    expect(response.message).toContain('pushed branch "maint/pushed"');
    expect(response.message).toContain('commit abc1234');
  });

  it('handleLinkPr: branch is recorded as pushed_branch BEFORE the ladder runs', async () => {
    // The self-correction route for a no-worktree task: the agent names the
    // remote branch it pushed, and Tier 5 resolves from it on this same call.
    await handleLinkPr({ taskId: 'task-uuid-1', branch: 'maint/pushed' }, makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({ id: 'task-uuid-1', pushed_branch: 'maint/pushed' });
    expect(mockTaskRepoUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockLinkPRForTask.mock.invocationCallOrder[0]);
    expect(mockLinkPRForTask).toHaveBeenCalledWith('task-uuid-1', expect.objectContaining({ force: true }));
  });

  it('handleLinkPr: a branch equal to the stored branch_name or pushed_branch writes nothing', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing', branch_name: 'slug', pushed_branch: 'maint/pushed',
    });

    await handleLinkPr({ taskId: 'task-uuid-1', branch: 'slug' }, makeContext());
    await handleLinkPr({ taskId: 'task-uuid-1', branch: 'maint/pushed' }, makeContext());

    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(2);
  });

  it('handleLinkPr: prUrl makes a pull request in another repository the task own, before the resolve (#1369)', async () => {
    const winget = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    await handleLinkPr({ taskId: 'task-uuid-1', prUrl: winget }, makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({
      id: 'task-uuid-1', pr_url: winget, pr_number: 474339, pr_state: null, pr_merge_readiness: null, ...NO_PR_HEAD,
    });
    expect(mockTaskRepoUpdate.mock.invocationCallOrder[0]).toBeLessThan(mockLinkPRForTask.mock.invocationCallOrder[0]);
    expect(mockLinkPRForTask).toHaveBeenCalledWith('task-uuid-1', expect.objectContaining({ force: true }));
  });

  it('handleLinkPr: a prUrl copied with a tab or comment suffix is stored cut after its number', async () => {
    const pullRequest = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    for (const suffix of ['/files', '#issuecomment-1']) {
      mockTaskRepoUpdate.mockClear();
      await handleLinkPr({ taskId: 'task-uuid-1', prUrl: `${pullRequest}${suffix}` }, makeContext());
      expect(mockTaskRepoUpdate).toHaveBeenCalledWith(expect.objectContaining({ pr_url: pullRequest, pr_number: 474339 }));
    }
  });

  it('handleLinkPr: an issue link naming the same PR is removed in the same update, and one naming another is kept', async () => {
    const pullRequest = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    const issueLink = (url: string) => ({ url, tracker: 'github', issue_id: '1', display_id: '#1', repository: 'microsoft/winget-pkgs', title: null });
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      issue_links: [
        issueLink(`${pullRequest}/files`),
        issueLink('https://github.com/microsoft/winget-pkgs/pull/5'),
        issueLink('https://github.com/microsoft/winget-pkgs/issues/474339'),
      ],
    });

    await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledTimes(1);
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({
      id: 'task-uuid-1', pr_url: pullRequest, pr_number: 474339, pr_state: null, pr_merge_readiness: null, ...NO_PR_HEAD,
      issueLinkChanges: { remove: [`${pullRequest}/files`] },
    });
  });

  it('handleLinkPr: a self-managed merge request issue link is removed when that MR, spelled in another case, becomes the pr_url', async () => {
    const stored = 'https://corp.example.com/gitlab/group/project/-/merge_requests/7';
    const spelledOther = 'https://CORP.example.com/GitLab/group/project/-/merge_requests/7';
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      issue_links: [
        { url: stored, tracker: 'gitlab', issue_id: '7', display_id: '!7', repository: 'group/project', title: null },
        { url: 'https://corp.example.com/gitlab/group/project/-/merge_requests/8', tracker: 'gitlab', issue_id: '8', display_id: '!8', repository: 'group/project', title: null },
      ],
    });

    await handleLinkPr({ taskId: 'task-uuid-1', prUrl: spelledOther }, makeContext());

    expect(mockTaskRepoUpdate).toHaveBeenCalledTimes(1);
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith(expect.objectContaining({
      id: 'task-uuid-1', pr_url: spelledOther, pr_number: 7, issueLinkChanges: { remove: [stored] },
    }));
  });

  it('handleLinkPr: a prUrl the host finds nothing at keeps the link on the resolve and answers an error naming the URL', async () => {
    const pullRequest = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    mockLinkPRForTask.mockResolvedValue({ status: 'not-found', task: null });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, makeContext());

    expect(mockLinkPRForTask).toHaveBeenCalledWith('task-uuid-1', expect.objectContaining({ preserveLinkOnNotFound: true }));
    expect(response.success).toBe(false);
    expect(response.error).toContain(pullRequest);
  });

  describe('handleLinkPr: the prUrl write reaches the board however the resolve ends', () => {
    // The write drops an issue link to the same PR and re-points the PR pill. The
    // resolve announces only a PR it changed or cleared, so without this the
    // desktop board and a paired phone kept the old rows after a not-found or a
    // failure. One announce per call either way.
    const pullRequest = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    const written = { id: 'task-uuid-1', display_id: 7, title: 'Existing', pr_url: pullRequest, issue_links: [] };

    beforeEach(() => {
      mockTaskRepoUpdate.mockReturnValue(written);
    });

    it.each([
      ['not-found', { status: 'not-found', task: null }],
      ['transient-error', { status: 'transient-error', task: null, message: 'busy' }],
      ['resolver-unavailable', { status: 'resolver-unavailable', task: null }],
    ])('announces the write once when the resolve ends %s', async (_status, outcome) => {
      mockLinkPRForTask.mockResolvedValue(outcome);
      const context = makeContext();

      await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, context);

      expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(context.onTaskUpdated).toHaveBeenCalledWith(written);
    });

    it('announces the write once when the resolve throws', async () => {
      mockLinkPRForTask.mockRejectedValue(new Error('gh exploded'));
      const context = makeContext();

      const response = await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, context);

      expect(response.success).toBe(false);
      expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(context.onTaskUpdated).toHaveBeenCalledWith(written);
    });

    it('does not announce twice when the resolve announced the row itself', async () => {
      const linked = { ...written, pr_state: 'open' };
      mockLinkPRForTask.mockImplementation(async (_taskId: string, deps: { onLinked: (task: unknown) => void }) => {
        deps.onLinked(linked);
        return { status: 'linked', task: linked };
      });
      const context = makeContext();

      await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, context);

      expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(context.onTaskUpdated).toHaveBeenCalledWith(linked);
    });

    it('announces the task the resolve returned once when it ends unchanged without announcing', async () => {
      const fresh = { ...written, pr_state: 'open' };
      mockLinkPRForTask.mockResolvedValue({ status: 'unchanged', task: fresh });
      const context = makeContext();

      await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, context);

      expect(context.onTaskUpdated).toHaveBeenCalledTimes(1);
      expect(context.onTaskUpdated).toHaveBeenCalledWith(fresh);
    });

    it('announces nothing when the prUrl names the stored PR and the resolve ends not-found', async () => {
      mockTaskRepoGetById.mockReturnValue({ id: 'task-uuid-1', display_id: 7, title: 'Existing', pr_url: pullRequest, pr_number: 474339 });
      mockLinkPRForTask.mockResolvedValue({ status: 'not-found', task: null });
      const context = makeContext();

      await handleLinkPr({ taskId: 'task-uuid-1', prUrl: pullRequest }, context);

      expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
      expect(context.onTaskUpdated).not.toHaveBeenCalled();
    });

    it('announces nothing extra when there was no prUrl write', async () => {
      mockLinkPRForTask.mockResolvedValue({ status: 'not-found', task: null });
      const context = makeContext();

      await handleLinkPr({ taskId: 'task-uuid-1' }, context);

      expect(context.onTaskUpdated).not.toHaveBeenCalled();
    });
  });

  it('handleLinkPr: prUrl naming the stored PR writes nothing and still resolves', async () => {
    mockTaskRepoGetById.mockReturnValue({ id: 'task-uuid-1', display_id: 7, title: 'Existing', pr_url: REVIEWED_PR_URL, pr_number: 98 });

    await handleLinkPr({ taskId: 'task-uuid-1', prUrl: REVIEWED_PR_URL }, makeContext());

    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('handleLinkPr: a prUrl that is not a pull request is refused before anything is written', async () => {
    for (const prUrl of ['https://github.com/owner/repo/issues/98', 'https://codeberg.org/owner/repo/pulls/1']) {
      const response = await handleLinkPr({ taskId: 'task-uuid-1', prUrl }, makeContext());
      expect(response.success).toBe(false);
      expect(response.error).toMatch(/not a pull request link Kangentic can read/);
    }
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('handleLinkPr: an option-shaped branch is refused before anything is written or resolved', async () => {
    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: '--output=pwned' }, makeContext());

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/not a valid git branch name/);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('does not resolve on update when prNumber is non-numeric and no prUrl anchors it', async () => {
    // The MCP tool's zod schema already validates a positive int, but this
    // handler is also reachable from the mobile bridge, which hands it raw
    // wire params with no validation. `Number('not-a-number')` is NaN, and
    // `Number.isFinite` is what keeps that NaN from firing a pointless forced
    // resolve (it would fall through to the ladder's branch/commit tiers with
    // nothing useful to anchor on).
    handleUpdateTask(updateTaskParams({ prNumber: 'not-a-number' }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('does not resolve on create when prNumber is non-numeric and no prUrl anchors it', async () => {
    // Same guard, create path's own copy of it (`Number.isFinite(linkedPrNumber)`).
    await handleCreateTask(createTaskParams({ prNumber: 'not-a-number' }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// context.getPrResolveOptions() forwarding - task-commands.ts has two call
// sites that build linkPRForTask's deps (scheduleLinkTimeResolve, shared by
// create_task / update_task, and handleLinkPr's own explicit resolve), and
// each spreads `resolveOptions: context.getPrResolveOptions?.()` independently.
// Deleting either line leaves every other test in this file green, since none
// of them asserts on the `resolveOptions` key at all.
// ---------------------------------------------------------------------------

describe('context.getPrResolveOptions() forwarding to linkPRForTask', () => {
  it('scheduleLinkTimeResolve (create/update link-time resolve) forwards it', async () => {
    const context = makeContext({ getPrResolveOptions: vi.fn(() => ({ bypassCountsAsReady: true })) });

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), context);
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ resolveOptions: { bypassCountsAsReady: true, lookupCaller: 'link_pass' } }),
    );
  });

  it('scheduleLinkTimeResolve sends only its caller when the context has no getPrResolveOptions', async () => {
    // Proves the `?.()` stays optional: a plain `context.getPrResolveOptions()`
    // would throw here, since makeContext()'s default context has no such member.
    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), makeContext());
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ resolveOptions: { lookupCaller: 'link_pass' } }),
    );
  });

  it('handleLinkPr (explicit link_pr) forwards it', async () => {
    const context = makeContext({ getPrResolveOptions: vi.fn(() => ({ bypassCountsAsReady: true })) });

    await handleLinkPr({ taskId: 'task-uuid-1' }, context);

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ resolveOptions: { bypassCountsAsReady: true, lookupCaller: 'agent' } }),
    );
  });

  it('handleLinkPr sends only its caller when the context has no getPrResolveOptions', async () => {
    await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ resolveOptions: { lookupCaller: 'agent' } }),
    );
  });
});

// ---------------------------------------------------------------------------
// context.getPrRepollInFlight() forwarding. Both call sites have to start the
// linker's in-flight re-poll: during `/pull-request` the agent links its PR and
// then waits on CI inside one turn, so no idle arrives to start it. `link_pr`
// also hands the quiet channel as `onRepollLinked`, so the CI-settled flip is
// not announced as the agent's own update.
// ---------------------------------------------------------------------------

describe('context.getPrRepollInFlight() forwarding to linkPRForTask', () => {
  it('scheduleLinkTimeResolve (create/update link-time resolve) forwards it', async () => {
    const context = makeContext({ getPrRepollInFlight: vi.fn(() => true) });

    handleUpdateTask(updateTaskParams({ prUrl: REVIEWED_PR_URL }), context);
    await flushLinkTimeResolve();

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ repollInFlightVerdict: true }),
    );
  });

  it('handleLinkPr forwards it and re-polls on the quiet channel', async () => {
    const onTaskPrLinkChanged = vi.fn();
    const context = makeContext({ getPrRepollInFlight: vi.fn(() => true), onTaskPrLinkChanged });

    await handleLinkPr({ taskId: 'task-uuid-1' }, context);

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ repollInFlightVerdict: true, onRepollLinked: onTaskPrLinkChanged }),
    );
  });

  it('leaves the flag undefined when the context has no getPrRepollInFlight', async () => {
    await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(mockLinkPRForTask).toHaveBeenCalledWith(
      'task-uuid-1',
      expect.objectContaining({ repollInFlightVerdict: undefined }),
    );
  });
});

// ---------------------------------------------------------------------------
// handleLinkPr: refusing a base-branch `branch` argument
//
// recordPushedBranchForSession (pr-linking.ts) already refuses a captured
// push destination equal to the task's effective base branch, because a
// merge-back's `git push origin HEAD:develop` would otherwise make Tier 5
// answer with the base branch's own PR. The explicit MCP `branch` argument on
// kangentic_link_pr had no such guard and could write exactly that value.
// These tests cover the new guard added immediately after the
// isSafeBranchName refusal, across all three sources of "effective base":
// task.base_branch, task.resolved_base_branch, and
// context.getDefaultBaseBranch().
// ---------------------------------------------------------------------------

describe('handleLinkPr: refuses a branch equal to the effective base branch', () => {
  it('refuses when branch equals task.base_branch', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      base_branch: 'develop', resolved_base_branch: null,
    });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: 'develop' }, makeContext());

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/is this task's base branch/);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('refuses when branch equals task.resolved_base_branch (base_branch unset)', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      base_branch: null, resolved_base_branch: 'integration',
    });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: 'integration' }, makeContext());

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/is this task's base branch/);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('refuses when branch equals context.getDefaultBaseBranch() (neither task field set)', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      base_branch: null, resolved_base_branch: null,
    });
    const context = makeContext({ getDefaultBaseBranch: vi.fn(() => 'main') });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: 'main' }, context);

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/is this task's base branch/);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).not.toHaveBeenCalled();
  });

  it('task.base_branch outranks resolved_base_branch and the project default: a match against either of THOSE is not refused', async () => {
    // task.base_branch is the first source checked (`||` chain), so when it is
    // set and DIFFERENT from the branch argument, a coincidental match against
    // resolved_base_branch or the project default must not trigger the guard -
    // only the effective (first-set) base counts.
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      base_branch: 'develop', resolved_base_branch: 'integration',
    });
    const context = makeContext({ getDefaultBaseBranch: vi.fn(() => 'main') });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: 'integration' }, context);

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({ id: 'task-uuid-1', pushed_branch: 'integration' });
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('still links a real feature branch that is not the base (happy path unaffected)', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing',
      base_branch: 'develop', resolved_base_branch: null,
    });

    const response = await handleLinkPr({ taskId: 'task-uuid-1', branch: 'feature/my-change' }, makeContext());

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).toHaveBeenCalledWith({ id: 'task-uuid-1', pushed_branch: 'feature/my-change' });
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });

  it('omitting branch entirely is unaffected by the guard (no base to compare against)', async () => {
    mockTaskRepoGetById.mockReturnValue({
      id: 'task-uuid-1', display_id: 7, title: 'Existing', base_branch: 'develop',
    });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.success).toBe(true);
    expect(mockTaskRepoUpdate).not.toHaveBeenCalled();
    expect(mockLinkPRForTask).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// handleLinkPr - the response message and data surface the resolved PR's
// merge readiness, same suffix shape as the linker's own log line.
// ---------------------------------------------------------------------------

describe('handleLinkPr: reports merge readiness', () => {
  function linkedTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 'task-uuid-1',
      display_id: 7,
      title: 'Review PR #98',
      pr_url: REVIEWED_PR_URL,
      pr_number: 98,
      pr_state: 'open',
      pr_merge_readiness: null,
      ...overrides,
    };
  }

  it('appends ", merge <readiness>" to the message and carries it in data', async () => {
    mockLinkPRForTask.mockResolvedValue({ status: 'unchanged', task: linkedTask({ pr_merge_readiness: 'blocked' }) });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.message).toContain('(open, merge blocked)');
    expect((response.data as Record<string, unknown>).prMergeReadiness).toBe('blocked');
  });

  it('omits the merge suffix and reports null when the PR has no judged readiness', async () => {
    mockLinkPRForTask.mockResolvedValue({ status: 'unchanged', task: linkedTask({ pr_merge_readiness: null }) });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.message).toContain('(open)');
    expect(response.message).not.toMatch(/merge/);
    expect((response.data as Record<string, unknown>).prMergeReadiness).toBeNull();
  });

  // Task #952: "merged, merge unknown" read as a merge still in doubt.
  it.each(['merged', 'closed'])('says nothing of merge readiness on a %s PR, whatever the stored value', async (state) => {
    mockLinkPRForTask.mockResolvedValue({ status: 'unchanged', task: linkedTask({ pr_state: state, pr_merge_readiness: 'unknown' }) });

    const response = await handleLinkPr({ taskId: 'task-uuid-1' }, makeContext());

    expect(response.message).toContain(`(${state})`);
    expect(response.message).not.toMatch(/merge unknown/);
  });
});
