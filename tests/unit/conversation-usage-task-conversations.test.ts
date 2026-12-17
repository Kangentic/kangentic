/**
 * `ConversationUsageStore.getTaskConversationUsage`, the completed task view's
 * Agents card, on a real migrated database: turns and the four token kinds per
 * conversation, a subagent's turns counted in the conversation that spawned
 * it, with sentinel and empty turns left out (#1453).
 */

import { describe, it, expect, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { ConversationUsageStore } from '../../src/main/retrieval/conversation/conversation-usage-store';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { openTestDatabase } from './helpers/test-database';

const openDatabases: Database.Database[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) database.close();
});

interface Turn {
  uuid: string;
  taskId: string;
  conversationId: string;
  /** The session the turn's row points at, which a resume re-points to its latest writer. */
  sessionId?: string;
  model: string | null;
  ts: number;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  subagentId?: string | null;
  agentType?: string | null;
}

function makeDb(turns: Turn[]): Database.Database {
  const db = openTestDatabase();
  openDatabases.push(db);
  runProjectMigrations(db);
  const insert = db.prepare(`
    INSERT INTO conversation_turn_usage
      (turn_uuid, agent_session_id, session_id, task_id, model, ts, input_tokens, output_tokens,
       cache_creation_input_tokens, cache_read_input_tokens, recorded_at, subagent_id, agent_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-10-13T00:00:00.000Z', ?, ?)
  `);
  for (const turn of turns) {
    insert.run(
      turn.uuid, turn.conversationId, turn.sessionId ?? 'session-1', turn.taskId, turn.model, turn.ts,
      turn.input ?? 0, turn.output ?? 0, turn.cacheWrite ?? 0, turn.cacheRead ?? 0,
      turn.subagentId ?? null, turn.agentType ?? null,
    );
  }
  return db;
}

describe('ConversationUsageStore.getTaskConversationUsage', () => {
  it('sums each conversation, its subagents and every model in it, oldest conversation first', () => {
    const db = makeDb([
      { uuid: 'main-1', taskId: 'task-797', conversationId: 'conversation-main', model: 'claude-opus-5-5', ts: 1, input: 3, output: 10, cacheWrite: 100, cacheRead: 1_000 },
      // A resumed leg of the same conversation, re-pointed to its own session row.
      { uuid: 'main-2', taskId: 'task-797', conversationId: 'conversation-main', sessionId: 'session-2', model: 'claude-sonnet-5-5', ts: 4, input: 2, output: 20, cacheWrite: 50, cacheRead: 2_000 },
      { uuid: 'main-sub', taskId: 'task-797', conversationId: 'conversation-main', model: 'claude-haiku-5-5', ts: 5, input: 4, output: 8, cacheRead: 300, subagentId: 'sub-1', agentType: 'doc-auditor' },
      { uuid: 'review-1', taskId: 'task-797', conversationId: 'conversation-review', model: 'claude-opus-5-5', ts: 2, input: 1, output: 5, cacheRead: 500 },
      // Another task's turn.
      { uuid: 'other', taskId: 'task-801', conversationId: 'conversation-main', model: 'claude-opus-5-5', ts: 3, input: 99, output: 99 },
    ]);

    const rows = new ConversationUsageStore(db).getTaskConversationUsage('task-797');

    expect(rows).toEqual([
      { agentSessionId: 'conversation-main', turns: 3, freshInputTokens: 9, cacheWriteTokens: 150, cacheReadTokens: 3_300, outputTokens: 38 },
      { agentSessionId: 'conversation-review', turns: 1, freshInputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 500, outputTokens: 5 },
    ]);
  });

  it('leaves out a sentinel model and a turn that reported no tokens, and keeps a turn that named no model', () => {
    const db = makeDb([
      { uuid: 'real', taskId: 'task-797', conversationId: 'conversation-main', model: 'claude-opus-5-5', ts: 1, output: 10 },
      { uuid: 'synthetic', taskId: 'task-797', conversationId: 'conversation-main', model: '<synthetic>', ts: 2, output: 3 },
      { uuid: 'empty', taskId: 'task-797', conversationId: 'conversation-main', model: 'claude-sonnet-5-5', ts: 3 },
      { uuid: 'unnamed', taskId: 'task-797', conversationId: 'conversation-main', model: null, ts: 4, output: 7 },
    ]);

    const rows = new ConversationUsageStore(db).getTaskConversationUsage('task-797');

    expect(rows).toEqual([
      { agentSessionId: 'conversation-main', turns: 2, freshInputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 17 },
    ]);
  });
});
