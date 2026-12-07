import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseCodexTranscript,
  locateCodexTranscriptFile,
  readCodexTranscriptPage,
  patchFilePaths,
} from '../../src/main/agent/adapters/codex/transcript-parser';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import type { TranscriptEntry } from '../../src/shared/types';
import { walkHistoryPages } from './helpers/history-page-tiling';
import { chunkTranscript } from '../../src/main/retrieval/conversation/transcript-chunker';
import { changedFilesFromChunkTexts } from '../../src/main/retrieval/change/change-record';
import { extractTurnUsageRecords } from '../../src/main/retrieval/conversation/conversation-usage-store';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';

describe('patchFilePaths', () => {
  it('names every file an apply_patch hunk touches, in order, once each (apply_patch.lark, 0.163.0)', () => {
    const patch = [
      '*** Begin Patch',
      '*** Add File: docs/new.md',
      '+hello',
      '*** Update File: src/old-name.ts',
      '*** Move to: src/new-name.ts',
      '@@',
      '-a',
      '+b',
      '*** Delete File: src/gone.ts',
      '*** Update File: docs/new.md',
      '*** End Patch',
    ].join('\n');
    expect(patchFilePaths(patch)).toEqual(['docs/new.md', 'src/old-name.ts', 'src/new-name.ts', 'src/gone.ts']);
  });

  it('ignores a header-like line inside a hunk body, which carries a +, - or space prefix', () => {
    expect(patchFilePaths('*** Begin Patch\n*** Update File: a.ts\n@@\n+*** Update File: not-a-file.ts\n*** End Patch\n')).toEqual(['a.ts']);
  });
});

const SESSION_ID = '019df02a-e744-7de2-8f30-63d9ae3ab36a';

/**
 * The entries without the model on assistant ones. Codex names the model on a
 * `turn_context` line, and every read starts knowing none, so a page's
 * assistant entries before its own first `turn_context` carry no model where
 * the whole-file parse names one. That gap is accepted (the tail reads its own
 * start the same way, and real rollouts are far too small to page), so the
 * tiling compares everything else exactly and checks the models on their own.
 */
function withoutModels(entries: TranscriptEntry[]): TranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.kind !== 'assistant') return entry;
    const copy = { ...entry };
    delete copy.model;
    return copy;
  });
}

/** Enough `response_item` user turns to overflow `cap` several times over,
 *  each one identifiable by the index embedded in its text. `startIndex` lets
 *  a caller append a second, distinct batch to simulate the file growing. */
function buildOverCapLines(cap: number, startIndex = 0): { lines: object[]; lastLineIndex: number } {
  const lines: object[] = [];
  let written = 0;
  let lineIndex = startIndex;
  while (written <= cap * 3) {
    const fixtureLine = {
      type: 'response_item',
      timestamp: '2026-06-12T10:00:00Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${lineIndex} ${'q'.repeat(200)}` }] },
    };
    lines.push(fixtureLine);
    written += Buffer.byteLength(JSON.stringify(fixtureLine), 'utf-8') + 1;
    lineIndex += 1;
  }
  return { lines, lastLineIndex: lineIndex - 1 };
}

function writeFixture(lines: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-transcript-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
  return file;
}

describe('parseCodexTranscript', () => {
  let tmpFile: string | null = null;
  afterEach(() => {
    if (tmpFile) {
      try { fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true }); } catch { /* ignore */ }
      tmpFile = null;
    }
  });

  it('returns [] for a missing file', async () => {
    const entries = await parseCodexTranscript(SESSION_ID, path.join(os.tmpdir(), 'codex-missing.jsonl'));
    expect(entries).toEqual([]);
  });

  it('skips developer messages and injected user context wrappers', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-06-12T10:00:00Z', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>x' }] } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>C:/Users/dev/p</cwd>\n</environment_context>' }] } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'real prompt' }] } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries).toEqual([{
      kind: 'user', uuid: expect.any(String), ts: expect.any(Number), text: 'real prompt',
      origin: { conversationId: SESSION_ID, position: expect.any(Number) },
    }]);
  });

  it('drops empty (encrypted-only) reasoning and keeps populated summaries', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-06-12T10:00:00Z', payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAA' } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:01Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan the work' }] } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries).toEqual([{
      kind: 'assistant', uuid: expect.any(String), ts: expect.any(Number), model: undefined, blocks: [{ type: 'thinking', text: 'plan the work' }],
      origin: { conversationId: SESSION_ID, position: expect.any(Number) },
    }]);
  });

  it('maps function_call (parsed args) and function_call_output to a tool_use / tool_result pair', async () => {
    tmpFile = writeFixture([
      { type: 'turn_context', timestamp: '2026-06-12T10:00:00Z', payload: { model: 'gpt-5-codex' } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:01Z', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'call_1' } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:02Z', payload: { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'assistant', model: 'gpt-5-codex', blocks: [{ type: 'tool_use', id: 'call_1', name: 'shell', input: { command: ['ls'] } }] });
    expect(entries[1]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_1', content: 'a.txt' });
  });

  it('maps a freeform apply_patch call and its output, the shape every Codex edit takes (0.163.0)', async () => {
    // `apply_patch` is a FREEFORM tool (codex-rs/core/src/tools/handlers/apply_patch_spec.rs):
    // its `input` is the patch text itself, never JSON.
    const patch = '*** Begin Patch\n*** Update File: src/main.go\n@@\n-old\n+new\n*** End Patch\n';
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-09-12T20:06:31Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_2', name: 'apply_patch', input: patch } },
      { type: 'response_item', timestamp: '2026-09-12T20:06:32Z', payload: { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Success. Updated the following files:\nM src/main.go' } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 'call_2', name: 'apply_patch', input: { file_path: 'src/main.go', patch } }] });
    expect(entries[1]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_2', content: 'Success. Updated the following files:\nM src/main.go' });
  });

  it('records the files a Codex patch changed in the memory index change corpus, through the real chunker', async () => {
    // The adapter declares apply_patch by file_path (fileChangeTools); the
    // chunker cuts each tool input at 200 characters, so the path must lead it.
    const longPatch = `*** Begin Patch\n*** Update File: src/renderer/components/terminal/TerminalPane.tsx\n@@\n${'-old line\n+new line\n'.repeat(40)}*** End Patch\n`;
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-09-12T20:06:31Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_7', name: 'apply_patch', input: longPatch } },
    ]);
    const chunks = chunkTranscript(await parseCodexTranscript(SESSION_ID, tmpFile));
    const files = changedFilesFromChunkTexts(chunks.map((chunk) => chunk.text), new CodexAdapter().fileChangeTools);
    expect([...files.keys()]).toEqual(['src/renderer/components/terminal/TerminalPane.tsx']);
  });

  it('keeps a freeform input that names no file as its raw text', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-09-12T20:06:31Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_8', name: 'apply_patch', input: 'not a patch' } },
      { type: 'response_item', timestamp: '2026-09-12T20:06:32Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_9', name: 'other_tool', input: '*** Update File: a.ts' } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ blocks: [{ type: 'tool_use', name: 'apply_patch', input: 'not a patch' }] });
    expect(entries[1]).toMatchObject({ blocks: [{ type: 'tool_use', name: 'other_tool', input: '*** Update File: a.ts' }] });
  });

  it('maps a local shell call and a hosted web search to tool_use entries carrying their action', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-10-01T10:00:00Z', payload: { type: 'local_shell_call', call_id: 'call_3', status: 'completed', action: { type: 'exec', command: ['ls'] } } },
      { type: 'response_item', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'web_search_call', status: 'completed', action: { type: 'search', query: 'codex hooks' } } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'tool_use', id: 'call_3', name: 'local_shell', input: { type: 'exec', command: ['ls'] } }] });
    expect(entries[1]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'tool_use', id: '', name: 'web_search', input: { type: 'search', query: 'codex hooks' } }] });
  });

  it('joins the text items of an output given as content items', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-10-01T10:00:00Z', payload: { type: 'function_call_output', call_id: 'call_4', output: [{ type: 'input_text', text: 'first' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }, { type: 'input_text', text: 'second' }] } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_4', content: 'first\nsecond' });
  });

  it('records a freeform call whose input is not text as its JSON, so the tool_use input stays a string', async () => {
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-10-01T10:00:00Z', payload: { type: 'custom_tool_call', status: 'completed', call_id: 'call_5', name: 'other_tool', input: { target: 'a.ts', lines: [1, 2] } } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({
      blocks: [{ type: 'tool_use', id: 'call_5', name: 'other_tool', input: JSON.stringify({ target: 'a.ts', lines: [1, 2] }, null, 2) }],
    });
  });

  it('falls back to the output as JSON when a content-item output holds no text item', async () => {
    const imageOnly = [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }];
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-10-01T10:00:00Z', payload: { type: 'function_call_output', call_id: 'call_6', output: imageOnly } },
      { type: 'response_item', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'custom_tool_call_output', call_id: 'call_7', output: [] } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_6', content: JSON.stringify(imageOnly, null, 2) });
    expect(entries[1]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_7', content: '[]' });
  });

  it('parses only the tail of a transcript larger than the parse cap, marking the omission', async () => {
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    try {
      const { lines, lastLineIndex } = buildOverCapLines(cap);
      tmpFile = writeFixture(lines);
      expect(fs.statSync(tmpFile).size).toBeGreaterThan(cap);

      const entries = await parseCodexTranscript(SESSION_ID, tmpFile);

      expect(entries.length).toBeLessThan(lines.length);
      expect(entries.some((entry) => entry.kind === 'user' && entry.text.startsWith('turn 0 '))).toBe(false);
      expect(entries.some((entry) => entry.kind === 'user' && entry.text.startsWith(`turn ${lastLineIndex} `))).toBe(true);

      expect(entries[0]).toMatchObject({ kind: 'system', subtype: 'truncated' });
      // Absolute, so the surviving tail is numbered by its position in the
      // FILE, not renumbered from 0 within the window that was read.
      expect(entries[1].uuid).toBe(`${SESSION_ID}:${lines.length - entries.length + 1}`);
    } finally {
      setParseWindowBytesForTests();
    }
  });

  it('keeps a turnuuid stable when the transcript grows past the cap and the window slides', async () => {
    // The regression this guards: a window-relative counter reassigned a
    // different uuid to the same logical turn on every re-parse of a growing
    // over-cap transcript. Those uuids are the persisted citation anchors
    // (`memory_chunks.turn_uuid_start`), so they must survive the slide.
    const cap = 2 * 1024;
    setParseWindowBytesForTests(cap);
    try {
      const { lines } = buildOverCapLines(cap);
      tmpFile = writeFixture(lines);
      const before = await parseCodexTranscript(SESSION_ID, tmpFile);

      // Append only a couple of turns, so the window slides far enough to drop
      // the oldest but still overlaps the previous one. Appending a whole
      // window's worth would leave nothing in common and prove nothing.
      const appended = [0, 1].map((offset) => ({
        type: 'response_item',
        timestamp: '2026-06-12T10:00:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `turn ${lines.length + offset} ${'q'.repeat(200)}` }] },
      }));
      fs.writeFileSync(tmpFile, [...lines, ...appended].map((line) => JSON.stringify(line)).join('\n'));
      const after = await parseCodexTranscript(SESSION_ID, tmpFile);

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

  it('namespaces uuids by session so two sessions on one task cannot collide', async () => {
    // `resolveTaskTranscript` stitches a task's sessions and dedups by uuid
    // keeping the first, so an unscoped `codex-0..N` made the second session's
    // turns disappear from the Conversation tab.
    tmpFile = writeFixture([
      { type: 'response_item', timestamp: '2026-06-12T10:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] } },
    ]);
    const one = await parseCodexTranscript('session-one', tmpFile);
    const two = await parseCodexTranscript('session-two', tmpFile);

    expect(one[0].uuid).toBe('session-one:0');
    expect(two[0].uuid).toBe('session-two:0');
    const overlap = one.map((entry) => entry.uuid).filter((uuid) => two.some((entry) => entry.uuid === uuid));
    expect(overlap).toEqual([]);
  });

  it('derives the uuid from the PHYSICAL line, counting lines it emits no entry for', async () => {
    // The exact string is the contract, not merely uniqueness or ordering:
    // these are persisted anchors, so a renumbering is a silent break. The
    // skipped `turn_context` and developer lines must still consume an index.
    tmpFile = writeFixture([
      { type: 'session_meta', timestamp: '2026-06-12T10:00:00Z', payload: { id: SESSION_ID } },
      { type: 'turn_context', timestamp: '2026-06-12T10:00:01Z', payload: { model: 'gpt-5-codex' } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:02Z', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'skipped' }] } },
      { type: 'response_item', timestamp: '2026-06-12T10:00:03Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'real prompt' }] } },
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, tmpFile);
    expect(entries.map((entry) => entry.uuid)).toEqual([`${SESSION_ID}:3`]);
  });

  it('parses a rollout in the 0.163.0 record shape: the patch, the command, the web search, their results and the model', async () => {
    // Every value is invented, so not a capture of a real turn. The note in
    // docs/integrations/agents/codex-cli.md says where each record's keys came from.
    const fixturePath = path.join(__dirname, '..', 'fixtures', 'codex-0.163.0-rollout-shape.jsonl');
    const entries = await parseCodexTranscript(SESSION_ID, fixturePath);
    expect(entries.map((entry) => entry.kind)).toEqual(['assistant', 'tool_result', 'assistant', 'tool_result', 'assistant']);
    expect(entries[4]).toMatchObject({
      blocks: [{ type: 'tool_use', id: '', name: 'web_search', input: { type: 'search', query: 'stub query' } }],
    });
    expect(entries[0]).toMatchObject({
      model: 'stub-model',
      blocks: [{ type: 'tool_use', id: 'call_shape_patch', name: 'apply_patch', input: { file_path: 'src/example.ts' } }],
    });
    expect(entries[1]).toMatchObject({ toolUseId: 'call_shape_patch', content: 'Success. Updated the following files:\nM src/example.ts' });
    expect(entries[2]).toMatchObject({ blocks: [{ type: 'tool_use', id: 'call_shape_exec', name: 'exec_command', input: { cmd: 'node --version' } }] });
    expect(entries[3]).toMatchObject({ toolUseId: 'call_shape_exec', content: 'Process exited with code 0\nOutput:\nok\n' });
  });

  it('parses the pinned rollout fixture, ignoring duplicate event_msg entries', async () => {
    const fixturePath = path.join(__dirname, '..', 'fixtures', 'codex-real-rollout.jsonl');
    const entries = await parseCodexTranscript(SESSION_ID, fixturePath);
    expect(entries.map((entry) => entry.kind)).toEqual([
      'user', 'assistant', 'assistant', 'assistant', 'tool_result', 'assistant',
    ]);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'List the files in this directory.' });
    expect(entries[1]).toMatchObject({ blocks: [{ type: 'thinking', text: 'I should run a directory listing.' }] });
    expect(entries[3]).toMatchObject({ blocks: [{ type: 'tool_use', id: 'call_abc123', name: 'shell' }] });
    expect(entries[4]).toMatchObject({ kind: 'tool_result', toolUseId: 'call_abc123', content: 'file1.txt\nfile2.txt' });

    // The uuid is the absolute PHYSICAL line, 0-indexed against the fixture
    // file. The lines with no corresponding entry above are still counted:
    // 0 session_meta, 1 turn_context, 2 the developer message, 3 the injected
    // environment_context wrapper, 5 the duplicate event_msg, 6 the empty
    // (encrypted-only) reasoning, and 11 the second duplicate event_msg.
    expect(entries.map((entry) => entry.uuid)).toEqual([
      `${SESSION_ID}:4`,
      `${SESSION_ID}:7`,
      `${SESSION_ID}:8`,
      `${SESSION_ID}:9`,
      `${SESSION_ID}:10`,
      `${SESSION_ID}:12`,
    ]);
  });

  it('pages its history in tiles that add up to the whole file, models aside', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-transcript-'));
    tmpFile = path.join(dir, 'rollout.jsonl');
    const filePath = tmpFile;
    const records: object[] = [];
    const at = (turn: number, step: number): string => new Date(Date.UTC(2026, 9, 1, 9, turn, step)).toISOString();
    records.push({ timestamp: at(0, 0), type: 'session_meta', payload: { id: SESSION_ID, cwd: 'C:/Users/dev/project' } });
    for (let turn = 0; turn < 14; turn += 1) {
      // The user switches model halfway through the session.
      records.push({ timestamp: at(turn, 1), type: 'turn_context', payload: { model: turn < 7 ? 'gpt-5-codex' : 'gpt-5.1-codex' } });
      if (turn === 0) {
        records.push({ timestamp: at(turn, 2), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>read-only</permissions instructions>' }] } });
        records.push({ timestamp: at(turn, 3), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>C:/Users/dev/project</cwd>\n</environment_context>' }] } });
      }
      const prompt = `question ${turn} ${'é漢'.repeat(turn % 5)}`;
      records.push({ timestamp: at(turn, 4), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } });
      records.push({ timestamp: at(turn, 5), type: 'event_msg', payload: { type: 'user_message', message: prompt } });
      records.push({
        timestamp: at(turn, 6), type: 'response_item',
        payload: { type: 'reasoning', summary: turn % 2 === 0 ? [] : [{ type: 'summary_text', text: `plan ${turn}` }], encrypted_content: 'gAAAAABp93oJ' },
      });
      records.push({ timestamp: at(turn, 7), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: `{"command":["cat","f${turn}.ts"]}`, call_id: `call_${turn}` } });
      records.push({ timestamp: at(turn, 8), type: 'response_item', payload: { type: 'function_call_output', call_id: `call_${turn}`, output: `contents ${turn} naïve` } });
      records.push({ timestamp: at(turn, 9), type: 'event_msg', payload: { type: 'agent_message', message: `answer ${turn}` } });
      records.push({ timestamp: at(turn, 10), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `answer ${turn}` }] } });
    }
    fs.writeFileSync(filePath, records.map((record) => `${JSON.stringify(record)}\n`).join(''));

    const walk = await walkHistoryPages({
      filePath,
      conversationId: SESSION_ID,
      parseTail: () => parseCodexTranscript(SESSION_ID, filePath),
      readPage: (request) => readCodexTranscriptPage(SESSION_ID, filePath, request),
      tailBytes: 1500,
      pageBytes: 700,
    });
    // Line 4: the session_meta, turn_context, developer and environment lines
    // before the first prompt still count.
    expect(walk.whole[0].uuid).toBe(`${SESSION_ID}:4`);
    // Read whole, every assistant entry names its model, both of them in turn.
    const wholeModels = walk.whole.flatMap((entry) => (entry.kind === 'assistant' ? [entry.model] : []));
    expect(new Set(wholeModels)).toEqual(new Set(['gpt-5-codex', 'gpt-5.1-codex']));

    for (const pages of [walk.backward, walk.forward]) {
      const paged = pages.flatMap((page) => page.entries).concat(walk.tail);
      expect(withoutModels(paged)).toEqual(withoutModels(walk.whole));
      // A page names the model the whole file does, or none before its first
      // `turn_context`, never the wrong one. Some do name none: the gap is real.
      expect(paged.some((entry) => entry.kind === 'assistant' && entry.model === undefined)).toBe(true);
      paged.forEach((entry, index) => {
        const wholeEntry = walk.whole[index];
        if (entry.kind === 'assistant' && wholeEntry.kind === 'assistant' && entry.model !== undefined) {
          expect(entry.model).toBe(wholeEntry.model);
        }
      });
    }
  });
});

/**
 * A Codex session's own turns in the turn ledger. The usage dashboard's Tokens
 * tile, its by-model bars and the per-project table read that ledger, so a
 * Codex session with no rows there counts as no tokens at all.
 */
describe('parseCodexTranscript turn usage', () => {
  const tmpFiles: string[] = [];
  afterEach(() => {
    setParseWindowBytesForTests();
    for (const file of tmpFiles.splice(0)) {
      try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function write(lines: object[]): string {
    const file = writeFixture(lines);
    tmpFiles.push(file);
    return file;
  }

  const second = (step: number): string => new Date(Date.UTC(2026, 11, 7, 3, 0, step)).toISOString();
  const message = (step: number, role: 'user' | 'assistant', text: string): object => ({
    type: 'response_item', timestamp: second(step),
    payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
  });
  const call = (step: number, callId: string): object => ({
    type: 'response_item', timestamp: second(step),
    payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: callId },
  });
  const usageRecord = (step: number, responseId: string, input: number, cached: number, output: number, threadId = SESSION_ID): object => ({
    type: 'token_usage_record', timestamp: second(step),
    payload: {
      thread_id: threadId, response_id: responseId, model: 'record-model',
      usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, total_tokens: input + output },
    },
  });

  it('gives each response of a real 0.174.0 rollout one ledger row, keyed by the response\'s last item', async () => {
    const rootId = '00000000-0000-4000-8000-000000000001';
    const fixturePath = path.join(
      __dirname, '..', 'fixtures', 'codex-0.174.0-subagents', `rollout-2026-12-07T02-56-51-${rootId}.jsonl`,
    );
    const records = extractTurnUsageRecords(await parseCodexTranscript(rootId, fixturePath));
    // Line 9 is the `spawn_agent` call and line 16 the answer, each followed by its response's record.
    expect(records).toEqual([
      {
        turnUuid: `${rootId}:9`, ts: expect.any(Number), model: 'stub-model',
        usage: { inputTokens: 901, outputTokens: 51, cacheCreationInputTokens: 0, cacheReadInputTokens: 100 },
      },
      {
        turnUuid: `${rootId}:16`, ts: expect.any(Number), model: 'stub-model',
        usage: { inputTokens: 902, outputTokens: 52, cacheCreationInputTokens: 0, cacheReadInputTokens: 100 },
      },
    ]);
  });

  it('counts a response once: on its last item, once per response id, and never another thread\'s', async () => {
    const file = write([
      { type: 'turn_context', timestamp: second(0), payload: { model: 'gpt-5-codex' } },
      message(1, 'user', 'list the files'),
      // One response, two items: the row goes on the second.
      message(2, 'assistant', 'Looking.'),
      call(3, 'call_1'),
      usageRecord(4, 'resp_1', 1000, 400, 30),
      // Codex writes the same record again when a rollout is resumed.
      usageRecord(5, 'resp_1', 1000, 400, 30),
      { type: 'response_item', timestamp: second(6), payload: { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' } },
      // A sub-agent's record never lands here, but another thread's must not count if one does.
      usageRecord(7, 'resp_other', 9000, 0, 900, '00000000-0000-4000-8000-0000000000ff'),
      message(8, 'assistant', 'One file: a.txt.'),
      usageRecord(9, 'resp_2', 1200, 1000, 12),
      // A response that used no tokens writes no row.
      message(10, 'assistant', 'Anything else?'),
      usageRecord(11, 'resp_3', 0, 0, 0),
    ]);
    const records = extractTurnUsageRecords(await parseCodexTranscript(SESSION_ID, file));
    expect(records.map((record) => [record.turnUuid, record.model, record.usage])).toEqual([
      [`${SESSION_ID}:3`, 'gpt-5-codex', { inputTokens: 600, outputTokens: 30, cacheCreationInputTokens: 0, cacheReadInputTokens: 400 }],
      [`${SESSION_ID}:8`, 'gpt-5-codex', { inputTokens: 200, outputTokens: 12, cacheCreationInputTokens: 0, cacheReadInputTokens: 1000 }],
    ]);
  });

  it('adds a response that left no entry to the next one that does, so no tokens are lost', async () => {
    const file = write([
      message(0, 'user', 'think first'),
      // Reasoning with no summary is no entry, and its response has a record of its own.
      { type: 'response_item', timestamp: second(1), payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAA' } },
      usageRecord(2, 'resp_1', 500, 0, 40),
      message(3, 'assistant', 'Done thinking.'),
      usageRecord(4, 'resp_2', 700, 500, 10),
    ]);
    const records = extractTurnUsageRecords(await parseCodexTranscript(SESSION_ID, file));
    expect(records.map((record) => [record.turnUuid, record.usage])).toEqual([
      [`${SESSION_ID}:3`, { inputTokens: 700, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 500 }],
    ]);
  });

  // A record with no `usage` object closes its response like a zero-usage one. If it did not, the
  // assistant entry stayed open and the next response's tokens were put on the wrong message.
  it('closes a response whose record has no usage, so the next response\'s tokens do not land on it', async () => {
    const file = write([
      message(0, 'user', 'go'),
      message(1, 'assistant', 'First answer.'),
      {
        type: 'token_usage_record', timestamp: second(2),
        payload: { thread_id: SESSION_ID, response_id: 'resp_a', model: 'record-model' },
      },
      // A response that made no entry (reasoning with no summary), with tokens of its own.
      { type: 'response_item', timestamp: second(3), payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAA' } },
      usageRecord(4, 'resp_reasoning', 500, 0, 40),
      message(5, 'assistant', 'Second answer.'),
      usageRecord(6, 'resp_b', 700, 500, 10),
    ]);
    const entries = await parseCodexTranscript(SESSION_ID, file);
    const assistants = entries.filter((entry) => entry.kind === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants[0].usage).toBeUndefined();
    // 500 + 700 input of which 500 was cached, 40 + 10 output: the reasoning response's tokens carried onto the second answer.
    expect(assistants[1].usage).toEqual({ inputTokens: 700, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 500 });
  });

  it('keeps every row the same when the rollout outgrows the read cap and the tail starts on a record', async () => {
    const padding = 'q'.repeat(300);
    const lines: object[] = [message(0, 'user', 'start')];
    for (let turn = 0; turn < 12; turn += 1) {
      lines.push(message(1 + turn * 3, 'user', `question ${turn} ${padding}`));
      lines.push(message(2 + turn * 3, 'assistant', `answer ${turn} ${padding}`));
      lines.push(usageRecord(3 + turn * 3, `resp_${turn}`, 1000 + turn, 0, 10 + turn));
    }
    const file = write(lines);
    const whole = extractTurnUsageRecords(await parseCodexTranscript(SESSION_ID, file));
    expect(whole).toHaveLength(12);

    // Each cut starts the read one line later, so some begin on a record whose answer is outside it.
    const text = fs.readFileSync(file, 'utf-8');
    const totalBytes = Buffer.byteLength(text, 'utf-8');
    const byUuid = new Map(whole.map((record) => [record.turnUuid, record.usage]));
    const rowCounts: number[] = [];
    let lineStart = 0;
    for (const line of text.split('\n').slice(0, 30)) {
      lineStart += Buffer.byteLength(line, 'utf-8') + 1;
      setParseWindowBytesForTests(totalBytes - lineStart);
      const tail = extractTurnUsageRecords(await parseCodexTranscript(SESSION_ID, file));
      for (const record of tail) expect(record.usage).toEqual(byUuid.get(record.turnUuid));
      rowCounts.push(tail.length);
    }
    // The tail drops the line its cut lands on. A read that starts on turn N's answer therefore
    // begins at N's record, and holds the rows from N + 1 on like the two reads after it.
    expect(rowCounts.slice(0, 8)).toEqual([12, 11, 11, 11, 10, 10, 10, 9]);
    expect(Math.min(...rowCounts)).toBeLessThan(4);
  });

  it('carries no usage on a history page, whose records can close a response on the other side of its edge', async () => {
    const file = write([
      message(0, 'user', 'hello'),
      message(1, 'assistant', 'Hi.'),
      usageRecord(2, 'resp_1', 100, 0, 5),
    ]);
    const result = await readCodexTranscriptPage(SESSION_ID, file, { direction: 'after', cursor: 'j:0', maxBytes: fs.statSync(file).size });
    if (result.status !== 'ok') throw new Error(`page read ${result.status}`);
    expect(result.page.entries.map((entry) => entry.kind)).toEqual(['user', 'assistant']);
    expect(extractTurnUsageRecords(result.page.entries)).toEqual([]);
  });
});

describe('locateCodexTranscriptFile', () => {
  it('returns null when no rollout matches the session id', () => {
    // A synthetic id that cannot exist on disk. Asserting null keeps the test
    // hermetic (no writes into the real ~/.codex/sessions tree).
    expect(locateCodexTranscriptFile('00000000-0000-0000-0000-000000000000')).toBeNull();
  });
});
