import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseClaudeTranscript,
  parseClaudeTranscriptWindow,
  claudeProjectSlug,
} from '../../src/main/agent/adapters/claude/transcript-parser';
import { resetUnrecognizedTextThinkingReportForTests } from '../../src/main/agent/adapters/claude/thinking-signature';
import { transcriptToMarkdown } from '../../src/shared/conversation/transcript-format';

describe('claudeProjectSlug', () => {
  it('replaces backslashes and colons on Windows-style paths', () => {
    expect(claudeProjectSlug('C:\\Users\\dev\\project')).toBe('C--Users-dev-project');
  });

  it('replaces forward slashes on POSIX paths', () => {
    expect(claudeProjectSlug('/home/dev/project')).toBe('-home-dev-project');
  });

  it('replaces dots (project names with extensions)', () => {
    expect(claudeProjectSlug('C:\\Users\\dev\\my.app')).toBe('C--Users-dev-my-app');
  });

  it('handles worktree subpaths the same way', () => {
    expect(
      claudeProjectSlug('C:\\Users\\dev\\proj\\.kangentic\\worktrees\\feature-x'),
    ).toBe('C--Users-dev-proj--kangentic-worktrees-feature-x');
  });

  it('does not collapse adjacent separators', () => {
    expect(claudeProjectSlug('C:\\x')).toBe('C--x');
  });

  it('replaces underscores and spaces (every non-alphanumeric char)', () => {
    expect(claudeProjectSlug('/home/dev/my_project')).toBe('-home-dev-my-project');
    expect(claudeProjectSlug('/home/dev/my project')).toBe('-home-dev-my-project');
  });

  it('truncates to 200 chars and appends a base36 hash suffix when too long', () => {
    const longPath = `/home/dev/${'a'.repeat(300)}`;
    const slug = claudeProjectSlug(longPath);
    const sanitized = longPath.replace(/[^a-zA-Z0-9]/g, '-');
    // h = (h << 5) - h + charCode | 0 over the original string.
    let hash = 0;
    for (let index = 0; index < longPath.length; index++) {
      hash = (hash << 5) - hash + longPath.charCodeAt(index);
      hash = hash | 0;
    }
    const expected = `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
    expect(slug).toBe(expected);
    expect(slug.startsWith(sanitized.slice(0, 200))).toBe(true);
  });
});

/** An Opus 5.5 turn with real signatures and made-up text: two narration lines between tool calls, then the final text. */
const NARRATION_FIXTURE_PATH = path.resolve(__dirname, '..', 'fixtures', 'claude-narration-turn.jsonl');

interface FixtureThinkingBlock {
  type?: string;
  thinking?: string;
  signature?: string;
}

/** The real signature of the first thinking block in the narration fixture that `matches` accepts. */
function narrationFixtureSignature(matches: (block: FixtureThinkingBlock) => boolean): string {
  for (const line of fs.readFileSync(NARRATION_FIXTURE_PATH, 'utf-8').split('\n')) {
    if (line.trim().length === 0) continue;
    const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as FixtureThinkingBlock[]) {
      if (block.type === 'thinking' && block.signature && matches(block)) return block.signature;
    }
  }
  throw new Error('narration fixture has no matching thinking block');
}

const realNarrationSignature = (): string => narrationFixtureSignature((block) => (block.thinking ?? '').length > 0);
const realThinkingSignature = (): string => narrationFixtureSignature((block) => (block.thinking ?? '').length === 0);

function writeFixture(lines: object[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-test-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
  return file;
}

describe('parseClaudeTranscript', () => {
  let tmpFile: string | null = null;

  afterEach(() => {
    if (tmpFile) {
      try { fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true }); } catch { /* ignore */ }
      tmpFile = null;
    }
  });

  it('returns [] for missing files', async () => {
    const entries = await parseClaudeTranscript(path.join(os.tmpdir(), 'does-not-exist.jsonl'));
    expect(entries).toEqual([]);
  });

  // #1352: Claude's record of the owner's Esc. Keys and nesting from a real transcript
  // (2026-12-05, sanitized). Read as a message, it let the sign-off before it move the card.
  it('marks Claude\'s stop record as a stop, and an owner\'s message as none', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'owner-1', timestamp: '2026-12-05T20:33:20.000Z', message: { role: 'user', content: 'signed off' } },
      {
        type: 'user',
        uuid: 'stop-1',
        timestamp: '2026-12-05T20:33:33.675Z',
        rowSource: 'harness',
        interruptedMessageId: 'msg_mock',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      },
      { type: 'user', uuid: 'stop-2', timestamp: '2026-12-05T20:33:34.000Z', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
      { type: 'user', uuid: 'owner-2', timestamp: '2026-12-05T20:33:36.385Z', message: { role: 'user', content: 'wait one more thing' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    const flags = entries.map((entry) => (entry.kind === 'user' ? [entry.uuid, entry.interrupt === true] : null));
    expect(flags).toEqual([['owner-1', false], ['stop-1', true], ['stop-2', true], ['owner-2', false]]);
    const windowed = await parseClaudeTranscriptWindow(tmpFile, 0, 1_000_000);
    expect(windowed.entries.filter((entry) => entry.kind === 'user' && entry.interrupt === true)).toHaveLength(2);
  });

  // The stop record is told by `interruptedMessageId` when it is a string, and otherwise
  // only by the whole fixed line: a person's text that merely resembles it is a message.
  it('reads a stop by a string interruptedMessageId, and a lookalike message as no stop', async () => {
    const record = (uuid: string, text: string, extra: object = {}) => ({
      type: 'user',
      uuid,
      timestamp: '2026-12-05T20:40:00.000Z',
      ...extra,
      message: { role: 'user', content: text },
    });
    tmpFile = writeFixture([
      record('id-string', 'anything the harness wrote', { rowSource: 'harness', interruptedMessageId: 'msg_mock' }),
      record('id-number', 'ordinary text', { interruptedMessageId: 42 }),
      record('no-closing', '[Request interrupted by user for tool use'),
      record('multi-line', '[Request interrupted by user]\nand then I kept typing]'),
      record('plain-line', '[Request interrupted by user]'),
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    const flags = entries.map((entry) => (entry.kind === 'user' ? [entry.uuid, entry.interrupt === true] : null));
    expect(flags).toEqual([
      ['id-string', true],
      ['id-number', false],
      ['no-closing', false],
      ['multi-line', false],
      ['plain-line', true],
    ]);
  });

  // The `permissionDecision` shapes Claude Code 2.1.302 wrote in a probe (a
  // hook approval) and in a real session (a user approval), on the
  // entry carrying the plan exit's result.
  it('records who approved a call from the result entry\'s permissionDecision', async () => {
    const planResult = (uuid: string, toolUseId: string, permissionDecision: object | undefined) => ({
      type: 'user',
      uuid,
      timestamp: '2026-10-18T20:13:00Z',
      ...(permissionDecision ? { permissionDecision } : {}),
      message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'User has approved your plan.' }] },
    });
    tmpFile = writeFixture([
      planResult('r-hook', 'plan-hook', { decision: 'accept', source: 'hook', reasonType: 'hook' }),
      planResult('r-user', 'plan-user', { decision: 'accept', source: 'user_temporary' }),
      planResult('r-config', 'plan-config', { decision: 'accept', source: 'config', reasonType: 'mode' }),
      planResult('r-none', 'plan-none', undefined),
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    const approvalOf = (toolUseId: string) => entries
      .find((entry) => entry.kind === 'tool_result' && entry.toolUseId === toolUseId);
    expect(approvalOf('plan-hook')).toMatchObject({ approval: 'automatic' });
    expect(approvalOf('plan-user')).toMatchObject({ approval: 'user' });
    // A rule or the mode allowing it is nobody's approval, and none recorded is none.
    expect(approvalOf('plan-config')).not.toHaveProperty('approval');
    expect(approvalOf('plan-none')).not.toHaveProperty('approval');
  });

  // Claude Code 2.1.303 (measured in a preview) calls ExitPlanMode with `{}` and
  // writes the plan to the result line's `toolUseResult`.
  it('carries the plan an approved plan exit returned onto its result', async () => {
    tmpFile = writeFixture([
      {
        type: 'assistant', uuid: 'a-plan', timestamp: '2026-10-19T01:37:47Z',
        message: { model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode', input: {} }] },
      },
      {
        type: 'user', uuid: 'r-plan', timestamp: '2026-10-19T01:37:48Z',
        permissionDecision: { decision: 'accept', source: 'hook', reasonType: 'hook' },
        toolUseResult: { plan: '# Plan: probe\n\n1. Create the file.\n', isAgent: false, filePath: '/mock/plans/probe.md' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'plan-1', content: 'User has approved your plan.' }] },
      },
      {
        type: 'user', uuid: 'r-write', timestamp: '2026-10-19T01:37:50Z',
        toolUseResult: { type: 'create', filePath: '/mock/plan-probe.txt', content: 'hi\n' },
        message: { content: [{ type: 'tool_result', tool_use_id: 'write-1', content: 'File created successfully.' }] },
      },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    const resultOf = (toolUseId: string) => entries
      .find((entry) => entry.kind === 'tool_result' && entry.toolUseId === toolUseId);
    expect(resultOf('plan-1')).toMatchObject({ approval: 'automatic', plan: '# Plan: probe\n\n1. Create the file.\n' });
    expect(resultOf('write-1')).not.toHaveProperty('plan');
  });

  // `permissionDecision` and `toolUseResult` sit on the user entry, not on a
  // block. With two results in one entry they cannot say which one they describe,
  // so neither result gets an approval or a plan.
  it('stamps no approval or plan when one user entry holds two tool_result blocks', async () => {
    const hookDecision = { decision: 'accept', source: 'hook', reasonType: 'hook' };
    const approvedPlan = { plan: '# Plan: probe\n\n1. Create the file.\n', isAgent: false, filePath: '/mock/plans/probe.md' };
    tmpFile = writeFixture([
      {
        type: 'user', uuid: 'r-pair', timestamp: '2026-10-19T02:10:00Z',
        permissionDecision: hookDecision,
        toolUseResult: approvedPlan,
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'pair-1', content: 'User has approved your plan.' },
            { type: 'tool_result', tool_use_id: 'pair-2', content: 'File created successfully.' },
          ],
        },
      },
      // The control: the same decision and plan on an entry with one result do land,
      // so the pair above is bare because of its count and not because of its shape.
      {
        type: 'user', uuid: 'r-single', timestamp: '2026-10-19T02:10:05Z',
        permissionDecision: hookDecision,
        toolUseResult: approvedPlan,
        message: { content: [{ type: 'tool_result', tool_use_id: 'single-1', content: 'User has approved your plan.' }] },
      },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    const resultOf = (toolUseId: string) => entries
      .find((entry) => entry.kind === 'tool_result' && entry.toolUseId === toolUseId);

    expect(entries.filter((entry) => entry.kind === 'tool_result' && entry.uuid === 'r-pair')).toHaveLength(2);
    for (const toolUseId of ['pair-1', 'pair-2']) {
      expect(resultOf(toolUseId)).toBeDefined();
      expect(resultOf(toolUseId)).not.toHaveProperty('approval');
      expect(resultOf(toolUseId)).not.toHaveProperty('plan');
    }
    expect(resultOf('single-1')).toMatchObject({ approval: 'automatic', plan: approvedPlan.plan });
  });

  it('parses user, assistant, and tool_result entries', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'u1', timestamp: '2026-04-09T00:00:00Z', message: { content: 'hello there' } },
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          model: 'claude-opus-4-6',
          content: [
            { type: 'text', text: 'Let me check.' },
            { type: 'tool_use', id: 'tool-123', name: 'Bash', input: { command: 'ls' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'r1',
        timestamp: '2026-04-09T00:00:02Z',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-123', content: 'file1.txt\nfile2.txt' },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-04-09T00:00:03Z',
        message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'Two files found.' }] },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'hello there' });
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      model: 'claude-opus-4-6',
      blocks: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'tool-123', name: 'Bash', input: { command: 'ls' } },
      ],
    });
    expect(entries[2]).toMatchObject({
      kind: 'tool_result',
      toolUseId: 'tool-123',
      content: 'file1.txt\nfile2.txt',
    });
    expect(entries[3]).toMatchObject({ kind: 'assistant', blocks: [{ type: 'text', text: 'Two files found.' }] });
  });

  it('captures per-turn token usage (raw component counts) on the assistant entry', async () => {
    tmpFile = writeFixture([
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          id: 'msg_1',
          model: 'claude-opus-4-6',
          usage: {
            input_tokens: 120,
            output_tokens: 45,
            cache_creation_input_tokens: 2000,
            cache_read_input_tokens: 18000,
          },
          content: [{ type: 'text', text: 'Answer.' }],
        },
      },
      {
        // No usage object at all: the entry must simply omit `usage`.
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-04-09T00:00:02Z',
        message: { id: 'msg_2', model: 'claude-opus-4-6', content: [{ type: 'text', text: 'No usage here.' }] },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries[0]).toMatchObject({
      kind: 'assistant',
      usage: { inputTokens: 120, outputTokens: 45, cacheCreationInputTokens: 2000, cacheReadInputTokens: 18000 },
    });
    expect(entries[1].kind).toBe('assistant');
    if (entries[1].kind === 'assistant') expect(entries[1].usage).toBeUndefined();
  });

  it('attributes a message id\'s usage to a single turn, so a message split across lines is not double-counted', async () => {
    tmpFile = writeFixture([
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          id: 'msg_shared',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: 'text', text: 'First part.' }],
        },
      },
      {
        // Same message id (a streamed continuation): its usage must NOT be
        // attached again, or a burn-rate sum would count this turn twice.
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-04-09T00:00:02Z',
        message: {
          id: 'msg_shared',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }],
        },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'assistant', usage: { inputTokens: 10, outputTokens: 5 } });
    expect(entries[1].kind).toBe('assistant');
    if (entries[1].kind === 'assistant') expect(entries[1].usage).toBeUndefined();
  });

  it('keeps usage on the text turn when an extended-thinking turn leads with a dropped empty-thinking line (same message id)', async () => {
    // Real high-effort shape (captured from a live Claude session): one turn is
    // written as two JSONL lines under ONE message id - a thinking-only line
    // (persisted thinking is empty/signature-only, so the parser drops it) then
    // the text line. Both lines carry identical usage. The usage must land on the
    // emitted text entry; if it were claimed by the dropped thinking line, the
    // text entry would be deduped out of its own usage and the whole turn's
    // per-turn tokens would vanish from the ledger.
    tmpFile = writeFixture([
      {
        type: 'assistant',
        uuid: 'think-line',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          id: 'msg_thinking_turn',
          model: 'claude-sonnet-5',
          usage: { input_tokens: 2, output_tokens: 49, cache_creation_input_tokens: 4138, cache_read_input_tokens: 81395 },
          // Empty (signature-only) thinking block: dropped, so this line emits nothing.
          content: [{ type: 'thinking', thinking: '', signature: 'enc' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'text-line',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          id: 'msg_thinking_turn',
          model: 'claude-sonnet-5',
          usage: { input_tokens: 2, output_tokens: 49, cache_creation_input_tokens: 4138, cache_read_input_tokens: 81395 },
          content: [{ type: 'text', text: 'Hello! What can I help you with?' }],
        },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    // Only the text line produced an entry (the empty-thinking line was dropped).
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'assistant',
      uuid: 'text-line',
      usage: { inputTokens: 2, outputTokens: 49, cacheCreationInputTokens: 4138, cacheReadInputTokens: 81395 },
    });
  });

  it('keeps a text-bearing thinking block with no signature as thinking, and drops the empty signature-only ones', async () => {
    tmpFile = writeFixture([
      // Signature-only shape: the thinking text is absent and only an
      // encrypted `signature` is persisted. The empty-thinking assistant
      // entry must NOT produce a stray empty assistant turn.
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-04-09T00:00:01Z',
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'thinking', thinking: '', signature: 'ErcCCmIIDB...' }],
        },
      },
      // Text-bearing shape with no signature: older transcripts, other
      // writers, and any block whose signature does not decode as
      // narration. It stays a `thinking` block. (Real text-bearing thinking
      // on Opus 5.5 is narration and becomes text; see the narration cases
      // below.) DO NOT delete this case as "unrealistic" - it locks in the
      // fallback.
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-04-09T00:00:02Z',
        message: {
          model: 'claude-opus-4-6',
          content: [
            { type: 'thinking', thinking: 'reasoning...' },
            { type: 'text', text: 'done' },
          ],
        },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    // a1 should be filtered entirely (no blocks after dropping empty thinking)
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

  /**
   * Opus 5.5 writes the `●` lines it shows between tool calls as thinking
   * blocks tagged `narration` in the signature. Claude Code prints them as
   * messages, so the parser must hand them on as text, or the board trail and
   * the viewer fall behind the terminal exactly when the agent is busiest.
   */
  it('turns narration thinking blocks into text, and drops the empty thinking-kind ones', async () => {
    const entries = await parseClaudeTranscript(NARRATION_FIXTURE_PATH);
    const assistantEntries = entries.filter((entry) => entry.kind === 'assistant');
    expect(assistantEntries.map((entry) => entry.uuid)).toEqual([
      'a-read', 'b-narration', 'b-edit', 'c-narration', 'c-bash', 'd-text',
    ]);
    expect(entries.find((entry) => entry.uuid === 'b-narration')).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'The client sends each request once with no retry. Adding a wrapper with exponential backoff next.' }],
    });
    expect(entries.find((entry) => entry.uuid === 'c-narration')).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'Wrapper is in place. Running the client tests to check the retry path.' }],
    });
    const blockTypes = assistantEntries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks.map((block) => block.type) : []));
    expect(blockTypes).not.toContain('thinking');
  });

  it('keeps each message\'s usage on the same line it claimed before narration was told apart', async () => {
    // A narration line is the first line of its message id that carries
    // anything, as it was when it parsed as `thinking`. Mapping it to text must
    // not move usage to another line: the turn-usage ledger is keyed by line.
    const entries = await parseClaudeTranscript(NARRATION_FIXTURE_PATH);
    const usageBearing = entries.filter((entry) => entry.kind === 'assistant' && entry.usage !== undefined);
    expect(usageBearing.map((entry) => entry.uuid)).toEqual(['a-read', 'b-narration', 'c-narration', 'd-text']);
  });

  it('keeps a text-bearing thinking block as thinking when its signature does not decode as narration', async () => {
    tmpFile = writeFixture([
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-10-05T00:00:01Z',
        message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'weighing the edit', signature: 'sig' }] },
      },
      {
        type: 'assistant',
        uuid: 'a2',
        timestamp: '2026-10-05T00:00:02Z',
        message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'a real thinking signature', signature: realThinkingSignature() }] },
      },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries.map((entry) => (entry.kind === 'assistant' ? entry.blocks[0]?.type : entry.kind))).toEqual(['thinking', 'thinking']);
  });

  it('logs a text-bearing thinking block that is not narration, and stays quiet on a real narration turn', async () => {
    resetUnrecognizedTextThinkingReportForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await parseClaudeTranscriptWindow(NARRATION_FIXTURE_PATH, 0, 1024 * 1024);
      expect(warn).not.toHaveBeenCalled();

      tmpFile = writeFixture([
        {
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-10-05T00:00:01Z',
          message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'weighing the edit', signature: realThinkingSignature() }] },
        },
      ]);
      await parseClaudeTranscript(tmpFile);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('weighing the edit');
    } finally {
      warn.mockRestore();
      resetUnrecognizedTextThinkingReportForTests();
    }
  });

  it('keeps a whitespace-only narration block as thinking, so the same lines still emit entries', async () => {
    // Claude Code prints narration only when its text is non-blank. Dropping a
    // blank one here would stop its line emitting an entry, and move the
    // message's usage onto a different line.
    tmpFile = writeFixture([
      {
        type: 'assistant',
        uuid: 'a1',
        timestamp: '2026-10-05T00:00:01Z',
        message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '  \n', signature: realNarrationSignature() }] },
      },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'assistant', uuid: 'a1', blocks: [{ type: 'thinking', text: '  \n' }] });
  });

  it('keeps a whitespace-only block with a non-narration signature as thinking, emits its entry, and does not log', async () => {
    // Blank text is not "text-bearing" for the report: only a non-blank,
    // non-narration block means the signature format moved.
    resetUnrecognizedTextThinkingReportForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      tmpFile = writeFixture([
        {
          type: 'assistant',
          uuid: 'a1',
          timestamp: '2026-10-05T00:00:01Z',
          message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '  \n', signature: realThinkingSignature() }] },
        },
        {
          type: 'assistant',
          uuid: 'a2',
          timestamp: '2026-10-05T00:00:02Z',
          message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '  \n', signature: 'sig' }] },
        },
      ]);
      const entries = await parseClaudeTranscript(tmpFile);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({ kind: 'assistant', uuid: 'a1', blocks: [{ type: 'thinking', text: '  \n' }] });
      expect(entries[1]).toMatchObject({ kind: 'assistant', uuid: 'a2', blocks: [{ type: 'thinking', text: '  \n' }] });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      resetUnrecognizedTextThinkingReportForTests();
    }
  });

  it('keeps each message\'s usage on the same line in the stateless window parse the board trail and indexer use', async () => {
    const window = await parseClaudeTranscriptWindow(NARRATION_FIXTURE_PATH, 0, 1024 * 1024);
    const usageBearing = window.entries.filter((entry) => entry.kind === 'assistant' && entry.usage !== undefined);
    expect(usageBearing.map((entry) => entry.uuid)).toEqual(['a-read', 'b-narration', 'c-narration', 'd-text']);
  });

  it('flattens tool_result content with text, image, and tool_reference blocks', async () => {
    tmpFile = writeFixture([
      {
        type: 'user',
        uuid: 'r1',
        timestamp: '2026-04-09T00:00:02Z',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'x',
              is_error: true,
              content: [
                { type: 'text', text: 'boom' },
                { type: 'image' },
                { type: 'tool_reference', tool_name: 'ExitPlanMode' },
              ],
            },
          ],
        },
      },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'tool_result',
      isError: true,
      content: 'boom\n[image]\n[tool_reference: ExitPlanMode]',
    });
  });

  it('ignores entries Claude Code adds for its own bookkeeping', async () => {
    // Real-world top-level types observed in Claude Code 2.1.x sessions
    // that the parser must skip without complaint. Verified empirically
    // against ~/.claude/projects/<slug>/<sessionId>.jsonl files.
    tmpFile = writeFixture([
      { type: 'permission-mode', permissionMode: 'plan', sessionId: 's1' },
      { type: 'file-history-snapshot', messageId: 'm1', snapshot: {} },
      { type: 'attachment', uuid: 'att1', attachment: { type: 'skill_listing', content: '...' } },
      { type: 'system', subtype: 'stop_hook_summary', hookCount: 1 },
      { type: 'custom-title', customTitle: 'my-session' },
      { type: 'agent-name', agentName: 'my-agent' },
      { type: 'queue-operation', operation: 'enqueue' },
      { type: 'progress', progress: 42 },
      // Sandwich a real entry between them to make sure surrounding noise
      // doesn't shift the order or count.
      { type: 'user', uuid: 'u1', timestamp: '2026-04-09T00:00:00Z', message: { content: 'hello' } },
      { type: 'file-history-snapshot', messageId: 'm2', snapshot: {} },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'hello' });
  });

  it('parses a realistic Claude Code 2.1.x streaming session end-to-end', async () => {
    // Mirrors the actual on-disk shape verified against real ~/.claude/projects
    // session files: each streaming chunk (thinking, text, tool_use) is its
    // own assistant entry; tool results come back as synthetic user entries
    // with array-typed message.content. Bookkeeping entries are interspersed.
    tmpFile = writeFixture([
      { type: 'permission-mode', permissionMode: 'default', sessionId: 's1' },
      { type: 'file-history-snapshot', messageId: 'm1', snapshot: {} },
      {
        type: 'user',
        uuid: 'u-prompt',
        timestamp: '2026-04-09T10:00:00Z',
        message: { role: 'user', content: 'Find files matching foo' },
      },
      { type: 'attachment', uuid: 'att-1', attachment: { type: 'deferred_tools_delta' } },
      // Streaming chunk 1: signature-only thinking (filtered)
      {
        type: 'assistant',
        uuid: 'a-think',
        timestamp: '2026-04-09T10:00:01Z',
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'thinking', thinking: '', signature: 'sig...' }],
        },
      },
      // Streaming chunk 2: text response
      {
        type: 'assistant',
        uuid: 'a-text',
        timestamp: '2026-04-09T10:00:02Z',
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Let me search.' }],
        },
      },
      // Streaming chunk 3: tool_use
      {
        type: 'assistant',
        uuid: 'a-tool',
        timestamp: '2026-04-09T10:00:03Z',
        message: {
          model: 'claude-opus-4-6',
          content: [
            { type: 'tool_use', id: 'toolu_01', name: 'Grep', input: { pattern: 'foo' } },
          ],
        },
      },
      // Synthetic user entry carrying the tool_result
      {
        type: 'user',
        uuid: 'u-result',
        timestamp: '2026-04-09T10:00:04Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01',
              content: 'src/foo.ts\nsrc/foo-utils.ts',
            },
          ],
        },
      },
      // Final assistant text turn
      {
        type: 'assistant',
        uuid: 'a-final',
        timestamp: '2026-04-09T10:00:05Z',
        message: {
          model: 'claude-opus-4-6',
          content: [{ type: 'text', text: 'Found 2 matches.' }],
        },
      },
      { type: 'system', subtype: 'stop_hook_summary' },
    ]);

    const entries = await parseClaudeTranscript(tmpFile);

    // Expected order: user prompt, assistant text, assistant tool_use, tool_result, assistant text
    // The signature-only thinking and all bookkeeping entries are filtered.
    expect(entries.map((entry) => entry.kind)).toEqual([
      'user',
      'assistant',
      'assistant',
      'tool_result',
      'assistant',
    ]);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'Find files matching foo' });
    expect(entries[1]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'Let me search.' }],
    });
    expect(entries[2]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'tool_use', id: 'toolu_01', name: 'Grep' }],
    });
    expect(entries[3]).toMatchObject({
      kind: 'tool_result',
      toolUseId: 'toolu_01',
      content: 'src/foo.ts\nsrc/foo-utils.ts',
    });
    expect(entries[4]).toMatchObject({
      kind: 'assistant',
      blocks: [{ type: 'text', text: 'Found 2 matches.' }],
    });

    // The markdown formatter should pair the tool_result back under its
    // owning tool_use even though they're separate entries on disk.
    const md = transcriptToMarkdown(entries);
    expect(md).toContain('## User');
    expect(md).toContain('Find files matching foo');
    expect(md).toContain('**Tool:** `Grep`');
    expect(md).toContain('"pattern": "foo"');
    expect(md).toContain('**Result:**');
    expect(md).toContain('src/foo.ts');
    expect(md).toContain('Found 2 matches.');
  });

  it('skips malformed lines without throwing', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'u1', timestamp: '2026-04-09T00:00:00Z', message: { content: 'one' } },
    ]);
    fs.appendFileSync(tmpFile, '\n{not valid json\n');
    fs.appendFileSync(tmpFile, JSON.stringify({ type: 'user', uuid: 'u2', timestamp: '2026-04-09T00:00:01Z', message: { content: 'two' } }) + '\n');

    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ text: 'one' });
    expect(entries[1]).toMatchObject({ text: 'two' });
  });

  // --- Fidelity fixes (each isolated so reverting its guard turns it red) ---

  it('skips isMeta user entries (skill preambles, queued-message bookkeeping)', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'm', isMeta: true, timestamp: '2026-06-12T00:00:00Z', message: { content: 'Base directory for this skill: C:\\Users\\dev\\skills\\demo' } },
      { type: 'user', uuid: 'u', timestamp: '2026-06-12T00:00:01Z', message: { content: 'real prompt' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'real prompt' });
  });

  it('renders a whole-message slash-command as a plain user message showing just the command', async () => {
    // A slash-command invocation is a user-role turn: show it as a message from
    // You carrying "/exit", not a system divider and not the raw XML wrapper.
    tmpFile = writeFixture([
      { type: 'user', uuid: 'c', timestamp: '2026-06-12T00:00:00Z', message: { content: '<command-name>/exit</command-name>\n            <command-message>exit</command-message>\n            <command-args></command-args>' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toEqual([
      { kind: 'user', uuid: 'c', ts: expect.any(Number), text: '/exit', origin: expect.objectContaining({ position: 0 }) },
    ]);
  });

  it('includes command args in the user-message command text when present', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'c', timestamp: '2026-06-12T00:00:00Z', message: { content: '<command-name>/model</command-name>\n<command-args>opus</command-args>' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries[0]).toMatchObject({ kind: 'user', text: '/model opus' });
  });

  it('cleans a slash-command when <command-message> leads (current Claude order), not just <command-name>-first', async () => {
    // Real transcripts now emit the message block BEFORE the name block; the
    // parser must not leave the raw XML wrapper as visible user text.
    tmpFile = writeFixture([
      { type: 'user', uuid: 'c', timestamp: '2026-06-12T00:00:00Z', message: { content: '<command-message>code-review</command-message> <command-name>/code-review</command-name>' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toEqual([
      { kind: 'user', uuid: 'c', ts: expect.any(Number), text: '/code-review', origin: expect.objectContaining({ position: 0 }) },
    ]);
  });

  it('surfaces non-empty local-command-stdout and drops empty stdout', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'o', timestamp: '2026-06-12T00:00:00Z', message: { content: '<local-command-stdout>Goodbye!</local-command-stdout>' } },
      { type: 'user', uuid: 'e', timestamp: '2026-06-12T00:00:01Z', message: { content: '<local-command-stdout></local-command-stdout>' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'system', subtype: 'command_output', text: 'Goodbye!' });
  });

  it('strips <system-reminder> spans from user text and drops reminder-only entries', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'mix', timestamp: '2026-06-12T00:00:00Z', message: { content: 'Add a test.\n<system-reminder>follow the style guide</system-reminder>' } },
      { type: 'user', uuid: 'only', timestamp: '2026-06-12T00:00:01Z', message: { content: '<system-reminder>background context</system-reminder>' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'Add a test.' });
    expect((entries[0] as { text: string }).text).not.toContain('system-reminder');
  });

  it('surfaces an isCompactSummary entry as a compaction system entry', async () => {
    tmpFile = writeFixture([
      { type: 'user', uuid: 'sum', isCompactSummary: true, timestamp: '2026-06-12T00:00:00Z', message: { content: 'Summary: prior work recap.' } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries).toEqual([
      {
        kind: 'system',
        uuid: 'sum',
        ts: expect.any(Number),
        subtype: 'compaction',
        text: 'Summary: prior work recap.',
        origin: expect.objectContaining({ position: 0 }),
      },
    ]);
  });

  it('surfaces a compact_boundary system entry with trigger and pre-compaction tokens', async () => {
    tmpFile = writeFixture([
      { type: 'system', subtype: 'compact_boundary', uuid: 'b', timestamp: '2026-06-12T00:00:00Z', content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 165432 } },
    ]);
    const entries = await parseClaudeTranscript(tmpFile);
    expect(entries[0]).toMatchObject({
      kind: 'system',
      subtype: 'compaction',
      text: 'Conversation compacted (auto, 165432 tokens before compaction)',
    });
  });

  it('parses the pinned real-capture fixture into a clean entry sequence', async () => {
    const fixturePath = path.join(__dirname, '..', 'fixtures', 'claude-real-session.jsonl');
    const entries = await parseClaudeTranscript(fixturePath);

    expect(entries.map((entry) => entry.kind)).toEqual([
      'user',       // real prompt
      'user',       // mixed system-reminder, stripped
      'assistant',  // text
      'assistant',  // tool_use
      'tool_result',
      'user',       // /exit command - a user-role turn, shown as a plain "/exit" message
      'system',     // local-command-stdout
      'system',     // compact_boundary
      'system',     // isCompactSummary
      'assistant',  // final text
    ]);

    const markdown = transcriptToMarkdown(entries);
    expect(markdown).not.toContain('<command-name>');
    expect(markdown).not.toContain('<system-reminder>');
    expect(markdown).not.toContain('Base directory for this skill'); // isMeta dropped
    expect(markdown.match(/## Conversation compacted/g) ?? []).toHaveLength(2);
    expect(markdown).toContain('/exit'); // the command, rendered as a user message
    expect(markdown).toContain('**Command output:**');
    expect(markdown).toContain('Goodbye!');
  });
});

describe('transcriptToMarkdown', () => {
  it('formats a transcript with paired tool result', () => {
    const md = transcriptToMarkdown([
      { kind: 'user', uuid: 'u1', ts: 0, text: 'list files' },
      {
        kind: 'assistant',
        uuid: 'a1',
        ts: 1,
        model: 'claude-opus-4-6',
        blocks: [
          { type: 'text', text: 'Sure.' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      { kind: 'tool_result', uuid: 'r1', ts: 2, toolUseId: 't1', content: 'a.txt\nb.txt' },
    ]);
    expect(md).toContain('## User');
    expect(md).toContain('list files');
    expect(md).toContain('## Assistant (claude-opus-4-6)');
    expect(md).toContain('**Tool:** `Bash`');
    expect(md).toContain('"command": "ls"');
    expect(md).toContain('**Result:**');
    expect(md).toContain('a.txt');
  });
});
