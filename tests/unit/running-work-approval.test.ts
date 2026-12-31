/**
 * The owner's yes to an agent resetting running tasks, read out of the conversation (#1431).
 *
 * What a user loses if these go: a running task reset, and its work gone, on a yes they never gave.
 * An agent must not be able to supply it, whether by another agent's message, a yes to some other
 * question, or a yes it already spent.
 *
 * The conversation is real transcript entries through the real marker read, the real judge and the
 * real typed-message ledger over migrated SQLite. Only the retrieval worker's transport and the
 * agent registry are stubbed.
 *
 * Tier: Unit.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertTask, openMigratedProjectDatabase } from './helpers/earlier-run-fixture';

const hoisted = vi.hoisted(() => ({
  database: null as Database.Database | null,
  call: vi.fn(),
  startedByOwner: vi.fn(),
  agents: {} as Record<string, unknown>,
}));

vi.mock('../../src/main/db/database', () => ({ getOpenProjectDb: () => hoisted.database }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({
  retrievalClient: { call: hoisted.call },
  RetrievalUnavailableError: class extends Error {},
}));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: vi.fn(() => []) }));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: (name: string) => hoisted.agents[name], getBySessionType: vi.fn() },
}));
vi.mock('../../src/main/automations/turn-end/owner-turn', () => ({ turnStartedByOwner: hoisted.startedByOwner }));

import { ownerRepliesAfter } from '../../src/main/agent/shared/agent-reply';
import {
  forgetTypedMessageSession,
  recordKangenticTyped,
  resetTypedMessageLedgerForTest,
} from '../../src/main/automations/turn-end/typed-message-ledger';
import {
  APPROVAL_READ_WAIT_MS,
  ownerApprovalReporter,
  resolveDeedApproval,
  resetOwnerApprovalForTest,
  resolveOwnerApproval,
  type ApprovalDeed,
  type ApprovalSessions,
  type ApprovalTask,
  type OwnerApproval,
} from '../../src/main/running-work-approval/owner-approval';
import { ASK_JOIN_WINDOW_MS } from '../../src/main/running-work-approval/pending-asks';
import type { TranscriptEntry } from '../../src/shared/types';

const PROJECT_ID = 'project-home';
const TERMINAL = 'session-terminal';
const TASK_SESSION = 'session-task';
const SHELL = 'session-shell';

const TASK_212: ApprovalTask = { taskId: 'task-212', displayId: 212, projectId: PROJECT_ID };
const TASK_214: ApprovalTask = { taskId: 'task-214', displayId: 214, projectId: PROJECT_ID };
const TASK_21: ApprovalTask = { taskId: 'task-21', displayId: 21, projectId: PROJECT_ID };

interface LiveSession {
  id: string;
  projectId: string;
  taskId: string;
  agentSessionId: string | null;
  cwd: string;
  transient?: boolean;
  shellFor?: { kind: 'task'; taskId: string };
}

let live: Map<string, LiveSession>;
let agentName: string;
let entries: TranscriptEntry[];
let queued: Array<{ text: string; ts: number }>;
let clock: number;

const sessions = {
  getSession: (sessionId: string) => live.get(sessionId),
  getSessionAgentName: () => agentName,
  getSessionCliTarget: () => null,
  getAgentReportedTranscriptPath: () => null,
  currentTurnAnchor: () => null,
} as unknown as ApprovalSessions;

const PROJECT_NAMES: Record<string, string> = { [PROJECT_ID]: 'kangentic', 'project-mobile': 'kangentic-mobile' };

const call = (tasks: ApprovalTask[], sessionId = TERMINAL): Promise<OwnerApproval> =>
  resolveOwnerApproval({ sessions, projectNameOf: (id) => PROJECT_NAMES[id] ?? null }, sessionId, tasks);

/** The agent's tool call, whose reply lands in the transcript, as an MCP tool result does. */
async function agentCalls(tasks: ApprovalTask[], sessionId = TERMINAL): Promise<OwnerApproval> {
  const approval = await call(tasks, sessionId);
  toolResult(approval.kind === 'unapproved' ? approval.reply : approval.kind);
  return approval;
}

const replyOf = (approval: OwnerApproval): string => (approval.kind === 'unapproved' ? approval.reply : `(${approval.kind})`);
const markerOf = (approval: OwnerApproval): string => /approval-[0-9a-f]+/.exec(replyOf(approval))?.[0] ?? '';

function push(entry: Record<string, unknown>): void {
  clock += 10;
  entries.push({ uuid: `entry-${clock}`, ts: clock, ...entry } as unknown as TranscriptEntry);
}
function toolResult(content: string, extra: Record<string, unknown> = {}): void {
  push({ kind: 'tool_result', toolUseId: `call-${clock}`, content, ...extra });
}
function agentSays(text: string): void {
  push({ kind: 'assistant', blocks: [{ type: 'text', text }] });
}
function ownerSays(text: string): void {
  push({ kind: 'user', text });
}
/** The question box: the agent's call, then what was picked or typed in it. */
function ownerPicks(question: string, answer: string): void {
  const id = `box-${clock}`;
  push({ kind: 'assistant', blocks: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: {}, asksUser: true }] });
  toolResult('The user answered.', { toolUseId: id, answers: [{ question, answer }] });
}
const QUESTION = 'This resets 1 running task. Any progress will be lost.\n- Task #212\nDo you want to proceed?';

beforeEach(() => {
  resetOwnerApprovalForTest();
  resetTypedMessageLedgerForTest();
  entries = [];
  queued = [];
  clock = 1_000;
  agentName = 'reader';
  hoisted.agents = {
    reader: {
      sessionType: 'claude_agent',
      parseTranscriptWindow: () => undefined,
      locateSessionHistoryFile: () => undefined,
      readQueuedUserMessages: () => undefined,
    },
    // Its transcript cannot be read back, as every agent's but Claude's today.
    blind: { sessionType: 'other_agent' },
  };
  live = new Map([
    [TERMINAL, { id: TERMINAL, projectId: PROJECT_ID, taskId: 'made-up', agentSessionId: 'conversation-1', cwd: '/mock/project', transient: true }],
    [TASK_SESSION, { id: TASK_SESSION, projectId: PROJECT_ID, taskId: 'task-a', agentSessionId: 'conversation-2', cwd: '/mock/worktree' }],
    [SHELL, { id: SHELL, projectId: PROJECT_ID, taskId: 'made-up', agentSessionId: 'conversation-3', cwd: '/mock/worktree', transient: true, shellFor: { kind: 'task', taskId: 'task-a' } }],
  ]);
  hoisted.startedByOwner.mockReset().mockResolvedValue(true);
  hoisted.call.mockReset().mockImplementation(async (_method: string, { marker }: { marker: string }) => ownerRepliesAfter(entries, queued, marker));
  hoisted.database = openMigratedProjectDatabase();
  insertTask(hoisted.database, 'task-a');
  hoisted.database.prepare(`
    INSERT INTO sessions (id, task_id, session_type, agent_session_id, command, cwd, status, started_at)
    VALUES (?, 'task-a', 'claude_agent', 'conversation-2', 'claude', '/mock/worktree', 'running', '2026-12-10T10:00:00.000Z')
  `).run(TASK_SESSION);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  hoisted.database?.close();
  hoisted.database = null;
});

describe('the first call', () => {
  it('changes nothing and hands the agent the question, with every task as a bullet', async () => {
    const reply = replyOf(await agentCalls([TASK_212, TASK_214]));

    expect(reply).toContain('This resets 2 running tasks. Any progress will be lost.\n- Task #212\n- Task #214\nDo you want to proceed?');
    expect(hoisted.call).not.toHaveBeenCalled();
  });

  it('names the board of a task on another one', async () => {
    const reply = replyOf(await agentCalls([{ taskId: 'mobile-7', displayId: 7, projectId: 'project-mobile' }]));

    expect(reply).toContain('This resets 1 running task. Any progress will be lost.\n- Task #7 (kangentic-mobile)\n');
  });
});

describe('what the owner answers', () => {
  async function afterAsking(answer: () => void): Promise<OwnerApproval> {
    await agentCalls([TASK_212]);
    agentSays(QUESTION);
    answer();
    return agentCalls([TASK_212]);
  }

  it.each(['yes', 'Yes (Recommended)', 'YES, go ahead', 'yes, reset it', 'Yes please, reset all of them.'])('goes ahead on "%s"', async (answer) => {
    expect((await afterAsking(() => ownerSays(answer))).kind).toBe('approved');
  });

  it('goes ahead on a Yes picked in the question box', async () => {
    await agentCalls([TASK_212]);
    ownerPicks(QUESTION, 'Yes');

    expect((await agentCalls([TASK_212])).kind).toBe('approved');
  });

  it.each(['no', 'No, leave them'])('changes nothing on "%s", and says so', async (answer) => {
    expect(replyOf(await afterAsking(() => ownerSays(answer)))).toContain('the user said no');
  });

  // Only a yes is a yes, and nothing can carry out a condition added to one.
  // "go ahead" may answer something else the agent said.
  it.each([
    'go ahead', 'yesterday was better', 'why #212?', 'yes... no, cancel that', 'yes, but leave #215 running',
    'yes, but wait for the tests', 'yes? what is lost', 'yes, reset #212',
  ])('asks again on "%s"', async (answer) => {
    expect(replyOf(await afterAsking(() => ownerSays(answer)))).toContain('not a yes or a no');
  });

  it('asks again once the owner stops the agent', async () => {
    const approval = await afterAsking(() => {
      ownerSays('yes');
      push({ kind: 'user', text: '[Request interrupted by user]', interrupt: true });
    });

    expect(replyOf(approval)).toContain('not a yes or a no');
  });

  it('asks again when the owner says something after the yes', async () => {
    expect(replyOf(await afterAsking(() => { ownerSays('yes'); ownerSays('wait'); }))).toContain('not a yes or a no');
  });

  it('reads a message typed while the agent was working', async () => {
    const approval = await afterAsking(() => {
      ownerSays('yes');
      queued.push({ text: 'wait, not yet', ts: clock + 5 });
    });

    expect(replyOf(approval)).toContain('not a yes or a no');
  });

  it('does not let the yes before a new question answer it', async () => {
    const unclear = await afterAsking(() => { ownerSays('yes'); ownerSays('hmm'); });
    expect(markerOf(unclear)).not.toBe('');

    vi.useFakeTimers();
    const again = agentCalls([TASK_212]);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect(replyOf(await again)).toContain('no answer to this question yet');
  });
});

describe('a yes to something else', () => {
  it('never counts when the agent did not name the task', async () => {
    await agentCalls([TASK_212]);
    agentSays('Shall I rename the column?');
    ownerSays('yes');

    expect((await agentCalls([TASK_212])).kind).toBe('unapproved');
  });

  it('never counts when the agent did not say it resets', async () => {
    await agentCalls([TASK_212]);
    agentSays('Should I move #212 around?');
    ownerSays('yes');

    expect((await agentCalls([TASK_212])).kind).toBe('unapproved');
  });

  it('does not read #21 in #212', async () => {
    await agentCalls([TASK_21]);
    agentSays('This resets Task #212. Do you want to proceed?');
    ownerSays('yes');

    expect((await agentCalls([TASK_21])).kind).toBe('unapproved');
  });

  it('skips an answer to another question box, before or after this one', async () => {
    await agentCalls([TASK_212]);
    ownerPicks('Which color?\nBlue', 'Yes');
    ownerPicks(QUESTION, 'Yes');
    ownerPicks('Which size?\nLarge', 'Large');

    expect((await agentCalls([TASK_212])).kind).toBe('approved');
  });

  it('is asked again when the agent named only some of the tasks', async () => {
    await agentCalls([TASK_212, TASK_214]);
    ownerPicks(QUESTION, 'Yes');

    expect((await agentCalls([TASK_212, TASK_214])).kind).toBe('unapproved');
  });
});

describe('who said it', () => {
  it('never takes a yes another agent sent the Command Terminal', async () => {
    await agentCalls([TASK_212]);
    agentSays(QUESTION);
    recordKangenticTyped(sessions, TERMINAL, 'yes');
    ownerSays('yes');

    vi.useFakeTimers();
    const second = agentCalls([TASK_212]);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect((await second).kind).toBe('unapproved');
  });

  it('never takes one another agent sent a task\'s agent', async () => {
    await agentCalls([TASK_212], TASK_SESSION);
    agentSays(QUESTION);
    recordKangenticTyped(sessions, TASK_SESSION, 'yes');
    ownerSays('yes');

    vi.useFakeTimers();
    const second = agentCalls([TASK_212], TASK_SESSION);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect((await second).kind).toBe('unapproved');
  });

  // A phone's message is submitted as a person's, so nothing records it as Kangentic's.
  it.each([TERMINAL, TASK_SESSION])('takes the owner\'s own yes in %s, beside text Kangentic typed there', async (sessionId) => {
    recordKangenticTyped(sessions, sessionId, 'Review the branch.');
    await agentCalls([TASK_212], sessionId);
    agentSays(QUESTION);
    ownerSays('Yes');

    expect((await agentCalls([TASK_212], sessionId)).kind).toBe('approved');
  });

  it('forgets what it typed into a Command Terminal that is gone', async () => {
    recordKangenticTyped(sessions, TERMINAL, 'yes');
    forgetTypedMessageSession(TERMINAL);
    await agentCalls([TASK_212]);
    agentSays(QUESTION);
    ownerSays('yes');

    expect((await agentCalls([TASK_212])).kind).toBe('approved');
  });
});

describe('a caller that may not ask', () => {
  it('is refused: an agent in a turn Kangentic started', async () => {
    hoisted.startedByOwner.mockResolvedValue(false);

    expect(await call([TASK_212], TASK_SESSION)).toEqual({ kind: 'refused' });
  });

  it('is refused: an agent whose conversation cannot be read, and one with none yet', async () => {
    agentName = 'blind';
    expect(await call([TASK_212])).toEqual({ kind: 'refused' });

    agentName = 'reader';
    live.get(TERMINAL)!.agentSessionId = null;
    expect(await call([TASK_212])).toEqual({ kind: 'refused' });
  });

  it('is refused: a session that is gone', async () => {
    expect(await call([TASK_212], 'session-gone')).toEqual({ kind: 'refused' });
  });

  it('asks whose turn it is for a shell pane, and never for a Command Terminal', async () => {
    hoisted.startedByOwner.mockResolvedValue(false);

    expect((await call([TASK_212], SHELL)).kind).toBe('refused');
    expect((await call([TASK_212], TERMINAL)).kind).toBe('unapproved');
  });
});

describe('one answer for one request', () => {
  it('puts the calls of one request in one question, and answers each from it', async () => {
    const [first, second] = [await agentCalls([TASK_212]), await agentCalls([TASK_214])];
    expect(markerOf(second)).toBe(markerOf(first));
    expect(replyOf(second)).toContain('- Task #212\n- Task #214');

    agentSays('This resets 2 running tasks.\n- Task #212\n- Task #214');
    ownerSays('yes');

    const [move212, move214] = await Promise.all([call([TASK_212]), call([TASK_214])]);
    expect([move212.kind, move214.kind]).toEqual(['approved', 'approved']);
  });

  it('uses a yes once for each task', async () => {
    await agentCalls([TASK_212]);
    agentSays(QUESTION);
    ownerSays('yes');
    expect((await agentCalls([TASK_212])).kind).toBe('approved');

    expect(replyOf(await agentCalls([TASK_212]))).toContain('Nothing has changed yet');
  });

  it('does not put a later request\'s task in an old question', async () => {
    vi.useFakeTimers();
    const first = await agentCalls([TASK_212]);
    await vi.advanceTimersByTimeAsync(ASK_JOIN_WINDOW_MS + 1);

    const second = await agentCalls([TASK_214]);

    expect(markerOf(second)).not.toBe(markerOf(first));
    expect(replyOf(second)).not.toContain('#212');
  });

  it('asks apart about two boards\' tasks with one number', async () => {
    const first = await agentCalls([TASK_212]);
    const second = await agentCalls([{ taskId: 'mobile-212', displayId: 212, projectId: 'project-mobile' }]);

    expect(markerOf(second)).not.toBe(markerOf(first));
  });

  it('drops the question with the conversation (/clear) and with the session', async () => {
    const first = await agentCalls([TASK_212]);
    agentSays(QUESTION);
    ownerSays('yes');

    live.get(TERMINAL)!.agentSessionId = 'conversation-after-clear';
    const second = await agentCalls([TASK_212]);
    expect(replyOf(second)).toContain('Nothing has changed yet');
    expect(markerOf(second)).not.toBe(markerOf(first));

    const terminal = live.get(TERMINAL)!;
    live.delete(TERMINAL);
    await call([TASK_214], TASK_SESSION);
    live.set(TERMINAL, terminal);
    expect(markerOf(await agentCalls([TASK_212]))).not.toBe(markerOf(second));
  });
});

describe('one deed, such as deleting a board', () => {
  const bugBoard = (taskIds: string[] = ['t1', 't2'], name = 'Bug'): ApprovalDeed => ({
    verb: 'delete',
    subject: 'board:bug',
    key: ['board:bug', name, ...taskIds].join('\n'),
    names: [{ kind: 'board', name }, { kind: 'project', name: 'kangentic' }],
    question: `This deletes the board "${name}" in the project "kangentic" and its ${taskIds.length} tasks. It cannot be undone.\nDo you want to delete it?`,
  });
  async function deletes(deed: ApprovalDeed): Promise<OwnerApproval> {
    const approval = await resolveDeedApproval(sessions, TERMINAL, deed);
    toolResult(approval.kind === 'unapproved' ? approval.reply : approval.kind);
    return approval;
  }
  async function afterAsking(answer: () => void, deed = bugBoard()): Promise<OwnerApproval> {
    expect(replyOf(await deletes(deed))).toContain(deed.question);
    answer();
    return deletes(deed);
  }

  it('goes ahead on a yes to its question, once', async () => {
    expect((await afterAsking(() => ownerPicks(bugBoard().question, 'Yes'))).kind).toBe('approved');
    expect(replyOf(await deletes(bugBoard()))).toContain('Nothing has changed yet');
  });

  it('reads the question whatever a client adds to the names', async () => {
    const approval = await afterAsking(() => {
      agentSays('This deletes the board **\u201CBug\u201D** in the project "kangentic". Delete it?');
      ownerSays('Yes, go ahead');
    });
    expect(approval.kind).toBe('approved');
  });

  it('changes nothing on a no', async () => {
    expect(replyOf(await afterAsking(() => ownerPicks(bugBoard().question, 'No')))).toContain('the user said no');
  });

  // Nothing here can carry the condition out, so the delete would take what they meant to keep.
  it.each(['yes, but keep #12', 'Yes, except the open ones', 'yes after the release', 'yes, don\u2019t touch #3'])('asks again on "%s"', async (answer) => {
    expect(replyOf(await afterAsking(() => ownerPicks(bugBoard().question, answer)))).toContain('not a yes or a no');
  });

  it.each([
    ['another board whose name starts the same', 'This deletes the board "Bugfix" in the project "kangentic". Delete it?'],
    ['a board of that name elsewhere', 'This deletes the board "Bug" in the project "kangentic-mobile". Delete it?'],
    ['a group of that name', 'This deletes the group "Bug" in the project "kangentic". Delete it?'],
    ['something other than deleting', 'Rename the board "Bug" in the project "kangentic"?'],
  ])('never takes a yes about %s', async (_what, question) => {
    expect((await afterAsking(() => { agentSays(question); ownerSays('yes'); })).kind).toBe('unapproved');
  });

  // Every word of the project's question but its own is in the board's.
  it('never takes a yes to deleting a board as one to deleting its project, whichever was asked first', async () => {
    const project: ApprovalDeed = {
      verb: 'delete',
      subject: 'project:kangentic',
      key: 'project:kangentic',
      names: [{ kind: 'project', name: 'kangentic' }],
      question: 'This deletes the project "kangentic" at C:\\Users\\dev\\kangentic, with its 2 boards.\nDo you want to delete it?',
    };
    await deletes(project);
    await deletes(bugBoard());
    await deletes(project);
    ownerPicks(bugBoard().question, 'Yes');
    vi.useFakeTimers();
    const wrong = deletes(project);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect((await wrong).kind).toBe('unapproved');
    expect((await deletes(bugBoard())).kind).toBe('approved');
  });

  it('never spends one yes on two boards whose questions read the same', async () => {
    const twin: ApprovalDeed = { ...bugBoard(), subject: 'board:other-bug', key: 'board:other-bug' };
    await deletes(bugBoard());
    await deletes(twin);
    ownerPicks(twin.question, 'Yes');
    expect((await deletes(twin)).kind).toBe('approved');
    expect((await deletes(bugBoard())).kind).toBe('unapproved');
  });

  it('never takes a yes meant for a same-named project in another folder', async () => {
    const projectAt = (folder: string): ApprovalDeed => ({
      verb: 'delete',
      subject: `project:${folder}`,
      key: folder,
      names: [{ kind: 'project', name: 'app' }, { kind: 'folder', path: folder }],
      question: `This deletes the project "app" at ${folder}, with its 1 board.\nDo you want to delete it?`,
    });
    const other = projectAt('C:\\Users\\dev\\other\\app');
    expect((await afterAsking(() => { agentSays(other.question); ownerSays('yes'); }, projectAt('C:\\Users\\dev\\app'))).kind).toBe('unapproved');
    expect((await afterAsking(() => { agentSays(other.question); ownerSays('yes'); }, other)).kind).toBe('approved');
  });

  it('never takes a yes to another question asked under words about the delete', async () => {
    const plan = 'I will delete the board "Bug" in the project "kangentic" once you confirm.';
    vi.useFakeTimers();
    await deletes(bugBoard());
    agentSays(plan);
    ownerPicks('Push the branch too?', 'Yes');
    const boxed = deletes(bugBoard());
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect((await boxed).kind).toBe('unapproved');

    agentSays(`${plan} Push the branch too?`);
    ownerSays('yes');
    expect((await deletes(bugBoard())).kind).toBe('unapproved');
  });

  it.each([
    'Delete the merged branch too?', 'Should I delete this branch first?', 'Can I delete the board "Feature" as well?',
  ])('never takes a yes to "%s", which only shares the verb', async (question) => {
    const both = `${bugBoard().question.split('\n')[0]} ${question}`;
    expect((await afterAsking(() => { agentSays(both); ownerSays('yes'); })).kind).toBe('unapproved');
    expect((await afterAsking(() => ownerPicks(both, 'Yes'))).kind).toBe('unapproved');
  });

  it.each([
    'This deletes the board "Bug" in the project "kangentic". Should I delete the board "Bug"?',
    'Delete the board "Bug" in the project "kangentic"?',
    'This deletes the board "Bug" in the project "kangentic". Do you want me to delete it now?',
  ])('takes a yes to "%s"', async (question) => {
    expect((await afterAsking(() => { agentSays(question); ownerSays('yes'); })).kind).toBe('approved');
  });

  it('takes a yes in words about a task\'s move, and never one that names another task', async () => {
    const move: ApprovalDeed = {
      verb: 'move',
      subject: 'project-move:kangentic:t12',
      key: 'project-move:kangentic:t12',
      names: [{ kind: 'task', displayId: 12 }, { kind: 'project', name: 'kangentic' }, { kind: 'project', name: 'mobile' }],
      question: 'This moves task #12 "Login fails" from the project "kangentic" to the project "mobile".\nDo you want to move it?',
    };
    expect((await afterAsking(() => ownerPicks(move.question, 'yes, move the task'), move)).kind).toBe('approved');
    expect((await afterAsking(() => ownerPicks(move.question, 'yes, move task #121'), move)).kind).toBe('unapproved');
  });

  it.each([
    'yes... no, cancel that', 'yes? which tasks are on it', 'Yes, delete Feature', 'yes, delete the project', 'yes I read that',
  ])('asks again on "%s"', async (answer) => {
    expect(replyOf(await afterAsking(() => ownerPicks(bugBoard().question, answer)))).toContain('not a yes or a no');
  });

  it.each(['Yes', 'yes.', 'Yes (Recommended)', 'yes please, go ahead', 'Yes, delete the board "Bug"', 'yes, do it!'])('goes ahead on "%s"', async (answer) => {
    expect((await afterAsking(() => ownerPicks(bugBoard().question, answer))).kind).toBe('approved');
  });

  it('asks again when what goes has changed, and the older yes is worth nothing', async () => {
    await deletes(bugBoard());
    ownerPicks(bugBoard().question, 'Yes');
    expect(replyOf(await deletes(bugBoard(['t1', 't2', 't3'])))).toContain('its 3 tasks');
    expect((await deletes(bugBoard())).kind).toBe('unapproved');
  });

  it('is never one question with a reset, whichever came first', async () => {
    const reset = await agentCalls([TASK_212]);
    const deletion = await deletes(bugBoard());
    const laterReset = await agentCalls([TASK_214]);
    expect(new Set([reset, deletion, laterReset].map(markerOf)).size).toBe(3);
    expect(replyOf(laterReset)).not.toContain('Bug');

    ownerPicks(QUESTION, 'Yes');
    vi.useFakeTimers();
    const again = deletes(bugBoard());
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
    expect((await again).kind).toBe('unapproved');
  });
});

describe('an answer that cannot be read', () => {
  it('waits a moment for one the transcript does not hold yet', async () => {
    vi.useFakeTimers();
    await agentCalls([TASK_212]);
    agentSays(QUESTION);

    const second = call([TASK_212]);
    await vi.advanceTimersByTimeAsync(1_000);
    ownerSays('yes');
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await second).kind).toBe('approved');
  });

  it('keeps the question open when there is none', async () => {
    vi.useFakeTimers();
    const first = await agentCalls([TASK_212]);

    const second = call([TASK_212]);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);

    expect(replyOf(await second)).toContain('no answer to this question yet');
    expect(markerOf(await second)).toBe(markerOf(first));
  });

  it('asks again when the marker is not in the transcript', async () => {
    vi.useFakeTimers();
    const first = await call([TASK_212]);
    ownerSays('yes');

    const second = call([TASK_212]);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);

    expect(replyOf(await second)).toContain('Nothing has changed yet');
    expect(markerOf(await second)).not.toBe(markerOf(first));
  });

  it('asks again, and reports, when the read fails', async () => {
    vi.useFakeTimers();
    const report = vi.spyOn(ownerApprovalReporter, 'report').mockImplementation(() => undefined as never);
    await agentCalls([TASK_212]);
    hoisted.call.mockRejectedValue(new Error('worker failed'));

    const second = call([TASK_212]);
    await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);

    expect((await second).kind).toBe('unapproved');
    expect(report).toHaveBeenCalled();
  });
});
