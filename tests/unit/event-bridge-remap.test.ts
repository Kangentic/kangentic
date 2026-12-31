/**
 * Unit tests for the setTypeWhen / setTypeWhenDetailContains directives in
 * event-bridge.js, covering the background-shell event type changes for
 * run_in_background / KillBash tracking AND the foreground Agent/Task
 * completion that must NEVER be mis-mapped to a background-shell event.
 *
 * event-bridge.js is a standalone Node script that runs in ~100ms vs the
 * E2E tier's ~3-5s Electron launch, so these run as fast unit tests that
 * feed real-shape Claude hook payloads on stdin and assert the emitted
 * event `type` / `detail`.
 *
 * Directives are built with the same typed builders the Claude adapter uses
 * (src/main/agent/shared/directive-builders.ts), so the tested wire format
 * matches what hook-manager.ts actually emits.
 *
 * Covered scenarios:
 * - PreToolUse: run_in_background -> background_shell_start; KillBash -> background_shell_end
 * - PostToolUse: Agent/Task completion (status:"completed") stays tool_end (NOT bg-shell end)
 * - PostToolUse: backgrounded Bash launch promotes with the real `shellId`
 * - setTypeWhen is tool-scoped (whenTool) and shell-safe (base64 payload)
 *
 * Real Claude Code hook payload shapes are used throughout.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AgentTool, EventType } from '../../src/shared/types';
import { buildHooks } from '../../src/main/agent/adapters/claude';
import { buildHooks as buildGeminiHooks } from '../../src/main/agent/adapters/gemini';
import { appendBackgroundStop, extractTool, extractToolId, extractSubagentId, extractDetail, extractHolderTimeout, extractShellOutputPath, extractToolUrls, markCommandDetail, markSubagentLaunch, setToolWhen, setTypeWhen, setTypeWhenDetailContains, setTypeWhenDetailMatches } from '../../src/main/agent/shared/directive-builders';

const BRIDGE = path.resolve(__dirname, '../../src/main/agent/event-bridge.js');

let tmpDir: string;
let outputFile: string;

function runBridge(stdinContent: string, args: string[]): void {
  execFileSync(process.execPath, [BRIDGE, ...args], {
    input: stdinContent,
    timeout: 5000,
  });
}

function readEvent(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(outputFile, 'utf-8').trim());
}

/** True when the bridge appended at least one event (file exists, non-empty). */
function outputEmitted(): boolean {
  return fs.existsSync(outputFile) && fs.readFileSync(outputFile, 'utf-8').trim().length > 0;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evtbridge-remap-'));
  outputFile = path.join(tmpDir, 'events.jsonl');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** The exact directive set Claude's PreToolUse hook wires (built via the
 *  same typed builders hook-manager.ts uses). */
const PRETOOLUSE_DIRECTIVES = [
  extractTool('tool_name'),
  // Correlation id for matching this start to its PostToolUse end. Top-level
  // first (canonical Claude shape), nested fallback for CLI-version skew.
  extractToolId(['tool_use_id']),
  extractToolId(['tool_use_id'], { nested: 'tool_input' }),
  // The agent that ran the tool, when it is not the main agent.
  extractSubagentId(['agent_id']),
  // shell_id first so KillBash + future shell-aware events surface
  // their identity. Falls through to file_path/command/etc otherwise.
  extractDetail(['shell_id', 'file_path', 'command', 'query', 'pattern', 'url', 'description'], { nested: 'tool_input' }),
  setTypeWhen({ whenTool: 'Bash', nested: ['tool_input', 'run_in_background'], equals: 'true', to: EventType.BackgroundShellStart }),
  // That start's detail is the command, which can have a shell id's shape.
  markCommandDetail({ whenTool: 'Bash', nested: ['tool_input', 'command'] }),
  setTypeWhen({ field: 'tool_name', equals: 'KillBash', to: EventType.BackgroundShellEnd }),
  // The calls that start a subagent, so only their own approval lets a
  // subagent's start close a permission prompt.
  markSubagentLaunch(['Agent', 'Task']),
];

/** The exact directive set Claude's PostToolUse hook wires after the
 *  tool-blind-remap fix. Note: NO status-based remap (those mis-mapped
 *  Agent completions), and the bg-shell id field list is camelCase-first.
 *  The remap keys on the EXTRACTED shell-id detail (not run_in_background) so
 *  a foreground Bash that Claude auto-backgrounds on TIMEOUT - which never
 *  carries run_in_background:true but DOES carry an assigned shell id in
 *  tool_response - still promotes to background_shell_start (#187). */
const POSTTOOLUSE_DIRECTIVES = [
  extractTool('tool_name'),
  extractToolId(['tool_use_id']),
  extractToolId(['tool_use_id'], { nested: 'tool_response' }),
  extractSubagentId(['agent_id']),
  extractDetail(['shellId', 'shell_id', 'backgroundTaskId', 'bash_id'], { nested: 'tool_response' }),
  // Monitor is a background-wait tool whose id field is `taskId`. Scoped to
  // Monitor because `taskId` is generic enough that a tool-blind extraction
  // would repeat the Agent-completion mis-map this file's T1 case guards.
  extractDetail(['taskId'], { nested: 'tool_response', whenTool: 'Monitor' }),
  // A Monitor's own limit, so an end notice the CLI rewords cannot hold it open.
  extractHolderTimeout('timeoutMs', { whenTool: 'Monitor', nested: 'tool_response', unlessField: 'persistent' }),
  // Where Claude writes the command's output.
  extractShellOutputPath('backgroundOutputPath', { nested: 'tool_response' }),
  // A published artifact's link, for the task's Artifacts (#1056).
  extractToolUrls({
    toolField: 'tool_name',
    tools: ['Artifact'],
    responsePath: ['tool_response'],
    actionPath: ['tool_input', 'action'],
    actions: ['publish'],
    allowNoAction: true,
    titlePath: ['tool_input', 'title'],
    // The first link is the artifact; a later one can be the type it was made from.
    limit: 1,
  }),
  setTypeWhenDetailMatches('^[\\w-]{1,64}$', EventType.BackgroundShellStart),
  appendBackgroundStop({ toolField: 'tool_name', tools: ['TaskStop'], when: [], unless: [], idSources: [{ path: ['tool_input', 'task_id'] }] }),
];

/**
 * The directive tokens of a bridge command. `buildBridgeCommand` emits
 * `node "<bridge>" "<events>" <eventType> <directive>...`, and the mock paths
 * below carry no spaces, so everything past the first four tokens is a
 * directive in wire order.
 */
function directivesOf(command: string): string[] {
  return command.split(' ').slice(4);
}

describe('directive copies stay in sync with the real hook wiring', () => {
  // The two directive arrays above are hand-copied from hook-manager.ts. That
  // seam is the reason this whole suite can go green while exercising a stale
  // directive list, so assert the copies against what buildHooks actually
  // emits.
  //
  // The comparison is EXACT (ordered equality), not containment. A per-directive
  // `toContain` loop only catches a directive that was removed or altered
  // upstream; it is blind to one ADDED upstream and never mirrored here - which
  // is precisely the change that introduced the Monitor extractor. Under
  // containment the copy could silently drift into a stale subset while every
  // T-numbered case below kept passing against it. Equality also pins ORDER,
  // which is load-bearing: extractDetail is first-extraction-wins, and the
  // extractors must precede the setTypeWhenDetailMatches that classifies on the
  // resolved detail.
  const realHooks = buildHooks('/mock/event-bridge.js', '/mock/events.jsonl', {});

  it('PreToolUse copy matches the shipped directive set exactly, in order', () => {
    const command = realHooks.PreToolUse[realHooks.PreToolUse.length - 1].hooks[0].command;
    expect(directivesOf(command)).toEqual(PRETOOLUSE_DIRECTIVES);
  });

  it('PostToolUse copy matches the shipped directive set exactly, in order', () => {
    const command = realHooks.PostToolUse[realHooks.PostToolUse.length - 1].hooks[0].command;
    expect(directivesOf(command)).toEqual(POSTTOOLUSE_DIRECTIVES);
  });

  it('a tool-scoped extraction encodes as its own kind, so a stale bridge no-ops instead of extracting tool-blindly', () => {
    // event-bridge.js is an unbundled external script and has shipped stale
    // before. An older copy IGNORES an unknown payload field but REJECTS an
    // unknown kind via its `default` arm. Encoding the scoped form as a plain
    // `extractDetail` would therefore make a stale bridge extract `taskId` for
    // EVERY tool - silently reviving the defect commit 4f0ec66f fixed. The
    // separate kind turns that corruption into a harmless no-op.
    const kindOf = (directive: string): string => directive.slice(0, directive.indexOf(':'));

    expect(kindOf(extractDetail(['taskId'], { nested: 'tool_response', whenTool: 'Monitor' })))
      .toBe('extractDetailWhenTool');
    // Unscoped call sites are unchanged, so no existing directive is affected.
    expect(kindOf(extractDetail(['shellId'], { nested: 'tool_response' }))).toBe('extractDetail');
  });
});

describe('event-bridge background-shell events (PreToolUse)', () => {
  it('retypes tool_start to background_shell_start when tool_input.run_in_background is true', () => {
    // Real-shape Claude Code PreToolUse hook payload for a backgrounded
    // Bash invocation. The Bash-scoped setTypeWhen fires on run_in_background.
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: {
        command: 'npx playwright test --project=ui',
        description: 'Run UI tests in the background',
        run_in_background: true,
      },
    });

    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.tool).toBe('Bash');
    // extractDetail still extracts the command because extractDetail and
    // setTypeWhen operate on the same object without interfering.
    expect(emitted.detail).toBe('npx playwright test --project=ui');
  });

  it('does NOT retype when run_in_background is absent (foreground Bash)', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'ls -la', description: 'List files' },
    });

    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_start');
    expect(emitted.tool).toBe('Bash');
    expect(emitted.detail).toBe('ls -la');
  });

  it('does NOT retype when run_in_background is false', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'git status', run_in_background: false },
    });

    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_start');
    expect(emitted.tool).toBe('Bash');
  });

  it('retypes tool_start to background_shell_end for KillBash', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'KillBash',
      tool_input: { shell_id: 'bash_1' },
    });

    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_end');
    expect(emitted.tool).toBe('KillBash');
    // shell_id is extracted as detail so the engine can match it
    // against tracked background shell ids (Set-based path).
    expect(emitted.detail).toBe('bash_1');
  });

  it('extracts shell_id as detail when KillBash payload includes it', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'KillBash',
      tool_input: { shell_id: 'bash_42' },
    });
    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_end');
    expect(emitted.detail).toBe('bash_42');
  });

  it('falls through to command when shell_id is absent (foreground Bash)', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'ls -la', description: 'List files' },
    });
    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('tool_start');
    // shell_id absent, falls through to command
    expect(emitted.detail).toBe('ls -la');
  });

  it('tool-scopes run_in_background to Bash: a KillBash carrying it still ends, never starts', () => {
    // A KillBash with an incidental run_in_background:true. The
    // run_in_background setTypeWhen is gated on whenTool:'Bash', so it does NOT
    // fire for KillBash; the tool_name=KillBash rule does -> end. This is
    // the structural protection against tool-blind remaps.
    const stdinContent = JSON.stringify({
      tool_name: 'KillBash',
      tool_input: { shell_id: 'bash_1', run_in_background: true },
    });

    runBridge(stdinContent, [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_end');
    expect(emitted.tool).toBe('KillBash');
    expect(emitted.detail).toBe('bash_1');
  });
});

describe('event-bridge tool completions (PostToolUse)', () => {
  it('T1: a foreground Agent/Task completion (status:"completed") stays tool_end, never background_shell_end', () => {
    // THE BUG: a tool-blind status remap mapped this to background_shell_end,
    // draining a real bg-shell count -> premature idle / false "task done".
    // The Agent tool reports status:"completed" in tool_response on normal
    // foreground completion; it must remain a plain tool_end.
    const stdinContent = JSON.stringify({
      tool_name: 'Agent',
      tool_input: { description: 'Explore prompt template code', subagent_type: 'Explore' },
      tool_response: { status: 'completed', content: '...summary...' },
      tool_use_id: 'toolu_agent_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.tool).toBe('Agent');
  });

  it('T2: a backgrounded Bash launch promotes with the real camelCase shellId', () => {
    // PostToolUse for Bash(run_in_background:true). tool_response carries
    // the assigned shell id as `shellId` (camelCase). The bridge emits a
    // second background_shell_start with that id so the engine promotes the
    // anonymous slot (from PreToolUse) to a named slot -> count stays 1.
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npx playwright test --project=electron', run_in_background: true },
      tool_response: { shellId: 'bash_1', exitCode: null },
      tool_use_id: 'toolu_bash_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.tool).toBe('Bash');
    expect(emitted.detail).toBe('bash_1');
  });

  it('T3: a foreground Bash completion stays tool_end with no spurious detail', () => {
    // Foreground Bash: tool_response has output/exitCode/killed, no shellId,
    // no status. The PostToolUse directive set has no command fallback, so
    // detail stays undefined and the type stays tool_end.
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      tool_response: { stdout: 'file1\nfile2', exitCode: 0, killed: false },
      tool_use_id: 'toolu_bash_fg',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.tool).toBe('Bash');
    expect(emitted.detail).toBeUndefined();
  });

  it('T4: a BashOutput poll completion (status:"completed") stays tool_end, never background_shell_end', () => {
    // BashOutput polling a still-running shell can report status:"completed".
    // It must NOT decrement the engine's count - real termination is owned
    // by the process-tree watcher and KillBash, not a status remap.
    const stdinContent = JSON.stringify({
      tool_name: 'BashOutput',
      tool_input: { bash_id: 'bash_1' },
      tool_response: { status: 'completed', stdout: 'done', exitCode: 0 },
      tool_use_id: 'toolu_bashoutput_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.tool).toBe('BashOutput');
  });

  it('T5: older-CLI snake_case shell_id still promotes (field fallback)', () => {
    // Version skew: an older Claude CLI emits tool_response.shell_id
    // (snake_case). The multi-candidate field list still extracts it.
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'sleep 60', run_in_background: true },
      tool_response: { shell_id: 'bash_1' },
      tool_use_id: 'toolu_bash_old',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.detail).toBe('bash_1');
  });

  it('T6: a foreground Bash auto-backgrounded on TIMEOUT promotes via the shell id, with NO run_in_background (#187)', () => {
    // Empirical shape from session 3fc0dca7, events.jsonl line 20: a
    // foreground `npx playwright test --project=electron` exceeded Claude
    // Code's 10-min Bash ceiling and was auto-promoted to a background shell.
    // Its PostToolUse tool_input has NO run_in_background, but tool_response
    // carries the assigned shell id `bjosycg6w`. The old run_in_background
    // remap missed this and false-idled the task; keying on the extracted
    // shell-id detail promotes it to background_shell_start.
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'npx playwright test --project=electron' },
      tool_response: { shellId: 'bjosycg6w' },
      tool_use_id: 'toolu_01JLj1ZAx1vs4d1qbAP3J7t1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.tool).toBe('Bash');
    expect(emitted.detail).toBe('bjosycg6w');
    expect(emitted.toolId).toBe('toolu_01JLj1ZAx1vs4d1qbAP3J7t1');
  });

  it('T6b: a launch carries the output path Claude reported, whole or not at all', () => {
    // A real PostToolUse payload from Claude Code 2.1.358, with names and ids replaced.
    const captured = fs.readFileSync(path.resolve(__dirname, '../fixtures/claude-posttooluse-background-output-path.jsonl'), 'utf8').trim();
    const payload = JSON.parse(captured) as { tool_response: { backgroundOutputPath: string } };
    runBridge(captured, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.detail).toBe('be9prqggh');
    expect(emitted.shellOutputPath).toBe(payload.tool_response.backgroundOutputPath);
    expect(emitted.shellOutputPath).toMatch(/\\claude\\[0-9a-f]{16}\\.+\\tasks\\be9prqggh\.output$/);

    // Cut to the field cap, a path would name another file.
    fs.rmSync(outputFile);
    payload.tool_response.backgroundOutputPath = `C:\\${'a'.repeat(2000)}\\tasks\\be9prqggh.output`;
    runBridge(JSON.stringify(payload), [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);
    expect(readEvent().type).toBe('background_shell_start');
    expect(readEvent().shellOutputPath).toBeUndefined();
  });

  it('T7: a Monitor launch promotes via tool_response.taskId, so its wait is a tracked hold', () => {
    // Empirical shape from session 63927ff2 (transcript line 829): Monitor
    // returns a handle in ~300ms and PostToolUse fires immediately, while the
    // real wait continues for up to timeoutMs. Untracked, the whole wait read
    // as idle - the board said "needs you" while the agent was still working.
    // The id field is `taskId`, which matches none of the shell-id candidates.
    const stdinContent = JSON.stringify({
      tool_name: 'Monitor',
      tool_input: { command: 'until grep -q "ready" ./rig.log; do sleep 2; done' },
      tool_response: { taskId: 'bunv416j8', timeoutMs: 300000, persistent: false },
      tool_use_id: 'toolu_015TCG837RMCTi9aoGaXNSP8',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.tool).toBe('Monitor');
    expect(emitted.detail).toBe('bunv416j8');
    // The toolId is what lets the engine close Monitor's still-pending
    // foreground tool as it converts to a background holder.
    expect(emitted.toolId).toBe('toolu_015TCG837RMCTi9aoGaXNSP8');
    // Its own limit rides the start, so it ends then whatever its end notice says.
    expect(emitted.expiresAfterMs).toBe(300000);
  });

  it('T7b: a persistent Monitor reports no limit, since it runs until stopped', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Monitor',
      tool_input: { command: 'tail -f server.log' },
      tool_response: { taskId: 'bpersist1', timeoutMs: 300000, persistent: true },
      tool_use_id: 'toolu_monitor_persistent',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.expiresAfterMs).toBeUndefined();
  });

  it('T7c: another tool carrying an incidental timeoutMs reports no limit', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: 'sleep 60', run_in_background: true },
      tool_response: { shellId: 'bash_1', timeoutMs: 1000 },
      tool_use_id: 'toolu_bash_timeout_field',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    expect(readEvent().expiresAfterMs).toBeUndefined();
  });

  it('T8: a non-Monitor tool carrying an incidental tool_response.taskId stays tool_end', () => {
    // The reason the taskId extraction is tool-scoped. `taskId` is a generic
    // field name; a tool-blind extraction here would feed the id-shape remap
    // and re-create the Agent-completion defect T1 guards, inflating bg-shell
    // counts and pinning the session thinking.
    const stdinContent = JSON.stringify({
      tool_name: 'Agent',
      tool_input: { description: 'Explore prompt template code', subagent_type: 'Explore' },
      tool_response: { taskId: 'a1b2c3d4e', status: 'completed', content: '...summary...' },
      tool_use_id: 'toolu_agent_taskid_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.detail).toBeUndefined();
  });

  it('T9: a Monitor whose tool_response has no taskId emits a plain tool_end, never a detail-less shell start', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Monitor',
      tool_input: { command: 'until grep -q "ready" ./rig.log; do sleep 2; done' },
      tool_response: { error: 'Monitor could not start' },
      tool_use_id: 'toolu_monitor_nostart_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.detail).toBeUndefined();
  });

  it('T10: a Monitor tool_response carrying BOTH shellId and a different taskId resolves via the shell-id extractor (list-position tie-break is load-bearing)', () => {
    // extractDetail is first-extraction-wins BY LIST POSITION: once one
    // extractDetail directive sets event.detail, every later one (including
    // the Monitor-scoped extractor) is a no-op. hook-manager.ts's comment on
    // this chain is explicit that the shell-id extractor firing before the
    // Monitor extractor is NOT what makes T7 safe day-to-day - a real
    // Monitor tool_response never carries a shellId-shaped field, so the two
    // extractors don't normally compete. This payload is synthetic
    // specifically to force that collision and pin which one wins WHEN they
    // do: list order is the tie-break. If the two extractDetail calls were
    // ever swapped, this same payload would silently resolve to the taskId
    // instead of the shellId.
    const stdinContent = JSON.stringify({
      tool_name: 'Monitor',
      tool_input: { command: 'until grep -q "ready" ./rig.log; do sleep 2; done' },
      tool_response: { shellId: 'bshellwin1x', taskId: 'btaskloser2x', timeoutMs: 300000 },
      tool_use_id: 'toolu_monitor_dualid_1',
    });

    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    // The type assertion documents the full emitted shape (matching T7's
    // style) but does not itself discriminate the tie-break: 'btaskloser2x'
    // also matches the shell-id-shaped pattern, so type stays
    // background_shell_start either way. `detail` below is the assertion
    // that actually distinguishes the two orders.
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.detail).toBe('bshellwin1x');
  });

  it('does not crash on empty stdin, even with the Monitor whenTool-scoped extractor live in the directive chain', () => {
    // A hook can fire with empty or malformed (non-JSON) stdin - ctx stays
    // null either way (see event-bridge.js's try/catch around JSON.parse).
    // The Monitor extractor's whenTool guard reads ctx.tool_name; without the
    // `!ctx ||` short-circuit that read throws on a null ctx, inside the
    // directive loop, crashing the bridge before the event is ever written.
    // This is now live on EVERY real PostToolUse invocation because the
    // Monitor extractor is unconditionally in the shipped directive chain.
    runBridge('', [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);

    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.tool).toBeUndefined();
    expect(emitted.toolId).toBeUndefined();
    expect(emitted.detail).toBeUndefined();
  });

  it('captures the tool_use_id correlation from tool_response on PostToolUse', () => {
    const stdinContent = JSON.stringify({
      tool_name: 'Read',
      tool_input: { file_path: 'C:\\Users\\dev\\repo\\file.ts' },
      tool_response: { tool_use_id: 'toolu_nested_read' },
    });
    runBridge(stdinContent, [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.toolId).toBe('toolu_nested_read');
  });
});

describe('event-bridge setTypeWhen directive (tool-scoping + shell safety)', () => {
  it('whenTool gates the remap: a non-Bash tool with run_in_background does not remap', () => {
    // Defensive: a hypothetical tool carrying an incidental
    // run_in_background:true must NOT be mis-typed to background_shell_start
    // because the rule is scoped to whenTool:'Bash'.
    const directive = setTypeWhen({ whenTool: 'Bash', nested: ['tool_input', 'run_in_background'], equals: 'true', to: EventType.BackgroundShellStart });
    const stdinContent = JSON.stringify({
      tool_name: 'WebFetch',
      tool_input: { url: 'https://example.com', run_in_background: true },
    });
    runBridge(stdinContent, [outputFile, 'tool_start', extractTool('tool_name'), directive]);
    const emitted = readEvent();
    expect(emitted.type).toBe('tool_start');
    expect(emitted.tool).toBe('WebFetch');
  });

  it('applies a top-level (non-nested) field remap', () => {
    const directive = setTypeWhen({ field: 'tool_name', equals: 'KillBash', to: EventType.BackgroundShellEnd });
    runBridge(JSON.stringify({ tool_name: 'KillBash' }), [outputFile, 'tool_start', extractTool('tool_name'), directive]);
    expect(readEvent().type).toBe('background_shell_end');
  });

  it('marks a call that starts a subagent, and only such a call', () => {
    const directive = markSubagentLaunch(['Agent', 'Task']);
    runBridge(JSON.stringify({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore' } }), [outputFile, 'tool_start', extractTool('tool_name'), directive]);
    expect(readEvent().launchesSubagent).toBe(true);

    fs.rmSync(outputFile, { force: true });
    runBridge(JSON.stringify({ tool_name: 'Artifact', tool_input: { action: 'read' } }), [outputFile, 'tool_start', extractTool('tool_name'), directive]);
    expect(readEvent().launchesSubagent).toBeUndefined();
  });

  it('marks the detail of a background launch as its command, which a one-word command needs (#1387)', () => {
    // `make` has the shape of a shell id, so nothing downstream could tell.
    runBridge(
      JSON.stringify({ tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'make', run_in_background: true } }),
      [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES],
    );
    expect(readEvent()).toMatchObject({ type: 'background_shell_start', detail: 'make', detailIsCommand: true });
  });

  it.each([
    ['a foreground call', { tool_name: 'Bash', tool_input: { command: 'make' } }],
    ['a launch whose detail is a shell id', { tool_name: 'Bash', tool_input: { shell_id: 'bx6k8r2cr', command: 'make', run_in_background: true } }],
    ['the call that stops a shell', { tool_name: 'KillBash', tool_input: { shell_id: 'bx6k8r2cr' } }],
  ])('leaves the detail of %s unmarked', (_label, payload) => {
    runBridge(JSON.stringify(payload), [outputFile, 'tool_start', ...PRETOOLUSE_DIRECTIVES]);
    expect(readEvent().detailIsCommand).toBeUndefined();
  });

  it('leaves the id a finished launch reports unmarked, so that shell is tracked by it', () => {
    runBridge(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'make', run_in_background: true }, tool_response: { shellId: 'bx6k8r2cr' } }),
      [outputFile, 'tool_end', ...POSTTOOLUSE_DIRECTIVES],
    );
    const emitted = readEvent();
    expect(emitted).toMatchObject({ type: 'background_shell_start', detail: 'bx6k8r2cr' });
    expect(emitted.detailIsCommand).toBeUndefined();
  });

  it('is shell-safe: a value containing ":" and spaces round-trips through the base64 payload', () => {
    // The legacy colon-split remap forms could silently misparse a value with
    // ':', and a value with spaces would be split by the shell. The base64
    // payload makes the directive a single shell token, so any value survives.
    const directive = setTypeWhen({ field: 'mode', equals: 'a:b c:d', to: EventType.Interrupted });
    runBridge(JSON.stringify({ mode: 'a:b c:d' }), [outputFile, 'tool_end', directive]);
    expect(readEvent().type).toBe('interrupted');
  });

  it('is a no-op when the addressed field does not equal the value', () => {
    const directive = setTypeWhen({ whenTool: 'Bash', nested: ['tool_input', 'run_in_background'], equals: 'true', to: EventType.BackgroundShellStart });
    runBridge(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }), [outputFile, 'tool_start', extractTool('tool_name'), directive]);
    expect(readEvent().type).toBe('tool_start');
  });
});

describe('event-bridge setTypeWhenDetailContains (substring classification on extracted detail)', () => {
  // The exact directive set the Claude adapter wires for the Notification
  // hook. The Claude-specific substring lives here / in the adapter, never in
  // the engine. The match runs on the already-extracted detail, so it is
  // robust to which payload field carried the text.
  const NOTIFICATION_DIRECTIVES = [
    extractDetail(['message', 'notification']),
    setTypeWhenDetailContains('waiting for your input', EventType.IdleHint),
  ];

  it('retypes a "waiting for your input" notification to idle_hint and keeps the text', () => {
    // Empirical shape from session 2d75b9e3-4ebb-420c-9d63-7ec48ba46c4b.
    const stdinContent = JSON.stringify({ message: 'Claude is waiting for your input' });
    runBridge(stdinContent, [outputFile, 'notification', ...NOTIFICATION_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('idle_hint');
    expect(emitted.detail).toBe('Claude is waiting for your input');
  });

  it('classifies regardless of which source field carried the text (message vs notification)', () => {
    // The whole point of matching on the extracted detail: we do NOT assume
    // the payload field name. Same text under `notification` must also classify.
    const stdinContent = JSON.stringify({ notification: 'Claude is waiting for your input' });
    runBridge(stdinContent, [outputFile, 'notification', ...NOTIFICATION_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('idle_hint');
    expect(emitted.detail).toBe('Claude is waiting for your input');
  });

  it('matches case-insensitively', () => {
    const stdinContent = JSON.stringify({ message: 'CLAUDE IS WAITING FOR YOUR INPUT' });
    runBridge(stdinContent, [outputFile, 'notification', ...NOTIFICATION_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('idle_hint');
  });

  // Every distinct non-waiting notification text observed across 221 real
  // Claude sessions on this machine. Empirically, each of these fires ~6s
  // AFTER a PermissionRequest already drove the engine to 'permission'
  // (tool permission, ExitPlanMode plan approval, or AskUserQuestion). They
  // must stay log-only `notification` - reclassifying any of them as
  // idle_hint would conflate the distinct 'permission' state with 'idle'.
  const NOT_IDLE_HINT_NOTIFICATIONS = [
    'Claude needs your permission',
    'Claude needs your permission to use PowerShell',
    'Claude needs your permission to use Bash',
    'Claude needs your permission to use Fetch',
    'Claude Code needs your approval for the plan',
    'Claude Code needs your attention',
  ];

  it.each(NOT_IDLE_HINT_NOTIFICATIONS)('leaves %j as a log-only notification (permission/attention family)', (message) => {
    runBridge(JSON.stringify({ message }), [outputFile, 'notification', ...NOTIFICATION_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('notification');
    expect(emitted.detail).toBe(message);
  });

  it('is a no-op when no detail was extracted', () => {
    const stdinContent = JSON.stringify({ some_other_field: 'irrelevant' });
    runBridge(stdinContent, [outputFile, 'notification', ...NOTIFICATION_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('notification');
    expect(emitted.detail).toBeUndefined();
  });
});

describe('event-bridge setTypeWhenDetailMatches (regex classification on extracted detail)', () => {
  // The exact pattern Claude's PostToolUse hook wires to detect the shell id
  // assigned by Claude Code when a foreground Bash is auto-backgrounded on
  // timeout (bug #187). The shell id is a word-char/dash slug of 1-64 chars
  // (e.g. 'bjosycg6w', 'bash_1', 'bash-e2e-run'). This describe block covers
  // the directive in isolation, independent of the full PostToolUse fixture
  // set in the 'tool completions' describe above (T6).
  const SHELL_ID_PATTERN = '^[\\w-]{1,64}$';
  const SHELL_ID_DIRECTIVES = [
    extractDetail(['shellId', 'shell_id'], { nested: 'tool_response' }),
    setTypeWhenDetailMatches(SHELL_ID_PATTERN, EventType.BackgroundShellStart),
  ];

  it('retypes tool_end to background_shell_start when the extracted detail matches the pattern', () => {
    // Empirical shell id from session 3fc0dca7 (bug #187 trigger event).
    const stdinContent = JSON.stringify({
      tool_response: { shellId: 'bjosycg6w' },
    });
    runBridge(stdinContent, [outputFile, 'tool_end', ...SHELL_ID_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.detail).toBe('bjosycg6w');
  });

  it('does NOT retype when the extracted detail does not match the pattern', () => {
    // A tool_response with output text rather than a shell id. The pattern
    // requires 1-64 word-chars/dashes with no spaces or punctuation; output
    // text fails that and must stay tool_end.
    const stdinContent = JSON.stringify({
      tool_response: { shellId: 'file1.ts\nfile2.ts' },
    });
    runBridge(stdinContent, [outputFile, 'tool_end', ...SHELL_ID_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    // The detail is truncated to 200 chars by the bridge but the key point
    // is that it did NOT match the shell-id pattern.
    expect(emitted.detail).toBeDefined();
  });

  it('does NOT retype when detail is absent (no tool_response.shellId in the payload)', () => {
    // A foreground Bash completion whose tool_response has stdout/exitCode but
    // no shellId. The typeof guard prevents the regex from even being evaluated.
    // This is structurally guaranteed but worth asserting explicitly for clarity.
    const stdinContent = JSON.stringify({
      tool_response: { stdout: 'ok', exitCode: 0 },
    });
    runBridge(stdinContent, [outputFile, 'tool_end', ...SHELL_ID_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('tool_end');
    expect(emitted.detail).toBeUndefined();
  });

  it('is shell-safe: the pattern round-trips through the base64 payload without being split by the shell', () => {
    // The pattern '^[\\w-]{1,64}$' contains '{', ',', '}' which are shell
    // metacharacters on some shells. Because the payload is base64-encoded,
    // the directive is a single shell token - these characters cannot split it.
    // Feed args directly (not via the real shell) to confirm the wire form
    // encodes correctly, then verify the match fires as expected.
    const stdinContent = JSON.stringify({
      tool_response: { shellId: 'valid-shell-id-123' },
    });
    runBridge(stdinContent, [outputFile, 'tool_end', ...SHELL_ID_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('background_shell_start');
    expect(emitted.detail).toBe('valid-shell-id-123');
  });
});

describe('event-bridge StopFailure -> turn_failed / turn_retrying (retryable-error classification)', () => {
  // The exact directive set the Claude adapter wires for StopFailure: extract
  // the error type, then reclassify to the generic turn_retrying event for a
  // transient/auto-retried error class, leaving turn_failed for everything
  // else (a terminal abort). detail is populated identically either way.
  const STOPFAILURE_DIRECTIVES = [
    extractDetail(['error', 'error_details']),
    setTypeWhenDetailContains('overloaded', EventType.TurnRetrying),
    setTypeWhenDetailContains('server_error', EventType.TurnRetrying),
    setTypeWhenDetailContains('rate_limit', EventType.TurnRetrying),
    setTypeWhenDetailContains('api_error', EventType.TurnRetrying),
  ];

  it.each([
    ['overloaded_error', 'overloaded_error'],
    ['server_error', 'server_error'],
    ['rate_limit_error', 'rate_limit_error'],
    ['api_error', 'api_error'],
  ])('retypes to turn_retrying for a transient error (%s)', (errorValue) => {
    const stdinContent = JSON.stringify({ error: errorValue });
    runBridge(stdinContent, [outputFile, 'turn_failed', ...STOPFAILURE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('turn_retrying');
    expect(emitted.detail).toBe(errorValue);
  });

  it('stays turn_failed for a terminal error class (authentication_error)', () => {
    const stdinContent = JSON.stringify({ error: 'authentication_error' });
    runBridge(stdinContent, [outputFile, 'turn_failed', ...STOPFAILURE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('turn_failed');
    expect(emitted.detail).toBe('authentication_error');
  });

  it('stays turn_failed for the error "unknown" (a request over the context window)', () => {
    // Empirical shape from a captured task session (fixture session-031):
    // "API Error: Request size exceeds model context window" reached the hook
    // as StopFailure with error "unknown". Claude does not retry it, so it must
    // stay a terminal turn_failed, never turn_retrying.
    const stdinContent = JSON.stringify({ error: 'unknown' });
    runBridge(stdinContent, [outputFile, 'turn_failed', ...STOPFAILURE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('turn_failed');
    expect(emitted.detail).toBe('unknown');
  });

  it('falls back to error_details and still classifies correctly', () => {
    const stdinContent = JSON.stringify({ error_details: 'server_error: upstream connect error' });
    runBridge(stdinContent, [outputFile, 'turn_failed', ...STOPFAILURE_DIRECTIVES]);
    const emitted = readEvent();
    expect(emitted.type).toBe('turn_retrying');
    expect(emitted.detail).toBe('server_error: upstream connect error');
  });
});

describe('event-bridge setTypeWhenDetailMatches: malformed regex is a no-op (event type unchanged)', () => {
  it('logs the error and emits the event with type UNCHANGED when the pattern is invalid', () => {
    // setTypeWhenDetailMatches wraps new RegExp(payload.pattern) in try/catch.
    // On throw it calls logBridgeError('invalid setTypeWhenDetailMatches pattern:
    // ...') and does NOT set event.type. The event is still appended because
    // setTypeWhenDetailMatches is a no-op on error (not a gate directive).
    // This is the inverse polarity of emitOnlyWhenDetailMatches (which is
    // fail-closed). Confirm the error-log and confirm the type is the initial
    // value passed on the command line.
    //
    // Hand-encode the directive with a broken pattern.
    const badMatcher = `setTypeWhenDetailMatches:${Buffer.from(JSON.stringify({ pattern: '([', to: 'background_shell_start' }), 'utf8').toString('base64')}`;
    const stdinContent = JSON.stringify({
      tool_response: { shellId: 'bash_1' },
    });
    // extractDetail so there is a detail string for the directive to operate on.
    const extractDirective = extractDetail(['shellId'], { nested: 'tool_response' });
    runBridge(stdinContent, [outputFile, 'tool_end', extractDirective, badMatcher]);
    // Event IS still appended.
    expect(outputEmitted()).toBe(true);
    const emitted = readEvent();
    // Type must remain 'tool_end' (unchanged, not the attempted remap).
    expect(emitted.type).toBe('tool_end');
    // detail was extracted successfully - only the type-remap was skipped.
    expect(emitted.detail).toBe('bash_1');
    const errorLog = path.join(tmpDir, 'events-bridge.error.log');
    expect(fs.existsSync(errorLog)).toBe(true);
    expect(fs.readFileSync(errorLog, 'utf-8')).toContain('invalid setTypeWhenDetailMatches pattern');
  });
});

describe('Gemini plan exit (AfterTool, setToolWhen)', () => {
  // The two AfterTool payloads Gemini CLI 0.63.0 sent for one plan, rejected
  // with feedback and then approved (captured in a preview), paths sanitized. Both
  // fire AfterTool; only the response text tells them apart.
  const planExitPayload = (llmContent: string) => JSON.stringify({
    session_id: '00000000-0000-0000-0000-000000000000',
    cwd: 'C:\\Users\\dev\\repo',
    hook_event_name: 'AfterTool',
    timestamp: '2026-10-19T01:58:32.418Z',
    tool_name: 'exit_plan_mode',
    tool_input: { plan_filename: 'gemini-probe-plan.md' },
    tool_response: { llmContent, returnDisplay: 'Plan approved: C:\\Users\\dev\\.gemini\\tmp\\1\\plans\\gemini-probe-plan.md' },
  });
  const APPROVED = 'Plan approved. Switching to Auto-Edit mode (edits will be applied automatically).\n\nThe approved implementation plan is stored at: C:\\Users\\dev\\.gemini\\tmp\\1\\plans\\gemini-probe-plan.md\nRead and follow the plan strictly during implementation.';
  const REJECTED = 'Plan rejected. User feedback: Also add a second line that says bye.\n\nThe plan is stored at: C:\\Users\\dev\\.gemini\\tmp\\1\\plans\\gemini-probe-plan.md\nRevise the plan based on the feedback.';

  // The directives Gemini's AfterTool hook really carries.
  const afterToolDirectives = () => {
    const hooks = buildGeminiHooks('/mock/event-bridge.js', '/mock/events.jsonl', {});
    return directivesOf(hooks.AfterTool[hooks.AfterTool.length - 1].hooks[0].command);
  };

  it('reports an approved plan exit as ExitPlanMode, which moves the card', () => {
    runBridge(planExitPayload(APPROVED), [outputFile, 'tool_end', ...afterToolDirectives()]);
    expect(readEvent()).toMatchObject({ type: 'tool_end', tool: AgentTool.ExitPlanMode });
  });

  it('leaves a rejected plan exit as Gemini\'s own tool, so the card stays', () => {
    runBridge(planExitPayload(REJECTED), [outputFile, 'tool_end', ...afterToolDirectives()]);
    expect(readEvent()).toMatchObject({ type: 'tool_end', tool: 'exit_plan_mode' });
  });

  it('renames no other tool whose response happens to start the same way', () => {
    const other = JSON.parse(planExitPayload(APPROVED)) as Record<string, unknown>;
    other.tool_name = 'write_file';
    runBridge(JSON.stringify(other), [outputFile, 'tool_end', ...afterToolDirectives()]);
    expect(readEvent()).toMatchObject({ tool: 'write_file' });
  });

  it('encodes as its own kind, so a stale bridge no-ops instead of renaming every outcome', () => {
    const directive = setToolWhen({ whenTool: 'exit_plan_mode', nested: ['tool_response', 'llmContent'], startsWith: 'Plan approved.', to: AgentTool.ExitPlanMode });
    expect(directive.slice(0, directive.indexOf(':'))).toBe('setToolWhen');
  });
});

describe('Gemini tool confirmation (Notification ToolPermission)', () => {
  // The Notification Gemini CLI 0.63.0 sends for a tool confirmation dialog
  // (`fireToolNotificationEvent`, `notification_type: "ToolPermission"`); the
  // plan prompt and a shell command both raised one in the same preview.
  const notification = (notificationType: string, message: string, detailsType = 'exec') => JSON.stringify({
    session_id: '00000000-0000-0000-0000-000000000000',
    cwd: 'C:\\Users\\dev\\repo',
    hook_event_name: 'Notification',
    notification_type: notificationType,
    message,
    details: { type: detailsType, title: 'Confirm Shell Command' },
  });

  // Gemini's real Notification entries: the logged notification, then the permission idle.
  const notificationEntries = () => buildGeminiHooks('/mock/event-bridge.js', '/mock/events.jsonl', {}).Notification
    .map((entry) => ({ eventType: entry.hooks[0].command.split(' ')[3], directives: directivesOf(entry.hooks[0].command) }));

  // Captured live from Gemini CLI 0.66.0's own hook stdin in a /preview: the
  // ask_user dialog, then a shell command's confirmation, in one session.
  const capturedNotification = (name: string): string =>
    fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'gemini-hooks', name), 'utf8');

  it('turns a captured exec confirmation into the permission idle that shows the task needs you, an approval', () => {
    const permissionEntry = notificationEntries()[1];
    runBridge(capturedNotification('gemini-0.66.0-notification-exec.json'), [outputFile, permissionEntry.eventType, ...permissionEntry.directives]);
    expect(readEvent()).toMatchObject({ type: 'idle', detail: 'permission', waitKind: 'approval' });
  });

  it('tags the captured ask_user dialog as a question, by its details.type', () => {
    const permissionEntry = notificationEntries()[1];
    runBridge(capturedNotification('gemini-0.66.0-notification-ask-user.json'), [outputFile, permissionEntry.eventType, ...permissionEntry.directives]);
    expect(readEvent()).toMatchObject({ type: 'idle', detail: 'permission', waitKind: 'question' });
  });

  it('writes nothing for any other notification', () => {
    const permissionEntry = notificationEntries()[1];
    runBridge(notification('SomethingElse', 'Update available'), [outputFile, permissionEntry.eventType, ...permissionEntry.directives]);
    expect(outputEmitted()).toBe(false);
  });

  it('still logs the confirmation as a notification', () => {
    const logEntry = notificationEntries()[0];
    runBridge(notification('ToolPermission', 'Tool requires confirmation'), [outputFile, logEntry.eventType, ...logEntry.directives]);
    expect(readEvent()).toMatchObject({ type: 'notification', detail: 'Tool requires confirmation' });
  });
});
