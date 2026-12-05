/**
 * How each agent's Knowledge Graph answer run is invoked: the flags that keep it
 * read-only, and a prompt delivery that carries an answer-sized prompt.
 *
 * Every entry here was measured against the real CLI on 2026-09-25 (a
 * 61,584-character prompt answered from its middle row; a file write and a
 * shell command refused), except where the adapter says it comes from the CLI's
 * docs. The flags matter more than they look:
 *
 * - Five adapters passed the prompt as an argument, past the Windows
 *   command-line limit, so none of them could answer a real question there.
 * - Grok's run wrote files under a user's `always-approve` config until `--deny`
 *   rules were added.
 * - Cursor's `-p` has "access to all tools, including write and shell" until
 *   `--mode ask`.
 *
 * So each is pinned: losing one flag changes nothing visible in an answer and
 * everything about what the run may do.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { answerSpy } = vi.hoisted(() => ({ answerSpy: vi.fn(async () => 'answered') }));

// Gemini's and Copilot's `answerFromContext` remove the chat they named from the
// home directory when the run ends (`~/.gemini`, `~/.copilot/session-state`). Left
// alone, every adapter this file drives would run that cleanup against the real
// home of whoever runs the suite. The module is mocked rather than spied on
// because the adapters read the home through different import shapes, and a spy
// on one export does not reach the others (see gemini-answer-stream.test.ts).
const { fakeHome } = vi.hoisted(() => ({ fakeHome: { directory: '' } }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => fakeHome.directory },
    homedir: () => fakeHome.directory,
  };
});

beforeAll(() => {
  fakeHome.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'answer-run-delivery-home-'));
});

afterAll(() => {
  fs.rmSync(fakeHome.directory, { recursive: true, force: true });
});

vi.mock('../../src/main/agent/shared/cli-answer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/shared/cli-answer')>();
  return { ...actual, runCliPrintAnswer: answerSpy };
});

import { ClaudeAdapter } from '../../src/main/agent/adapters/claude/claude-adapter';
import { CopilotAdapter } from '../../src/main/agent/adapters/copilot/copilot-adapter';
import { CursorAdapter } from '../../src/main/agent/adapters/cursor/cursor-adapter';
import { DroidAdapter } from '../../src/main/agent/adapters/droid/droid-adapter';
import { GrokAdapter } from '../../src/main/agent/adapters/grok/grok-adapter';
import { OpenCodeAdapter } from '../../src/main/agent/adapters/opencode/opencode-adapter';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { GeminiAdapter } from '../../src/main/agent/adapters/gemini/gemini-adapter';
import { KimiAdapter } from '../../src/main/agent/adapters/kimi/kimi-adapter';
import { QwenAdapter } from '../../src/main/agent/adapters/qwen-code/qwen-adapter';
import {
  AntigravityAdapter,
  extractAntigravityStreamResponse,
  formatAntigravityUserMessage,
} from '../../src/main/agent/adapters/antigravity/antigravity-adapter';
import { AiderAdapter, aiderAnswerUsage, extractAiderAnswer } from '../../src/main/agent/adapters/aider/aider-adapter';
import { GooseAdapter } from '../../src/main/agent/adapters/goose/goose-adapter';
import { OllamaAdapter } from '../../src/main/agent/adapters/ollama/ollama-adapter';
import {
  ANSWER_JSON_OUTPUT_BUDGET,
  ANSWER_STREAM_OUTPUT_BUDGET,
  extractLastTurnAnswer,
  extractStreamedAnswer,
} from '../../src/main/agent/shared/cli-answer';
import type { RunCliPrintOptions } from '../../src/main/agent/shared/cli-print';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { AgentCallUsage } from '../../src/shared/types';

type AnsweringAdapter = AgentAdapter & Required<Pick<AgentAdapter, 'answerFromContext'>>;

/**
 * Every registered adapter that can answer, read from the registry the way
 * `agent-list.ts` derives `supportsAnswerFromContext`. A cross-adapter check
 * over this list covers a new adapter the day it registers, with no edit here.
 */
const answeringAdapters: AnsweringAdapter[] = agentRegistry.list()
  .map((agentName) => agentRegistry.getOrThrow(agentName))
  .filter((adapter): adapter is AnsweringAdapter => typeof adapter.answerFromContext === 'function');

/** The options the adapter handed the runner for one answer. */
async function optionsFor(
  adapter: { answerFromContext?: (prompt: string, cliPath: string, cwd: string, model?: string | null) => Promise<string> },
  model: string | null = 'some-model',
): Promise<RunCliPrintOptions> {
  answerSpy.mockClear();
  await adapter.answerFromContext?.('THE PROMPT', '/bin/agent', '/scratch', model);
  expect(answerSpy).toHaveBeenCalledTimes(1);
  return (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
}

/**
 * The real `--output-format json` result of a one-model call, captured on CLI
 * 2.1.296 (the same fixture claude-json-result.test.ts reads). In stream-json
 * mode the CLI ends the transcript with this same record as its `result` line.
 */
const conditionCheckResult = fs.readFileSync(
  path.join(__dirname, '..', 'fixtures', 'claude-print-result-condition-check.json'),
  'utf-8',
);
const conditionCheckAnswer = 'C1: yes - The agent reply\'s final line is "Findings: applied", which matches the condition exactly.';
const conditionCheckUsage: AgentCallUsage = {
  model: 'claude-haiku-5-5',
  inputTokens: 2,
  cacheCreationInputTokens: 2402,
  cacheReadInputTokens: 535,
  outputTokens: 35,
  costUsd: 0.00050345,
};

/** The reducer the runner applies to captured stdout, which a test runs by hand. */
function extractorOf(options: RunCliPrintOptions): (stdout: string) => string {
  if (!options.extractRaw) throw new Error('the adapter handed the runner no extractRaw');
  return options.extractRaw;
}

describe('answer run flags and prompt delivery', () => {
  beforeEach(() => answerSpy.mockClear());

  it('Copilot pipes the prompt, reads JSONL, and names its session so the run can remove it', async () => {
    const options = await optionsFor(new CopilotAdapter());
    const sessionIdIndex = options.args.indexOf('--session-id');
    expect(options.args.slice(0, 5)).toEqual(['--silent', '--output-format', 'json', '--stream', 'off']);
    expect(options.args[sessionIdIndex + 1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(options.args).toContain('--no-ask-user');
    expect(options.args.slice(-2)).toEqual(['--model', 'some-model']);
    // No search offered, so no MCP config and no tool rules.
    expect(options.args).not.toContain('--additional-mcp-config');
    expect(options.promptVia ?? 'stdin').toBe('stdin');
  });

  it('Copilot searches with our server as the ONLY tool the model can see', async () => {
    // Measured on CLI 1.0.88: `--available-tools kangentic` disabled every
    // built-in (create, edit, powershell, view, web_fetch, ...) and the search
    // still ran.
    const runDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-answer-test-'));
    try {
      answerSpy.mockClear();
      const events: unknown[] = [];
      await new CopilotAdapter().answerFromContext('THE PROMPT', '/bin/copilot', '/answer-home', null, {
        retrieval: { url: 'http://127.0.0.1:1/mcp/p/answer-chat', token: 'secret' },
        onEvent: (event) => events.push(event),
        runDirectory,
      });
      const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
      const configArg = options.args[options.args.indexOf('--additional-mcp-config') + 1];
      expect(configArg).toBe(`@${path.join(runDirectory, 'copilot-answer-mcp.json')}`);
      expect(JSON.parse(fs.readFileSync(configArg.slice(1), 'utf-8'))).toEqual({
        mcpServers: { kangentic: { type: 'http', url: 'http://127.0.0.1:1/mcp/p/answer-chat', headers: { 'X-Kangentic-Token': 'secret' } } },
      });
      expect(options.args[options.args.indexOf('--available-tools') + 1]).toBe('kangentic');
      expect(options.args[options.args.indexOf('--allow-tool') + 1]).toBe('kangentic');
      expect(options.args).toContain('--disable-builtin-mcps');
      expect(options.args[options.args.indexOf('--stream') + 1]).toBe('on');
      options.onChunk?.(`${JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'Hi' } })}\n`);
      expect(events).toEqual([{ kind: 'text', text: 'Hi' }]);
    } finally {
      fs.rmSync(runDirectory, { recursive: true, force: true });
    }
  });

  it('Cursor runs in ask mode, trusted, with the prompt piped to -p', async () => {
    const options = await optionsFor(new CursorAdapter());
    expect(options.args).toEqual(['--trust', '--mode', 'ask', '--output-format', 'stream-json', '--model', 'some-model', '-p']);
    expect(options.promptVia ?? 'stdin').toBe('stdin');
  });

  it('Cursor searches through a static workspace config and a permission for our one tool', async () => {
    // Measured: ask mode refused the MCP call ("User rejected MCP") until the
    // workspace's cli.json allowed exactly this tool. The url and token are
    // environment references, so neither is written to disk.
    const answerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-answer-home-'));
    try {
      answerSpy.mockClear();
      await new CursorAdapter().answerFromContext('THE PROMPT', '/bin/cursor-agent', answerHome, null, {
        retrieval: { url: 'http://127.0.0.1:1/mcp/p/answer-chat', token: 'secret' },
        onEvent: () => undefined,
      });
      const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
      expect(options.args).toContain('--approve-mcps');
      expect(options.args).toContain('--stream-partial-output');
      expect(options.args).not.toContain('--force');
      expect(options.env).toEqual({ KANGENTIC_MCP_URL: 'http://127.0.0.1:1/mcp/p/answer-chat', KANGENTIC_MCP_TOKEN: 'secret' });
      const mcpConfig = fs.readFileSync(path.join(answerHome, '.cursor', 'mcp.json'), 'utf-8');
      expect(mcpConfig).not.toContain('secret');
      expect(JSON.parse(mcpConfig).mcpServers.kangentic).toEqual({
        url: '${env:KANGENTIC_MCP_URL}',
        headers: { 'X-Kangentic-Token': '${env:KANGENTIC_MCP_TOKEN}' },
      });
      expect(JSON.parse(fs.readFileSync(path.join(answerHome, '.cursor', 'cli.json'), 'utf-8')).permissions.allow)
        .toEqual(['Mcp(kangentic:kangentic_search)']);
    } finally {
      fs.rmSync(answerHome, { recursive: true, force: true });
    }
  });

  it('Droid pipes the prompt to exec, which is read-only by default', async () => {
    const options = await optionsFor(new DroidAdapter());
    expect(options.args).toEqual(['exec', '-o', 'text', '--model', 'some-model']);
    expect(options.promptVia ?? 'stdin').toBe('stdin');
  });

  it('Grok denies writes and shell, and reads its prompt from a file', async () => {
    const options = await optionsFor(new GrokAdapter());
    expect(options.args).toEqual([
      '--output-format', 'streaming-messages-json',
      '--deny', 'Write', '--deny', 'Edit', '--deny', 'Bash',
      '--no-subagents',
      // An answer draws on its prompt and our search, not the web or the
      // user's own cross-session memory.
      '--disable-web-search',
      '--no-memory',
      '--model', 'some-model',
    ]);
    expect(options.promptVia).toBe('file');
    expect(options.promptFileFlag).toBe('--prompt-file');
    expect(options.extractRaw).toBe(extractLastTurnAnswer);
  });

  // The search tool's environment plumbing (a run WITH retrieval) is pinned in
  // grok-adapter.test.ts; this one runs without it, so nothing touches disk.
  it('Grok streams its deltas, writes its prompt file in the run directory, and sets no environment without search', async () => {
    const grok = new GrokAdapter();
    expect(grok.answerCapabilities.streaming).toBe(true);
    expect(grok.answerCapabilities.search).toBe(true);
    const events: unknown[] = [];
    answerSpy.mockClear();
    // The answer home's trust entry and the static config block are the
    // adapter's own business; no retrieval here keeps this run off disk.
    await grok.answerFromContext('THE PROMPT', '/bin/grok', '/answer-home', null, {
      onEvent: (event) => events.push(event),
      runDirectory: '/run-directory',
    });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(options.args).toContain('--include-partial-messages');
    // The prompt file goes in the run's own directory, never the shared home.
    expect(options.promptDirectory).toBe('/run-directory');
    expect(options.cwd).toBe('/answer-home');
    // Deltas arrive in the Anthropic Messages wire format.
    options.onChunk?.(`${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } } })}\n`);
    expect(events).toEqual([{ kind: 'text', text: 'Hello' }]);
    expect(options.env).toBeUndefined();
  });

  it('OpenCode pipes the prompt to the read-only plan agent, without -q', async () => {
    const options = await optionsFor(new OpenCodeAdapter());
    expect(options.args).toEqual(['run', '--agent', 'plan', '--format', 'json', '--pure', '--model', 'some-model']);
    expect(options.promptVia ?? 'stdin').toBe('stdin');
    expect(options.env).toBeUndefined();
  });

  it('OpenCode adds our server for the one process, through its config environment variable', async () => {
    answerSpy.mockClear();
    await new OpenCodeAdapter().answerFromContext('THE PROMPT', '/bin/opencode', '/answer-home', null, {
      retrieval: { url: 'http://127.0.0.1:1/mcp/p/answer-chat', token: 'secret' },
    });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(JSON.parse(options.env?.OPENCODE_CONFIG_CONTENT ?? '{}')).toEqual({
      mcp: { kangentic: { type: 'remote', url: 'http://127.0.0.1:1/mcp/p/answer-chat', headers: { 'X-Kangentic-Token': 'secret' }, enabled: true } },
    });
  });

  it('Codex runs exec in its read-only sandbox, without the interactive approval flag or a saved session', async () => {
    const options = await optionsFor(new CodexAdapter());
    expect(options.args).toEqual(['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--model', 'some-model']);
  });

  it('Codex passes the chosen effort as its config override, one argv item, unquoted', async () => {
    answerSpy.mockClear();
    await new CodexAdapter().answerFromContext('THE PROMPT', '/bin/agent', '/scratch', 'some-model', { effort: 'low' });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(options.args).toEqual(['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--model', 'some-model', '-c', 'model_reasoning_effort=low']);
  });

  it('Gemini streams in plan mode, past the folder-trust check, under a session id it can remove', async () => {
    const options = await optionsFor(new GeminiAdapter());
    const sessionIdIndex = options.args.indexOf('--session-id');
    expect(options.args.slice(0, 5)).toEqual(['--skip-trust', '--output-format', 'stream-json', '--approval-mode', 'plan']);
    expect(options.args[sessionIdIndex + 1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(options.args.slice(-2)).toEqual(['--model', 'some-model']);
    expect(options.promptVia ?? 'stdin').toBe('stdin');
  });

  it('Qwen answers in plan mode without saving the question as a chat', async () => {
    const options = await optionsFor(new QwenAdapter());
    expect(options.args).toEqual(['--output-format', 'text', '--approval-mode', 'plan', '--chat-recording=false', '--model', 'some-model']);
  });

  it('Kimi Code has no answer run: -p reads its prompt only from argv, and an answer prompt runs past a Windows command line', () => {
    const adapter = new KimiAdapter();
    expect(adapter.answerFromContext).toBeUndefined();
    expect(adapter.answerCapabilities).toBeUndefined();
  });

  it('Antigravity sends one stream-json message on stdin in plan mode', async () => {
    const options = await optionsFor(new AntigravityAdapter());
    expect(options.args).toEqual([
      '--mode', 'plan', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', 'some-model', '--print=',
    ]);
    expect(options.promptVia ?? 'stdin').toBe('stdin');
    expect(options.prompt).toBe(formatAntigravityUserMessage('THE PROMPT'));
    const result = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } });
    expect(options.extractRaw?.(result)).toBe(extractAntigravityStreamResponse(result));
  });

  it('Antigravity reports the result event\'s usage, even when its answer comes back empty', async () => {
    // A real capture (2026-10-13): the title prompt in plan mode, which searched
    // the web, tried a shell command and ended with an empty response. The
    // result event's usage is the run's total, so the steps are not added up.
    const capture = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'antigravity-answer-title-plan-mode.jsonl'), 'utf-8');
    const onUsage = vi.fn();
    answerSpy.mockClear();
    await new AntigravityAdapter().answerFromContext('THE PROMPT', '/bin/agy', '/scratch', null, { onUsage });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(options.extractRaw?.(capture)).toBe('');
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith({
      model: null,
      inputTokens: 31_876,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 14_972,
      outputTokens: 4_524,
      costUsd: null,
    });
  });

  it('Aider asks without editing, from a message file, outside git', async () => {
    const options = await optionsFor(new AiderAdapter());
    // `--yes-always` is the flag aider/args.py defines; `--yes` was only an
    // argparse prefix of it.
    expect(options.args).toEqual(expect.arrayContaining(['--chat-mode', 'ask', '--no-git', '--no-auto-commits', '--yes-always']));
    expect(options.args).not.toContain('--yes');
    expect(options.args.slice(-2)).toEqual(['--model', 'some-model']);
    expect(options.promptVia).toBe('file');
    expect(options.promptFileFlag).toBe('--message-file');
  });

  it('every flag Aider\'s answer run sends is one the real 0.86.2 help lists', async () => {
    // Derived from the args the run actually passes, so a flag added there
    // without a check against the CLI fails here. The hand-kept list in
    // aider-capability-discovery.test.ts cannot notice a flag it does not name.
    const help = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'aider-help-0.86.2.txt'), 'utf-8');
    const options = await optionsFor(new AiderAdapter());
    const flags = options.args.filter((argument) => argument.startsWith('--'));
    expect(flags.length).toBeGreaterThan(10);
    for (const flag of flags) {
      const escaped = flag.replace(/-/g, '\\-');
      expect(help, flag).toMatch(new RegExp(`(?:^|[\\s\\[,|])${escaped}(?=[\\s\\],|])`, 'm'));
    }
  });

  it('Aider hands what the run cost to onUsage, read from its banner and token report', async () => {
    // Shaped to base_coder.py's announcement and `calculate_and_show_tokens_and_cost`;
    // both cache fields put the Cost half on its own line. Aider is not
    // installed where this was written.
    const stdout = [
      'Aider v0.86.1',
      'Main model: anthropic/claude-sonnet-4-5-20250929 with ask edit format, infinite output',
      'Weak model: anthropic/claude-haiku-4-5-20251001',
      '',
      'Two tasks changed the renderer.',
      '',
      'Tokens: 12k sent, 1.5k cache write, 3.1k cache hit, 40 received.',
      'Cost: $0.0123 message, $0.0123 session.',
    ].join('\n');
    const onUsage = vi.fn();
    answerSpy.mockClear();
    await new AiderAdapter().answerFromContext('THE PROMPT', '/bin/aider', '/scratch', null, { onUsage });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(options.extractRaw?.(stdout)).toBe('Two tasks changed the renderer.');
    expect(onUsage).toHaveBeenCalledWith({
      model: 'anthropic/claude-sonnet-4-5-20250929',
      inputTokens: 12_000,
      cacheCreationInputTokens: 1_500,
      cacheReadInputTokens: 3_100,
      outputTokens: 40,
      costUsd: 0.0123,
    });
  });

  it('Aider reports no usage when the run printed no token report', async () => {
    const onUsage = vi.fn();
    answerSpy.mockClear();
    await new AiderAdapter().answerFromContext('THE PROMPT', '/bin/aider', '/scratch', null, { onUsage });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(options.extractRaw?.('Aider v0.86.1\n\nAn answer.\n')).toBe('An answer.');
    expect(onUsage).not.toHaveBeenCalled();
  });

  it('Goose reads instructions from stdin in chat mode, which has no tools', async () => {
    const options = await optionsFor(new GooseAdapter());
    expect(options.args).toEqual(['run', '-i', '-', '--no-session', '-q', '--model', 'some-model']);
    expect(options.env).toEqual({ GOOSE_MODE: 'chat' });
  });

  it('Ollama runs the chosen model with the prompt piped, and refuses to guess one', async () => {
    const options = await optionsFor(new OllamaAdapter());
    // --hidethinking: a thinking model otherwise prints its reasoning to
    // stdout, and the runner would return it as part of the answer.
    expect(options.args).toEqual(['run', 'some-model', '--hidethinking']);
    expect(options.promptVia ?? 'stdin').toBe('stdin');

    // An effort is the `=` form of --think: a spaced level would be read as a positional.
    answerSpy.mockClear();
    await new OllamaAdapter().answerFromContext('THE PROMPT', '/bin/ollama', '/scratch', 'some-model', { effort: 'high' });
    const withEffort = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(withEffort.args).toEqual(['run', 'some-model', '--hidethinking', '--think=high']);

    answerSpy.mockClear();
    await expect(new OllamaAdapter().answerFromContext('THE PROMPT', '/bin/ollama', '/scratch', null))
      .rejects.toThrow(/choose a model for Ollama/);
    expect(answerSpy).not.toHaveBeenCalled();
  });

  it('omits the model flag everywhere when no model is passed', async () => {
    // Every adapter that can answer, not a hand-picked few: passing an empty
    // `--model` is an error in these CLIs, so the flag must be left off.
    const refusedToRun: string[] = [];
    for (const adapter of answeringAdapters) {
      answerSpy.mockClear();
      try {
        await adapter.answerFromContext('THE PROMPT', '/bin/agent', '/scratch', null);
      } catch (error) {
        // The one other honest answer to "no model": refuse to run, because the
        // CLI has no default worth guessing (Ollama would have to pull one).
        expect(String(error), `${adapter.name} refused for the wrong reason`).toMatch(/choose a model/);
        expect(answerSpy, `${adapter.name} refused and still ran`).not.toHaveBeenCalled();
        refusedToRun.push(adapter.name);
        continue;
      }
      expect(answerSpy, `${adapter.name} ran once`).toHaveBeenCalledTimes(1);
      const args = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0].args;
      expect(args, `${adapter.name} passes --model with none chosen`).not.toContain('--model');
    }
    // Pinned so the loop cannot pass by every adapter refusing: Ollama alone
    // does, and a new refuser has to be added here on purpose.
    expect(refusedToRun).toEqual(['ollama']);
    expect(answeringAdapters.length).toBeGreaterThan(refusedToRun.length);
  });

  it('removes the Copilot session it named, from the home it was given', async () => {
    // The run names its chat with --session-id and removes the folder the CLI
    // saved for it. The mocked runner plays the CLI here and saves one, so a
    // cleanup aimed at the REAL home would leave this one behind.
    let savedSessionFolder = '';
    answerSpy.mockImplementationOnce(async (options: RunCliPrintOptions) => {
      const sessionId = options.args[options.args.indexOf('--session-id') + 1];
      savedSessionFolder = path.join(os.homedir(), '.copilot', 'session-state', sessionId);
      fs.mkdirSync(savedSessionFolder, { recursive: true });
      return 'answered';
    });
    await new CopilotAdapter().answerFromContext('THE PROMPT', '/bin/copilot', '/scratch', null);
    expect(savedSessionFolder.startsWith(fakeHome.directory)).toBe(true);
    expect(fs.existsSync(savedSessionFolder)).toBe(false);
  });

  it('passes the effort level as each CLI\'s own flag, and omits it when unset', async () => {
    // Each flag probed on the real CLI's headless path: an unknown level is
    // refused BY NAME by all three, so the flag is parsed in that mode.
    const cases = [
      { adapter: new GrokAdapter(), flag: '--reasoning-effort' },
      { adapter: new CopilotAdapter(), flag: '--reasoning-effort' },
      { adapter: new AntigravityAdapter(), flag: '--effort' },
    ];
    for (const { adapter, flag } of cases) {
      expect(adapter.answerCapabilities.effort, `${adapter.name} declares effort`).toBe(true);
      expect(adapter.answerCapabilities.defaultEffort, `${adapter.name} recommends low`).toBe('low');
      answerSpy.mockClear();
      await adapter.answerFromContext('THE PROMPT', '/bin/agent', '/scratch', null, { effort: 'low' });
      const args = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0].args;
      expect(args[args.indexOf(flag) + 1], `${adapter.name} passes the level after ${flag}`).toBe('low');
      const withoutLevel = await optionsFor(adapter, null);
      expect(withoutLevel.args, `${adapter.name} omits ${flag} when unset`).not.toContain(flag);
    }
    // Antigravity's inline empty prompt must stay the last argument.
    answerSpy.mockClear();
    await new AntigravityAdapter().answerFromContext('THE PROMPT', '/bin/agy', '/scratch', null, { effort: 'low' });
    expect((answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0].args.at(-1)).toBe('--print=');
  });

  it('runs Claude without extended thinking at low, and lets a higher effort think', async () => {
    // Measured on CLI 2.1.283: Sonnet at max thought for 2,500 to 6,400 tokens
    // and got a count right that low missed; Haiku ignores effort and thinks for
    // 12 to 19 s unless pinned. So low keeps the pin and anything higher lifts it.
    const claude = new ClaudeAdapter();
    expect(claude.answerCapabilities.effort).toBe(true);
    expect(claude.answerCapabilities.defaultEffort).toBe('low');

    const run = async (effort: string | null): Promise<RunCliPrintOptions> => {
      answerSpy.mockClear();
      await claude.answerFromContext('THE PROMPT', '/bin/claude', '/scratch', 'sonnet', { effort });
      return (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    };

    const low = await run('low');
    expect(low.args[low.args.indexOf('--effort') + 1]).toBe('low');
    expect(low.env).toEqual({ MAX_THINKING_TOKENS: '0' });

    const unset = await run(null);
    expect(unset.args).not.toContain('--effort');
    expect(unset.env).toEqual({ MAX_THINKING_TOKENS: '0' });

    const high = await run('high');
    expect(high.args[high.args.indexOf('--effort') + 1]).toBe('high');
    expect(high.env?.MAX_THINKING_TOKENS).toBeUndefined();
  });

  it('runs Claude without saving the run as a resumable session', async () => {
    // Every run used to save its transcript, whole prompt included, as a new
    // project under ~/.claude/projects keyed by its one-off directory.
    const options = await optionsFor(new ClaudeAdapter());
    expect(options.args).toContain('--no-session-persistence');
  });

  it('prints Claude\'s answer as one JSON object when not streaming, and reports the call\'s usage from it', async () => {
    // How a background call's model and tokens reach its record: the non-stream
    // run asks for `--output-format json`, reads the answer and the usage out of
    // that one object, and gets a budget sized for the object's envelope.
    const onUsage = vi.fn();
    answerSpy.mockClear();
    await new ClaudeAdapter().answerFromContext('THE PROMPT', '/bin/claude', '/scratch', 'sonnet', { onUsage });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];

    expect(options.args[options.args.indexOf('--output-format') + 1]).toBe('json');
    expect(options.args).not.toContain('stream-json');
    expect(options.outputBudget).toBe(ANSWER_JSON_OUTPUT_BUDGET);

    expect(extractorOf(options)(conditionCheckResult)).toBe(conditionCheckAnswer);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(conditionCheckUsage);
  });

  it('still extracts Claude\'s non-stream answer when the caller has no usage sink', async () => {
    const options = await optionsFor(new ClaudeAdapter());
    expect(extractorOf(options)(conditionCheckResult)).toBe(conditionCheckAnswer);
  });

  it('streams Claude\'s answer as stream-json, and forwards the result line\'s usage from the transcript', async () => {
    // Stream mode keeps the usage reporting: stdout is a transcript, so the
    // answer is its last turn and the usage is on the closing `result` line.
    const onUsage = vi.fn();
    const onEvent = vi.fn();
    answerSpy.mockClear();
    await new ClaudeAdapter().answerFromContext('THE PROMPT', '/bin/claude', '/scratch', 'sonnet', { onEvent, onUsage });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];

    expect(options.args[options.args.indexOf('--output-format') + 1]).toBe('stream-json');
    expect(options.args).toContain('--include-partial-messages');
    expect(options.outputBudget).toBe(ANSWER_STREAM_OUTPUT_BUDGET);
    expect(options.onChunk).toBeTypeOf('function');

    const transcript = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'C1: yes' } } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: conditionCheckAnswer }] } }),
      conditionCheckResult.trim(),
    ].join('\n');
    expect(extractorOf(options)(transcript)).toBe(conditionCheckAnswer);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(conditionCheckUsage);
  });

  it('still extracts Claude\'s streamed answer when the caller has no usage sink', async () => {
    answerSpy.mockClear();
    await new ClaudeAdapter().answerFromContext('THE PROMPT', '/bin/claude', '/scratch', 'sonnet', { onEvent: vi.fn() });
    const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
    expect(extractorOf(options)(conditionCheckResult)).toBe(conditionCheckAnswer);
  });

  it('declares effort exactly where the run passes it on', async () => {
    // Read off the run itself rather than a list of adapters that do not take
    // effort: hand an effort level no CLI knows to every adapter that can
    // answer, and see whether it reaches the command (an argument or the
    // environment). The Settings tab shows an Effort row for every adapter that
    // DECLARES effort, so a declaration the run ignores is a control that does
    // nothing, and a run that passes it undeclared is a control that is hidden.
    // A new or existing adapter (Qwen included) is covered with no edit here.
    //
    // One adapter takes a level only for a model whose levels its discovery
    // lists (OpenCode 2's reasoning variants, per model). This probe hands it
    // neither a listed model nor a CLI version, so it reads as passing none; its
    // own tests (`opencode-adapter.test.ts`) pin the run that does.
    const effortPerListedModel = new Set(['opencode']);
    const effortProbe = 'effort-probe-level';
    for (const adapter of answeringAdapters) {
      answerSpy.mockClear();
      await adapter.answerFromContext('THE PROMPT', '/bin/agent', '/scratch', 'some-model', { effort: effortProbe });
      expect(answerSpy, `${adapter.name} ran once`).toHaveBeenCalledTimes(1);
      const options = (answerSpy.mock.calls[0] as unknown as [RunCliPrintOptions])[0];
      const passesEffort = JSON.stringify([options.args, options.env ?? {}]).includes(effortProbe);
      if (effortPerListedModel.has(adapter.name)) {
        expect(adapter.answerCapabilities?.effort, `${adapter.name} declares effort for the models that list levels`).toBe(true);
        expect(passesEffort, `${adapter.name} passes no level its discovery does not list`).toBe(false);
        continue;
      }
      expect(adapter.answerCapabilities?.effort, `${adapter.name} declares effort only if its run passes it`).toBe(passesEffort);
    }
  });
});

describe('answer extraction', () => {
  // A Grok run that read its prompt from a file: a narrating turn with the
  // read, the tool result, then the answer turn, and a result line that fuses
  // the two turns' text with no separator.
  const grokTranscript = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'text', text: 'I\'ll look up row 377 in the full table.' },
      { type: 'tool_use', name: 'read_file' },
    ] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'row 377 | MANGO-7731' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'MANGO-7731' }] } }),
    JSON.stringify({ type: 'result', result: 'I\'ll look up row 377 in the full table.MANGO-7731' }),
  ].join('\n');

  it('takes the last assistant turn for a CLI whose result fuses every turn', () => {
    expect(extractLastTurnAnswer(grokTranscript)).toBe('MANGO-7731');
    // The Claude extractor trusts the result line, which is right for Claude and
    // wrong here: it would hand the narration to the reader.
    expect(extractStreamedAnswer(grokTranscript)).toContain('look up row 377');
  });

  it('reads the response off Antigravity\'s result event, nested or flat', () => {
    const nested = [
      JSON.stringify({ event: 'init', conversation_id: 'c1' }),
      JSON.stringify({ event: 'step_update', step_update: { text_delta: 'MAN' } }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'MANGO-7731\n' } }),
    ].join('\n');
    expect(extractAntigravityStreamResponse(nested)).toBe('MANGO-7731\n');
    const flat = JSON.stringify({ event: 'result', status: 'SUCCESS', response: 'flat answer' });
    expect(extractAntigravityStreamResponse(flat)).toBe('flat answer');
    expect(extractAntigravityStreamResponse(JSON.stringify({ event: 'init' }))).toBe('');
  });

  it('keeps a multi-line prompt as one Antigravity message line', () => {
    const line = formatAntigravityUserMessage('first line\nsecond line');
    expect(line.endsWith('\n')).toBe(true);
    expect(line.trimEnd().includes('\n')).toBe(false);
    expect(JSON.parse(line).message.content[0].text).toBe('first line\nsecond line');
  });

  // Aider publishes no stdout of an answer run, so the Aider cases below stay
  // shaped to its source. The last one replays a published history run instead.
  it('strips Aider\'s status lines around the answer', () => {
    const stdout = [
      'Aider v0.86.1',
      'Main model: gpt-5 with ask edit format',
      'Git repo: none',
      'Repo-map: disabled',
      '',
      'Two tasks changed the renderer, #561 and #573.',
      '',
      'Tokens: 12k sent, 40 received. Cost: $0.01 message, $0.01 session.',
    ].join('\n');
    expect(extractAiderAnswer(stdout)).toBe('Two tasks changed the renderer, #561 and #573.');
  });

  it('keeps an answer\'s own lines that look like Aider\'s, trimming only the banner and the token line', () => {
    // Synthetic: Aider is not installed where this was written. An Ask answer
    // about costs writes "Cost:" lines of its own, which the old per-line
    // filter dropped.
    const answer = [
      'Model: Sonnet ran most of #529.',
      'Cost: $136.74 across three sessions.',
      'Tokens: about 2.9 billion, most of them cached.',
    ].join('\n');
    const stdout = [
      'Aider v0.86.1',
      'Main model: gpt-5 with ask edit format',
      '',
      answer,
      '',
      'Tokens: 12k sent, 3.1k cache hit, 40 received. Cost: $0.01 message, $0.01 session.',
    ].join('\n');
    expect(extractAiderAnswer(stdout)).toBe(answer);
  });

  it('trims a token report whose Cost half is on a line of its own', () => {
    // base_coder.py joins the two halves with a newline when both cache fields
    // are present; the old trim kept that Cost line as part of the answer.
    const stdout = [
      'Aider v0.86.1',
      '',
      'Two tasks changed the renderer.',
      '',
      'Tokens: 12k sent, 1.5k cache write, 3.1k cache hit, 40 received.',
      'Cost: $0.01 message, $0.01 session.',
    ].join('\n');
    expect(extractAiderAnswer(stdout)).toBe('Two tasks changed the renderer.');
  });

  it('keeps an answer that ends on a Cost line of its own words', () => {
    const answer = 'Spend so far:\nCost: $0.10 message, $0.20 session.';
    expect(extractAiderAnswer(`Aider v0.86.1\n\n${answer}\n`)).toBe(answer);
  });

  it('reads a published Aider run with the history\'s quoting taken off', () => {
    // The last run of aider-published-chat-history.md, a `--msg /ask` (see its
    // .source.md). `tool_output` writes the same text to stdout and to the
    // history, so these are stdout's lines, less the logged command line and
    // the `####` lines Aider writes only to the history. A history is not a
    // stdout capture: Aider publishes no such capture.
    const history = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'aider-published-chat-history.md'), 'utf-8');
    const stdout = history
      .slice(history.lastIndexOf('# aider chat started at'))
      .split('\n')
      .filter((line) => !line.startsWith('#') && !line.startsWith('> /home/dev'))
      .map((line) => line.replace(/^> /, ''))
      .join('\n');
    expect(extractAiderAnswer(stdout)).toMatch(/^Je vais bien, merci de demander ! .* pourriez avoir\.$/);
    expect(aiderAnswerUsage(stdout)).toEqual({
      model: 'claude-3-5-sonnet-20240620',
      inputTokens: 66,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      outputTokens: 38,
      costUsd: 0.00077,
    });
  });

  it('takes an older Models line for banner, as Aider\'s published history writes it', () => {
    const stdout = 'Models: gpt-4o with diff edit format, weak model gpt-4o-mini\nThe answer.\nTokens: 500 sent, 20 received.';
    expect(extractAiderAnswer(stdout)).toBe('The answer.');
    expect(aiderAnswerUsage(stdout)?.model).toBe('gpt-4o');
  });
});
