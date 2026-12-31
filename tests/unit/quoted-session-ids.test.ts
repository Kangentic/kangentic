/**
 * An id quoted in the text Kangentic sends an agent is never taken for the new session's id
 * (GitHub #392). The terminal echoes the prompt, and each adapter's `fromOutput` matches the first
 * id in its own CLI's wording, so a task that quoted an older session was linked to that session.
 *
 * Runs the real adapters' matchers through the real pty host core, which is where the scan runs
 * for a local session and on an SSH host alike, and through the suspend-time scrollback scan.
 * What main adds around both is pinned in session-manager-session-id-capture-wiring.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import type * as nodePty from 'node-pty';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { PtyHostCore } from '../../src/main/pty/host/pty-host-core';
import type { PtyHostEvent, PtyHostSpawnParams } from '../../src/main/pty/host/protocol';
import { SessionIdScanner } from '../../src/main/pty/lifecycle/session-id-manager';
import { isQuotedSessionId, matchUnquotedSessionId, quotedIdTokens } from '../../src/main/pty/lifecycle/quoted-session-ids';
import type { AgentParser } from '../../src/shared/types';

const QUOTED_UUID = '019d60ac-b67c-7a22-bcbb-af55c8295c38';
const OWN_UUID = '4231e6aa-5409-4749-9272-270e9aab079b';
const QUOTED_NATIVE = 'ses_4f1c2b7a9d30QuotedAbCdEf12';
const OWN_NATIVE = 'ses_77aa10bb93c1OwnZyXwVuTs98';
const QUOTED_ULID = '01HV3K9Q2M4N6P8R0S2T4V6W8X';
const OWN_ULID = '01JB7C5D3F1G9H7J5K3M1N9P7Q';

/** Every wording an adapter reads an id from, with the id a task quoted and the one the agent prints. */
const FORMATS: Array<{ name: string; agent: string; line: (id: string) => string; quoted: string; own: string }> = [
  { name: 'Codex banner', agent: 'codex', line: (id) => `session id: ${id}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Codex exit summary', agent: 'codex', line: (id) => `To continue this session, run: codex resume ${id}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Codex thread resume', agent: 'codex', line: (id) => `codex resume ${id}`, quoted: 'thr_quoted0123456789', own: 'thr_own9876543210' },
  { name: 'OpenCode native id', agent: 'opencode', line: (id) => `session id: ${id}`, quoted: QUOTED_NATIVE, own: OWN_NATIVE },
  { name: 'OpenCode UUID', agent: 'opencode', line: (id) => `session: ${id}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Kimi welcome box', agent: 'kimi', line: (id) => `Session:   ${id}`, quoted: `session_${QUOTED_UUID}`, own: `session_${OWN_UUID}` },
  { name: 'Kimi exit hint', agent: 'kimi', line: (id) => `To resume this session: kimi -r ${id}`, quoted: QUOTED_ULID, own: OWN_ULID },
  { name: 'Antigravity resume line', agent: 'antigravity', line: (id) => `agy --conversation=${id}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Antigravity JSON', agent: 'antigravity', line: (id) => `{"conversation_id": "${id}"}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Cursor JSON', agent: 'cursor', line: (id) => `{"session_id":"${id}"}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Gemini exit header', agent: 'gemini', line: (id) => `Session ID: ${id}`, quoted: QUOTED_UUID, own: OWN_UUID },
  { name: 'Qwen resume line', agent: 'qwen', line: (id) => `qwen --resume '${id}'`, quoted: QUOTED_UUID, own: OWN_UUID },
];

function adapterOf(name: string): AgentParser {
  const adapter = agentRegistry.get(name);
  if (!adapter) throw new Error(`no adapter ${name}`);
  return adapter;
}

function fromOutputOf(name: string): (text: string) => string | null {
  const fromOutput = adapterOf(name).runtime?.sessionId?.fromOutput;
  if (!fromOutput) throw new Error(`${name} reads no id from output`);
  return fromOutput;
}

/** One session in a real host core, over a PTY the test feeds. */
function startSession(agent: AgentParser, overrides: Partial<PtyHostSpawnParams> = {}) {
  let dataListener: ((data: string) => void) | null = null;
  const events: PtyHostEvent[] = [];
  const pty = {
    pid: 4242, cols: 120, rows: 30,
    onData: (listener: (data: string) => void) => { dataListener = listener; return { dispose: () => undefined }; },
    onExit: () => ({ dispose: () => undefined }),
    write: vi.fn(), resize: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(),
  } as unknown as nodePty.IPty;
  const core = new PtyHostCore({
    emit: (event) => events.push(event),
    resolveAgent: () => agent,
    transcriptSinkFor: () => null,
    coalesceMs: 0,
    spawnPty: (() => pty) as unknown as typeof nodePty.spawn,
    platform: 'linux',
  });
  void core.spawn({
    ptyId: 1, sessionId: 'session-1', projectId: 'project-1', agentName: 'agent', transient: false,
    file: 'bash', args: [], cwd: '/mock/project', env: {}, cols: 120, rows: 30,
    carryoverFromSessionId: null, agentSessionIdKnown: false,
    ...overrides,
  });
  return {
    core,
    feed: (data: string) => dataListener?.(data),
    capturedIds: () => events.flatMap((event) => (event.type === 'agentSessionId' ? [event.capturedId] : [])),
  };
}

describe('the host\'s output scan', () => {
  describe.each(FORMATS)('$name', ({ agent, line, quoted, own }) => {
    const prompt = `Fix the crash. The last run said ${line(quoted)} before it died.`;
    const echo = `$ agent '${prompt}'\r\n`;
    const quotedSessionIds = quotedIdTokens(prompt);

    it('takes the quoted id with nothing to tell it apart (the bug, and the control)', () => {
      const session = startSession(adapterOf(agent));
      session.feed(echo);
      expect(session.capturedIds()).toEqual([quoted]);
    });

    it('takes the agent\'s own id after the echoed prompt', () => {
      const session = startSession(adapterOf(agent), { quotedSessionIds });
      session.feed(echo);
      session.feed(`${line(own)}\r\n`);
      expect(session.capturedIds()).toEqual([own]);
    });

    it('takes none when only the prompt names one', () => {
      const session = startSession(adapterOf(agent), { quotedSessionIds });
      session.feed(echo);
      session.feed('Working on it\r\n');
      expect(session.capturedIds()).toEqual([]);
    });

    it('never takes it wherever a chunk boundary cuts the echo', () => {
      for (let cut = 1; cut < echo.length; cut += 1) {
        const session = startSession(adapterOf(agent), { quotedSessionIds });
        session.feed(echo.slice(0, cut));
        session.feed(echo.slice(cut));
        expect(session.capturedIds(), `cut at ${cut}`).toEqual([]);
        session.feed(`${line(own)}\r\n`);
        expect(session.capturedIds(), `cut at ${cut}`).toEqual([own]);
      }
    });

    it('passes over an id typed into the running session', () => {
      const session = startSession(adapterOf(agent));
      session.core.handleCommand({ type: 'enqueueWrite', ptyId: 1, data: prompt, origin: 'system', quotedSessionIds });
      session.feed(echo);
      expect(session.capturedIds()).toEqual([]);
      session.feed(`${line(own)}\r\n`);
      expect(session.capturedIds()).toEqual([own]);
    });
  });

  it('passes over an id that arrived with a direct write, beside those of the spawn', () => {
    const session = startSession(adapterOf('codex'), { quotedSessionIds: [QUOTED_UUID] });
    session.core.handleCommand({ type: 'write', ptyId: 1, data: 'text', quotedSessionIds: [OWN_UUID] });
    session.feed(`session id: ${QUOTED_UUID}\r\nsession id: ${OWN_UUID}\r\n`);
    expect(session.capturedIds()).toEqual([]);
  });

  it('passes over a native id the agent\'s screen wrapped, both halves of it', () => {
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(QUOTED_NATIVE) });
    session.feed(`session id: ${QUOTED_NATIVE.slice(0, 22)}\r\n${QUOTED_NATIVE.slice(22)} died\r\n`);
    expect(session.capturedIds()).toEqual([]);
  });

  it('passes over a native id with the next screen cell stuck to it once the cursor move is stripped', () => {
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(QUOTED_NATIVE) });
    session.feed(`session id: ${QUOTED_NATIVE}\x1b[5;1HBuild\x1b[6;1Hsession id: ${OWN_NATIVE}\r\n`);
    expect(session.capturedIds()).toEqual([OWN_NATIVE]);
  });

  it.each([
    { quoting: 'PowerShell', command: `agent "The last run was\`n${QUOTED_NATIVE} before it died."` },
    { quoting: 'ANSI-C', command: `agent $'The last run was\\n${QUOTED_NATIVE} before it died.'` },
  ])('passes over a glued native id that the command held right after an escaped newline ($quoting)', ({ command }) => {
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(command) });
    session.feed(`session id: ${QUOTED_NATIVE}\x1b[5;1HBuild\x1b[6;1Hsession id: ${OWN_NATIVE}\r\n`);
    expect(session.capturedIds()).toEqual([OWN_NATIVE]);
  });

  it('passes over a Codex thread id the prompt wrapped in Markdown backticks', () => {
    const quotedThread = 'thr_quoted0123456789';
    const screen = `codex resume ${quotedThread}\r\n`;

    const control = startSession(adapterOf('codex'));
    control.feed(screen);
    expect(control.capturedIds()).toEqual([quotedThread]);

    // The leading backtick and `t` read like an escaped tab, so the run is kept both ways.
    const session = startSession(adapterOf('codex'), { quotedSessionIds: quotedIdTokens(`Run \`${quotedThread}\` again`) });
    session.feed(screen);
    expect(session.capturedIds()).toEqual([]);
  });

  it.each([16, 19, 22])('passes over a quoted native id the screen cut to %i characters with other text stuck to it', (kept) => {
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(QUOTED_NATIVE) });
    session.feed(`session id: ${QUOTED_NATIVE.slice(0, kept)}\x1b[5;1HBuild\x1b[6;1Hsession id: ${OWN_NATIVE}\r\n`);
    expect(session.capturedIds()).toEqual([OWN_NATIVE]);
  });

  it('passes over a cut quoted native id whose stuck text makes it as long as the quoted one', () => {
    const glued = `${QUOTED_NATIVE.slice(0, 25)}Build`;
    expect(glued).toHaveLength(QUOTED_NATIVE.length);
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(QUOTED_NATIVE) });
    session.feed(`session id: ${QUOTED_NATIVE.slice(0, 25)}\x1b[5;1HBuild\r\nsession id: ${OWN_NATIVE}\r\n`);
    expect(session.capturedIds()).toEqual([OWN_NATIVE]);
  });

  it('takes a native id that shares only its opening timestamp with a quoted one', () => {
    // `ses_` and the 12 characters after it are alike, and nothing more. Real ids are all this long.
    const sibling = `${QUOTED_NATIVE.slice(0, 16)}OwnZyXwVuTs987`;
    expect(sibling).toHaveLength(QUOTED_NATIVE.length);
    const session = startSession(adapterOf('opencode'), { quotedSessionIds: quotedIdTokens(QUOTED_NATIVE) });
    session.feed(`session id: ${sibling}\r\n`);
    expect(session.capturedIds()).toEqual([sibling]);
  });
});

describe('the suspend-time scrollback scan', () => {
  it.each(FORMATS)('$name: takes the agent\'s own id, or none, never the quoted one', ({ agent, line, quoted, own }) => {
    const prompt = `The last run said ${line(quoted)} before it died.`;
    const scanner = new SessionIdScanner();
    const fromOutput = fromOutputOf(agent);
    const tokens = quotedIdTokens(prompt);

    expect(scanner.scanScrollback(`$ agent '${prompt}'\r\n`, fromOutput)).toBe(quoted);
    expect(scanner.scanScrollback(`$ agent '${prompt}'\r\n`, fromOutput, tokens)).toBeNull();
    expect(scanner.scanScrollback(`$ agent '${prompt}'\r\nDone.\r\n${line(own)}\r\n`, fromOutput, tokens)).toBe(own);
  });
});

describe('quotedIdTokens', () => {
  it('keeps the runs that could be an id, once each, in lower case', () => {
    expect(quotedIdTokens(`see ${QUOTED_UUID.toUpperCase()} and ${QUOTED_UUID}, then ses_abcdefgh in a paragraph`))
      .toEqual([QUOTED_UUID, 'ses_abcdefgh']);
  });

  it('leaves out the session\'s own id and keeps another', () => {
    expect(quotedIdTokens(`resume ${OWN_UUID} after ${QUOTED_UUID}`, OWN_UUID)).toEqual([QUOTED_UUID]);
  });

  it('finds none in plain prose', () => {
    expect(quotedIdTokens('Refactor the authentication middleware, then run typecheck.')).toEqual([]);
  });
});

describe('isQuotedSessionId', () => {
  const tokens = quotedIdTokens(`resume ${QUOTED_UUID}`);

  it('knows a sent id whatever its case or what is stuck to it, and leaves another alone', () => {
    expect(isQuotedSessionId(QUOTED_UUID, tokens)).toBe(true);
    expect(isQuotedSessionId(QUOTED_UUID.toUpperCase(), tokens)).toBe(true);
    expect(isQuotedSessionId(`${QUOTED_UUID}'`, tokens)).toBe(true);
    expect(isQuotedSessionId(OWN_UUID, tokens)).toBe(false);
    expect(isQuotedSessionId(OWN_UUID, [])).toBe(false);
  });

  it('does not hide a real id behind a bare prefix the task mentions', () => {
    expect(isQuotedSessionId(`session_${OWN_UUID}`, quotedIdTokens('ids start with session_ here'))).toBe(false);
  });
});

describe('matchUnquotedSessionId', () => {
  it('stops when an adapter gives back an id the text does not hold', () => {
    const rewriting = vi.fn(() => QUOTED_UUID);
    expect(matchUnquotedSessionId('no id here', rewriting, [QUOTED_UUID])).toBeNull();
    expect(rewriting).toHaveBeenCalledTimes(1);
  });
});
