import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseDroidTranscript,
  droidTranscriptFilePath,
  readDroidTranscriptPage,
} from '../../src/main/agent/adapters/droid/transcript-parser';
import { transcriptToMarkdown } from '../../src/shared/conversation/transcript-format';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import { expectPagesTile } from './helpers/history-page-tiling';

describe('droidTranscriptFilePath', () => {
  it('builds the expected path on Windows-style cwds', () => {
    const filePath = droidTranscriptFilePath('aaaa-bbbb', 'C:\\Users\\dev\\project');
    expect(filePath).toBe(
      path.join(os.homedir(), '.factory', 'sessions', '-C-Users-dev-project', 'aaaa-bbbb.jsonl'),
    );
  });

  it('builds the expected path on POSIX-style cwds', () => {
    const filePath = droidTranscriptFilePath('aaaa-bbbb', '/home/dev/project');
    expect(filePath).toBe(
      path.join(os.homedir(), '.factory', 'sessions', '-home-dev-project', 'aaaa-bbbb.jsonl'),
    );
  });
});

const SESSION_ID = 'aaaa-bbbb-cccc-dddd';

function writeFixture(lines: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'droid-transcript-test-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
  return file;
}

describe('parseDroidTranscript', () => {
  let tmpFile: string | null = null;

  afterEach(() => {
    if (tmpFile) {
      try { fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true }); } catch { /* ignore */ }
      tmpFile = null;
    }
  });

  it('returns [] for missing files', async () => {
    const entries = await parseDroidTranscript(SESSION_ID, path.join(os.tmpdir(), 'does-not-exist.jsonl'));
    expect(entries).toEqual([]);
  });

  it('gives id-less records distinct session-scoped uuids rather than a shared empty one', async () => {
    // `''` is not an absent uuid but a SHARED one, and `resolveTaskTranscript`
    // dedups by uuid keeping the first - so every id-less entry after the
    // first used to vanish from the stitched Conversation tab.
    tmpFile = writeFixture([
      { type: 'message', timestamp: '2026-06-12T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
      { type: 'message', timestamp: '2026-06-12T10:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
    ]);
    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);

    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.uuid)).toEqual([`${SESSION_ID}:0`, `${SESSION_ID}:1`]);
    expect(entries.every((entry) => entry.uuid.length > 0)).toBe(true);
  });

  it('treats an explicit empty-string id the same as a missing one', async () => {
    // `raw.id` present but `''` is a distinct on-disk shape from the field
    // being absent, and the guard is `typeof raw.id === 'string' && raw.id.length > 0`
    // - dropping the length check would let `''` through as a "real" id,
    // recreating the exact shared-uuid collision this parser exists to fix.
    tmpFile = writeFixture([
      { type: 'message', id: '', timestamp: '2026-06-12T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
      { type: 'message', id: '', timestamp: '2026-06-12T10:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'second' }] } },
    ]);
    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);

    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.uuid)).toEqual([`${SESSION_ID}:0`, `${SESSION_ID}:1`]);
    expect(entries.every((entry) => entry.uuid.length > 0)).toBe(true);
  });

  it('parses user, assistant, and tool_result entries from the message envelope', async () => {
    tmpFile = writeFixture([
      { type: 'session_start', id: 's1', title: 't', owner: 'dev', version: 2, cwd: 'C:\\Users\\dev\\project' },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-04-09T00:00:00Z',
        message: { role: 'user', content: [{ type: 'text', text: 'list files' }] },
      },
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-04-09T00:00:01Z',
        parentId: 'u1',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me check.' },
            { type: 'tool_use', id: 'toolu_123', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
      {
        type: 'message',
        id: 'r1',
        timestamp: '2026-04-09T00:00:02Z',
        parentId: 'a1',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_123', content: 'file1.txt\nfile2.txt' }],
        },
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-04-09T00:00:03Z',
        parentId: 'r1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Two files found.' }] },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ kind: 'user', uuid: 'u1', text: 'list files' });
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      uuid: 'a1',
      blocks: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'toolu_123', name: 'Bash', input: { command: 'ls' } },
      ],
    });
    expect(entries[2]).toMatchObject({
      kind: 'tool_result',
      uuid: 'r1',
      toolUseId: 'toolu_123',
      content: 'file1.txt\nfile2.txt',
      isError: false,
    });
    expect(entries[3]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'text', text: 'Two files found.' }] });
  });

  it('joins multi-text user content blocks with newlines (system-reminders + prompt)', async () => {
    // Real Droid sessions prepend two `<system-reminder>` text blocks to
    // every user prompt (env info + TodoWrite hint). The parser keeps them
    // verbatim and joins with \n, matching Claude's behavior.
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>env info</system-reminder>' },
            { type: 'text', text: '<system-reminder>todo hint</system-reminder>' },
            { type: 'text', text: 'do the thing' },
          ],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'user',
      text: '<system-reminder>env info</system-reminder>\n<system-reminder>todo hint</system-reminder>\ndo the thing',
    });
  });

  it('flattens tool_result content arrays (text + image blocks)', async () => {
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'r1',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'x',
              is_error: true,
              content: [
                { type: 'text', text: 'boom' },
                { type: 'image' },
              ],
            },
          ],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'tool_result',
      isError: true,
      content: 'boom\n[image]',
    });
  });

  it('preserves non-empty thinking blocks and drops empty signature-only ones', async () => {
    // Forward-compat: Droid 0.109 has not been observed emitting thinking
    // blocks, but reasoning models (Sonnet, Opus, GPT-5) could surface
    // them in a future Droid version. Lock the same filter Claude uses.
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '', signature: 'sig...' }],
        },
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'reasoning...' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'assistant',
      uuid: 'a2',
      blocks: [
        { type: 'thinking', text: 'reasoning...' },
        { type: 'text', text: 'done' },
      ],
    });
  });

  it('skips bookkeeping top-level types and unknown types', async () => {
    // Spec mentioned `session_start`, `system`, `completion`, `todo_state`,
    // `compaction_state` as types the parser should ignore. Only
    // `session_start` has been observed empirically; the others are listed
    // in the task brief and may appear in longer or future Droid sessions.
    // The parser ignores any non-`message` top-level type for forward-compat.
    tmpFile = writeFixture([
      { type: 'session_start', id: 's1', cwd: 'C:\\Users\\dev\\project' },
      { type: 'system', subtype: 'notice' },
      { type: 'completion', sessionId: 's1' },
      { type: 'todo_state', todos: [] },
      { type: 'compaction_state', tokensSaved: 100 },
      { type: 'unknown_future_type', foo: 'bar' },
      {
        type: 'message',
        id: 'u1',
        timestamp: '2026-04-09T00:00:00Z',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'hello' });
  });

  it('skips messages whose content is missing or non-array', async () => {
    tmpFile = writeFixture([
      { type: 'message', id: 'a', timestamp: '2026-04-09T00:00:00Z', message: { role: 'user', content: 'string-shorthand-not-emitted-by-droid' } },
      { type: 'message', id: 'b', timestamp: '2026-04-09T00:00:01Z', message: { role: 'user' } },
      { type: 'message', id: 'c', timestamp: '2026-04-09T00:00:02Z' },
      { type: 'message', id: 'd', timestamp: '2026-04-09T00:00:03Z', message: { role: 'user', content: [{ type: 'text', text: 'real' }] } },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'real' });
  });

  it('skips assistant messages with no renderable blocks', async () => {
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'a1',
        timestamp: '2026-04-09T00:00:00Z',
        message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] },
      },
      {
        type: 'message',
        id: 'a2',
        timestamp: '2026-04-09T00:00:01Z',
        message: { role: 'assistant', content: [] },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toEqual([]);
  });

  it('tolerates malformed JSON lines without throwing', async () => {
    tmpFile = writeFixture([
      { type: 'message', id: 'u1', timestamp: '2026-04-09T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'one' }] } },
    ]);
    fs.appendFileSync(tmpFile, '\n{not valid json\n');
    fs.appendFileSync(tmpFile, JSON.stringify({ type: 'message', id: 'u2', timestamp: '2026-04-09T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'two' }] } }) + '\n');

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ text: 'one' });
    expect(entries[1]).toMatchObject({ text: 'two' });
  });

  it('processes tool_result before user text when both appear in the same content array', async () => {
    // The parser iterates the content array in order. For a user-role message
    // that mixes a tool_result block (e.g. from a prior tool call) and a new
    // text prompt in the same envelope, the tool_result entry is pushed to
    // `entries` first; the text block is accumulated into `textParts` and
    // pushed after the loop. This ordering is intentional: Droid's schema
    // allows mixed content in a single user message when a tool result is
    // immediately followed by a follow-up user instruction.
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'mixed-1',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_abc', content: 'result text' },
            { type: 'text', text: 'now do this' },
          ],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    // tool_result is emitted first, then the user text entry follows.
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: 'tool_result',
      uuid: 'mixed-1',
      toolUseId: 'toolu_abc',
      content: 'result text',
      isError: false,
    });
    expect(entries[1]).toMatchObject({
      kind: 'user',
      uuid: 'mixed-1',
      text: 'now do this',
    });
  });

  it('stringifyToolResultContent: returns empty string for null content', async () => {
    // Defensive branch: `null` is neither a string nor an array, so
    // stringifyToolResultContent() returns ''. This guards against schema
    // drift where a future Droid version emits `content: null` for an
    // empty tool result (e.g. a write-only tool that returned nothing).
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'r-null',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_null', content: null }],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'tool_result',
      toolUseId: 'toolu_null',
      content: '',
      isError: false,
    });
  });

  it('stringifyToolResultContent: returns empty string for numeric content', async () => {
    // Defensive branch: a number (e.g. 42) is neither a string nor an
    // array, so the else-branch returns ''. Tests the typeof guard that
    // sits before the Array.isArray check in stringifyToolResultContent.
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'r-num',
        timestamp: '2026-04-09T00:00:00Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_num', content: 42 }],
        },
      },
    ]);

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'tool_result',
      toolUseId: 'toolu_num',
      content: '',
    });
  });

  it('parseTimestamp: falls back to Date.now() when timestamp is a number instead of a string', async () => {
    // The typeof guard in parseTimestamp returns Date.now() for non-string
    // values. This exercises the numeric case (e.g. Unix epoch ms) that
    // Droid might emit in a future schema revision.
    const beforeMs = Date.now();
    tmpFile = writeFixture([
      {
        type: 'message',
        id: 'u-numts',
        timestamp: 1712620800000, // a number, not a string
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'numeric timestamp' }],
        },
      },
    ]);
    const afterMs = Date.now();

    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'numeric timestamp' });
    // `ts` should be a Date.now() fallback within the test window.
    const entryTs = (entries[0] as { kind: 'user'; uuid: string; ts: number; text: string }).ts;
    expect(entryTs).toBeGreaterThanOrEqual(beforeMs);
    expect(entryTs).toBeLessThanOrEqual(afterMs + 50); // 50ms tolerance
  });

  it('parses only the tail of a transcript larger than the parse cap, marking the omission', async () => {
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    try {
      const lines: object[] = [];
      let written = 0;
      let lineIndex = 0;
      while (written <= cap * 3) {
        const fixtureLine = {
          type: 'message',
          id: `u${lineIndex}`,
          timestamp: '2026-04-09T00:00:00Z',
          message: { role: 'user', content: [{ type: 'text', text: `turn ${lineIndex} ${'q'.repeat(200)}` }] },
        };
        lines.push(fixtureLine);
        written += Buffer.byteLength(JSON.stringify(fixtureLine), 'utf-8') + 1;
        lineIndex += 1;
      }
      const lastLineIndex = lineIndex - 1;
      tmpFile = writeFixture(lines);
      expect(fs.statSync(tmpFile).size).toBeGreaterThan(cap);

      const entries = await parseDroidTranscript(SESSION_ID, tmpFile);

      // The oldest turn is gone, the newest is present: a TAIL window.
      expect(entries.length).toBeLessThan(lines.length);
      expect(entries.some((entry) => entry.kind === 'user' && entry.text.startsWith('turn 0 '))).toBe(false);
      expect(entries.some((entry) => entry.kind === 'user' && entry.text.startsWith(`turn ${lastLineIndex} `))).toBe(true);

      // The omission is reported in-band as the first entry.
      expect(entries[0]).toMatchObject({ kind: 'system', subtype: 'truncated' });
    } finally {
      setParseWindowBytesForTests();
    }
  });

  it('keeps a fallback uuid stable when id-less records grow past the cap and the window slides', async () => {
    // `countOmittedLines: true` is functionally dead unless a test combines
    // BOTH an id-less record (the only path that reads `lineIndexBase`) and a
    // transcript that outgrows the parse cap. The over-cap test above gives
    // every record a real `id` (`u${lineIndex}`) and so never exercises this
    // path at all - deleting `countOmittedLines: true` from the parser makes
    // zero tests in this file fail.
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    try {
      const lines: object[] = [];
      let written = 0;
      let lineIndex = 0;
      while (written <= cap * 3) {
        const fixtureLine = {
          type: 'message',
          timestamp: '2026-04-09T00:00:00Z',
          message: { role: 'user', content: [{ type: 'text', text: `turn ${lineIndex} ${'q'.repeat(200)}` }] },
        };
        lines.push(fixtureLine);
        written += Buffer.byteLength(JSON.stringify(fixtureLine), 'utf-8') + 1;
        lineIndex += 1;
      }
      tmpFile = writeFixture(lines);
      const before = await parseDroidTranscript(SESSION_ID, tmpFile);

      // Append only a couple of turns, so the window slides far enough to
      // drop the oldest but still overlaps the previous one.
      const appended = [0, 1].map((offset) => ({
        type: 'message',
        timestamp: '2026-04-09T00:00:00Z',
        message: { role: 'user', content: [{ type: 'text', text: `turn ${lines.length + offset} ${'q'.repeat(200)}` }] },
      }));
      fs.writeFileSync(tmpFile, [...lines, ...appended].map((line) => JSON.stringify(line)).join('\n'));
      const after = await parseDroidTranscript(SESSION_ID, tmpFile);

      // The window slid: the oldest turn of the first parse is gone from the
      // second, which is what makes this a real test of the sliding case.
      const firstTurn = before.find((entry) => entry.kind === 'user');
      const lastTurnBefore = before[before.length - 1];
      expect(after.some((entry) => entry.uuid === firstTurn!.uuid)).toBe(false);

      // ...but a turn present in BOTH windows keeps the SAME uuid.
      const sameTurnAfter = after.find(
        (entry) => entry.kind === 'user' && lastTurnBefore.kind === 'user' && entry.text === lastTurnBefore.text,
      );
      expect(sameTurnAfter).toBeDefined();
      expect(sameTurnAfter!.uuid).toBe(lastTurnBefore.uuid);
    } finally {
      setParseWindowBytesForTests();
    }
  });

  it('parses the real-shape fixture end-to-end', async () => {
    // Sanitized capture from a real Droid 0.109.1 session (read tool over
    // a sample.txt). Locks the parser against the actual on-disk schema:
    // any field-name drift in a future Droid version will fail this test.
    const fixturePath = path.join(__dirname, '..', 'fixtures', 'droid-real-session.jsonl');
    const entries = await parseDroidTranscript(SESSION_ID, fixturePath);

    // Expected: user prompt -> assistant tool_use -> tool_result -> assistant final text
    // The session_start line is not surfaced as a transcript entry.
    expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool_result', 'assistant']);

    expect(entries[0]).toMatchObject({ kind: 'user' });
    expect((entries[0] as { kind: 'user'; text: string }).text).toContain('Read sample.txt');

    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'tool_use', name: 'Read' }],
    });

    expect(entries[2]).toMatchObject({
      kind: 'tool_result',
      isError: false,
      content: 'hello world from fixture probe\n',
    });

    expect(entries[3]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'hello world from fixture probe' }],
    });

    // The shared markdown formatter should pair the tool_result back under
    // its owning tool_use by id, even though they're separate entries.
    const md = transcriptToMarkdown(entries);
    expect(md).toContain('## User');
    expect(md).toContain('## Assistant');
    expect(md).toContain('**Tool:** `Read`');
    expect(md).toContain('"file_path"');
    expect(md).toContain('**Result:**');
    expect(md).toContain('hello world from fixture probe');
  });

  it('stamps each entry with the conversation and the byte its line starts at', async () => {
    tmpFile = writeFixture([
      { type: 'session_start', id: 's1', cwd: 'C:\\Users\\dev\\project' },
      { type: 'message', id: 'u1', timestamp: '2026-04-09T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    ]);
    const entries = await parseDroidTranscript(SESSION_ID, tmpFile);
    const firstLineBytes = Buffer.byteLength(fs.readFileSync(tmpFile, 'utf-8').split('\n')[0], 'utf-8') + 1;
    expect(entries).toEqual([{
      kind: 'user', uuid: 'u1', ts: Date.parse('2026-04-09T00:00:00Z'), text: 'hi',
      origin: { conversationId: SESSION_ID, position: firstLineBytes },
    }]);
  });

  it('pages its history in tiles that add up to the whole file, line-numbered uuids included', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'droid-transcript-test-'));
    tmpFile = path.join(dir, `${SESSION_ID}.jsonl`);
    const filePath = tmpFile;
    let text = `${JSON.stringify({ type: 'session_start', id: 's1', title: 't', owner: 'dev', version: 2, cwd: '/home/dev/project' })}\n`;
    for (let turn = 0; turn < 20; turn += 1) {
      const timestamp = new Date(Date.UTC(2026, 3, 9, 9, turn)).toISOString();
      // Every third prompt has no id of its own, so it is named by its line.
      const id = turn % 3 === 0 ? {} : { id: `user-${turn}` };
      text += `${JSON.stringify({ type: 'message', ...id, timestamp, message: { role: 'user', content: [{ type: 'text', text: `question ${turn} ${'é漢'.repeat(turn % 5)}` }] } })}\n`;
      text += `${JSON.stringify({ type: 'todo_state', todos: [] })}\n`;
      text += `${JSON.stringify({
        type: 'message', id: `assistant-${turn}`, timestamp,
        message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }, { type: 'tool_use', id: `toolu-${turn}`, name: 'Read', input: { file_path: `f${turn}` } }] },
      })}\n`;
      text += `${JSON.stringify({
        type: 'message', id: `result-${turn}`, timestamp,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu-${turn}`, content: `contents ${turn}` }] },
      })}\n`;
    }
    fs.writeFileSync(filePath, text);
    const whole = await expectPagesTile({
      filePath,
      conversationId: SESSION_ID,
      parseTail: () => parseDroidTranscript(SESSION_ID, filePath),
      readPage: (request) => readDroidTranscriptPage(SESSION_ID, filePath, request),
      tailBytes: 1500,
      pageBytes: 700,
    });
    expect(whole.some((entry) => entry.uuid === `${SESSION_ID}:1`)).toBe(true);
  });
});
