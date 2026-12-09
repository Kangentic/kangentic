/**
 * Grok Build 2.x (Cursor agent-host) coverage that grok-adapter.test.ts does
 * not hold: the status-bar parser's per-session state, Grok gate and token
 * fraction edges, the adapter's window and page readers on a 2.x file, the
 * transcript clock a window or page picks up from before it, the usage ledger
 * order, the model-id lookup, the verifier on a 2.x file, the agent-host
 * relocation, and a replay of Cursor's real captured transcript.
 *
 * Already covered in grok-adapter.test.ts (not repeated here): the basic 2.x
 * parse and the 2.x-over-1.x preference ('parses a Grok 2.x unified
 * agent-host JSONL...'), usage.json with no 1.x ledger ('reads Grok 2.x
 * usage.json when updates.jsonl is absent'), the 2.x extractor happy path and
 * its `not json` null, and the percent reading ('GrokAdapter.usageFromOutput').
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GrokAdapter } from '../../src/main/agent/adapters/grok/grok-adapter';
import {
  grokAgentHostTranscriptPath,
  grokAgentHostUsageJsonPath,
  grokUpdatesJsonlPath,
} from '../../src/main/agent/adapters/grok/session-paths';
import {
  clearGrokModelsCacheMemo,
  grokModelIdFromDisplayName,
} from '../../src/main/agent/adapters/grok/session-history-parser';
import {
  grokTranscriptUsage,
  parseGrokTranscript,
  parseGrokTranscriptWindow,
  readGrokTranscriptPage,
} from '../../src/main/agent/adapters/grok/transcript-parser';
import {
  createGrokCommandInjectionVerifier,
  extractGrokUserTurn,
} from '../../src/main/agent/adapters/grok/command-injection-verifier';
import { migrateGrokProjectData } from '../../src/main/agent/adapters/grok/project-relocation';
import { cursorProjectSlug } from '../../src/main/agent/adapters/cursor/session-paths';
import { parseCursorTranscript } from '../../src/main/agent/adapters/cursor/transcript-parser';
import { setParseWindowBytesForTests } from '../../src/main/agent/shared/transcript-truncation';
import { expectPagesTile, walkHistoryPages } from './helpers/history-page-tiling';

const SESSION_ID = '01a00b63-e666-71b3-8a30-a1829680cfdc';
const OTHER_SESSION_ID = '01a00b63-e666-71b3-8a30-a1829680cfee';
const CWD = '/home/dev/agent-host-project';

let tempGrokHome: string | null = null;
const originalGrokHome = process.env.GROK_HOME;

function makeTempGrokHome(): string {
  tempGrokHome = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-agent-host-'));
  process.env.GROK_HOME = tempGrokHome;
  clearGrokModelsCacheMemo();
  return tempGrokHome;
}

afterEach(() => {
  setParseWindowBytesForTests();
  vi.useRealTimers();
  if (originalGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = originalGrokHome;
  if (tempGrokHome) {
    fs.rmSync(tempGrokHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    tempGrokHome = null;
  }
  clearGrokModelsCacheMemo();
});

function writeModelsCache(home: string, models: Record<string, string>): void {
  const cache: Record<string, { info: { id: string; name: string; context_window: number } }> = {};
  for (const [id, name] of Object.entries(models)) {
    cache[id] = { info: { id, name, context_window: 500000 } };
  }
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: cache }));
}

function agentHostUserLine(clock: string | null, query: string): string {
  const prefix = clock === null ? '' : `<timestamp>${clock}</timestamp>\n`;
  return JSON.stringify({
    role: 'user',
    message: { content: [{ type: 'text', text: `${prefix}<user_query>\n${query}\n</user_query>` }] },
  });
}

function agentHostAssistantLine(text: string): string {
  return JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text }] } });
}

describe('GrokAdapter streamOutput parser (Grok 2.x status bar)', () => {
  const createParser = () => {
    const streamOutput = new GrokAdapter().runtime.streamOutput;
    if (!streamOutput) throw new Error('the Grok adapter declares no streamOutput');
    return streamOutput.createParser();
  };

  it('keeps its state per instance: a split bar reads once, another instance is unaffected, a repeat dedupes', () => {
    makeTempGrokHome();
    const first = createParser();
    const second = createParser();

    // The bar straddles two chunks on `first`.
    expect(first.parseTelemetry('Grok 4.6 ')).toBeNull();
    const split = first.parseTelemetry('· 7.8%\n');
    expect(split?.usage?.contextWindow?.usedPercentage).toBe(7.8);
    expect(split?.usage?.model).toEqual({ id: 'Grok 4.6', displayName: 'Grok 4.6', reportedByAgent: true });

    // `second` never saw the front half, so the tail is not shared.
    expect(second.parseTelemetry('· 7.8%\n')).toBeNull();
    // And `first` having read this exact bar does not make it a repeat for `second`.
    expect(second.parseTelemetry('Grok 4.6 · 7.8%\n')?.usage?.contextWindow?.usedPercentage).toBe(7.8);

    // A repeat of the same reading on `first` dedupes, a changed one does not.
    expect(first.parseTelemetry('Grok 4.6 · 7.8%\n')).toBeNull();
    expect(first.parseTelemetry('Grok 4.6 · 9.1%\n')?.usage?.contextWindow?.usedPercentage).toBe(9.1);
  });

  it('ignores a percentage line whose name is not a Grok model, and reads one a models cache names', () => {
    const home = makeTempGrokHome();
    expect(createParser().parseTelemetry('Done · 50%\n')).toBeNull();
    expect(createParser().parseTelemetry('Coverage · 85%\n')).toBeNull();
    // Without the cache, a non-Grok display name is refused.
    expect(createParser().parseTelemetry('Fast Reasoner · 12%\n')).toBeNull();

    writeModelsCache(home, { 'fast-reasoner': 'Fast Reasoner' });
    clearGrokModelsCacheMemo();
    const reading = createParser().parseTelemetry('Fast Reasoner · 12%\n');
    expect(reading?.usage?.contextWindow?.usedPercentage).toBe(12);
    expect(reading?.usage?.model).toEqual({ id: 'fast-reasoner', displayName: 'Fast Reasoner', reportedByAgent: true });
  });

  it('takes no model from a footer-shaped line that names no Grok model, but keeps the fraction beside it', () => {
    makeTempGrokHome();
    // An answer line shaped like the footer sets nothing on its own.
    expect(createParser().parseTelemetry('Run the plan · default\n')).toBeNull();
    // The header fraction still reads; the non-Grok footer adds no model.
    const reading = createParser().parseTelemetry('17k / 256k\nCoverage · always-approve\n');
    expect(reading?.usage?.contextWindow?.usedTokens).toBe(17_000);
    expect(reading?.usage?.model).toBeUndefined();
  });

  it('reads the header and the footer apart: alternating chunks of an unchanged bar emit once, a changed fraction emits no model', () => {
    makeTempGrokHome();
    const parser = createParser();
    const header = '17k / 256k\n';
    const footer = 'Grok 4.6 (high) · always-approve\n';

    const firstHeader = parser.parseTelemetry(header);
    expect(firstHeader?.usage?.contextWindow?.usedTokens).toBe(17_000);
    const firstFooter = parser.parseTelemetry(footer);
    expect(firstFooter?.usage?.model?.displayName).toBe('Grok 4.6');
    expect(firstFooter?.usage?.contextWindow).toBeUndefined();

    // Each repaint of an unchanged half must stay silent, whichever half came last.
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(parser.parseTelemetry(header)).toBeNull();
      expect(parser.parseTelemetry(footer)).toBeNull();
    }

    const changed = parser.parseTelemetry('18k / 256k\n');
    expect(changed?.usage?.contextWindow?.usedTokens).toBe(18_000);
    expect(changed?.usage).not.toHaveProperty('model');
  });

  it('reads an m unit as millions, and refuses a fraction that uses more than its window', () => {
    makeTempGrokHome();
    expect(createParser().parseTelemetry('1.2m / 2M\n')?.usage?.contextWindow).toEqual({
      usedPercentage: 60,
      usedTokens: 1_200_000,
      contextWindowSize: 2_000_000,
    });
    expect(createParser().parseTelemetry('300k / 256k\n')).toBeNull();
  });

  it('does not re-read a fraction its carried tail has cut: later output cannot turn 117k into 17k', () => {
    makeTempGrokHome();
    const parser = createParser();
    const first = parser.parseTelemetry(`${'x'.repeat(100)}\n117k / 256k`);
    expect(first?.usage?.contextWindow?.usedTokens).toBe(117_000);

    // The parser carries 96 characters, so these 86 push the leading `1` out
    // and leave the carry starting at `17k / 256k`.
    expect(parser.parseTelemetry(` ${'y'.repeat(85)}`)).toBeNull();
    expect(parser.parseTelemetry('y')).toBeNull();
  });

  it('keeps a non-Grok name\'s models-cache verdict per instance: a repeat of the line stats the cache no more', () => {
    const home = makeTempGrokHome();
    writeModelsCache(home, { 'fast-reasoner': 'Fast Reasoner' });
    clearGrokModelsCacheMemo();
    const parser = createParser();
    const statSpy = vi.spyOn(fs, 'statSync');
    const modelsCacheStats = (): number =>
      statSpy.mock.calls.filter((call) => String(call[0]).endsWith('models_cache.json')).length;
    try {
      expect(parser.parseTelemetry('Fast Reasoner · 12%\n')?.usage?.contextWindow?.usedPercentage).toBe(12);
      const afterFirst = modelsCacheStats();
      expect(afterFirst).toBeGreaterThan(0);

      // Same percent, same name: nothing emits and the gate must not look the name up again.
      expect(parser.parseTelemetry('Fast Reasoner · 12%\n')).toBeNull();
      expect(modelsCacheStats()).toBe(afterFirst);

      expect(parser.parseTelemetry('Fast Reasoner · 13%\n')?.usage?.contextWindow?.usedPercentage).toBe(13);
    } finally {
      statSpy.mockRestore();
    }
  });
});

describe('GrokAdapter window and page readers on a 2.x-only conversation', () => {
  // The index, the archive and the Conversation viewer go through these two,
  // and size their offsets against the file `locateSessionHistoryFile` names.
  it('reads the agent-host JSONL, the same file locateSessionHistoryFile names', async () => {
    makeTempGrokHome();
    const filePath = grokAgentHostTranscriptPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${agentHostUserLine(null, 'index me')}\n${agentHostAssistantLine('indexed')}\n`);
    const adapter = new GrokAdapter();
    const expected = [
      { kind: 'user', uuid: `${SESSION_ID}:0`, text: 'index me' },
      { kind: 'assistant', uuid: `${SESSION_ID}:1`, blocks: [{ type: 'text', text: 'indexed' }] },
    ];

    expect(await adapter.locateSessionHistoryFile(SESSION_ID, CWD)).toBe(filePath);
    const window = await adapter.parseTranscriptWindow(SESSION_ID, CWD, 0, 1 << 20);
    expect(window.sourcePath).toBe(filePath);
    expect(window.entries).toMatchObject(expected);

    const result = await adapter.readTranscriptPage(SESSION_ID, CWD, { direction: 'after', cursor: 'j:0', maxBytes: 1 << 20 });
    if (result.status !== 'ok') throw new Error(`expected a page, got ${JSON.stringify(result)}`);
    expect(result.page.entries).toMatchObject(expected);
  });
});

describe('Grok 2.x transcript clock across windows and pages', () => {
  const CLOCK_FIRST = 'Monday, Dec 1, 2026, 10:42 AM (UTC-5)';
  const CLOCK_SECOND = 'Monday, Dec 1, 2026, 10:47 AM (UTC-5)';
  const FIRST_MS = Date.UTC(2026, 11, 1, 15, 42);
  const SECOND_MS = Date.UTC(2026, 11, 1, 15, 47);

  function writeTwoTurns(): { filePath: string; lines: string[] } {
    makeTempGrokHome();
    const filePath = grokAgentHostTranscriptPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const lines = [
      agentHostUserLine(CLOCK_FIRST, 'first question'),
      agentHostAssistantLine('first answer, part one'),
      agentHostAssistantLine('first answer, part two'),
      agentHostUserLine(CLOCK_SECOND, 'second question'),
      agentHostAssistantLine('second answer, part one'),
      agentHostAssistantLine('second answer, part two'),
    ];
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
    return { filePath, lines };
  }

  /** A window's `startByte` is the newline ending the line before, which is what `nextByteOffset` hands the next call. */
  function byteOffsetOfLine(lines: string[], lineIndex: number): number {
    return Buffer.byteLength(`${lines.slice(0, lineIndex).join('\n')}\n`, 'utf-8') - 1;
  }

  it('stamps the user clock at minute precision and carries it onto the replies that follow', async () => {
    writeTwoTurns();
    const { entries } = await parseGrokTranscript(SESSION_ID, CWD);
    expect(entries.map((entry) => [entry.kind, entry.uuid, entry.ts, entry.tsPrecision])).toEqual([
      ['user', `${SESSION_ID}:0`, FIRST_MS, 'minute'],
      ['assistant', `${SESSION_ID}:1`, FIRST_MS, 'minute'],
      ['assistant', `${SESSION_ID}:2`, FIRST_MS, 'minute'],
      ['user', `${SESSION_ID}:3`, SECOND_MS, 'minute'],
      ['assistant', `${SESSION_ID}:4`, SECOND_MS, 'minute'],
      ['assistant', `${SESSION_ID}:5`, SECOND_MS, 'minute'],
    ]);
  });

  it('gives a window that opens after the clocked user line the same ts and uuids as the whole-file parse', async () => {
    const { filePath, lines } = writeTwoTurns();
    const whole = (await parseGrokTranscript(SESSION_ID, CWD)).entries;

    // Opens on the first turn's replies: the clock is only on line 0, before the window.
    const afterFirstUser = await parseGrokTranscriptWindow(SESSION_ID, filePath, byteOffsetOfLine(lines, 1), 1 << 20);
    expect(afterFirstUser.entries.map((entry) => [entry.uuid, entry.ts, entry.tsPrecision])).toEqual([
      [`${SESSION_ID}:1`, FIRST_MS, 'minute'],
      [`${SESSION_ID}:2`, FIRST_MS, 'minute'],
      [`${SESSION_ID}:3`, SECOND_MS, 'minute'],
      [`${SESSION_ID}:4`, SECOND_MS, 'minute'],
      [`${SESSION_ID}:5`, SECOND_MS, 'minute'],
    ]);
    expect(afterFirstUser.entries).toEqual(whole.slice(1));

    // Opens on the second turn's replies: the nearest clock before it is the SECOND one.
    const afterSecondUser = await parseGrokTranscriptWindow(SESSION_ID, filePath, byteOffsetOfLine(lines, 4), 1 << 20);
    expect(afterSecondUser.entries).toEqual(whole.slice(4));
    expect(afterSecondUser.entries.every((entry) => entry.ts === SECOND_MS)).toBe(true);
  });

  it('gives every history page and the tail the whole-file entries, a page opening on a reply included', async () => {
    makeTempGrokHome();
    const filePath = grokAgentHostTranscriptPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const lines: string[] = [];
    for (let turn = 0; turn < 6; turn += 1) {
      lines.push(agentHostUserLine(`Monday, Dec 1, 2026, 10:${String(10 + turn).padStart(2, '0')} AM (UTC-5)`, `question ${turn}`));
      for (let reply = 0; reply < 3; reply += 1) {
        lines.push(agentHostAssistantLine(`answer ${turn}.${reply} ${'x'.repeat(40)}`));
      }
    }
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`);

    const walk = await walkHistoryPages({
      filePath,
      conversationId: SESSION_ID,
      parseTail: async () => (await parseGrokTranscript(SESSION_ID, CWD)).entries,
      readPage: (request) => readGrokTranscriptPage(SESSION_ID, filePath, request),
      tailBytes: 700,
      pageBytes: 600,
    });

    for (const pages of [walk.backward, walk.forward]) {
      expect(pages.flatMap((page) => page.entries).concat(walk.tail)).toEqual(walk.whole);
    }
    // Not vacuous: some page opens on a reply, whose clock only the lookback can supply.
    const pageStartingOnReply = walk.forward.concat(walk.backward).filter((page) => page.entries[0]?.kind === 'assistant');
    expect(pageStartingOnReply.length).toBeGreaterThan(0);
    for (const page of pageStartingOnReply) {
      expect(page.entries[0].ts).toBeGreaterThan(0);
      expect(page.entries[0].tsPrecision).toBe('minute');
    }
    expect(walk.tail[0]?.ts).toBeGreaterThan(0);
  });

  it('keeps parse-time ts and no tsPrecision on a Grok 1.x window, even one that opens mid-file', async () => {
    const home = makeTempGrokHome();
    const sessionDir = path.join(home, 'sessions', encodeURIComponent(CWD), SESSION_ID);
    fs.mkdirSync(sessionDir, { recursive: true });
    const filePath = path.join(sessionDir, 'chat_history.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', content: { type: 'text', text: '<user_query>\nhello\n</user_query>' } }),
      JSON.stringify({ type: 'assistant', content: 'hi there', model_id: 'grok-4.6' }),
      JSON.stringify({ type: 'assistant', content: 'anything else?', model_id: 'grok-4.6' }),
    ];
    fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
    const frozen = new Date('2026-10-01T09:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(frozen);

    const midFile = await parseGrokTranscriptWindow(SESSION_ID, filePath, byteOffsetOfLine(lines, 1), 1 << 20);
    expect(midFile.entries).toHaveLength(2);
    for (const entry of midFile.entries) {
      expect(entry.ts).toBe(frozen.getTime());
      expect(entry.tsPrecision).toBeUndefined();
    }
    expect(midFile.entries[0].uuid).toBe(`${SESSION_ID}:1`);

    const wholeFile = await parseGrokTranscriptWindow(SESSION_ID, filePath, 0, 1 << 20);
    expect(wholeFile.entries.map((entry) => entry.tsPrecision)).toEqual([undefined, undefined, undefined]);
  });
});

describe('grokTranscriptUsage ledger order', () => {
  function writeUsageJson(contents: unknown): void {
    const usagePath = grokAgentHostUsageJsonPath(SESSION_ID);
    fs.mkdirSync(path.dirname(usagePath), { recursive: true });
    fs.writeFileSync(usagePath, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }

  function writeUpdates(lines: object[]): void {
    const updatesPath = grokUpdatesJsonlPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(updatesPath), { recursive: true });
    fs.writeFileSync(
      updatesPath,
      lines.map((update) => JSON.stringify({ method: 'session/update', params: { sessionId: SESSION_ID, update } })).join('\n'),
    );
  }

  it('prefers the 1.x turn_completed ledger over usage.json', async () => {
    makeTempGrokHome();
    writeUpdates([{ sessionUpdate: 'turn_completed', usage: { inputTokens: 300, outputTokens: 75 } }]);
    writeUsageJson({ totalInputTokens: 9999, totalOutputTokens: 8888 });
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toEqual({ inputTokens: 300, outputTokens: 75 });
  });

  it('falls back to usage.json when updates.jsonl exists but holds no completed turn', async () => {
    makeTempGrokHome();
    writeUpdates([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } }]);
    writeUsageJson({ totalInputTokens: 1200, totalOutputTokens: 340 });
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toEqual({ inputTokens: 1200, outputTokens: 340 });
  });

  it('reads the bare inputTokens/outputTokens names, and lets the total names win when both are present', async () => {
    makeTempGrokHome();
    writeUsageJson({ inputTokens: 11, outputTokens: 22 });
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toEqual({ inputTokens: 11, outputTokens: 22 });
    writeUsageJson({ inputTokens: 11, outputTokens: 22, totalInputTokens: 33, totalOutputTokens: 44 });
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toEqual({ inputTokens: 33, outputTokens: 44 });
  });

  it('answers null for a torn usage.json, a non-object one, and one without numeric totals', async () => {
    makeTempGrokHome();
    writeUsageJson('{"totalInputTokens": 12');
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toBeNull();
    writeUsageJson('[1, 2]');
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toBeNull();
    writeUsageJson({ totalInputTokens: '12', totalOutputTokens: 5 });
    expect(await grokTranscriptUsage(SESSION_ID, CWD)).toBeNull();
  });
});

describe('grokModelIdFromDisplayName', () => {
  it('maps a display name to its cache id regardless of case and surrounding spaces', () => {
    const home = makeTempGrokHome();
    writeModelsCache(home, { 'grok-4.6': 'Grok 4.6', 'grok-build-fast': 'Grok Build Fast' });
    expect(grokModelIdFromDisplayName('Grok 4.6')).toBe('grok-4.6');
    expect(grokModelIdFromDisplayName('  grok 4.6 ')).toBe('grok-4.6');
    expect(grokModelIdFromDisplayName('GROK BUILD FAST')).toBe('grok-build-fast');
  });

  it('returns a name that is already a cache id as itself', () => {
    const home = makeTempGrokHome();
    // The id doubles as a display name for another entry, so the exact-key
    // branch must answer before the name scan could pick the other id.
    writeModelsCache(home, { 'grok-4.6': 'grok-fast', 'grok-fast': 'Grok Fast' });
    expect(grokModelIdFromDisplayName('grok-fast')).toBe('grok-fast');
  });

  it('is null for an unknown name, a blank name and a missing cache', () => {
    const home = makeTempGrokHome();
    expect(grokModelIdFromDisplayName('Grok 4.6')).toBeNull();
    writeModelsCache(home, { 'grok-4.6': 'Grok 4.6' });
    clearGrokModelsCacheMemo();
    expect(grokModelIdFromDisplayName('Composer 2.5')).toBeNull();
    expect(grokModelIdFromDisplayName('   ')).toBeNull();
  });
});

describe('Grok command-injection verifier on a 2.x agent-host file', () => {
  it('confirms a submitted text the 2.x JSONL holds behind its timestamp and user_query wrappers', async () => {
    makeTempGrokHome();
    const filePath = grokAgentHostTranscriptPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${agentHostUserLine('Monday, Dec 1, 2026, 10:42 AM (UTC-5)', '/code-review')}\n${agentHostAssistantLine('on it')}\n`);

    const verifier = createGrokCommandInjectionVerifier();
    const base = { type: 'command-injection' as const, agentSessionId: SESSION_ID, cwd: CWD, sentAt: Date.now(), mode: 'submitted' as const };
    expect(await verifier({ ...base, text: '/code-review' })).toBe(true);
    expect(await verifier({ ...base, text: '/never-submitted' })).toBe(false);
  });

  it('extracts no turn from a 2.x assistant line, an empty user text, or a wrapper with nothing inside', () => {
    expect(extractGrokUserTurn(agentHostAssistantLine('hello'))).toBeNull();
    expect(extractGrokUserTurn(JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '' }] } }))).toBeNull();
    expect(extractGrokUserTurn(JSON.stringify({ role: 'user', message: { content: '' } }))).toBeNull();
    expect(extractGrokUserTurn(agentHostUserLine('Monday, Dec 1, 2026, 10:42 AM (UTC-5)', ''))).toBeNull();
    expect(extractGrokUserTurn(JSON.stringify({
      role: 'user',
      message: { content: [{ type: 'text', text: '<available_subagent_types>\n- generalPurpose\n</available_subagent_types>' }] },
    }))).toBeNull();
    expect(extractGrokUserTurn(agentHostUserLine(null, 'typed text'))).toEqual({ timestampMs: null, text: 'typed text' });
  });
});

describe('migrateGrokProjectData agent-host transcripts', () => {
  function agentHostProjectDir(home: string, projectPath: string): string {
    return path.join(home, 'agent-host', 'projects', cursorProjectSlug(path.resolve(projectPath)));
  }

  it('moves the old slug folder to the new slug, so the transcript reader finds the session at the new path', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldTranscript = grokAgentHostTranscriptPath(path.resolve(oldProject), SESSION_ID);
    fs.mkdirSync(path.dirname(oldTranscript), { recursive: true });
    fs.writeFileSync(oldTranscript, `${agentHostUserLine(null, 'carried across')}\n`);

    await migrateGrokProjectData(oldProject, newProject);

    const newTranscript = grokAgentHostTranscriptPath(path.resolve(newProject), SESSION_ID);
    expect(fs.existsSync(oldTranscript)).toBe(false);
    expect(fs.existsSync(agentHostProjectDir(home, oldProject))).toBe(false);
    const { entries, sourcePath } = await parseGrokTranscript(SESSION_ID, path.resolve(newProject));
    expect(sourcePath).toBe(newTranscript);
    expect(entries[0]).toMatchObject({ kind: 'user', text: 'carried across' });
  });

  it('merges into a slug folder that already exists without overwriting what it holds', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldDir = agentHostProjectDir(home, oldProject);
    const newDir = agentHostProjectDir(home, newProject);
    fs.mkdirSync(path.join(oldDir, 'agent-transcripts', SESSION_ID), { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'agent-transcripts', SESSION_ID, `${SESSION_ID}.jsonl`), 'old session');
    fs.writeFileSync(path.join(oldDir, 'shared.json'), 'from old');
    fs.writeFileSync(path.join(oldDir, 'only-old.json'), 'only old');
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, 'shared.json'), 'from new');
    fs.writeFileSync(path.join(newDir, 'only-new.json'), 'only new');

    await migrateGrokProjectData(oldProject, newProject);

    expect(fs.readFileSync(path.join(newDir, 'shared.json'), 'utf-8')).toBe('from new');
    expect(fs.readFileSync(path.join(newDir, 'only-new.json'), 'utf-8')).toBe('only new');
    expect(fs.readFileSync(path.join(newDir, 'only-old.json'), 'utf-8')).toBe('only old');
    expect(fs.readFileSync(path.join(newDir, 'agent-transcripts', SESSION_ID, `${SESSION_ID}.jsonl`), 'utf-8')).toBe('old session');
    // The collision stays behind in the old folder: nothing is deleted or overwritten.
    expect(fs.readFileSync(path.join(oldDir, 'shared.json'), 'utf-8')).toBe('from old');
  });

  it('moves each old session into the new slug when both slugs already hold agent-transcripts, overwriting none', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldTranscript = grokAgentHostTranscriptPath(path.resolve(oldProject), SESSION_ID);
    const newTranscript = grokAgentHostTranscriptPath(path.resolve(newProject), OTHER_SESSION_ID);
    fs.mkdirSync(path.dirname(oldTranscript), { recursive: true });
    fs.writeFileSync(oldTranscript, 'old session');
    fs.mkdirSync(path.dirname(newTranscript), { recursive: true });
    fs.writeFileSync(newTranscript, 'new session');

    await migrateGrokProjectData(oldProject, newProject);

    expect(fs.readFileSync(newTranscript, 'utf-8')).toBe('new session');
    // The transcript readers open the new slug, so the old session must be there.
    expect(fs.readFileSync(grokAgentHostTranscriptPath(path.resolve(newProject), SESSION_ID), 'utf-8')).toBe('old session');
    expect(fs.existsSync(oldTranscript)).toBe(false);
  });

  it('leaves a session id both slugs hold where it is: the new file keeps its content and the old one stays on disk', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldTranscript = grokAgentHostTranscriptPath(path.resolve(oldProject), SESSION_ID);
    const newTranscript = grokAgentHostTranscriptPath(path.resolve(newProject), SESSION_ID);
    fs.mkdirSync(path.dirname(oldTranscript), { recursive: true });
    fs.writeFileSync(oldTranscript, 'old content');
    fs.mkdirSync(path.dirname(newTranscript), { recursive: true });
    fs.writeFileSync(newTranscript, 'new content');

    await expect(migrateGrokProjectData(oldProject, newProject)).resolves.toBeUndefined();

    expect(fs.readFileSync(newTranscript, 'utf-8')).toBe('new content');
    expect(fs.readFileSync(oldTranscript, 'utf-8')).toBe('old content');
  });

  it('merges a new slug folder that exists when the old slug holds no agent-transcripts', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldDir = agentHostProjectDir(home, oldProject);
    const newDir = agentHostProjectDir(home, newProject);
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'only-old.json'), 'only old');
    fs.mkdirSync(newDir, { recursive: true });

    await expect(migrateGrokProjectData(oldProject, newProject)).resolves.toBeUndefined();

    expect(fs.readFileSync(path.join(newDir, 'only-old.json'), 'utf-8')).toBe('only old');
  });

  it('moves a task worktree\'s transcripts too, found by the worktree folders on disk under the new project', async () => {
    const home = makeTempGrokHome();
    const oldProject = path.join(home, 'old-project');
    const newProject = path.join(home, 'new-project');
    const oldWorktree = path.join(oldProject, '.kangentic', 'worktrees', 'task-one');
    const newWorktree = path.join(newProject, '.kangentic', 'worktrees', 'task-one');
    // The pairs are read from the NEW location, where the folders now live.
    fs.mkdirSync(newWorktree, { recursive: true });
    const oldRootTranscript = grokAgentHostTranscriptPath(path.resolve(oldProject), SESSION_ID);
    const oldWorktreeTranscript = grokAgentHostTranscriptPath(path.resolve(oldWorktree), OTHER_SESSION_ID);
    fs.mkdirSync(path.dirname(oldRootTranscript), { recursive: true });
    fs.writeFileSync(oldRootTranscript, 'root session');
    fs.mkdirSync(path.dirname(oldWorktreeTranscript), { recursive: true });
    fs.writeFileSync(oldWorktreeTranscript, 'worktree session');

    await migrateGrokProjectData(oldProject, newProject);

    expect(fs.readFileSync(grokAgentHostTranscriptPath(path.resolve(newProject), SESSION_ID), 'utf-8')).toBe('root session');
    expect(fs.readFileSync(grokAgentHostTranscriptPath(path.resolve(newWorktree), OTHER_SESSION_ID), 'utf-8')).toBe('worktree session');
    expect(fs.existsSync(agentHostProjectDir(home, oldProject))).toBe(false);
    expect(fs.existsSync(agentHostProjectDir(home, oldWorktree))).toBe(false);
  });
});

describe('Cursor real-shape transcript replayed through the Grok 2.x reader', () => {
  const fixturePath = path.join(__dirname, '..', 'fixtures', 'cursor-agent-transcript.jsonl');

  it('yields the entries Cursor\'s own parser yields for the same file, and its pages tile', async () => {
    makeTempGrokHome();
    const grokPath = grokAgentHostTranscriptPath(CWD, SESSION_ID);
    fs.mkdirSync(path.dirname(grokPath), { recursive: true });
    fs.copyFileSync(fixturePath, grokPath);

    const grok = await parseGrokTranscript(SESSION_ID, CWD);
    const cursor = await parseCursorTranscript(SESSION_ID, grokPath);
    expect(grok.sourcePath).toBe(grokPath);
    expect(grok.entries.length).toBeGreaterThan(0);
    expect(grok.entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'assistant', 'assistant', 'user', 'assistant']);
    expect(grok.entries).toEqual(cursor.entries);

    await expectPagesTile({
      filePath: grokPath,
      conversationId: SESSION_ID,
      parseTail: async () => (await parseGrokTranscript(SESSION_ID, CWD)).entries,
      readPage: (request) => readGrokTranscriptPage(SESSION_ID, grokPath, request),
      tailBytes: 800,
      pageBytes: 700,
    });
  });
});
