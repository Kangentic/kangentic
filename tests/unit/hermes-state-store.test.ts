import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalAgentReply } from '../../src/main/agent/shared/agent-reply';
import { setAgentStateReporter } from '../../src/main/agent/shared/agent-state-report';
import { loadBetterSqlite3 } from '../../src/main/agent/shared/sqlite-loader';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import { hermesStateDatabasePath, readHermesCompletedTurn, readHermesResumeTarget, withHermesDatabase } from '../../src/main/agent/adapters/hermes/state-store';
import {
  readHermesToolCounts,
  readHermesTranscript,
  readHermesTranscriptPage,
  readHermesUsage,
} from '../../src/main/agent/adapters/hermes/transcript-parser';
import { matchFinalLine } from '../../src/shared/automations/final-line-match';

const rootId = `local-${'a'.repeat(64)}`;
const tipId = '20261205_223345_a0b1c2';
const otherId = `local-${'b'.repeat(64)}`;
const call = [{ id: 'tool-1', function: { name: 'read_file', arguments: '{"path":"sample.txt"}' } }];

let directory: string;
let databasePath: string;
let database: DatabaseType.Database;
const reportStateFailure = vi.fn();

beforeEach(() => {
  reportStateFailure.mockClear();
  setAgentStateReporter(reportStateFailure);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-hermes-test-'));
  databasePath = path.join(directory, 'state.db');
  const Database = loadBetterSqlite3();
  if (!Database) throw new Error('better-sqlite3 unavailable');
  database = new Database(databasePath);
  database.pragma('journal_mode = WAL');
  database.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, chat_id TEXT, parent_session_id TEXT, model_config TEXT, source TEXT, created_source TEXT, cwd TEXT,
      end_reason TEXT, last_activity_at REAL, ended_at REAL, started_at REAL, model TEXT,
      input_tokens INTEGER, output_tokens INTEGER
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, timestamp REAL,
      content TEXT, tool_calls TEXT, tool_call_id TEXT, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0
    );
    CREATE TABLE session_admissions (
      seq INTEGER PRIMARY KEY, target_session_id TEXT, intent TEXT, status TEXT, outcome TEXT
    );
    CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE gateway_routing (scope TEXT, session_key TEXT PRIMARY KEY, entry_json TEXT);
  `);
});

afterEach(() => {
  setAgentStateReporter(undefined);
  database.close();
  fs.rmSync(directory, { recursive: true, force: true });
  setParseWindowBytesForTests();
  vi.unstubAllEnvs();
});

function message(sessionId: string, role: string, timestamp: number, content: string | null, values: {
  calls?: typeof call; toolId?: string; active?: number; compacted?: number;
} = {}): void {
  database.prepare(`
    INSERT INTO messages (session_id, role, timestamp, content, tool_calls, tool_call_id, active, compacted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(sessionId, role, timestamp, content, values.calls ? JSON.stringify(values.calls) : null,
    values.toolId ?? null, values.active ?? 1, values.compacted ?? 0);
}

function session(id: string, values: { parent?: string; compressed?: boolean; config?: string; source?: string } = {}): void {
  database.prepare(`
    INSERT INTO sessions (id, parent_session_id, model_config, source, end_reason, started_at, model, input_tokens, output_tokens)
    VALUES (?, ?, ?, ?, ?, ?, 'hermes-test', 12, 3)
  `).run(id, values.parent ?? null, values.config ?? null, values.source ?? 'cli',
    values.compressed ? 'compression' : null, values.config ? 300 : 100);
}

describe('Hermes transcript reader', () => {
  it('verifies the exact stored ID and working directory before a resume', () => {
    session(rootId, { compressed: true });
    session(tipId, { parent: rootId });
    database.prepare('UPDATE sessions SET cwd = ?, chat_id = ? WHERE id = ?').run(directory, rootId, tipId);
    const confirm = (mode: Parameters<typeof readHermesResumeTarget>[3]) => readHermesResumeTarget(databasePath, rootId, directory, mode);
    const nonBypassModes = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] as const;
    const savePolicy = (launch: unknown, toggle: boolean | null, target = tipId) => {
      database.prepare('INSERT OR REPLACE INTO state_meta VALUES (?, ?)').run('gateway.local_policy.v1:' + rootId, JSON.stringify({
        session_id: rootId, route: 'test-route', entry: { session_id: target },
        policy: { request_json: JSON.stringify({ yolo: launch }) },
      }));
      database.prepare("INSERT OR REPLACE INTO gateway_routing VALUES ('', ?, ?)").run('test-route', JSON.stringify({
        session_id: target, yolo: toggle === true, yolo_toggle: toggle,
      }));
    };
    expect(confirm('default')).toBe('unreadable');
    savePolicy(undefined, null);
    expect(nonBypassModes.map(confirm)).toEqual(nonBypassModes.map(() => 'confirmed'));
    expect(confirm('bypassPermissions')).toBe('permission-mismatch');
    savePolicy(true, null);
    expect(confirm('bypassPermissions')).toBe('confirmed');
    expect(nonBypassModes.map(confirm)).toEqual(nonBypassModes.map(() => 'permission-mismatch'));
    savePolicy(true, false);
    expect(confirm('default')).toBe('confirmed');
    savePolicy(false, true);
    expect(confirm('default')).toBe('permission-mismatch');
    savePolicy('true', null);
    expect(confirm('default')).toBe('unreadable');
    savePolicy(false, null, otherId);
    expect(confirm('default')).toBe('unreadable');
    expect(reportStateFailure.mock.calls).toEqual(Array.from({ length: 3 }, () => ['hermes', 'agent_state_layout', undefined]));
    reportStateFailure.mockClear();
    savePolicy(false, null);
    expect(readHermesResumeTarget(databasePath, otherId, directory, 'default')).toBe('unverified');
    expect(readHermesResumeTarget(databasePath, rootId, path.dirname(directory), 'default')).toBe('unverified');
    expect(readHermesResumeTarget(databasePath, rootId, path.join(directory, 'gone'), 'default')).toBe('unverified');
    expect(reportStateFailure).not.toHaveBeenCalled();
  });
  it('requires a fresh reply and a completed receipt for the same conversation', () => {
    session(rootId);
    session(otherId);
    const admit = database.prepare('INSERT INTO session_admissions (target_session_id, intent, status, outcome) VALUES (?, ?, ?, ?)');
    expect(readHermesCompletedTurn(databasePath, rootId, 30_000)).toBe('unconfirmed');
    expect(readHermesCompletedTurn(databasePath, tipId, 30_000)).toBe('unconfirmed');
    admit.run(rootId, 'queue', 'terminal', 'completed');
    expect(readHermesCompletedTurn(databasePath, rootId, 30_000)).toBe('unconfirmed');
    message(rootId, 'assistant', 20, 'Verdict: Previous');
    expect(readHermesCompletedTurn(databasePath, rootId, 30_000)).toBe('unconfirmed');
    message(rootId, 'assistant', 40, 'Verdict: Partial');
    admit.run(rootId, 'queue', 'terminal', 'failed');
    admit.run(otherId, 'queue', 'terminal', 'completed');
    expect(readHermesCompletedTurn(databasePath, rootId, 30_000)).toBe('unconfirmed');
    message(rootId, 'assistant', 43, 'Verdict: Current');
    admit.run(rootId, 'queue', 'terminal', 'completed');
    expect(readHermesCompletedTurn(databasePath, rootId, 41_000)).toBe('confirmed');
    expect(reportStateFailure).not.toHaveBeenCalled();
  });

  it('uses only the requested compression lineage, skips stale rows and reads the final reply from an open WAL', () => {
    session(rootId, { compressed: true });
    session(tipId, { parent: rootId });
    session(otherId, { parent: rootId, config: JSON.stringify({ _branched_from: rootId }) });
    message(rootId, 'assistant', 100, 'Verdict: Stale');
    message(otherId, 'assistant', 200, 'Verdict: Wrong task');
    message(tipId, 'user', 101.1, '\0json:[{"type":"text","text":"Review the task"},{"type":"image_url"}]');
    message(tipId, 'assistant', 102, null, { calls: call });
    message(tipId, 'tool', 103, 'Synthetic response', { toolId: 'tool-1' });
    message(tipId, 'assistant', 104, 'Verdict: Plan');
    message(tipId, 'assistant', 105, 'Verdict: Rewound', { active: 0 });
    message(tipId, 'assistant', 106, 'Verdict: Compacted', { compacted: 1 });
    const first = readHermesTranscript(databasePath, rootId);
    expect(first.sourcePath).toBeNull();
    expect(first.entries).toMatchObject([
      { kind: 'user', ts: 101_100, text: 'Review the task' },
      { kind: 'assistant', blocks: [{ type: 'tool_use', id: 'tool-1', input: { path: 'sample.txt' } }] },
      { kind: 'tool_result', toolUseId: 'tool-1' },
      { kind: 'assistant', model: 'hermes-test', blocks: [{ type: 'text', text: 'Verdict: Plan' }] },
    ]);
    expect(matchFinalLine('Verdict: Plan', finalAgentReply(first.entries)?.text).met).toBe(true);
    expect(readHermesUsage(databasePath, rootId)).toEqual({ inputTokens: 24, outputTokens: 6 });
    expect(readHermesToolCounts(databasePath, rootId, 102_000, 103_000)).toMatchObject({
      toolCallCount: 1, toolBreakdown: [{ toolName: 'read_file', callCount: 1 }],
    });
    expect(readHermesToolCounts(databasePath, rootId, 103_000)).toBeNull();

    message(tipId, 'user', 107, 'Review once more');
    expect(finalAgentReply(readHermesTranscript(databasePath, rootId).entries)).toBeNull();
    message(tipId, 'assistant', 108, 'Verdict: Ready for review');
    expect(finalAgentReply(readHermesTranscript(databasePath, rootId).entries)?.text).toBe('Verdict: Ready for review');
  });

  it('pages the rows omitted from the bounded tail and resets cursors after compaction', () => {
    session(rootId);
    message(rootId, 'user', 100, 'First prompt');
    message(rootId, 'assistant', 110, 'First answer');
    message(rootId, 'user', 120, 'Second prompt');
    message(rootId, 'assistant', 130, 'Second answer');
    setParseWindowBytesForTests(15);

    const [notice, latest] = readHermesTranscript(databasePath, rootId).entries;
    expect(latest).toMatchObject({ kind: 'assistant', blocks: [{ text: 'Second answer' }] });
    expect(notice).toMatchObject({ kind: 'system', subtype: 'truncated' });
    if (notice.kind !== 'system') throw new Error('Expected a truncation notice');
    const page = readHermesTranscriptPage(databasePath, rootId, {
      direction: 'before', cursor: notice.earlierHistory?.cursor, maxBytes: 45,
    });
    expect(page).toMatchObject({
      status: 'ok',
      page: { reachedStart: true, reachedEnd: false, entries: [{ kind: 'user' }, { kind: 'assistant' }, { kind: 'user' }] },
    });
    if (page.status !== 'ok') throw new Error('Expected a history page');
    database.prepare("UPDATE sessions SET end_reason = 'compression' WHERE id = ?").run(rootId);
    session(tipId, { parent: rootId });
    message(tipId, 'assistant', 140, 'After compaction');
    expect(readHermesTranscriptPage(databasePath, rootId, {
      direction: 'after', cursor: page.page.endCursor, sourceToken: page.page.sourceToken, maxBytes: 40,
    })).toEqual({ status: 'reset' });
  });

  it('refuses writes and fails closed for an incompatible database', () => {
    expect(withHermesDatabase(databasePath, false, (reader) => {
      reader.exec('DROP TABLE sessions');
      return true;
    })).toBe(false);
    expect(reportStateFailure).toHaveBeenLastCalledWith('hermes', 'agent_state_read', expect.objectContaining({ code: 'SQLITE_READONLY' }));
    expect(database.prepare('SELECT id FROM sessions').all()).toEqual([]);
    database.exec('DROP TABLE messages');
    session(rootId);
    expect(readHermesTranscriptPage(databasePath, rootId, { direction: 'around', maxBytes: 1024 })).toEqual({
      status: 'unavailable', reason: 'read_failed',
    });
    expect(reportStateFailure).toHaveBeenLastCalledWith('hermes', 'agent_state_layout', expect.objectContaining({ code: 'SQLITE_ERROR' }));
    database.exec('ALTER TABLE sessions DROP COLUMN model');
    expect(readHermesUsage(databasePath, rootId)).toBeNull();
    expect(reportStateFailure).toHaveBeenLastCalledWith('hermes', 'agent_state_layout', expect.objectContaining({ code: 'SQLITE_ERROR' }));
    expect(readHermesResumeTarget(databasePath, rootId, directory, 'default')).toBe('unreadable');
    expect(readHermesCompletedTurn(databasePath, rootId, 30_000)).toBe('unreadable');
  });

  it('only reports a missing database when confirming a signed session or its turn', () => {
    const missing = path.join(directory, 'missing.db');
    expect(readHermesTranscript(missing, rootId).entries).toEqual([]);
    expect(readHermesUsage(missing, rootId)).toBeNull();
    expect(readHermesTranscriptPage(missing, rootId, { direction: 'around', maxBytes: 1024 })).toEqual({
      status: 'unavailable', reason: 'file_missing',
    });
    expect(reportStateFailure).not.toHaveBeenCalled();
    expect(readHermesResumeTarget(missing, rootId, directory, 'default')).toBe('unreadable');
    expect(readHermesCompletedTurn(missing, rootId, 30_000)).toBe('unreadable');
    expect(reportStateFailure.mock.calls).toEqual([
      ['hermes', 'agent_state_missing', undefined],
      ['hermes', 'agent_state_missing', undefined],
    ]);
  });

  it('distinguishes a corrupt database from a missing database or a changed layout', () => {
    const corrupt = path.join(directory, 'corrupt.db');
    fs.writeFileSync(corrupt, 'fixture: this is not a SQLite database');
    expect(readHermesResumeTarget(corrupt, rootId, directory, 'default')).toBe('unreadable');
    expect(readHermesCompletedTurn(corrupt, rootId, 30_000)).toBe('unreadable');
    expect(reportStateFailure).toHaveBeenCalledTimes(2);
    expect(reportStateFailure).toHaveBeenLastCalledWith('hermes', 'agent_state_read', expect.objectContaining({ code: 'SQLITE_NOTADB' }));
  });

  it('reads the sticky profile inside an explicit root and respects a pinned profile home', () => {
    fs.writeFileSync(path.join(directory, 'active_profile'), '\ufeffsample\n');
    vi.stubEnv('HERMES_HOME', directory);
    const profileDirectory = path.join(directory, 'profiles', 'sample');
    expect(hermesStateDatabasePath()).toBe(path.join(profileDirectory, 'state.db'));
    vi.stubEnv('HERMES_HOME', profileDirectory);
    expect(hermesStateDatabasePath()).toBe(path.join(profileDirectory, 'state.db'));
    vi.stubEnv('HERMES_HOME', directory);
    fs.writeFileSync(path.join(directory, 'active_profile'), '../unrelated');
    expect(hermesStateDatabasePath()).toBe('');
  });
});
