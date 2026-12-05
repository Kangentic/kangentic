/**
 * A fresh spawn's first turn, read for a Text match on the user's message (#1078), through the
 * real Claude adapter and the worker's `readTurnUserMessages`, over a transcript shaped like
 * kangentic.com #173's: Claude's header lines, the opening prompt Kangentic put on the command
 * line, more than 8 MB of tool output with lines past the 256 KB window, and a sign-off the owner
 * typed while the turn ran (a human `queued_command`).
 *
 * What a user loses if this goes: the owner signs off while the Design agent's first canvas pass
 * runs, the agent acts on it, and the card stays in Design ("Kangentic couldn't read your messages
 * for this turn"). And the other direction: the opening prompt names "signed off" (the Design
 * contract does), so if it ever read as the owner's, the card would move with nobody signing off.
 * A `.cmd` shim launch can flatten that prompt, so its text is not what the ledger recorded, and
 * only its position keeps it out.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { clearClaudeTranscriptLocatorCacheForTests } from '../../src/main/agent/adapters/claude/transcript-locator';
import { readTurnUserMessages } from '../../src/main/agent/message-trail-read';
import type { TranscriptAnchor } from '../../src/main/agent/shared/transcript-anchor';

const AGENT_SESSION_ID = '5d2f8a10-3c4b-4d5e-9f60-7a8b9c0d1e2f';
const CWD = path.join(os.tmpdir(), 'kangentic-seeded-turn-worktree');
const OPENING = 'Design this task. When the owner says "signed off", record the picks and stop.';
/** #173's first turn was 10.22 MB at its end, with 16 lines past 256 KB. */
const LARGE_LINE_COUNT = 16;
const LARGE_LINE_BYTES = 300 * 1024;
const SMALL_LINE_COUNT = 60;
const SMALL_LINE_BYTES = 100 * 1024;

const SEED_ANCHOR: TranscriptAnchor = { agentSessionId: AGENT_SESSION_ID, byteOffset: 0, opensConversation: true };

let lineCounter = 0;
function stamp(): string {
  lineCounter += 1;
  return new Date(Date.UTC(2026, 11, 3, 23, 24, 43) + lineCounter * 1000).toISOString();
}

function common(): Record<string, unknown> {
  return { sessionId: AGENT_SESSION_ID, cwd: CWD, version: '2.1.330', userType: 'external', entrypoint: 'cli', timestamp: stamp(), uuid: `uuid-${lineCounter}` };
}

function userLine(text: string): string {
  return JSON.stringify({ ...common(), type: 'user', message: { role: 'user', content: text } });
}

function assistantLine(text: string): string {
  return JSON.stringify({ ...common(), type: 'assistant', message: { id: `msg-${lineCounter}`, role: 'assistant', content: [{ type: 'text', text }] } });
}

function toolResultLine(bytes: number): string {
  return JSON.stringify({
    ...common(),
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${lineCounter}`, content: 'x'.repeat(bytes) }] },
  });
}

function queuedLine(prompt: string): string {
  const timestamp = stamp();
  return JSON.stringify({
    type: 'attachment',
    timestamp,
    uuid: `uuid-${lineCounter}`,
    sessionId: AGENT_SESSION_ID,
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, timestamp, humanTurn: true },
  });
}

/** A first turn like #173's: header, opening, a long canvas pass, the owner's mid-turn message, the reply. */
function firstTurnTranscript(options: { opening: string; ownerMessage: string | null }): string {
  const lines = [
    JSON.stringify({ type: 'mode', mode: 'default', sessionId: AGENT_SESSION_ID }),
    JSON.stringify({ type: 'permission-mode', permissionMode: 'default', sessionId: AGENT_SESSION_ID }),
    JSON.stringify({ type: 'file-history-snapshot', messageId: 'snapshot-1', snapshot: {} }),
    userLine(options.opening),
    assistantLine('Starting the canvas.'),
  ];
  for (let index = 0; index < SMALL_LINE_COUNT; index += 1) lines.push(toolResultLine(SMALL_LINE_BYTES));
  for (let index = 0; index < LARGE_LINE_COUNT; index += 1) lines.push(toolResultLine(LARGE_LINE_BYTES));
  if (options.ownerMessage !== null) lines.push(queuedLine(options.ownerMessage));
  lines.push(assistantLine('Recorded the picks. The board will move the card.'));
  return `${lines.join('\n')}\n`;
}

describe('a fresh spawn\'s first turn, read from its seed anchor', () => {
  let tmpDir: string;
  let transcriptPath: string;
  const adapter = new ClaudeAdapter();

  function facts() {
    return { sessionType: adapter.sessionType, agentSessionId: AGENT_SESSION_ID, cwd: CWD, cliTarget: null, transcriptPath };
  }

  beforeEach(() => {
    lineCounter = 0;
    clearClaudeTranscriptLocatorCacheForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seeded-turn-user-messages-'));
    // Where Claude files it, `<config>/projects/<slug>/<id>.jsonl`, so the locator takes the
    // reported path.
    const projectFolder = path.join(tmpDir, 'projects', 'seeded-turn-worktree');
    fs.mkdirSync(projectFolder, { recursive: true });
    transcriptPath = path.join(projectFolder, `${AGENT_SESSION_ID}.jsonl`);
  });

  afterEach(() => {
    clearClaudeTranscriptLocatorCacheForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads the owner\'s mid-turn sign-off from a first turn over 8 MB (#173)', async () => {
    fs.writeFileSync(transcriptPath, firstTurnTranscript({ opening: OPENING, ownerMessage: 'signed off' }));
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(10 * 1024 * 1024);

    expect(await readTurnUserMessages(adapter, facts(), SEED_ANCHOR)).toEqual({ messages: ['signed off'] });
  });

  it('never reads the opening prompt as the owner\'s, though it names the sign-off', async () => {
    fs.writeFileSync(transcriptPath, firstTurnTranscript({ opening: OPENING, ownerMessage: null }));
    expect(await readTurnUserMessages(adapter, facts(), SEED_ANCHOR)).toEqual({ messages: [] });
  });

  it('never reads a flattened opening as the owner\'s either (a .cmd shim launch)', async () => {
    // What cmd.exe hands Claude after `resolveShimLaunch` joins a multi-line prompt: not the text
    // the ledger recorded, so only its place as the conversation's first prompt keeps it out.
    const flattened = 'Design this task. When the owner says "signed off", record the picks and stop. (flattened)';
    fs.writeFileSync(transcriptPath, firstTurnTranscript({ opening: flattened, ownerMessage: null }));
    expect(await readTurnUserMessages(adapter, facts(), SEED_ANCHOR)).toEqual({ messages: [] });
  });

  // tests/fixtures/claude-fresh-conversation-start.jsonl is a sanitized copy of how Claude Code
  // 2.1.336 starts a conversation Kangentic opened on its command line: five header lines, then
  // the opening as the first user entry, stamped `origin: human` and `promptSource: typed` like a
  // person's, so only its place tells it apart. Then a human `queued_command` typed mid-turn.
  it('leaves the opening out of a real Claude conversation start and keeps the owner\'s queued sign-off', async () => {
    fs.copyFileSync(path.join(__dirname, '..', 'fixtures', 'claude-fresh-conversation-start.jsonl'), transcriptPath);
    expect(await readTurnUserMessages(adapter, facts(), SEED_ANCHOR)).toEqual({ messages: ['signed off'] });
  });

  it('is unreadable when the opening flag rides an anchor that is not the file\'s start', async () => {
    fs.writeFileSync(transcriptPath, firstTurnTranscript({ opening: OPENING, ownerMessage: 'signed off' }));
    expect(await readTurnUserMessages(adapter, facts(), { ...SEED_ANCHOR, byteOffset: 10 })).toBeNull();
  });
});
