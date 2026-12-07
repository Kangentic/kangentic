/**
 * Codex sub-agent rollouts for the turn-usage ledger.
 *
 * Codex writes each sub-agent's rollout into the date folder every other
 * session writes to, and only its first line says whose it is. Without this
 * reader the ledger holds none of a Codex session's sub-agent spend, and a
 * task that fanned out reads cheaper than it was.
 *
 * `tests/fixtures/codex-0.174.0-subagents/` is one codex-cli 0.174.0 session
 * on Windows whose model called `spawn_agent`, and whose sub-agent called it
 * again: three rollouts, captured with scripts/capture-codex-pty.js in a
 * scratch CODEX_HOME against a local stand-in model that answers with those
 * calls. Ids are replaced by numbered stand-ins and long texts are cut.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAdapter } from '../../src/main/agent/adapters/codex/codex-adapter';
import { resetCodexRolloutHeadsForTests } from '../../src/main/agent/adapters/codex/subagent-usage';
import { extractTurnSpawnLinks, extractTurnUsageRecords } from '../../src/main/retrieval/conversation/conversation-usage-store';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-subagents');
const id = (ordinal: number): string => `00000000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`;
const SESSION_ID = id(1);
/** The sub-agent the session spawned, and the one that sub-agent spawned. */
const FIRST_SUBAGENT = id(10);
const SECOND_SUBAGENT = id(21);
const rolloutName = (time: string, threadId: string): string => `rollout-${time}-${threadId}.jsonl`;
const SESSION_ROLLOUT = rolloutName('2026-12-07T02-56-51', SESSION_ID);
const FIRST_ROLLOUT = rolloutName('2026-12-07T02-56-53', FIRST_SUBAGENT);
const SECOND_ROLLOUT = rolloutName('2026-12-07T02-56-53', SECOND_SUBAGENT);
/** The session's last write, so the walk's last day is the same on any clock. */
const LAST_WRITE = new Date('2026-12-07T12:00:00.000Z');

let home: string;
let previousHome: string | undefined;
const adapter = new CodexAdapter();

function dayFolder(day: string): string {
  const folder = path.join(home, 'sessions', ...day.split('/'));
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** Copy a captured rollout into a day folder, through `edit` when the case changes its lines. */
function place(
  fixtureName: string,
  day = '2026/12/07',
  edit?: (lines: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  asName = fixtureName,
  fixtures = FIXTURES,
): string {
  const target = path.join(dayFolder(day), asName);
  const text = fs.readFileSync(path.join(fixtures, fixtureName), 'utf8');
  if (edit) {
    const lines = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    fs.writeFileSync(target, edit(lines).map((line) => `${JSON.stringify(line)}\n`).join(''));
  } else {
    fs.writeFileSync(target, text);
  }
  fs.utimesSync(target, LAST_WRITE, LAST_WRITE);
  return target;
}

function placeWholeSession(): void {
  place(SESSION_ROLLOUT);
  place(FIRST_ROLLOUT);
  place(SECOND_ROLLOUT);
}

/** The first line's payload, edited in place. */
function withHead(change: (payload: Record<string, unknown>) => void): (lines: Array<Record<string, unknown>>) => Array<Record<string, unknown>> {
  return (lines) => {
    change(lines[0].payload as Record<string, unknown>);
    return lines;
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-subagent-'));
  previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  resetCodexRolloutHeadsForTests();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('Codex sub-agent usage', () => {
  it('turns each sub-agent response into one ledger row, at its depth and under the call that spawned it', async () => {
    placeWholeSession();
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed).toMatchObject({ directoryPresent: true, complete: true, sourcePath: path.join(home, 'sessions') });
    expect(parsed.turns.map((turn) => [turn.turnUuid, turn.spawnDepth, turn.parentToolUseId])).toEqual([
      [`${FIRST_SUBAGENT}:resp_sub_3`, 1, 'call_spawn_1'],
      [`${FIRST_SUBAGENT}:resp_sub_6`, 1, 'call_spawn_1'],
      [`${FIRST_SUBAGENT}:resp_sub_7`, 1, 'call_spawn_1'],
      [`${SECOND_SUBAGENT}:resp_sub_5`, 2, 'call_spawn_3'],
    ]);
    // 1003 input tokens of which 100 came from the cache, as the capture's stand-in reported them.
    expect(parsed.turns[0]).toEqual({
      turnUuid: `${FIRST_SUBAGENT}:resp_sub_3`,
      subagentId: FIRST_SUBAGENT,
      agentType: null,
      spawnDepth: 1,
      parentToolUseId: 'call_spawn_1',
      ts: Date.parse('2026-12-07T07:56:53.939Z'),
      model: 'stub-model',
      usage: { inputTokens: 903, outputTokens: 53, cacheCreationInputTokens: 0, cacheReadInputTokens: 100 },
    });
  });

  // The edge a depth-2 sub-agent needs to reach the depth-1 turn that spawned it.
  it('links a sub-agent\'s own spawn call to the response that made it', async () => {
    placeWholeSession();
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed.spawnLinks).toEqual([{ toolUseId: 'call_spawn_3', turnUuid: `${FIRST_SUBAGENT}:resp_sub_3` }]);
  });

  // The other half of a depth-1 row's `parentToolUseId`: the indexer reads it off the session's own transcript.
  it('names the spawn tool the session\'s own transcript records', async () => {
    placeWholeSession();
    const transcript = await adapter.parseTranscript(SESSION_ID, '/unused');
    const links = extractTurnSpawnLinks(transcript.entries, adapter.subagentSpawnToolName);
    expect(links.map((link) => link.toolUseId)).toEqual(['call_spawn_1']);
  });

  it('signs only the session\'s own sub-agent rollouts', () => {
    placeWholeSession();
    const firstSize = fs.statSync(path.join(FIXTURES, FIRST_ROLLOUT)).size;
    const secondSize = fs.statSync(path.join(FIXTURES, SECOND_ROLLOUT)).size;
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')).toEqual({
      fileCount: 2,
      totalSize: firstSize + secondSize,
      maxMtimeMs: LAST_WRITE.getTime(),
    });
  });

  it('leaves out another session\'s rollouts in the same folder, its sub-agents included', async () => {
    placeWholeSession();
    const otherSession = id(500);
    const otherSubagent = id(501);
    place(SESSION_ROLLOUT, '2026/12/07', withHead((payload) => {
      payload.id = otherSession;
      payload.session_id = otherSession;
    }), rolloutName('2026-12-07T02-56-52', otherSession));
    place(FIRST_ROLLOUT, '2026/12/07', withHead((payload) => {
      payload.id = otherSubagent;
      payload.session_id = otherSession;
      payload.parent_thread_id = otherSession;
      payload.source = { subagent: { thread_spawn: { parent_thread_id: otherSession, depth: 1, agent_role: null } } };
    }), rolloutName('2026-12-07T02-56-54', otherSubagent));

    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')?.fileCount).toBe(2);
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(new Set(parsed.turns.map((turn) => turn.subagentId))).toEqual(new Set([FIRST_SUBAGENT, SECOND_SUBAGENT]));
  });

  // A session resumed on a later day appends to its first day's rollout, and what it spawns then lands in that day's folder.
  it('finds a sub-agent that started on a later day than the session', async () => {
    const sessionRollout = place(SESSION_ROLLOUT);
    const resumedAt = new Date('2026-12-09T12:00:00.000Z');
    fs.utimesSync(sessionRollout, resumedAt, resumedAt);
    place(FIRST_ROLLOUT, '2026/12/09', undefined, rolloutName('2026-12-09T08-00-00', FIRST_SUBAGENT));
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')?.fileCount).toBe(1);
  });

  it('does not read a rollout that started before the session, or after the day following its last write', async () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', undefined, rolloutName('2026-12-07T02-56-50', FIRST_SUBAGENT));
    place(SECOND_ROLLOUT, '2026/12/20', undefined, rolloutName('2026-12-20T08-00-00', SECOND_SUBAGENT));
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')).toBeNull();
  });

  // A first line that names no session still names its parent thread, which reaches the session through the chain.
  it('follows the parent thread when the first line carries no session id', async () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', withHead((payload) => { delete payload.session_id; }));
    place(SECOND_ROLLOUT, '2026/12/07', withHead((payload) => { delete payload.session_id; }));
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(new Set(parsed.turns.map((turn) => turn.subagentId))).toEqual(new Set([FIRST_SUBAGENT, SECOND_SUBAGENT]));
  });

  // A real first line holds the model's base instructions, about 22 KB on 0.174.0. The fixture's are cut.
  it('reads a first line longer than one read', () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', withHead((payload) => {
      payload.base_instructions = { text: 'instructions '.repeat(12_000) };
    }));
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')?.fileCount).toBe(1);
  });

  it('gives a sub-agent of another kind its kind as the type, and its role when a spawned one has a role', async () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', withHead((payload) => {
      (payload.source as { subagent: { thread_spawn: { agent_role: string | null } } }).subagent.thread_spawn.agent_role = 'explorer';
    }));
    place(SECOND_ROLLOUT, '2026/12/07', withHead((payload) => {
      payload.source = { subagent: 'review' };
      payload.parent_thread_id = SESSION_ID;
    }));
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    const typeBySubagent = new Map(parsed.turns.map((turn) => [turn.subagentId, [turn.agentType, turn.spawnDepth]]));
    expect(typeBySubagent.get(FIRST_SUBAGENT)).toEqual(['explorer', 1]);
    expect(typeBySubagent.get(SECOND_SUBAGENT)).toEqual(['review', null]);
  });

  it('counts a response once, skips another thread\'s record, and writes no row for a response with no tokens', async () => {
    place(SESSION_ROLLOUT);
    place(SECOND_ROLLOUT, '2026/12/07', (lines) => {
      const record = lines.find((line) => line.type === 'token_usage_record') as { payload: Record<string, unknown> };
      const copy = (changes: Record<string, unknown>): Record<string, unknown> => ({ ...record, payload: { ...record.payload, ...changes } });
      return [
        ...lines,
        copy({}),
        copy({ response_id: 'resp_other_thread', thread_id: FIRST_SUBAGENT }),
        copy({ response_id: 'resp_empty', usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }),
      ];
    });
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed.turns.map((turn) => turn.turnUuid)).toEqual([`${SECOND_SUBAGENT}:resp_sub_5`]);
  });

  // The sub-agent's own spawn call (line 9 of the first rollout) is the link the depth-2 sub-agent needs.
  it('still links a spawn call whose response reported no tokens', async () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', (lines) => lines.map((line) => {
      const payload = line.payload as Record<string, unknown>;
      if (line.type !== 'token_usage_record' || payload.response_id !== 'resp_sub_3') return line;
      return { ...line, payload: { ...payload, usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } } };
    }));
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed.spawnLinks).toContainEqual({ toolUseId: 'call_spawn_3', turnUuid: `${FIRST_SUBAGENT}:resp_sub_3` });
    // The empty response itself writes no row.
    expect(parsed.turns.map((turn) => turn.turnUuid)).not.toContain(`${FIRST_SUBAGENT}:resp_sub_3`);
  });

  it('links a spawn call that is the rollout\'s last word, with no usage record after it', async () => {
    place(SESSION_ROLLOUT);
    place(FIRST_ROLLOUT, '2026/12/07', (lines) => {
      const callIndex = lines.findIndex((line) => (line.payload as { call_id?: string } | undefined)?.call_id === 'call_spawn_3');
      return lines.slice(0, callIndex + 1);
    });
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed.spawnLinks).toEqual([{ toolUseId: 'call_spawn_3', turnUuid: `${FIRST_SUBAGENT}:call-call_spawn_3` }]);
    expect(parsed.turns).toEqual([]);
  });

  // The head is read first and remembered; a rollout that cannot be streamed afterwards is a partial walk.
  it('reports an incomplete walk when a sub-agent rollout cannot be read to the end', async () => {
    place(SESSION_ROLLOUT);
    const firstPath = place(FIRST_ROLLOUT);
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')?.fileCount).toBe(1);
    expect(await adapter.parseSubagentUsage(SESSION_ID, '/unused')).toMatchObject({ complete: true });

    // A directory of the same name: still listed and still remembered, but it cannot be streamed.
    fs.rmSync(firstPath);
    fs.mkdirSync(firstPath);
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
    expect(parsed).toMatchObject({ directoryPresent: true, complete: false, turns: [], spawnLinks: [] });
  });

  it('does not remember a first line that has no newline yet, and counts the rollout once it is whole', () => {
    place(SESSION_ROLLOUT);
    const firstPath = path.join(dayFolder('2026/12/07'), FIRST_ROLLOUT);
    const text = fs.readFileSync(path.join(FIXTURES, FIRST_ROLLOUT), 'utf8');
    const firstLine = text.split('\n')[0];
    fs.writeFileSync(firstPath, firstLine);
    fs.utimesSync(firstPath, LAST_WRITE, LAST_WRITE);
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')).toBeNull();

    fs.writeFileSync(firstPath, `${firstLine}\n`);
    fs.utimesSync(firstPath, LAST_WRITE, LAST_WRITE);
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')?.fileCount).toBe(1);
  });

  it('reports a session that spawned nothing, or whose rollout is not here, as having no sub-agent history', async () => {
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')).toBeNull();
    expect(await adapter.parseSubagentUsage(SESSION_ID, '/unused')).toMatchObject({ directoryPresent: false, complete: true, turns: [], spawnLinks: [] });

    place(SESSION_ROLLOUT);
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused')).toBeNull();
    expect(await adapter.parseSubagentUsage(SESSION_ID, '/unused')).toMatchObject({ directoryPresent: false, complete: true, turns: [] });
  });

  /**
   * `tests/fixtures/codex-0.174.0-subagents-collaboration/` is one signed-in
   * 0.174.0 session on gpt-6-luna that was asked to spawn one sub-agent. That
   * model is offered the `collaboration` tools, whose `spawn_agent` answers
   * with a task path where the stand-in's `multi_agent_v1` call answered with
   * a thread id. Ids and encrypted payloads are replaced, long texts are cut,
   * and only the line types the readers use are kept.
   */
  describe('a spawn through the collaboration tools', () => {
    const COLLABORATION = path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-subagents-collaboration');
    const SUBAGENT = id(15);
    const COLLABORATION_SESSION = rolloutName('2026-12-07T03-24-16', SESSION_ID);
    const COLLABORATION_SUBAGENT = rolloutName('2026-12-07T03-24-20', SUBAGENT);
    const placeCollaboration = (fixtureName: string, edit?: Parameters<typeof place>[2], asName = fixtureName): string =>
      place(fixtureName, '2026/12/07', edit, asName, COLLABORATION);

    it('puts the sub-agent under the call whose output named its task path, with the cache write a real provider reports', async () => {
      placeCollaboration(COLLABORATION_SESSION);
      placeCollaboration(COLLABORATION_SUBAGENT);
      const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
      // 13,952 input tokens, 13,906 of them written to the cache: Codex counts a write inside `input_tokens`.
      expect(parsed.turns).toEqual([{
        turnUuid: `${SUBAGENT}:resp_real_10`,
        subagentId: SUBAGENT,
        agentType: null,
        spawnDepth: 1,
        parentToolUseId: 'call_real_2',
        ts: Date.parse('2026-12-07T08:24:21.053Z'),
        model: 'gpt-6-luna',
        usage: { inputTokens: 46, outputTokens: 5, cacheCreationInputTokens: 13906, cacheReadInputTokens: 0 },
      }]);

      const transcript = await adapter.parseTranscript(SESSION_ID, '/unused');
      expect(extractTurnSpawnLinks(transcript.entries, adapter.subagentSpawnToolName).map((link) => link.toolUseId)).toEqual(['call_real_2']);
      // The session's own three responses: the spawn, the wait, the answer.
      expect(extractTurnUsageRecords(transcript.entries).map((record) => record.usage)).toEqual([
        { inputTokens: 3, outputTokens: 37, cacheCreationInputTokens: 14166, cacheReadInputTokens: 0 },
        { inputTokens: 3, outputTokens: 21, cacheCreationInputTokens: 59, cacheReadInputTokens: 14166 },
        { inputTokens: 41, outputTokens: 5, cacheCreationInputTokens: 45, cacheReadInputTokens: 14225 },
      ]);
    });

    // A task path can be given again once its agent is done, so two sub-agents of one parent can share one.
    it('hands a task path used twice to its sub-agents in the order they started', async () => {
      const laterSubagent = id(600);
      placeCollaboration(COLLABORATION_SESSION, (lines) => {
        const spawnCall = lines.find((line) => (line.payload as { name?: string }).name === 'spawn_agent') as { payload: Record<string, unknown> };
        const spawnOutput = lines.find((line) => {
          const payload = line.payload as { type?: string; call_id?: string };
          return payload.type === 'function_call_output' && payload.call_id === 'call_real_2';
        }) as { payload: Record<string, unknown> };
        return [
          ...lines,
          { ...spawnCall, payload: { ...spawnCall.payload, call_id: 'call_again' } },
          { ...spawnOutput, payload: { ...spawnOutput.payload, call_id: 'call_again' } },
        ];
      });
      placeCollaboration(COLLABORATION_SUBAGENT);
      placeCollaboration(COLLABORATION_SUBAGENT, (lines) => lines.map((line) => {
        const payload = line.payload as Record<string, unknown>;
        if (line.type === 'session_meta') return { ...line, payload: { ...payload, id: laterSubagent } };
        if (line.type === 'token_usage_record') return { ...line, payload: { ...payload, thread_id: laterSubagent } };
        return line;
      }), rolloutName('2026-12-07T03-24-30', laterSubagent));
      const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused');
      expect(parsed.turns.map((turn) => [turn.subagentId, turn.parentToolUseId])).toEqual([
        [SUBAGENT, 'call_real_2'],
        [laterSubagent, 'call_again'],
      ]);
    });
  });

  // A Codex installed in a WSL distro writes its rollouts in the distro's home. This computer's
  // CODEX_HOME stays empty here, so a reader that dropped the place would count nothing.
  it('reads a distro session\'s sub-agents from the distro\'s Codex home', async () => {
    const distroHome = path.join(home, 'distro-home');
    const sessionsRoot = path.join(distroHome, '.codex', 'sessions');
    const folder = path.join(sessionsRoot, '2026', '12', '07');
    fs.mkdirSync(folder, { recursive: true });
    for (const name of [SESSION_ROLLOUT, FIRST_ROLLOUT, SECOND_ROLLOUT]) {
      const target = path.join(folder, name);
      fs.copyFileSync(path.join(FIXTURES, name), target);
      fs.utimesSync(target, LAST_WRITE, LAST_WRITE);
    }
    const distro: CliPlace = {
      kind: 'wsl',
      distro: 'Ubuntu',
      facts: { distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: distroHome, uncRoot: '\\\\wsl.localhost\\Ubuntu', interactivePath: '/usr/bin', env: {}, networkingMode: 'nat' },
    };

    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused', distro)?.fileCount).toBe(2);
    const parsed = await adapter.parseSubagentUsage(SESSION_ID, '/unused', distro);
    expect(parsed).toMatchObject({ directoryPresent: true, complete: true, sourcePath: sessionsRoot });
    expect(new Set(parsed.turns.map((turn) => turn.subagentId))).toEqual(new Set([FIRST_SUBAGENT, SECOND_SUBAGENT]));
  });

  // Only the session's own rollout is copied from a host, so the copy's folder never holds a sub-agent's.
  it('reads none for a session on an SSH host', async () => {
    placeWholeSession();
    const host = { kind: 'ssh', localHome: path.dirname(home) } as unknown as CliPlace;
    expect(adapter.statSubagentTranscripts(SESSION_ID, '/unused', host)).toBeNull();
    expect(await adapter.parseSubagentUsage(SESSION_ID, '/unused', host)).toMatchObject({ directoryPresent: false, turns: [] });
  });
});
