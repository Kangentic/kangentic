/**
 * Reading a task's Design agent through the session tools. It has no `sessions`
 * row, so kangentic_get_transcript and kangentic_get_session_files answered "not found"
 * for an agent that was running. On a real project database and a real folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { DesignAgentUsageRepository } from '../../src/main/db/repositories/design-agent-usage-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { Task } from '../../src/shared/types';

const structured = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: structured } }));

const { handleGetTranscript } = await import('../../src/main/agent/commands/inspect-commands');
const { handleGetSessionEvents, handleGetSessionFiles } = await import('../../src/main/agent/commands/session-files-commands');

const DRAWING_SESSION = 'aaaaaaaa-0000-4000-8000-000000000001';
const DRAWING_CONVERSATION = 'bbbbbbbb-0000-4000-8000-000000000001';
const EARLIER_SESSION = 'aaaaaaaa-0000-4000-8000-000000000002';
const EARLIER_CONVERSATION = 'bbbbbbbb-0000-4000-8000-000000000002';

describe('a Design agent\'s session, read through the session tools', () => {
  let database: Database.Database;
  let projectPath: string;
  let task: Task;
  let context: CommandContext;

  beforeEach(() => {
    database = new Database(':memory:');
    runProjectMigrations(database);
    const lane = new SwimlaneRepository(database).listAll().find((candidate) => candidate.role !== 'todo' && candidate.role !== 'done');
    if (!lane) throw new Error('No agent column seeded');
    task = new TaskRepository(database).create({ title: 'Pricing page', description: '', swimlane_id: lane.id });
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-design-lookup-'));
    context = { projectId: 'project-1', getProjectDb: () => database, getProjectPath: () => projectPath } as unknown as CommandContext;
    structured.mockReset();
    structured.mockResolvedValue({ success: true, message: 'the conversation' });
  });

  afterEach(() => {
    database.close();
    fs.rmSync(projectPath, { recursive: true, force: true, maxRetries: 3 });
  });

  const keepConversation = (): void => new TaskRepository(database).setDesignAgentConversation(task.id, JSON.stringify({
    agentName: 'claude', agentSessionId: DRAWING_CONVERSATION, sessionId: DRAWING_SESSION, cwd: path.join(projectPath, 'worktree'), cliTarget: null, accountId: null,
  }));
  const recordUsage = (sessionId: string, conversationId: string, sessionStartedAt: string): void => new DesignAgentUsageRepository(database).record({
    sessionId, taskId: task.id, conversationId, agent: 'claude', modelId: null, modelDisplayName: null, effort: null, sessionStartedAt,
    cumulativeCostUsd: 1, cumulativeDurationMs: null, contextInputTokens: 0, contextOutputTokens: 0, toolCallCount: 0, compactionCount: 0,
  });
  const askedFor = () => (structured.mock.calls[0]?.[1] as { request: { record: { id: string; agentSessionId: string; cwd: string } } }).request.record;

  it('reads the conversation a running one is in, by task, by its own task\'s agent, and by either id', async () => {
    keepConversation();
    const asks: Array<[string, Record<string, unknown>, CommandContext]> = [
      ['by task', { taskId: String(task.display_id), agent: 'design' }, context],
      ['by its task\'s own agent', { agent: 'design' }, { ...context, callerTaskId: task.id }],
      ['by session id', { sessionId: DRAWING_SESSION }, context],
      ['by conversation id', { sessionId: DRAWING_CONVERSATION }, context],
    ];
    for (const [name, params, caller] of asks) {
      structured.mockClear();
      expect((await handleGetTranscript(params, caller)).message, name).toBe('the conversation');
      expect(askedFor(), name).toMatchObject({ id: DRAWING_SESSION, agentSessionId: DRAWING_CONVERSATION, cwd: path.join(projectPath, 'worktree') });
    }
  });

  it('still reads an ended one from what it recorded, newest first', async () => {
    recordUsage(EARLIER_SESSION, EARLIER_CONVERSATION, '2026-12-01T00:00:00.000Z');
    recordUsage(DRAWING_SESSION, DRAWING_CONVERSATION, '2026-12-02T00:00:00.000Z');
    await handleGetTranscript({ taskId: task.id, agent: 'design' }, context);
    expect(askedFor().agentSessionId).toBe(DRAWING_CONVERSATION);
    structured.mockClear();
    await handleGetTranscript({ taskId: task.id, agent: 'design', sessionIndex: 1 }, context);
    expect(askedFor().agentSessionId).toBe(EARLIER_CONVERSATION);
  });

  it('answers with its files and its events', async () => {
    keepConversation();
    const folder = path.join(projectPath, '.kangentic', 'sessions', DRAWING_SESSION);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'events.jsonl'), `${JSON.stringify({ type: 'Stop', ts: 1 })}\n`);
    const files = await handleGetSessionFiles({ taskId: task.id, agent: 'design' }, context);
    expect(files.success, files.error).toBe(true);
    expect(files.data).toMatchObject({ sessionId: DRAWING_SESSION, files: { eventsJsonl: { exists: true } } });
    const events = await handleGetSessionEvents({ sessionId: DRAWING_SESSION }, context);
    expect(events.data).toMatchObject({ returned: 1 });
  });

  it('points at the Design agent when the task\'s own agent has never run, and says so when neither has', async () => {
    expect((await handleGetTranscript({ taskId: task.id }, context)).message).toBe('No session found for this task.');
    expect((await handleGetTranscript({ taskId: task.id, agent: 'design' }, context)).message).toContain('Design agent has no conversation yet');
    expect((await handleGetSessionFiles({ taskId: task.id, agent: 'design' }, context)).error).toContain('has not run yet');
    keepConversation();
    expect((await handleGetTranscript({ taskId: task.id }, context)).message).toContain('pass agent "design"');
    expect((await handleGetSessionFiles({ taskId: task.id }, context)).error).toContain('pass agent "design"');
  });
});
