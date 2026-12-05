/**
 * The newest OpenCode 2 writes a real `opencode.db`, and Kangentic's local
 * readers read it straight from SQLite: the transcript tail and window, token
 * usage, tool counts and result tokens, and subagent usage.
 *
 * Why this exists: `remote-transcript-real-cli.test.ts` reads OpenCode through
 * `session export`, where OpenCode folds 2.4's `session_part` rows in itself.
 * That test stayed green while every local reader lost the agent's replies on
 * 2.4.0 (#1120). The unit tier reads a capture of 2.4.5's rows, which cannot
 * notice the next release moving them again. This runs the real CLI.
 *
 * Runs only in the transcript rig (`scripts/probe-ssh-rig/transcript-clis.sh`,
 * nightly in `.github/workflows/agent-clis.yml`), which points OpenCode 2 at the
 * stand-in model (`scripts/probe-ssh-rig/stub-model-api.py`) with its own data
 * folders, and names its binary and database in `OPENCODE2_BIN` and
 * `OPENCODE2_DB`. The stand-in's first reply calls the shell tool, and a
 * `probe-subagent` prompt has it call `subagent` instead.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  readOpenCodeTailAtPath,
  readOpenCodeTranscriptWindowAtPath,
} from '../../src/main/agent/adapters/opencode/transcript-parser';
import {
  readOpenCodeToolCountsAtPath,
  readOpenCodeToolResultTokensAtPath,
  readOpenCodeTranscriptUsageAtPath,
} from '../../src/main/agent/adapters/opencode/transcript-usage';
import { readOpenCodeSubagentUsageAtPath, statOpenCodeSubagentsAtPath } from '../../src/main/agent/adapters/opencode/subagent-usage';
import { loadBetterSqlite3 } from '../../src/main/agent/shared/sqlite-loader';

const RIG = process.env.KANGENTIC_TRANSCRIPT_RIG === '1';
const STUB_REPLY = 'Stub reply from the probe model.';

/** The session id a `run --format json` printed, from the first event that carries one. */
function sessionIdFromRun(output: string): string {
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const event = JSON.parse(line) as { sessionID?: unknown; part?: { sessionID?: unknown } };
      const sessionId = event.sessionID ?? event.part?.sessionID;
      if (typeof sessionId === 'string' && sessionId.startsWith('ses')) return sessionId;
    } catch {
      // report-ok: a run prints lines that are not events; only an event names the session.
    }
  }
  throw new Error(`The run printed no session id:\n${output.slice(0, 2000)}`);
}

describe.skipIf(!RIG)('the newest OpenCode 2 database, read by the local readers', () => {
  let project: string;
  let opencode: string;
  let dbPath: string;
  let rigRoot: string;

  /**
   * One `run` in the project, answered by the stand-in, and the session it made.
   * The run's folders are the rig's own (`<root>/data`, `<root>/config`, ...,
   * as `transcript-clis.sh` lays them out), derived from `OPENCODE2_DB` and set
   * here rather than trusted to the binary's wrapper: the unit tier's setup
   * deletes `XDG_DATA_HOME` and moves `XDG_CONFIG_HOME`
   * (`helpers/isolate-data-dir.ts`), and an OpenCode 2 run with no data folder
   * migrates the user's own `opencode.db` in place.
   */
  function run(prompt: string): string {
    const result = spawnSync(opencode, ['run', '--standalone', '--format', 'json', '-m', 'stub/stub-model', prompt], {
      cwd: project,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        // An `OPENCODE_*` variable of the developer's own (a config path, a server
        // password) would point the run at their setup, so none is passed on.
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('OPENCODE_'))),
        XDG_DATA_HOME: path.join(rigRoot, 'data'),
        XDG_CONFIG_HOME: path.join(rigRoot, 'config'),
        XDG_STATE_HOME: path.join(rigRoot, 'state'),
        XDG_CACHE_HOME: path.join(rigRoot, 'cache'),
      },
    });
    if (result.status !== 0) {
      throw new Error(`opencode run exited ${String(result.status)}:\n${result.stderr.slice(-2000)}\n${result.stdout.slice(-2000)}`);
    }
    return sessionIdFromRun(result.stdout);
  }

  beforeAll(() => {
    opencode = process.env.OPENCODE2_BIN ?? '';
    dbPath = process.env.OPENCODE2_DB ?? '';
    if (!opencode || !dbPath) throw new Error('The rig sets OPENCODE2_BIN and OPENCODE2_DB.');
    const dataHome = path.dirname(path.dirname(dbPath));
    if (path.basename(dbPath) !== 'opencode.db' || path.basename(path.dirname(dbPath)) !== 'opencode' || path.basename(dataHome) !== 'data') {
      throw new Error(`OPENCODE2_DB must be <rig root>/data/opencode/opencode.db, not ${dbPath}.`);
    }
    rigRoot = path.dirname(dataHome);
    // OpenCode's default data folder is ~/.local/share on every platform; the rig gives each major its own.
    if (path.resolve(dataHome) === path.resolve(os.homedir(), '.local', 'share')) {
      throw new Error('OPENCODE2_DB names the default OpenCode data folder. The rig runs OpenCode 2 only in folders of its own.');
    }
    // The readers answer an empty read when SQLite does not load, which would read as a format change.
    if (!loadBetterSqlite3()) throw new Error('better-sqlite3 did not load here, so the readers cannot open opencode.db.');
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-opencode-db-'));
  });

  afterAll(() => {
    if (project) fs.rmSync(project, { recursive: true, force: true });
  });

  // Each title starts with the CLI's name, which is how the rig's summary credits it to that CLI's version.
  it('OpenCode 2: the local readers read a turn with a shell call from opencode.db: the reply, the tool, the usage and the tool counts', () => {
    const sessionId = run('say hello');
    expect(fs.existsSync(dbPath)).toBe(true);

    const tail = readOpenCodeTailAtPath(dbPath, sessionId);
    const assistantBlocks = tail.entries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks : []));
    expect(assistantBlocks.some((block) => block.type === 'text' && block.text.includes(STUB_REPLY))).toBe(true);
    const toolUse = assistantBlocks.find((block) => block.type === 'tool_use');
    expect(toolUse, 'the shell call the stand-in asked for').toBeDefined();
    const toolName = toolUse?.type === 'tool_use' ? toolUse.name : '';

    const window = readOpenCodeTranscriptWindowAtPath(dbPath, sessionId, 0, 10 * 1024 * 1024);
    expect(window.entries.map((entry) => entry.uuid)).toEqual(tail.entries.map((entry) => entry.uuid));

    const usage = readOpenCodeTranscriptUsageAtPath(dbPath, sessionId);
    expect(usage?.inputTokens ?? 0).toBeGreaterThan(0);
    expect(usage?.outputTokens ?? 0).toBeGreaterThan(0);

    const counts = readOpenCodeToolCountsAtPath(dbPath, sessionId);
    expect(counts?.toolBreakdown.find((row) => row.toolName === toolName)?.callCount).toBe(1);
    expect(readOpenCodeToolResultTokensAtPath(dbPath, sessionId)?.[toolName] ?? 0).toBeGreaterThan(0);
  });

  it('OpenCode 2: the local readers read a subagent\'s answers from opencode.db as subagent usage, linked to its spawning call', () => {
    const sessionId = run('probe-subagent run a child');

    const parsed = readOpenCodeSubagentUsageAtPath(dbPath, sessionId);
    expect(parsed).toMatchObject({ directoryPresent: true, complete: true });
    expect(parsed.turns.length).toBeGreaterThan(0);
    const subagentIds = new Set(parsed.turns.map((turn) => turn.subagentId));
    expect(subagentIds.size).toBe(1);
    for (const turn of parsed.turns) {
      expect(turn.parentToolUseId).toMatch(/^call_probe_subagent_/);
      expect(turn.agentType).toBe('general');
      expect(turn.spawnDepth).toBe(1);
    }
    expect(statOpenCodeSubagentsAtPath(dbPath, sessionId)?.fileCount).toBe(1);

    // The parent's own transcript holds the spawning call under the name the indexer links by.
    const tail = readOpenCodeTailAtPath(dbPath, sessionId);
    const spawnCalls = tail.entries.flatMap((entry) => (entry.kind === 'assistant' ? entry.blocks : []))
      .filter((block) => block.type === 'tool_use' && block.name === 'subagent');
    expect(spawnCalls).toHaveLength(1);
  });
});
