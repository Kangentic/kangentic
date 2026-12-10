import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildHermesCommand } from '../../src/main/agent/adapters/hermes/command-builder';
import { HermesAdapter, parseHermesEffortLevels } from '../../src/main/agent/adapters/hermes/hermes-adapter';
import { HermesProgramStatusParser } from '../../src/main/agent/adapters/hermes/program-status-parser';
import { identifyHermesUserSetupFailure } from '../../src/main/agent/adapters/hermes/startup-failure';
import { EventType, IdleReason, PromptReason } from '../../src/shared/types';

const TOKEN = 'hermes-synthetic-fixture-token';
const SESSION = 'local-' + '3'.repeat(64);
const launch = {
  agentPath: 'hermes',
  taskId: 'task',
  cwd: '/worktree',
  shell: 'bash',
  permissionMode: 'default' as const,
};

function status(state: string, kind?: string, app = 'hermes'): string {
  return `\x1b]7501;state=${state}:app=${app}${kind ? ':kind=' + kind : ''}\x1b\\`;
}

function resumeFrame(token = TOKEN, session = SESSION, profile = 'default'): string {
  const argv = ['hermes', '-p', profile, '--cli', '--resume', session].map((word) => Buffer.from(word).toString('base64')).join(',');
  const body = `pid=42:time=1234:argv=${argv}`;
  const mac = createHash('sha256').update(body + ':' + token, 'ascii').digest('hex');
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

describe('Hermes terminal protocol', () => {
  it('replays the sanitized classic CLI capture', () => {
    const capture = JSON.parse(fs.readFileSync(new URL('../fixtures/hermes-0.23.6-pty-capture.txt', import.meta.url), 'utf8')) as {
      token: string; sessionId: string; frames: string[];
    };
    const result = new HermesProgramStatusParser(capture.token).parseTelemetry(capture.frames.join(''));
    expect(result?.agentSessionId).toBe(`${capture.sessionId}@fixture-profile`);
    expect(result?.events?.map((event) => event.type)).toEqual([
      EventType.Prompt, EventType.Idle, EventType.Prompt, EventType.Interrupted,
    ]);
  });

  it('authenticates the exact conversation before accepting turn status', () => {
    const parser = new HermesProgramStatusParser(TOKEN);
    expect(parser.parseTelemetry(resumeFrame('other-token') + status('working') + status('done'))).toBeNull();
    expect(parser.parseTelemetry('Session: ' + SESSION)).toBeNull();
    const frame = resumeFrame();
    expect(parser.parseTelemetry(frame.slice(0, 4))).toBeNull();
    expect(parser.parseTelemetry(frame.slice(4, -1))).toBeNull();
    expect(parser.parseTelemetry(frame.slice(-1))).toMatchObject({ agentSessionId: SESSION });
    expect(parser.parseTelemetry(status('working', undefined, 'goose'))).toBeNull();
    expect(parser.parseTelemetry(status('done'))).toBeNull();
  });

  it('keeps signed identity and turn status in order across every split point', () => {
    const stream = status('working') + resumeFrame() + status('done') + status('working') + status('done');
    for (let cut = 0; cut <= stream.length; cut += 1) {
      const parser = new HermesProgramStatusParser(TOKEN);
      const results = [stream.slice(0, cut), stream.slice(cut)].map((chunk) => parser.parseTelemetry(chunk));
      expect(results.flatMap((result) => result?.agentSessionId ?? []), `split at ${cut}`).toEqual([SESSION]);
      expect(results.flatMap((result) => result?.events?.map((event) => event.type) ?? []), `split at ${cut}`)
        .toEqual([EventType.Prompt, EventType.Idle]);
    }
  });

  it('rejects a signed frame embedded in a cut-off OSC frame and recovers at the next frame', () => {
    const parser = new HermesProgramStatusParser(TOKEN);
    expect(parser.parseTelemetry('\x1b]7501;state=working:app=hermes' + resumeFrame() + status('working')))
      .toBeNull();
    expect(parser.parseTelemetry(resumeFrame() + status('working'))).toMatchObject({
      agentSessionId: SESSION, events: [{ type: EventType.Prompt }],
    });
  });

  it('advances exactly once after a successful turn and surfaces permission waits', () => {
    const parser = new HermesProgramStatusParser(TOKEN);
    parser.parseTelemetry(resumeFrame());
    const telemetry = parser.parseTelemetry(
      status('working') + status('blocked', 'permission') + status('working') + status('done') + status('done'),
    );
    expect(telemetry?.events).toMatchObject([
      { type: EventType.Prompt, detail: PromptReason.PtyActivity },
      { type: EventType.Idle, detail: IdleReason.Permission, waitKind: 'approval' },
      { type: EventType.Prompt, detail: PromptReason.PtyActivity },
      { type: EventType.Idle },
    ]);
    expect(telemetry?.events?.at(-1)?.detail).toBeUndefined();
  });

  it.each(['idle', 'error'])('never advances on %s after working', (state) => {
    const parser = new HermesProgramStatusParser(TOKEN);
    const telemetry = parser.parseTelemetry(resumeFrame() + status('working') + status(state) + status('done'));
    expect(telemetry?.events?.map((event) => event.type)).toEqual([EventType.Prompt, EventType.Interrupted]);
  });

  it('stops reporting completion after a signed conversation switch', () => {
    const parser = new HermesProgramStatusParser(TOKEN);
    expect(parser.parseTelemetry(resumeFrame(TOKEN, SESSION, 'personal'))?.agentSessionId).toBe(`${SESSION}@personal`);
    parser.parseTelemetry(status('working'));
    const switched = resumeFrame(TOKEN, 'local-' + '4'.repeat(64), 'personal');
    expect(parser.parseTelemetry(switched + status('done'))?.events?.map((event) => event.type)).toEqual([EventType.Interrupted]);
    expect(parser.parseTelemetry(status('working') + status('done'))).toBeNull();
  });
});

describe('Hermes commands', () => {
  it('uses the proven chat path, with no creation overrides when resuming', () => {
    expect(buildHermesCommand({ ...launch, permissionMode: 'bypassPermissions', model: 'provider/model' }, 'high'))
      .toBe('hermes chat --cli --yolo --model=provider/model --reasoning high');
    expect(buildHermesCommand({ ...launch, resume: true, sessionId: `${SESSION}@personal`, prompt: '-q literally' }, 'high'))
      .toBe(`hermes chat --cli --profile personal --resume ${SESSION} --query='-q literally'`);
    expect(() => buildHermesCommand({ ...launch, resume: true, sessionId: 'local-' + '3'.repeat(16) }))
      .toThrow('valid session ID');
    expect(() => buildHermesCommand({ ...launch, nonInteractive: true })).toThrow('requires an interactive session');
  });

  it('starts a fresh session in Kangentic\'s profile, and resumes one in the profile it recorded', () => {
    expect(buildHermesCommand({ ...launch, permissionMode: 'bypassPermissions' }, undefined, undefined, 'kangentic'))
      .toBe('hermes chat --cli --profile kangentic --yolo');
    // A conversation never changes profile: one started before the profile existed resumes in its own.
    expect(buildHermesCommand({ ...launch, resume: true, sessionId: `${SESSION}@personal` }, undefined, undefined, 'kangentic'))
      .toBe(`hermes chat --cli --profile personal --resume ${SESSION}`);
  });

  it('names the session\'s caller for the profile plugin, only when Kangentic\'s MCP server is on', () => {
    const adapter = new HermesAdapter();
    const mcp = { mcpServerEnabled: true, mcpServerUrl: 'http://127.0.0.1:41234/mcp/proj-1/session-a', mcpServerToken: 'token' };
    expect(adapter.buildEnv({ ...launch, ...mcp }).KANGENTIC_MCP_CALLER).toBe('proj-1/session-a');
    expect(adapter.buildEnv({ ...launch, ...mcp, mcpServerEnabled: false }).KANGENTIC_MCP_CALLER).toBeUndefined();
    expect(adapter.buildEnv(launch).KANGENTIC_MCP_CALLER).toBeUndefined();
  });

  it('types its exit sequence into every close, since the gateway keeps a dropped client\'s turn running', () => {
    const adapter = new HermesAdapter();
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(adapter.closeLeavesTurnRunning()).toBe(true);
      expect(adapter.consoleCloseIsGraceful?.(platform) ?? false).toBe(false);
    }
    expect(adapter.kangenticMcp).toBe('caller-in-arguments');
    // Nothing set up yet: no failure to report.
    expect(adapter.kangenticMcpBlockedReason()).toBeNull();
  });

  it('writes the exact multiline prompt to a private launch file and releases it by session', () => {
    const adapter = new HermesAdapter();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-hermes-'));
    try {
      const prompt = 'Literal example:\n\' " $(example) `example`';
      const command = adapter.buildCommand({ ...launch, prompt, ptySessionId: 'first', eventsOutputPath: path.join(root, 'events.jsonl') });
      const queryFile = path.join(root, 'hermes-query.txt');
      expect(command).toContain('--query-file ');
      expect(fs.readFileSync(queryFile, 'utf8')).toBe(prompt);
      adapter.removeHooks(root, 'other');
      expect(fs.existsSync(queryFile)).toBe(true);
      adapter.removeHooks(root, 'first');
      expect(fs.existsSync(queryFile)).toBe(false);
      const env = adapter.buildEnv(launch);
      expect(env.TERMINAL_CWD).toBe(launch.cwd);
      expect(env.OSC7577_TOKEN).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(adapter.buildEnv(launch).OSC7577_TOKEN).not.toBe(env.OSC7577_TOKEN);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('names the launch terminal background so Hermes sends no OSC 11 query', () => {
    const adapter = new HermesAdapter();
    try {
      vi.stubEnv('HERMES_TUI_BACKGROUND', '#ff0000');
      expect(adapter.buildEnv(launch).HERMES_TUI_BACKGROUND).toBe('#0c0c0c');
      expect(adapter.buildEnv({ ...launch, terminalBackground: '#FAFAFA' }).HERMES_TUI_BACKGROUND).toBe('#FAFAFA');
      expect(adapter.buildEnv({ ...launch, terminalBackground: '#fff' }).HERMES_TUI_BACKGROUND).toBe('#fff');
      expect(adapter.buildEnv({ ...launch, terminalBackground: '#ffffff80' }).HERMES_TUI_BACKGROUND).toBe('#0c0c0c');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reads the actual wrapped reasoning help and resume refusal', () => {
    expect(parseHermesEffortLevels('  --reasoning LEVEL     Reasoning effort for this session: none, minimal, low,\n                        medium, high, xhigh, max, or ultra. Overrides agent.'))
      .toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(parseHermesEffortLevels('--model MODEL     Select a model.')).toEqual([]);
    expect(identifyHermesUserSetupFailure("It looks like Hermes isn't configured yet")).toMatchObject({ failure: 'login_required' });
    expect(identifyHermesUserSetupFailure("Error: Resume retains gateway session policy; creation overrides are unsupported on resume. -m/--model differs from this session's launch: resume without it and use /model after resuming to switch."))
      .toMatchObject({ failure: 'bad_configuration' });
  });
});
