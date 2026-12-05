/**
 * Unit test for the OpenCode SQLite transcript parser.
 *
 * The SQLite I/O (`parseOpenCodeTranscriptAtPath`) reads rows through
 * better-sqlite3. The row-to-entry mapping is extracted into the pure
 * `mapOpenCodeRows`, which this test exercises directly with the verified
 * `message` / `part` row shapes, so no database is needed. The `tool` part
 * shape is schema-derived (no real tool parts were available locally).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  capOpenCodeRemoteEntries,
  mapOpenCodeRows,
  parseOpenCodeTranscriptAtPath,
  readOpenCodeTailAtPath,
  readOpenCodeTranscriptPage,
  type OpenCodeMessageRow,
  type OpenCodePartRow,
} from '../../src/main/agent/adapters/opencode/transcript-parser';
import { loadBetterSqlite3 } from '../../src/main/agent/adapters/opencode/session-history-parser';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import type { TranscriptEntry } from '../../src/shared/types';

function messageRow(id: string, timeCreated: number, data: object): OpenCodeMessageRow {
  return { id, time_created: timeCreated, data: JSON.stringify(data) };
}
function partRow(messageId: string, data: object): OpenCodePartRow {
  return { message_id: messageId, data: JSON.stringify(data) };
}

describe('mapOpenCodeRows', () => {
  it('maps user text, assistant reasoning/text/tool, and a paired tool_result', () => {
    const messages: OpenCodeMessageRow[] = [
      messageRow('m_user', 1000, { role: 'user' }),
      messageRow('m_asst', 2000, { role: 'assistant', modelID: 'big-pickle' }),
    ];
    const parts: OpenCodePartRow[] = [
      partRow('m_user', { type: 'text', text: 'List the files.' }),
      partRow('m_asst', { type: 'step-start' }),
      partRow('m_asst', { type: 'reasoning', text: 'I should list files.' }),
      partRow('m_asst', { type: 'text', text: 'Here are the files.' }),
      partRow('m_asst', { type: 'tool', callID: 'call_1', tool: 'bash', state: { status: 'completed', input: { command: 'ls' }, output: 'file1.txt' } }),
      partRow('m_asst', { type: 'step-finish' }),
    ];

    const entries = mapOpenCodeRows(messages, parts);
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool_result']);
    expect(entries[0]).toMatchObject({ kind: 'user', uuid: 'm_user', ts: 1000, text: 'List the files.' });
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      model: 'big-pickle',
      blocks: [
        { type: 'thinking', text: 'I should list files.' },
        { type: 'text', text: 'Here are the files.' },
        { type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'ls' } },
      ],
    });
    expect(entries[2]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_1', content: 'file1.txt', isError: false });
  });

  it('flags an error tool part via state.status', () => {
    const entries = mapOpenCodeRows(
      [messageRow('m', 1, { role: 'assistant' })],
      [partRow('m', { type: 'tool', callID: 'c', tool: 'bash', state: { status: 'error', output: 'failed' } })],
    );
    expect(entries.find((entry) => entry.kind === 'tool_result')).toMatchObject({ isError: true, content: 'failed' });
  });

  it('skips messages with no renderable parts', () => {
    const entries = mapOpenCodeRows(
      [messageRow('m', 1, { role: 'assistant' })],
      [partRow('m', { type: 'step-start' }), partRow('m', { type: 'step-finish' })],
    );
    expect(entries).toEqual([]);
  });
});

describe('parseOpenCodeTranscriptAtPath', () => {
  it('returns [] when the database file does not exist', () => {
    expect(parseOpenCodeTranscriptAtPath(path.join(os.tmpdir(), 'no-such-opencode.db'), 'ses_x')).toEqual([]);
  });
});

/**
 * OpenCode 2 (2.2.5) keeps the same database but writes a session's messages to
 * `session_message`, one row per message ordered by `seq`, and leaves V1's
 * `message` / `part` tables as they were. Without this read every V2 transcript
 * came back empty: the Conversation viewer, handoff, and every turn-end
 * automation that reads the agent's last reply.
 */
describe('an OpenCode 2 session in the same database', () => {
  const SESSION = 'ses_v2paged';
  let directory: string;
  let dbPath: string;

  function buildDatabase(turns: number): void {
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    // A migrated database: V1's tables (with a V1 session in them) beside V2's.
    database.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('v1_user', 'ses_v1', 500, 500, JSON.stringify({ role: 'user' }));
    database.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('v1_part', 'v1_user', 'ses_v1', 500, 500, JSON.stringify({ type: 'text', text: 'From OpenCode 1' }));
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
    database.transaction(() => {
      let seq = 1;
      for (const session of [SESSION, 'ses_v2other']) {
        for (let turn = 0; turn < turns; turn += 1) {
          const time = 1_000 + turn * 10;
          const id = (role: string) => `${session}_m${String(turn).padStart(3, '0')}_${role}`;
          insert.run(id('reminder'), session, 'synthetic', seq++, time, time, JSON.stringify({ time: { created: time }, text: '<system-reminder>Plan mode</system-reminder>' }));
          insert.run(id('user'), session, 'user', seq++, time, time, JSON.stringify({ time: { created: time }, text: `Question ${turn}`, files: [] }));
          insert.run(id('assistant'), session, 'assistant', seq++, time + 1, time + 1, JSON.stringify({
            time: { created: time + 1 },
            agent: 'build',
            model: { id: 'stub-model', providerID: 'stub' },
            content: [
              { type: 'text', text: `Answer ${turn}` },
              { type: 'tool', id: `call_${turn}`, name: 'shell', state: { status: 'completed', input: { command: `ls ${turn}` }, content: [{ type: 'text', text: `out ${turn}` }] } },
            ],
          }));
          insert.run(id('idle'), session, 'idle', seq++, time + 2, time + 2, JSON.stringify({ time: { created: time + 2 }, outcome: 'succeeded' }));
        }
      }
    })();
    database.close();
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-v2-page-'));
    dbPath = path.join(directory, 'opencode.db');
  });

  afterEach(() => {
    setParseWindowBytesForTests();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reads the conversation: the user turns, the answers and their tool calls, and skips the rest', () => {
    buildDatabase(2);
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const { entries } = readOpenCodeTailAtPath(dbPath, SESSION);
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool_result', 'user', 'assistant', 'tool_result']);
    const answer = entries[1];
    if (answer.kind !== 'assistant') throw new Error('expected an assistant entry');
    expect(answer.model).toBe('stub-model');
    expect(answer.blocks).toEqual([
      { type: 'text', text: 'Answer 0' },
      { type: 'tool_use', id: 'call_0', name: 'shell', input: { command: 'ls 0' } },
    ]);
    expect(entries[2]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_0', content: 'out 0', isError: false });
    expect(entries.every((entry) => entry.origin?.conversationId === SESSION)).toBe(true);
  });

  it('still reads an OpenCode 1 session from the same database', () => {
    buildDatabase(1);
    const { entries } = readOpenCodeTailAtPath(dbPath, 'ses_v1');
    expect(entries).toMatchObject([{ kind: 'user', text: 'From OpenCode 1' }]);
  });

  it('pages a V2 session: the pages before the tail tile it', () => {
    buildDatabase(30);
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const whole = readOpenCodeTailAtPath(dbPath, SESSION);
    setParseWindowBytesForTests(1500);
    const tail = readOpenCodeTailAtPath(dbPath, SESSION);
    expect(tail.totalPosition).toBe(whole.totalPosition);
    const notice = tail.entries[0];
    if (notice.kind !== 'system' || !notice.earlierHistory) throw new Error('the tail should open with a pageable notice');
    const backward: TranscriptEntry[][] = [];
    let cursor = notice.earlierHistory.cursor;
    for (let guard = 0; guard < 200; guard += 1) {
      const result = readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'before', cursor, maxBytes: 700 });
      if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
      backward.unshift(result.page.entries);
      if (result.page.reachedStart) break;
      cursor = result.page.startCursor;
    }
    expect(backward.flat().concat(tail.entries.slice(1))).toEqual(whole.entries);
  });
});

/**
 * OpenCode 2's migration copies every OpenCode 1 session into `session_message`, and
 * each major then writes only its own table. A session id in both stores reads the
 * store with the newer message, and a tie reads `message`.
 */
describe('a session stored in both message and session_message', () => {
  const SESSION = 'ses_mixed';
  let directory: string;
  let dbPath: string;

  function buildMixedDatabase(v1Time: number, v2Time: number): void {
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('v1_user', SESSION, v1Time, v1Time, JSON.stringify({ role: 'user' }));
    database.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run('v1_part', 'v1_user', SESSION, v1Time, v1Time, JSON.stringify({ type: 'text', text: 'Asked on OpenCode 1' }));
    database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('v2_user', SESSION, 'user', 1, v2Time, v2Time, JSON.stringify({ time: { created: v2Time }, text: 'Asked on OpenCode 2', files: [] }));
    database.close();
  }

  function tailTexts(): string[] {
    return readOpenCodeTailAtPath(dbPath, SESSION).entries.map((entry) => (entry.kind === 'user' ? entry.text : entry.kind));
  }

  function pageTexts(): string[] {
    const result = readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'around', position: 0, maxBytes: 100_000 });
    if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
    return result.page.entries.map((entry) => (entry.kind === 'user' ? entry.text : entry.kind));
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-mixed-'));
    dbPath = path.join(directory, 'opencode.db');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reads session_message when its newest message is later (a session continued on OpenCode 2)', () => {
    buildMixedDatabase(100, 200);
    expect(tailTexts()).toEqual(['Asked on OpenCode 2']);
    expect(pageTexts()).toEqual(['Asked on OpenCode 2']);
  });

  it('reads message when its newest message is later (a session continued on OpenCode 1)', () => {
    buildMixedDatabase(300, 200);
    expect(tailTexts()).toEqual(['Asked on OpenCode 1']);
    expect(pageTexts()).toEqual(['Asked on OpenCode 1']);
  });

  it('reads message on a tie (a migrated session no one continued)', () => {
    buildMixedDatabase(200, 200);
    expect(tailTexts()).toEqual(['Asked on OpenCode 1']);
    expect(pageTexts()).toEqual(['Asked on OpenCode 1']);
  });
});

describe('paging an OpenCode 2 session forward and by position', () => {
  const SESSION = 'ses_v2forward';
  let directory: string;
  let dbPath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-v2-forward-'));
    dbPath = path.join(directory, 'opencode.db');
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
    const insert = database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
    database.transaction(() => {
      for (let turn = 0; turn < 30; turn += 1) {
        const time = 1_000 + turn * 10;
        const suffix = String(turn).padStart(3, '0');
        insert.run(`m${suffix}_user`, SESSION, 'user', turn * 2 + 1, time, time, JSON.stringify({ time: { created: time }, text: `Question ${turn}`, files: [] }));
        insert.run(`m${suffix}_assistant`, SESSION, 'assistant', turn * 2 + 2, time + 1, time + 1, JSON.stringify({
          time: { created: time + 1 }, model: { id: 'stub-model' }, content: [{ type: 'text', text: `Answer ${turn}` }],
        }));
      }
    })();
    database.close();
  });

  afterEach(() => {
    setParseWindowBytesForTests();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function okPage(result: ReturnType<typeof readOpenCodeTranscriptPage>) {
    if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
    return result.page;
  }

  it('tiles the session with after pages from the first cursor and reports reachedEnd on the last', () => {
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const whole = readOpenCodeTailAtPath(dbPath, SESSION);
    expect(whole.entries).toHaveLength(60);

    let page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'around', position: 0, maxBytes: 400 }));
    expect(page.reachedStart).toBe(true);
    expect(page.reachedEnd).toBe(false);
    const collected = [...page.entries];
    let pages = 1;
    for (let guard = 0; guard < 200 && !page.reachedEnd; guard += 1) {
      page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'after', cursor: page.endCursor, maxBytes: 400 }));
      collected.push(...page.entries);
      pages += 1;
    }
    expect(pages).toBeGreaterThan(2);
    expect(page.reachedEnd).toBe(true);
    expect(page.endCursor).toBe('o:end');
    expect(page.endPosition).toBe(whole.totalPosition);
    expect(collected).toEqual(whole.entries);
  });

  it('reads around a position in the middle with neither end reached', () => {
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const whole = readOpenCodeTailAtPath(dbPath, SESSION);
    const middle = Math.floor(whole.totalPosition / 2);
    const page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'around', position: middle, maxBytes: 400 }));
    expect(page.startPosition).toBeLessThanOrEqual(middle);
    expect(page.endPosition).toBeGreaterThan(middle);
    expect(page.reachedStart).toBe(false);
    expect(page.reachedEnd).toBe(false);
    expect(page.entries.length).toBeGreaterThan(0);
  });

  it('answers reset for a cursor whose seq no longer matches its message, before or after', () => {
    // m005_user is at seq 11; a cursor naming another seq names no message.
    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'after', cursor: 'o:999:m005_user', maxBytes: 400 })).toEqual({ status: 'reset' });
    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'before', cursor: 'o:999:m005_user', maxBytes: 400 })).toEqual({ status: 'reset' });
    const accepted = readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'after', cursor: 'o:11:m005_user', maxBytes: 400 });
    expect(accepted.status).toBe('ok');
  });
});

describe('a failed store probe', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-probe-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('answers read_failed, not not_found, when session_message errors with something other than a missing table', () => {
    const dbPath = path.join(directory, 'opencode.db');
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    // A view with no time_created column: MAX(time_created) fails with "no such column", not "no such table".
    database.exec('CREATE VIEW session_message AS SELECT 1 AS id');
    database.close();
    expect(readOpenCodeTranscriptPage(dbPath, 'ses_any', { direction: 'around', position: 0, maxBytes: 700 }))
      .toEqual({ status: 'unavailable', reason: 'read_failed' });
  });

  it('answers not_found when the session_message table is simply absent', () => {
    const dbPath = path.join(directory, 'opencode.db');
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.close();
    expect(readOpenCodeTranscriptPage(dbPath, 'ses_any', { direction: 'around', position: 0, maxBytes: 700 }))
      .toEqual({ status: 'unavailable', reason: 'not_found' });
  });
});

describe('the tail and history pages of a session', () => {
  const SESSION = 'ses_paged';
  let directory: string;
  let dbPath: string;

  /** A session of `turns` user and assistant messages, plus another session's rows that must never show. */
  function buildDatabase(turns: number): void {
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    database.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
    const insertMessage = database.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    const insertPart = database.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)');
    // One transaction: ~540 autocommitted inserts each sync the disk, which took
    // 1.3 s here and passed the 5 s test timeout on a loaded CI runner.
    database.transaction(() => {
      for (const session of [SESSION, 'ses_other']) {
        for (let turn = 0; turn < turns; turn += 1) {
          const time = 1_000 + turn * 10;
          const user = `${session}_m${String(turn).padStart(3, '0')}_user`;
          const assistant = `${session}_m${String(turn).padStart(3, '0')}_assistant`;
          insertMessage.run(user, session, time, time, JSON.stringify({ role: 'user' }));
          insertPart.run(`${user}_p0`, user, session, time, time, JSON.stringify({ type: 'text', text: `Question ${turn} ${'é'.repeat(turn % 7)}` }));
          insertMessage.run(assistant, session, time + 1, time + 1, JSON.stringify({ role: 'assistant', modelID: 'big-pickle' }));
          insertPart.run(`${assistant}_p0`, assistant, session, time + 1, time + 1, JSON.stringify({ type: 'step-start' }));
          insertPart.run(`${assistant}_p1`, assistant, session, time + 2, time + 2, JSON.stringify({ type: 'text', text: `Answer ${turn}` }));
          insertPart.run(`${assistant}_p2`, assistant, session, time + 3, time + 3, JSON.stringify({
            type: 'tool', callID: `call_${turn}`, tool: 'bash', state: { status: 'completed', input: { command: `ls ${turn}` }, output: `out ${turn}` },
          }));
        }
      }
    })();
    database.close();
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-page-'));
    dbPath = path.join(directory, 'opencode.db');
  });

  afterEach(() => {
    setParseWindowBytesForTests();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function okPage(result: ReturnType<typeof readOpenCodeTranscriptPage>) {
    if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
    return result.page;
  }

  it('reads a bounded tail behind a pageable notice, and the pages before it tile the session both ways', () => {
    buildDatabase(30);
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const whole = readOpenCodeTailAtPath(dbPath, SESSION);
    expect(whole.entries.every((entry) => entry.origin?.conversationId === SESSION)).toBe(true);
    expect(whole.entries.some((entry) => entry.uuid.startsWith('ses_other'))).toBe(false);

    setParseWindowBytesForTests(1500);
    const tail = readOpenCodeTailAtPath(dbPath, SESSION);
    expect(tail.totalPosition).toBe(whole.totalPosition);
    const notice = tail.entries[0];
    if (notice.kind !== 'system' || !notice.earlierHistory) throw new Error('the tail should open with a pageable notice');
    expect(notice.earlierHistory.conversationId).toBe(SESSION);
    expect(tail.entries[1].origin?.position).toBe(notice.earlierHistory.position);

    const backward: Array<ReturnType<typeof okPage>> = [];
    let cursor = notice.earlierHistory.cursor;
    let expectedEnd = notice.earlierHistory.position;
    for (let guard = 0; guard < 200; guard += 1) {
      const page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'before', cursor, maxBytes: 700 }));
      expect(page.endPosition).toBe(expectedEnd);
      backward.unshift(page);
      if (page.reachedStart) break;
      expect(page.startPosition).toBeLessThan(page.endPosition);
      expectedEnd = page.startPosition;
      cursor = page.startCursor;
    }
    expect(backward.flatMap((page) => page.entries).concat(tail.entries.slice(1))).toEqual(whole.entries);

    const forward: Array<ReturnType<typeof okPage>> = [];
    cursor = backward[0].startCursor;
    for (let guard = 0; guard < 200; guard += 1) {
      const page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, {
        direction: 'after', cursor, maxBytes: 700, untilPosition: notice.earlierHistory.position,
      }));
      forward.push(page);
      if (page.reachedEnd) break;
      cursor = page.endCursor;
    }
    expect(forward.flatMap((page) => page.entries).concat(tail.entries.slice(1))).toEqual(whole.entries);
  });

  it('reads around a position, and answers reset for a cursor the session no longer has', () => {
    buildDatabase(30);
    setParseWindowBytesForTests(64 * 1024 * 1024);
    const whole = readOpenCodeTailAtPath(dbPath, SESSION);
    const middle = Math.floor(whole.totalPosition / 2);
    const around = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'around', position: middle, maxBytes: 700 }));
    expect(around.startPosition).toBeLessThanOrEqual(middle);
    expect(around.endPosition).toBeGreaterThan(middle);
    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { direction: 'before', cursor: 'o:1:gone', maxBytes: 700 })).toEqual({ status: 'reset' });
  });

  it('answers reset for a source token that names another session start, and accepts the token a page carries', () => {
    buildDatabase(30);
    const request = { direction: 'around' as const, position: 100, maxBytes: 700 };
    const page = okPage(readOpenCodeTranscriptPage(dbPath, SESSION, request));
    expect(page.sourceToken).toBe(`opencode:${SESSION}_m000_user`);

    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { ...request, sourceToken: page.sourceToken }).status).toBe('ok');
    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { ...request, sourceToken: 'opencode:other' })).toEqual({ status: 'reset' });
  });

  it.each(['before', 'after'] as const)('answers reset, not a failed read, for a %s cursor with a malformed escape', (direction) => {
    buildDatabase(30);
    // `decodeURIComponent` throws a URIError on this; it used to surface as file_missing.
    expect(readOpenCodeTranscriptPage(dbPath, SESSION, { direction, cursor: 'o:1:%E0%A4%A', maxBytes: 700 })).toEqual({ status: 'reset' });
  });

  it('answers file_missing for a database that is not there and read_failed for a file that is not a database', () => {
    const request = { direction: 'around' as const, position: 0, maxBytes: 700 };
    expect(readOpenCodeTranscriptPage(path.join(directory, 'no-such-opencode.db'), SESSION, request))
      .toEqual({ status: 'unavailable', reason: 'file_missing' });

    // Over a kilobyte of text no SQLite header would start with.
    const notDatabase = path.join(directory, 'not-a-database.db');
    fs.writeFileSync(notDatabase, 'this file is plain text, not a database\n'.repeat(100));
    expect(fs.statSync(notDatabase).size).toBeGreaterThan(1024);
    expect(readOpenCodeTranscriptPage(notDatabase, SESSION, request)).toEqual({ status: 'unavailable', reason: 'read_failed' });
  });

  it('bounds a remote session to the newest entries behind a notice with no cursor', () => {
    setParseWindowBytesForTests(400);
    const entries = Array.from({ length: 20 }, (_, index) => ({ kind: 'user' as const, uuid: `m${index}`, ts: index, text: `turn ${index}` }));
    const capped = capOpenCodeRemoteEntries(entries);
    expect(capped[0]).toMatchObject({ kind: 'system', subtype: 'truncated' });
    expect(capped[0].kind === 'system' && capped[0].earlierHistory).toBeFalsy();
    expect(capped[capped.length - 1].uuid).toBe('m19');
    expect(capped.length).toBeLessThan(entries.length);
  });
});

/**
 * From 2.4.0 OpenCode writes an answer's blocks to `session_part` and leaves the
 * message row's `content` as `[]` (#1120). These read a database built from rows
 * captured on 2.4.5, and hand-built rows for the mixes a session migrated across
 * 2.4 holds.
 */
describe('an OpenCode 2.4 session whose answers are in session_part', () => {
  interface FixtureMessage { id: string; session_id: string; type: string; seq: number; time_created: number; time_updated: number; data: string }
  interface FixturePart { message_id: string; session_id: string; ordinal: number; type: string; call_id: string | null; time_created: number; time_updated: number; data: string }
  const captured = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'opencode-2.4.5-session-rows.json'), 'utf-8'),
  ) as { sessions: Record<string, string>; session_message: FixtureMessage[]; session_part: FixturePart[] };

  let directory: string;
  let dbPath: string;

  function buildDatabase(messages: FixtureMessage[], parts: FixturePart[]): void {
    const DatabaseConstructor = loadBetterSqlite3();
    if (!DatabaseConstructor) throw new Error('better-sqlite3 should load in the unit tier');
    const database = new DatabaseConstructor(dbPath);
    database.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)');
    // The 2.4.5 table: keyed by (message_id, ordinal), with the block's type and a tool's id as columns.
    database.exec(`CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
      call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))`);
    const insertMessage = database.prepare('INSERT INTO session_message VALUES (@id, @session_id, @type, @seq, @time_created, @time_updated, @data)');
    const insertPart = database.prepare('INSERT INTO session_part VALUES (@message_id, @session_id, @ordinal, @type, @call_id, @time_created, @time_updated, @data)');
    database.transaction(() => {
      for (const message of messages) insertMessage.run(message);
      for (const part of parts) insertPart.run(part);
    })();
    database.close();
  }

  function message(id: string, seq: number, type: string, data: object): FixtureMessage {
    return { id, session_id: 'ses_mixed24', type, seq, time_created: 1000 + seq, time_updated: 1000 + seq, data: JSON.stringify(data) };
  }
  function part(messageId: string, ordinal: number, data: { type: string } & Record<string, unknown>): FixturePart {
    const { type, ...rest } = data;
    return {
      message_id: messageId, session_id: 'ses_mixed24', ordinal, type, call_id: typeof rest.id === 'string' ? rest.id : null,
      time_created: 5000 + ordinal, time_updated: 5000 + ordinal, data: JSON.stringify(rest),
    };
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-parts-'));
    dbPath = path.join(directory, 'opencode.db');
    setParseWindowBytesForTests(64 * 1024 * 1024);
  });

  afterEach(() => {
    setParseWindowBytesForTests();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('reads a captured 2.4.5 turn: the shell call, its result and the closing answer', () => {
    buildDatabase(captured.session_message, captured.session_part);
    const { entries, totalPosition } = readOpenCodeTailAtPath(dbPath, captured.sessions.shell);
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool_result', 'assistant']);
    expect(entries[1]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 'call_probe_1', name: 'shell' }] });
    expect(entries[2]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_probe_1', isError: false });
    expect(entries[3]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'text', text: 'Stub reply from the probe model.' }] });

    // A session's size is its message rows and its part rows, as V1 counts `message` and `part`.
    const sessionId = captured.sessions.shell;
    const size = [...captured.session_message, ...captured.session_part]
      .filter((row) => row.session_id === sessionId)
      .reduce((sum, row) => sum + row.data.length, 0);
    expect(totalPosition).toBe(size);
  });

  it('reads a session migrated across 2.4: inline content, part rows, and one message with both', () => {
    buildDatabase(
      [
        message('m1', 1, 'user', { text: 'Before 2.4' }),
        message('m2', 2, 'assistant', { content: [{ type: 'text', text: 'Inline answer' }] }),
        message('m3', 3, 'user', { text: 'After 2.4' }),
        message('m4', 4, 'assistant', { content: [] }),
        message('m5', 5, 'assistant', { content: [{ type: 'text', text: 'Inline tail' }] }),
      ],
      [
        part('m4', 1, { type: 'text', text: 'Part answer' }),
        part('m4', 0, { type: 'reasoning', text: 'Part thinking' }),
        part('m5', 0, { type: 'tool', id: 'call_both', name: 'shell', state: { status: 'completed', input: {}, content: [{ type: 'text', text: 'ok' }] } }),
      ],
    );
    const { entries } = readOpenCodeTailAtPath(dbPath, 'ses_mixed24');
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'user', 'assistant', 'assistant', 'tool_result']);
    expect(entries[1]).toMatchObject({ blocks: [{ type: 'text', text: 'Inline answer' }] });
    expect(entries[3]).toMatchObject({ blocks: [{ type: 'thinking', text: 'Part thinking' }, { type: 'text', text: 'Part answer' }] });
    // The parts come first and the content still inline after them, as upstream folds them.
    expect(entries[4]).toMatchObject({ blocks: [{ type: 'tool_use', id: 'call_both' }, { type: 'text', text: 'Inline tail' }] });
    expect(entries[5]).toMatchObject({ toolUseId: 'call_both', content: 'ok' });
  });

  it('pages a session whose answers are in parts: the pages before the tail tile it', () => {
    const messages: FixtureMessage[] = [];
    const parts: FixturePart[] = [];
    for (let turn = 0; turn < 30; turn += 1) {
      messages.push(message(`u${String(turn).padStart(3, '0')}`, turn * 2, 'user', { text: `Question ${turn}` }));
      const answerId = `a${String(turn).padStart(3, '0')}`;
      messages.push(message(answerId, turn * 2 + 1, 'assistant', { content: [] }));
      parts.push(part(answerId, 0, { type: 'text', text: `Answer ${turn}` }));
      parts.push(part(answerId, 1, { type: 'tool', id: `call_${turn}`, name: 'shell', state: { status: 'completed', input: {}, content: [{ type: 'text', text: `out ${turn}` }] } }));
    }
    buildDatabase(messages, parts);
    const whole = readOpenCodeTailAtPath(dbPath, 'ses_mixed24');
    expect(whole.entries).toHaveLength(90);
    setParseWindowBytesForTests(1500);
    const tail = readOpenCodeTailAtPath(dbPath, 'ses_mixed24');
    const notice = tail.entries[0];
    if (notice.kind !== 'system' || !notice.earlierHistory) throw new Error('the tail should open with a pageable notice');
    const backward: TranscriptEntry[][] = [];
    let cursor = notice.earlierHistory.cursor;
    for (let guard = 0; guard < 200; guard += 1) {
      const result = readOpenCodeTranscriptPage(dbPath, 'ses_mixed24', { direction: 'before', cursor, maxBytes: 700 });
      if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
      backward.unshift(result.page.entries);
      if (result.page.reachedStart) break;
      cursor = result.page.startCursor;
    }
    expect(backward.flat().concat(tail.entries.slice(1))).toEqual(whole.entries);
  });
});
